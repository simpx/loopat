import { spawn, type IPty } from "bun-pty"
import type { WSContext } from "hono/ws"
import { mkdir, chmod } from "node:fs/promises"
import { join } from "node:path"
import { ensureContainer, buildPodmanExecArgs, buildLoopEnv, markActive, markInactive, registerActivityLivenessCheck, touchActivity, V_LOOP_WORKDIR, getLoopWarning } from "./podman"
import { updateLoopStatus, setLoopPhase } from "./loop-status"
import { effectiveDriver, getLoop, loopEphemeralPorts } from "./loops"
import { withSpan } from "./tracer"

type Term = {
  proc: IPty
  subscribers: Set<WSContext>
  /**
   * Rolling buffer of recent PTY output. Replayed to each new subscriber
   * so the initial prompt (emitted before the first ws joined) and history
   * since term spawn are visible on attach. Capped by SCROLLBACK_MAX_BYTES.
   */
  scrollback: string[]
  scrollbackBytes: number
}

const SCROLLBACK_MAX_BYTES = 64 * 1024

const terms = new Map<string, Term>()
const pending = new Map<string, Promise<Term>>()

/**
 * Drop a loop's terminal from the registry and release its "pty" activity
 * source so the sandbox container can idle-stop. EVERY teardown path (detach,
 * kill, PTY self-exit, failed spawn) must funnel through here: a leaked "pty"
 * source keeps the loop marked active forever, so `markInactive` never
 * schedules an idle-stop and the container's RSS accumulates until the process
 * exits — the root cause of the deploy-host memory leak. `markActive(loopId,
 * "pty")` is paired with exactly one `markInactive` via this helper. Idempotent.
 */
function releaseTerm(loopId: string): void {
  terms.delete(loopId)
  markInactive(loopId, "pty")
}

// Backstop for the reaper: a "pty" source is only genuinely held while the loop
// has a live terminal (spawned or spawning). If the registry lists "pty" but
// neither map has the loop, the source is stale and the reaper releases it.
registerActivityLivenessCheck("pty", (loopId) => terms.has(loopId) || pending.has(loopId))

async function getOrSpawn(loopId: string, initCols = 80, initRows = 24): Promise<Term> {
  const existing = terms.get(loopId)
  if (existing) return existing
  const inflight = pending.get(loopId)
  if (inflight) return inflight

  const tag = loopId.slice(0, 8)
  const p = withSpan("getOrSpawnTerm", async (span) => {
    span.setAttribute("loop.id", tag)
    const meta = await getLoop(loopId)
    if (!meta) throw new Error(`loop ${loopId} not found`)
    const driver = effectiveDriver(meta)

    // Inner shell: fish, baked into the sandbox image — no per-user override
    // (the base image ships a good interactive shell so users don't configure it).
    const innerShell = "fish"
    // `script -qfc "<shell> -i" /dev/null` gives the inner shell a fresh
    // controlling tty so prompt + job control work cleanly. PATH (incl.
    // the mise shims dir) is baked into the per-loop image's ENV, so the
    // toolchain works in here without host-side activation.
    const innerCmd = `script -qfc "${innerShell} -i" /dev/null`

    // Fish (and other interactive shells) want XDG_DATA_HOME / XDG_RUNTIME_DIR
    // to be writable. /tmp is bound shared with host inside the container at
    // the same path, so we can safely mkdir paths here that the container
    // will see at the same location.
    const fishHome = `/tmp/loopat-fish-${loopId}`
    const fishData = join(fishHome, "data")
    const fishRuntime = join(fishHome, "runtime")
    await mkdir(fishData, { recursive: true })
    await mkdir(fishRuntime, { recursive: true })
    await chmod(fishRuntime, 0o700).catch(() => {})

    // Only flips `preparing` on once a build/pull actually emits progress —
    // a warm loop (image cached) never fires onProgress, so the UI shows no
    // gate. After ensureContainer returns we clear it back to `ready`.
    const baseLoopEnv = await buildLoopEnv({
      loopId,
      driver,
      vault: meta.config?.vault,
    })
    const runtimeEnv = meta.config?.runtime_env ?? {}

    let building = false
    await ensureContainer({
      loopId,
      createdBy: driver,
      vaultName: meta.config?.vault,
      mountAllLoops: meta.config?.mount_all_loops,
      repo: meta.repo,
      extraEnv: baseLoopEnv,
      ephemeralPorts: loopEphemeralPorts(meta),
    }, {
      onProgress: (msg) => {
        if (!building) { building = true; setLoopPhase(loopId, "preparing") }
        updateLoopStatus(loopId, msg)
      },
    })
    if (building) setLoopPhase(loopId, "ready")
    markActive(loopId, "pty")
    updateLoopStatus(loopId, "Ready")

    const podmanArgs = buildPodmanExecArgs({
      loopId,
      command: "/bin/bash",
      args: ["-c", innerCmd],
      env: {
        ...baseLoopEnv,
        TERM: "xterm-256color",
        XDG_DATA_HOME: fishData,
        XDG_RUNTIME_DIR: fishRuntime,
        ...runtimeEnv,
      },
      tty: true,
      interactive: true,
      workdir: V_LOOP_WORKDIR(loopId),
    })

    const binary = process.env.LOOPAT_PODMAN_BIN || "podman"
    // Debug-only: arg count is meaningless to end users and printed at error
    // level it looks like a failure. Gate behind LOOPAT_DEBUG.
    if (process.env.LOOPAT_DEBUG || process.env.LOOPAT_DEBUG_SPAWN) {
      console.error(`[term:${tag}] spawn ${binary} argc=${podmanArgs.length}`)
    }
    const proc = spawn(binary, podmanArgs, {
      name: "xterm-256color",
      cols: initCols,
      rows: initRows,
      env: { ...process.env, TERM: "xterm-256color" } as Record<string, string>,
    })
    const t: Term = { proc, subscribers: new Set(), scrollback: [], scrollbackBytes: 0 }
    terms.set(loopId, t)

    proc.onData((chunk) => {
      t.scrollback.push(chunk)
      t.scrollbackBytes += chunk.length
      while (t.scrollbackBytes > SCROLLBACK_MAX_BYTES && t.scrollback.length > 1) {
        const dropped = t.scrollback.shift()!
        t.scrollbackBytes -= dropped.length
      }
      for (const ws of t.subscribers) {
        try { ws.send(JSON.stringify({ type: "data", data: chunk })) } catch {}
      }
    })
    proc.onExit(({ exitCode }) => {
      if (exitCode !== 0) {
        const trailing = t.scrollback.join("").slice(-400)
        console.error(`[term:${tag}] podman exit=${exitCode}; last 400 bytes of pty output:\n${trailing}`)
      }
      for (const ws of t.subscribers) {
        try {
          ws.send(JSON.stringify({ type: "exit", code: exitCode }))
          ws.close()
        } catch {}
      }
      // Only tear down if this proc is still the loop's current term. onExit
      // fires asynchronously, so a detach/kill + respawn for the same loop may
      // have already installed a newer term — don't clobber it or release its
      // freshly-marked "pty" source.
      if (terms.get(loopId) === t) releaseTerm(loopId)
    })

    return t
  })

  pending.set(loopId, p)
  try {
    return await p
  } catch (e: any) {
    console.error(`[term:${tag}] spawn failed: ${e?.message ?? e}`)
    // markActive("pty") may have fired before the failure (it runs mid-spawn);
    // release it so a failed spawn doesn't pin the container.
    releaseTerm(loopId)
    throw e
  } finally {
    pending.delete(loopId)
  }
}

export async function attachTerm(loopId: string, ws: WSContext, initCols = 80, initRows = 24) {
  const t = await getOrSpawn(loopId, initCols, initRows)
  t.subscribers.add(ws)
  // If ensureLoopImage fell back to the base image because the loop's
  // mise.toml failed to build, surface the reason to the user in-band.
  // The loop is still usable — the user just doesn't get their toolchain
  // until they fix mise.toml and restart the loop.
  const warning = getLoopWarning(loopId)
  if (warning) {
    try {
      ws.send(JSON.stringify({
        type: "data",
        data: `\r\n\x1b[33m⚠ ${warning}\x1b[0m\r\n`,
      }))
    } catch {}
  }
  // Send ^L so the inner shell redraws once the new viewer is attached.
  t.proc.write("\x0c")
}

export function detachTerm(loopId: string, ws: WSContext) {
  const t = terms.get(loopId)
  if (!t) return
  t.subscribers.delete(ws)
  if (t.subscribers.size === 0) {
    try { t.proc.kill() } catch {}
    releaseTerm(loopId)
  }
}

// Per-loop touch throttle for keystroke-driven activity. PTY input fires
// writeTerm on every byte (every keystroke, every paste chunk, arrow-key
// escape sequences); calling touchActivity (a Map.set + Date.now) on each is
// a hot-path cost with no semantic gain — once a second is enough to mark
// the loop "recently active" for GC purposes. 1s chosen as the floor because
// GC threshold is in hours, so sub-second granularity is pointless.
const _termTouchLastAt = new Map<string, number>()
const TERM_TOUCH_THROTTLE_MS = 1000

export function writeTerm(loopId: string, data: string) {
  const t = terms.get(loopId)
  if (!t) return
  // Throttled: only refresh lastActivityAt at most once per second. The
  // proc.write below is the actual work; the timestamp is bookkeeping.
  const now = Date.now()
  if (now - (_termTouchLastAt.get(loopId) ?? 0) >= TERM_TOUCH_THROTTLE_MS) {
    _termTouchLastAt.set(loopId, now)
    touchActivity(loopId)
  }
  t.proc.write(data)
}

export function resizeTerm(loopId: string, cols: number, rows: number) {
  const t = terms.get(loopId)
  if (!t) return
  try { t.proc.resize(cols, rows) } catch {}
}

/** Force-kill a loop's terminal PTY process and disconnect all subscribers.
 *  Handles the in-flight spawn case (pending promise). */
export function killTerm(loopId: string) {
  const inflight = pending.get(loopId)
  if (inflight) {
    inflight.then((t) => {
      for (const ws of t.subscribers) {
        try { ws.send(JSON.stringify({ type: "exit", code: -1 })); ws.close() } catch {}
      }
      try { t.proc.kill() } catch {}
      // `pending` was deleted synchronously above, so a reattach during this
      // in-flight spawn can install a NEWER term before this promise resolves.
      // Only release if `t` is still the loop's current term — otherwise we'd
      // clobber the replacement and arm idle-stop while it is active. Mirrors
      // the onExit guard. `t.proc.kill()` stays unconditional: we always kill
      // the proc this promise resolved to.
      if (terms.get(loopId) === t) releaseTerm(loopId)
    }).catch(() => {})
    pending.delete(loopId)
    return
  }
  const t = terms.get(loopId)
  if (!t) return
  for (const ws of t.subscribers) {
    try {
      ws.send(JSON.stringify({ type: "exit", code: -1 }))
      ws.close()
    } catch {}
  }
  t.subscribers.clear()
  try { t.proc.kill() } catch {}
  releaseTerm(loopId)
}
