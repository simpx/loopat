import { join } from "node:path"
import { existsSync, readFileSync, writeFileSync, watch } from "node:fs"
import { LOOPAT_HOME } from "./paths"

export type LoopStatusEntry = {
  status: string
  updated: string
  viewed?: boolean
  /**
   * Runtime-readiness phase, set around ensureContainer (term.ts / session.ts):
   *  - "preparing": the per-loop sandbox image is being built (mise toolchain
   *    install / base-image pull). Terminal + chat are not yet usable — the UI
   *    shows a blocking "installing tools" overlay so the user doesn't type into
   *    a shell that isn't there or fire a chat turn that just queues.
   *  - "waiting": sandbox is created but waiting for an IP slot (CNI pool
   *    exhausted, gcIdleContainers hasn't freed a slot yet). UI shows a
   *    distinct "queued" state so the user knows it's not stuck — progress
   *    messages flow through updateLoopStatus alongside this phase.
   *  - "ready": the container is up; normal use.
   * Absent on loops that never needed a build (image already cached).
   */
  phase?: "preparing" | "ready" | "waiting"
}
export type LoopStatusMap = Record<string, LoopStatusEntry>

const STATUS_FILE = join(LOOPAT_HOME, "loop-status.json")
let cache: LoopStatusMap = {}
const watchers = new Set<(curr: LoopStatusMap, prev: LoopStatusMap) => void>()

if (existsSync(STATUS_FILE)) {
  try { cache = JSON.parse(readFileSync(STATUS_FILE, "utf8")) } catch {}
}

function save() {
  try {
    writeFileSync(STATUS_FILE, JSON.stringify(cache, null, 2))
  } catch (e) {
    console.error("[loop-status] Failed to write file:", e)
  }
}

export function updateLoopStatus(loopId: string, status: string) {
  const prev = { ...cache }
  // Build a NEW entry object rather than mutating the existing one in place:
  // `prev` is a shallow copy, so prev[loopId] aliases the live cache entry.
  // Mutating it would also change prev[loopId].updated, making the WS hub's
  // `curr.updated !== prev.updated` diff a no-op → connected clients never get
  // the update (only fresh subscribers, which read lastSnapshot). Preserve
  // phase + viewed via spread.
  const old = cache[loopId] || { status: "", updated: "", viewed: false }
  const entry = { ...old, status, updated: new Date().toISOString() }
  if (status === "Done") {
    entry.viewed = false
  }
  cache[loopId] = entry
  save()

  // Immediately notify watchers without waiting for file system event
  for (const fn of watchers) {
    fn(cache, prev)
  }
}

/**
 * Set a loop's runtime-readiness phase (see LoopStatusEntry.phase). Bumps
 * `updated` so the loop-status WS hub broadcasts the change to subscribers.
 * Kept separate from updateLoopStatus so the human-readable build-progress
 * string (used by the kanban + the overlay) and the gate flag move independently.
 */
export function setLoopPhase(loopId: string, phase: "preparing" | "ready" | "waiting") {
  const prev = { ...cache }
  // New object, not in-place mutation — see updateLoopStatus for why (the
  // prev-aliasing that silently drops the WS broadcast).
  const old = cache[loopId] || { status: "", updated: "", viewed: false }
  const entry = { ...old, phase, updated: new Date().toISOString() }
  cache[loopId] = entry
  save()
  for (const fn of watchers) {
    fn(cache, prev)
  }
}

/** Read a loop's current phase. Used by waitForIpSlot to remember the
 *  pre-wait phase and restore it on exit (so "preparing" isn't clobbered to
 *  "ready" when a sandbox that's still building its image briefly enters
 *  the IP-wait queue). */
export function getLoopPhase(loopId: string): "preparing" | "ready" | "waiting" | undefined {
  return cache[loopId]?.phase
}

export function markLoopViewed(loopId: string) {
  if (cache[loopId]) {
    cache[loopId].viewed = true
    save()
  }
}

export function getLoopStatus(): LoopStatusMap {
  return cache
}

export function watchStatusFile(fn: (curr: LoopStatusMap, prev: LoopStatusMap) => void) {
  watchers.add(fn)
  let prev = { ...cache }
  try {
    watch(STATUS_FILE, (eventType) => {
      if (eventType === "change") {
        try {
          const raw = readFileSync(STATUS_FILE, "utf8")
          const curr = JSON.parse(raw)
          fn(curr, prev)
          prev = curr
        } catch {}
      }
    })
  } catch {}
}
