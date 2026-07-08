/**
 * Stale-session sweeper — last line of defense against pinned sessions.
 * A session that never releases (dead WS, missed teardown) keeps its
 * container running and its CNI IP allocated forever; the sweeper
 * force-destroys sessions with no observable activity past the threshold.
 *
 * NOTE: LOOPAT_HOME must be set BEFORE source imports (paths.ts captures it
 * at module load time).
 */
import { test, expect, afterEach } from "bun:test"
import { mkdirSync } from "node:fs"

process.env.LOOPAT_HOME ??= `/tmp/loopat-session-sweep-test-${process.pid}`
mkdirSync(process.env.LOOPAT_HOME, { recursive: true })

const { getSession, peekSession, sweepStaleSessionsOnce, handleEnsureContainerProgress } = await import("../src/session")
const {
  _resetActivityRegistryForTests,
  _getLastActivityAtForTests,
  markActive,
} = await import("../src/podman")
const { getLoopPhase, setLoopPhase, getLoopStatus } = await import("../src/loop-status")

// destroy() → markInactive arms a container idle-stop timer in the podman
// registry — clear it so the test process can exit.
afterEach(() => _resetActivityRegistryForTests())

test("force-destroys sessions idle past the threshold, spares recent ones", async () => {
  const stale = getSession("stale-loop")
  const fresh = getSession("fresh-loop")
  ;(stale as any).lastActivityAt = Date.now() - 25 * 3_600_000 // 25h ago

  const destroyed = sweepStaleSessionsOnce(24 * 3_600_000)

  expect(destroyed).toEqual(["stale-loop"])
  expect(peekSession("stale-loop")).toBeUndefined() // removed from the map
  expect(peekSession("fresh-loop")).toBe(fresh)     // untouched

  await fresh.destroy() // cleanup
})

test("a sweep with nothing stale destroys nothing", async () => {
  const s = getSession("active-loop")

  expect(sweepStaleSessionsOnce(24 * 3_600_000)).toEqual([])
  expect(peekSession("active-loop")).toBe(s)

  await s.destroy() // cleanup
})

test("destroy keeps lastActivityAt so running idle containers remain GC-eligible", async () => {
  const loopId = "destroy-keeps-activity"
  const s = getSession(loopId)
  markActive(loopId, "sdk")
  const before = _getLastActivityAtForTests(loopId)

  await s.destroy()

  expect(before).toBeDefined()
  expect(_getLastActivityAtForTests(loopId)).toBe(before)
})

test("IP-wait progress preserves waiting phase instead of reverting to preparing", () => {
  const loopId = "waiting-progress-phase"
  const building = { value: false }
  setLoopPhase(loopId, "waiting")

  handleEnsureContainerProgress(loopId, building, "等待 IP 资源(剩余 60s,每 5s 重试)…")

  expect(getLoopPhase(loopId)).toBe("waiting")
  expect(building.value).toBe(false)
  expect(getLoopStatus()[loopId]?.status).toContain("等待 IP 资源")
})
