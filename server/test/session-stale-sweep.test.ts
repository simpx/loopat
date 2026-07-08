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

process.env.LOOPAT_HOME ??= `/tmp/loopat-session-sweep-test-${process.pid}`

const { getSession, peekSession, sweepStaleSessionsOnce } = await import("../src/session")
const { _resetActivityRegistryForTests } = await import("../src/podman")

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
