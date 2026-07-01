import { describe, expect, test, mock, beforeEach } from "bun:test"

// Regression tests for the sandbox-container memory leak: every terminal
// teardown path must release the "pty" activity source, otherwise the loop's
// container never idle-stops and its RSS accumulates until the process exits.

const markActiveCalls: Array<[string, string]> = []
const markInactiveCalls: Array<[string, string]> = []

// A controllable fake PTY whose onExit handler we can fire on demand.
let exitHandler: ((e: { exitCode: number }) => void) | null = null
const fakePty = {
  onData: (_cb: (chunk: string) => void) => {},
  onExit: (cb: (e: { exitCode: number }) => void) => { exitHandler = cb },
  write: (_s: string) => {},
  resize: (_c: number, _r: number) => {},
  kill: () => {},
}

mock.module("bun-pty", () => ({ spawn: () => fakePty }))

mock.module("./podman", () => ({
  ensureContainer: async () => {},
  buildLoopEnv: async () => ({}),
  buildPodmanExecArgs: () => ["exec"],
  markActive: (loopId: string, source: string) => { markActiveCalls.push([loopId, source]) },
  markInactive: (loopId: string, source: string) => { markInactiveCalls.push([loopId, source]) },
  registerActivityLivenessCheck: () => {},
  V_LOOP_WORKDIR: (id: string) => `/loopat/loop/${id}/workdir`,
  getLoopWarning: () => undefined,
}))

mock.module("./loop-status", () => ({
  updateLoopStatus: () => {},
  setLoopPhase: () => {},
}))

mock.module("./loops", () => ({
  effectiveDriver: () => "claude",
  getLoop: async () => ({ id: "loop-1", config: {}, repo: null }),
  loopEphemeralPorts: () => ({}),
}))

mock.module("./tracer", () => ({
  withSpan: async (_name: string, fn: (span: { setAttribute: () => void }) => unknown) =>
    fn({ setAttribute: () => {} }),
}))

mock.module("node:fs/promises", () => ({
  mkdir: async () => {},
  chmod: async () => {},
}))

const { attachTerm, detachTerm, killTerm } = await import("./term")

function fakeWs() {
  return { send: () => {}, close: () => {} } as any
}

describe("term teardown releases the 'pty' activity source", () => {
  beforeEach(() => {
    markActiveCalls.length = 0
    markInactiveCalls.length = 0
    exitHandler = null
  })

  test("PTY self-exit (onExit) releases 'pty' so the container can idle-stop", async () => {
    // spawn marks "pty" active
    await attachTerm("loop-1", fakeWs())
    expect(markActiveCalls).toContainEqual(["loop-1", "pty"])
    expect(exitHandler).not.toBeNull()

    // The PTY process exits on its own — e.g. the container was rebuilt on
    // config/image drift (podman rm --force kills the exec'd shell), or the
    // user typed `exit`. This path used to only `terms.delete()` and leaked
    // the "pty" source forever, pinning the container.
    exitHandler!({ exitCode: 0 })

    expect(markInactiveCalls).toContainEqual(["loop-1", "pty"])
  })

  test("detachTerm (last subscriber leaves) releases 'pty'", async () => {
    const ws = fakeWs()
    await attachTerm("loop-1", ws)
    detachTerm("loop-1", ws)
    expect(markInactiveCalls).toContainEqual(["loop-1", "pty"])
  })

  test("killTerm releases 'pty'", async () => {
    await attachTerm("loop-1", fakeWs())
    killTerm("loop-1")
    expect(markInactiveCalls).toContainEqual(["loop-1", "pty"])
  })
})
