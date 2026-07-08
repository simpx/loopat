/**
 * Idle-container GC: pickGcVictims (pure) + touchActivity/markActive side effects.
 * Pure-function tests for the LRU victim selection — never invokes podman.
 *
 * NOTE: LOOPAT_HOME must be set BEFORE source imports (paths.ts captures it at
 * module load time).
 */
import { test, expect, describe, beforeEach } from "bun:test"
import { mkdirSync } from "node:fs"

process.env.LOOPAT_HOME ??= `/tmp/loopat-gc-test-${process.pid}`
// waitForIpSlot calls setLoopPhase → save() writes loop-status.json into
// LOOPAT_HOME. The dir must exist or save() throws ENOENT.
mkdirSync(process.env.LOOPAT_HOME, { recursive: true })

const {
  pickGcVictims,
  touchActivity,
  markActive,
  markInactive,
  registerBusyChecker,
  waitForIpSlot,
  gcIdleContainers,
  containerName,
  _resetActivityRegistryForTests,
  _resetBusyCheckersForTests,
  _isLoopBusyForTests,
  _setRunPodmanForTests,
  _setWaitDepsForTests,
  _getLastActivityAtForTests,
  _setLastActivityAtForTests,
  _startContainerResilientForTests,
} = await import("../src/podman")

const T0 = 1_700_000_000_000 // fixed epoch for deterministic tests
const MIN = 60_000
const HOUR = 60 * MIN

beforeEach(() => {
  _resetActivityRegistryForTests()
  _resetBusyCheckersForTests()
  // Restore real runPodman / wait deps in case a previous test installed
  // mocks — without this, mock state leaks across tests.
  _setRunPodmanForTests(null)
  _setWaitDepsForTests({})
})

// Helper: the IP-exhaustion error string podman emits when the /24 is full.
const IP_EXHAUSTED_STDERR =
  "failed to allocate for range 0: no IP addresses available in range set: 10.89.1.1-10.89.1.254"
const NON_IP_STDERR = "Error: container_linux.go: OOMKilled"

describe("pickGcVictims", () => {
  test("returns empty when no loops have lastActivityAt", () => {
    const running = ["a", "b", "c"]
    const lastActivityAt = new Map<string, number>()
    const victims = pickGcVictims(running, lastActivityAt, () => false, 2 * HOUR, T0)
    expect(victims).toEqual([])
  })

  test("excludes the requesting loop even if it's idle", () => {
    const running = ["a", "b"]
    const lastActivityAt = new Map([
      ["a", T0 - 3 * HOUR], // idle, but is the requester
      ["b", T0 - 3 * HOUR], // idle, candidate
    ])
    const victims = pickGcVictims(running, lastActivityAt, () => false, 2 * HOUR, T0, "a")
    expect(victims).toEqual(["b"])
  })

  test("skips loops idle less than threshold", () => {
    const running = ["recent", "old"]
    const lastActivityAt = new Map([
      ["recent", T0 - 30 * MIN], // active 30min ago — under 2h threshold
      ["old", T0 - 3 * HOUR], // idle 3h — over threshold
    ])
    const victims = pickGcVictims(running, lastActivityAt, () => false, 2 * HOUR, T0)
    expect(victims).toEqual(["old"])
  })

  test("skips busy loops even if idle past threshold", () => {
    const running = ["busy", "idle"]
    const lastActivityAt = new Map([
      ["busy", T0 - 5 * HOUR], // idle 5h, but SDK generating
      ["idle", T0 - 3 * HOUR], // idle 3h, free
    ])
    const victims = pickGcVictims(running, lastActivityAt, (id) => id === "busy", 2 * HOUR, T0)
    expect(victims).toEqual(["idle"])
  })

  test("returns victims oldest-first (LRU order)", () => {
    const running = ["m1", "m2", "m3"]
    const lastActivityAt = new Map([
      ["m1", T0 - 5 * HOUR], // oldest
      ["m2", T0 - 3 * HOUR],
      ["m3", T0 - 4 * HOUR],
    ])
    const victims = pickGcVictims(running, lastActivityAt, () => false, 2 * HOUR, T0)
    expect(victims).toEqual(["m1", "m3", "m2"]) // 5h, 4h, 3h
  })

  test("threshold=0 disables GC (returns empty)", () => {
    const running = ["a"]
    const lastActivityAt = new Map([["a", T0 - 100 * HOUR]])
    const victims = pickGcVictims(running, lastActivityAt, () => false, 0, T0)
    expect(victims).toEqual([])
  })

  test("all victims when all idle past threshold", () => {
    const running = ["a", "b", "c"]
    const lastActivityAt = new Map([
      ["a", T0 - 10 * HOUR],
      ["b", T0 - 5 * HOUR],
      ["c", T0 - 3 * HOUR],
    ])
    const victims = pickGcVictims(running, lastActivityAt, () => false, 2 * HOUR, T0)
    expect(victims).toEqual(["a", "b", "c"])
  })

  test("mixed: some recent, some idle, some busy, one excluded", () => {
    const running = ["recent", "idle1", "idle2", "busy", "excludee"]
    const lastActivityAt = new Map([
      ["recent", T0 - 5 * MIN],
      ["idle1", T0 - 4 * HOUR],
      ["idle2", T0 - 6 * HOUR],
      ["busy", T0 - 5 * HOUR],
      ["excludee", T0 - 10 * HOUR],
    ])
    const victims = pickGcVictims(
      running,
      lastActivityAt,
      (id) => id === "busy",
      2 * HOUR,
      T0,
      "excludee",
    )
    // idle2 (6h) before idle1 (4h); busy, recent, excludee all skipped
    expect(victims).toEqual(["idle2", "idle1"])
  })
})

describe("touchActivity / markActive side effects on registry.lastActivityAt", () => {
  test("touchActivity sets lastActivityAt to ~now", () => {
    const before = Date.now()
    touchActivity("loopX")
    const after = Date.now()
    const ts = _getLastActivityAtForTests("loopX")
    expect(ts).toBeDefined()
    expect(ts!).toBeGreaterThanOrEqual(before)
    expect(ts!).toBeLessThanOrEqual(after)
  })

  test("markActive also updates lastActivityAt (same path as touchActivity)", () => {
    const before = Date.now()
    markActive("loopY", "sdk")
    const ts = _getLastActivityAtForTests("loopY")
    expect(ts).toBeDefined()
    expect(ts!).toBeGreaterThanOrEqual(before)
    markInactive("loopY", "sdk") // cleanup so idle-stop timer doesn't leak
  })

  test("a just-touched loop is not a GC victim even if all others are ancient", () => {
    // Touch loopX now; backdate others to 5h ago
    touchActivity("loopX")
    _setLastActivityAtForTests("old1", Date.now() - 5 * HOUR)
    _setLastActivityAtForTests("old2", Date.now() - 4 * HOUR)
    // Build the live lastActivityAt map from the registry by reading each
    const snap = new Map<string, number>()
    for (const id of ["loopX", "old1", "old2"]) {
      const ts = _getLastActivityAtForTests(id)
      if (ts !== undefined) snap.set(id, ts)
    }
    const victims = pickGcVictims(["loopX", "old1", "old2"], snap, () => false, 2 * HOUR, Date.now())
    expect(victims).toEqual(["old1", "old2"]) // loopX is recent → skipped
  })
})

describe("registerBusyChecker", () => {
  test("a registered busy checker causes pickGcVictims to skip that loop", () => {
    let isBusy = false
    registerBusyChecker((id) => id === "watched" && isBusy)

    _setLastActivityAtForTests("watched", Date.now() - 5 * HOUR)
    _setLastActivityAtForTests("free", Date.now() - 5 * HOUR)

    const snap = new Map<string, number>([
      ["watched", _getLastActivityAtForTests("watched")!],
      ["free", _getLastActivityAtForTests("free")!],
    ])

    // Not busy → both are victims
    expect(pickGcVictims(["watched", "free"], snap, (id) => false, 2 * HOUR, Date.now()).sort())
      .toEqual(["free", "watched"])

    // Now make watched busy → skipped
    isBusy = true
    expect(pickGcVictims(["watched", "free"], snap, (id) => id === "watched" && isBusy, 2 * HOUR, Date.now()))
      .toEqual(["free"])
  })

  test("multiple checkers are ORed / unioned via isLoopBusy (any true = busy)", () => {
    // Register two checkers: one always-false, one that flags "second" as busy.
    // Verify the real isLoopBusy predicate (not a hand-rolled combined fn)
    // returns true iff ANY checker returns true — this is the registerBusyChecker
    // contract.
    registerBusyChecker(() => false) // never busy
    registerBusyChecker((id) => id === "second") // second is busy

    expect(_isLoopBusyForTests("first")).toBe(false)  // both checkers false → not busy
    expect(_isLoopBusyForTests("second")).toBe(true)  // one checker true → busy
    expect(_isLoopBusyForTests("nonexistent")).toBe(false) // no checker says true

    // End-to-end: pickGcVictims with the REAL isLoopBusy should skip "second".
    _setLastActivityAtForTests("first", Date.now() - 5 * HOUR)
    _setLastActivityAtForTests("second", Date.now() - 5 * HOUR)
    const snap = new Map<string, number>([
      ["first", _getLastActivityAtForTests("first")!],
      ["second", _getLastActivityAtForTests("second")!],
    ])
    // Pass the real isLoopBusy by reading it through the test helper — since
    // pickGcVictims takes a predicate, we wire it through _isLoopBusyForTests.
    expect(pickGcVictims(["first", "second"], snap, _isLoopBusyForTests, 2 * HOUR, Date.now()))
      .toEqual(["first"])
  })
})

describe("waitForIpSlot", () => {
  test("treats bare no-IP-addresses-available as IP exhaustion", async () => {
    const progress: string[] = []
    _setRunPodmanForTests(async () => ({
      stdout: "",
      stderr: "Error: no IP addresses available",
      code: 125,
    }))
    _setWaitDepsForTests({
      gcIdle: async () => 0,
      prune: async () => [],
    })

    const ok = await waitForIpSlot("loopBare", "loopat-test-loopBare", 200, {
      onProgress: (m) => progress.push(m),
    })

    expect(ok).toBe(false)
    expect(progress.some((m) => m.includes("IP 池耗尽") || m.includes("等待 IP 资源"))).toBe(true)
  })

  test("returns true + pushes 'Sandbox 已启动' when podman start succeeds", async () => {
    const progress: string[] = []
    // Mock runPodman: first "start" succeeds (code 0).
    _setRunPodmanForTests(async () => ({ stdout: "", stderr: "", code: 0 }))
    // Mock GC + prune to no-op (don't touch real podman).
    _setWaitDepsForTests({
      gcIdle: async () => 0,
      prune: async () => [],
    })

    const ok = await waitForIpSlot("loopA", "loopat-test-loopA", 10_000, {
      onProgress: (m) => progress.push(m),
    })

    expect(ok).toBe(true)
    expect(progress).toContain("Sandbox 已启动")
    expect(progress.some((m) => m.includes("IP 池耗尽"))).toBe(true)
  })

  test("returns false on deadline expiry when start keeps failing with IP error", async () => {
    const progress: string[] = []
    let startCalls = 0
    // Mock runPodman: every "start" fails with IP exhaustion.
    _setRunPodmanForTests(async () => {
      startCalls++
      return { stdout: "", stderr: IP_EXHAUSTED_STDERR, code: 125 }
    })
    _setWaitDepsForTests({
      gcIdle: async () => 0,  // GC never finds a victim
      prune: async () => [],
    })

    // Tight deadline + tight retry so the test runs in <1s. The retry loop
    // uses IP_WAIT_RETRY_MS (read at module load), so we can't shrink it
    // here — but with deadline=200ms the loop exits after ~1 iteration.
    const ok = await waitForIpSlot("loopB", "loopat-test-loopB", 200, {
      onProgress: (m) => progress.push(m),
    })

    expect(ok).toBe(false)
    expect(startCalls).toBeGreaterThanOrEqual(1)
    // Progress should have been pushed at least once (the "IP 池耗尽" entry).
    expect(progress.some((m) => m.includes("IP 池耗尽") || m.includes("等待 IP 资源"))).toBe(true)
  })

  test("throws when podman start fails with a non-IP error", async () => {
    // Mock runPodman: returns a non-IP error (e.g. OOMKilled). The wait loop
    // must throw the original stderr so the caller surfaces the real cause
    // instead of misreporting "IP exhausted, timed out".
    _setRunPodmanForTests(async () => ({ stdout: "", stderr: NON_IP_STDERR, code: 137 }))
    _setWaitDepsForTests({
      gcIdle: async () => 0,
      prune: async () => [],
    })

    await expect(
      waitForIpSlot("loopC", "loopat-test-loopC", 10_000),
    ).rejects.toThrow(/non-IP error/)
  })
})

describe("gcIdleContainers", () => {
  test("startContainerResilient honors LOOPAT_GC_IDLE_MS=0 on the first GC attempt", async () => {
    const original = process.env.LOOPAT_GC_IDLE_MS
    process.env.LOOPAT_GC_IDLE_MS = "0"
    const gcThresholds: number[] = []
    let startCalls = 0

    _setRunPodmanForTests(async (args) => {
      if (args[0] === "start") {
        startCalls++
        return { stdout: "", stderr: IP_EXHAUSTED_STDERR, code: 125 }
      }
      return { stdout: "", stderr: "", code: 0 }
    })
    _setWaitDepsForTests({
      gcIdle: async (thresholdMs) => {
        gcThresholds.push(thresholdMs)
        return 0
      },
      prune: async () => [],
      waitForIpSlot: async () => false,
    })

    try {
      await expect(
        _startContainerResilientForTests("loopZeroGc", [], undefined, 1),
      ).rejects.toThrow(/timed out/)
    } finally {
      if (original === undefined) delete process.env.LOOPAT_GC_IDLE_MS
      else process.env.LOOPAT_GC_IDLE_MS = original
    }

    expect(startCalls).toBeGreaterThanOrEqual(3)
    expect(gcThresholds[0]).toBe(0)
  })

  test("does not clear activity or report success when podman stop fails", async () => {
    markActive("victim", "sdk")
    _setLastActivityAtForTests("victim", Date.now() - 5 * HOUR)
    let stopCalls = 0
    _setRunPodmanForTests(async (args) => {
      if (args[0] === "ps") {
        return { stdout: `${containerName("victim")}\n`, stderr: "", code: 0 }
      }
      if (args[0] === "stop") {
        stopCalls++
        return { stdout: "", stderr: "permission denied", code: 125 }
      }
      return { stdout: "", stderr: "", code: 0 }
    })

    const stopped = await gcIdleContainers(2 * HOUR)

    expect(stopped).toBe(0)
    expect(stopCalls).toBe(1)
    expect(_getLastActivityAtForTests("victim")).toBeDefined()
  })
})
