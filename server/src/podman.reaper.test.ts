import { describe, expect, test, afterEach } from "bun:test"
import {
  markActive,
  registerActivityLivenessCheck,
  reconcileRunningContainers,
  _getActiveSourcesForTests,
  _hasIdleTimerForTests,
  _resetActivityRegistryForTests,
} from "./podman"

// Backstop for the sandbox-container memory leak: the reaper reconciles running
// podman containers against the in-process activity registry so no leaked
// activity source can pin a container's RSS indefinitely.

afterEach(() => _resetActivityRegistryForTests())

describe("reconcileRunningContainers", () => {
  test("releases a stale source whose owner is gone, arming idle-stop", () => {
    // Registry claims "pty" active for loop-A, but its terminal is gone —
    // exactly the leak class from the incident (onExit forgot markInactive).
    markActive("loop-A", "pty")
    registerActivityLivenessCheck("pty", (id) => id !== "loop-A")
    expect(_getActiveSourcesForTests("loop-A")).toEqual(["pty"])

    reconcileRunningContainers(["loop-A"])

    expect(_getActiveSourcesForTests("loop-A")).toEqual([]) // stale source released
    expect(_hasIdleTimerForTests("loop-A")).toBe(true)      // idle-stop armed
  })

  test("leaves a genuinely-active container alone", () => {
    markActive("loop-B", "sdk")
    registerActivityLivenessCheck("sdk", () => true) // session still live

    reconcileRunningContainers(["loop-B"])

    expect(_getActiveSourcesForTests("loop-B")).toEqual(["sdk"])
    expect(_hasIdleTimerForTests("loop-B")).toBe(false) // not reaped
  })

  test("keeps a container with one live and one stale source (only releases stale)", () => {
    markActive("loop-E", "sdk")
    markActive("loop-E", "pty")
    registerActivityLivenessCheck("sdk", () => true)       // session live
    registerActivityLivenessCheck("pty", () => false)      // terminal gone

    reconcileRunningContainers(["loop-E"])

    expect(_getActiveSourcesForTests("loop-E")).toEqual(["sdk"]) // pty released, sdk kept
    expect(_hasIdleTimerForTests("loop-E")).toBe(false)          // still active → not armed
  })

  test("arms idle-stop for an orphan container with no registry entry", () => {
    // Running in podman, but the registry has no record (unclean shutdown).
    reconcileRunningContainers(["loop-C"])
    expect(_hasIdleTimerForTests("loop-C")).toBe(true)
  })

  test("does not double-arm a container already counting down", () => {
    expect(reconcileRunningContainers(["loop-D"])).toBe(1)
    expect(_hasIdleTimerForTests("loop-D")).toBe(true)
    expect(reconcileRunningContainers(["loop-D"])).toBe(0) // already armed → no-op
  })
})
