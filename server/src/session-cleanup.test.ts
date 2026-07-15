import { describe, expect, test } from "bun:test"
import { isExpectedSdkCleanupError, isLoopSessionBusyState } from "./session"

describe("SDK cleanup error classification", () => {
  test("suppresses expected teardown exits after end_turn", () => {
    expect(isExpectedSdkCleanupError(false, true, "Claude Code process exited with code 137")).toBe(true)
    expect(isExpectedSdkCleanupError(false, true, "Claude Code process exited with code 143")).toBe(true)
    expect(isExpectedSdkCleanupError(false, true, "Claude Code process terminated by signal SIGTERM")).toBe(true)
  })

  test("preserves unexpected process failures after end_turn", () => {
    expect(isExpectedSdkCleanupError(false, true, "Claude Code process exited with code 1")).toBe(false)
    expect(isExpectedSdkCleanupError(false, true, "podman exited with code 125")).toBe(false)
    expect(isExpectedSdkCleanupError(false, true, "Claude Code process terminated by signal SIGSEGV")).toBe(false)
  })

  test("suppresses all errors only after the SDK result is received", () => {
    expect(isExpectedSdkCleanupError(true, false, "unexpected SDK teardown wording")).toBe(true)
    expect(isExpectedSdkCleanupError(false, false, "Claude Code process exited with code 137")).toBe(false)
  })
})

describe("loop session busy state", () => {
  test("treats the consume-before-init window as busy", () => {
    expect(isLoopSessionBusyState({ consuming: true, generating: false, queueDepth: 0, queueProcessing: false })).toBe(true)
    expect(isLoopSessionBusyState({ consuming: false, generating: false, queueDepth: 0, queueProcessing: false })).toBe(false)
  })
})
