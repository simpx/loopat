import { join } from "node:path"
import { existsSync, readFileSync, statSync, writeFileSync, watch, type FSWatcher } from "node:fs"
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
export const LOOP_STATUS_DELTA_FLUSH_INTERVAL_MS = (() => {
  const configured = Number(process.env.LOOPAT_STATUS_DELTA_FLUSH_INTERVAL_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : 1_000
})()

let cache: LoopStatusMap = {}
export type LoopStatusWatcher = (curr: LoopStatusMap, changedIds: ReadonlySet<string>) => void

const watchers = new Set<LoopStatusWatcher>()
const pendingDeltaStatuses = new Map<string, string>()
let pendingDeltaTimer: ReturnType<typeof setTimeout> | undefined
let statusFileWatcher: FSWatcher | undefined
let lastObservedStatusFileSignature: string | undefined

function statusFileSignature(): string | undefined {
  try {
    const stat = statSync(STATUS_FILE, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return undefined
  }
}

if (existsSync(STATUS_FILE)) {
  try {
    cache = JSON.parse(readFileSync(STATUS_FILE, "utf8"))
    lastObservedStatusFileSignature = statusFileSignature()
  } catch {}
}

function save() {
  try {
    writeFileSync(STATUS_FILE, JSON.stringify(cache, null, 2))
    lastObservedStatusFileSignature = statusFileSignature()
    // A fresh workspace may not have had a status file when the first watcher
    // subscribed. Retry after the first successful write so later external
    // changes remain observable.
    if (watchers.size > 0) ensureStatusFileWatcher()
  } catch (e) {
    console.error("[loop-status] Failed to write file:", e)
  }
}

function notifyWatchers(changedIds: ReadonlySet<string>) {
  if (changedIds.size === 0) return
  for (const fn of watchers) {
    fn(cache, changedIds)
  }
}

function entryChanged(before: LoopStatusEntry | undefined, after: LoopStatusEntry | undefined): boolean {
  if (before === after) return false
  if (!before || !after) return true
  return before.status !== after.status
    || before.updated !== after.updated
    || before.viewed !== after.viewed
    || before.phase !== after.phase
}

function changedLoopIds(before: LoopStatusMap, after: LoopStatusMap): Set<string> {
  const changed = new Set<string>()
  for (const id of Object.keys(before)) {
    if (entryChanged(before[id], after[id])) changed.add(id)
  }
  for (const id of Object.keys(after)) {
    if (!(id in before)) changed.add(id)
  }
  return changed
}

function syncExternalStatusFile() {
  try {
    const signature = statusFileSignature()
    if (signature && signature === lastObservedStatusFileSignature) return
    const curr = JSON.parse(readFileSync(STATUS_FILE, "utf8")) as LoopStatusMap
    const changedIds = changedLoopIds(cache, curr)
    lastObservedStatusFileSignature = signature
    if (changedIds.size === 0) return
    cache = curr
    notifyWatchers(changedIds)
  } catch {
    // A concurrent writer may briefly expose an incomplete file. A later
    // filesystem event will retry without disturbing the in-memory snapshot.
  }
}

function ensureStatusFileWatcher() {
  if (statusFileWatcher) return
  try {
    statusFileWatcher = watch(STATUS_FILE, (eventType) => {
      if (eventType === "change") syncExternalStatusFile()
    })
    statusFileWatcher.unref?.()
  } catch {}
}

function applyLoopStatusUpdates(updates: Iterable<readonly [string, string]>): number {
  const updated = new Date().toISOString()
  const changedIds = new Set<string>()
  let count = 0

  for (const [loopId, status] of updates) {
    // Build a new entry so every published snapshot observes one coherent
    // value. Preserve phase + viewed while replacing the transient status.
    const old = cache[loopId] || { status: "", updated: "", viewed: false }
    const entry = { ...old, status, updated }
    if (status === "Done") entry.viewed = false
    cache[loopId] = entry
    changedIds.add(loopId)
    count++
  }

  if (count === 0) return 0
  save()
  notifyWatchers(changedIds)
  return count
}

function cancelPendingDelta(loopId: string) {
  pendingDeltaStatuses.delete(loopId)
  if (pendingDeltaStatuses.size === 0 && pendingDeltaTimer) {
    clearTimeout(pendingDeltaTimer)
    pendingDeltaTimer = undefined
  }
}

export function updateLoopStatus(loopId: string, status: string) {
  // An immediate lifecycle state always wins over an older buffered text
  // delta. In particular, a trailing delta must never overwrite "Done".
  cancelPendingDelta(loopId)
  applyLoopStatusUpdates([[loopId, status]])
}

/**
 * Coalesce high-frequency content_block_delta text across every active loop.
 * A flush copies and serializes the global status map once, rather than once
 * per token/chunk. This only affects the ephemeral text preview; lifecycle,
 * tool, user, and completion states continue to update synchronously.
 */
export function queueLoopStatusDelta(loopId: string, deltaText: string) {
  const preview = `${pendingDeltaStatuses.get(loopId) ?? ""}${deltaText}`
    .replace(/\n/g, " ")
    .slice(-60)
  if (!preview.trim()) return

  pendingDeltaStatuses.set(loopId, preview)
  if (pendingDeltaTimer) return

  pendingDeltaTimer = setTimeout(() => {
    pendingDeltaTimer = undefined
    flushLoopStatusDeltas()
  }, LOOP_STATUS_DELTA_FLUSH_INTERVAL_MS)
  if (typeof (pendingDeltaTimer as any).unref === "function") {
    ;(pendingDeltaTimer as any).unref()
  }
}

/** Flush buffered text previews now. Exported for graceful shutdown and tests. */
export function flushLoopStatusDeltas(): number {
  if (pendingDeltaTimer) {
    clearTimeout(pendingDeltaTimer)
    pendingDeltaTimer = undefined
  }
  if (pendingDeltaStatuses.size === 0) return 0

  const updates = Array.from(pendingDeltaStatuses.entries())
  pendingDeltaStatuses.clear()
  return applyLoopStatusUpdates(updates)
}

/**
 * Set a loop's runtime-readiness phase (see LoopStatusEntry.phase). Bumps
 * `updated` so the loop-status WS hub broadcasts the change to subscribers.
 * Kept separate from updateLoopStatus so the human-readable build-progress
 * string (used by the kanban + the overlay) and the gate flag move independently.
 */
export function setLoopPhase(loopId: string, phase: "preparing" | "ready" | "waiting") {
  // Publish a new entry for the same snapshot consistency as status updates.
  const old = cache[loopId] || { status: "", updated: "", viewed: false }
  const entry = { ...old, phase, updated: new Date().toISOString() }
  cache[loopId] = entry
  save()
  notifyWatchers(new Set([loopId]))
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

export function watchStatusFile(fn: LoopStatusWatcher): () => void {
  watchers.add(fn)
  ensureStatusFileWatcher()
  return () => {
    watchers.delete(fn)
    if (watchers.size === 0 && statusFileWatcher) {
      statusFileWatcher.close()
      statusFileWatcher = undefined
    }
  }
}
