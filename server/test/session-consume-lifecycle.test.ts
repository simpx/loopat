import { afterEach, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"

process.env.LOOPAT_HOME ??= `/tmp/loopat-session-consume-test-${process.pid}`
process.env.LOOPAT_SESSION_IDLE_MS ??= "60000"
mkdirSync(process.env.LOOPAT_HOME, { recursive: true })

const { getSession } = await import("../src/session")
const { _resetActivityRegistryForTests } = await import("../src/podman")

const sessionsToDestroy: any[] = []

afterEach(async () => {
  for (const s of sessionsToDestroy.splice(0)) {
    await s.destroy().catch(() => {})
  }
  _resetActivityRegistryForTests()
})

test("consume cleans up when the SDK iterator ends after a result", async () => {
  const loopId = `consume-result-${process.pid}`
  mkdirSync(join(process.env.LOOPAT_HOME!, "loops", loopId), { recursive: true })
  const session: any = getSession(loopId)
  sessionsToDestroy.push(session)

  const q = {
    async interrupt() {},
    async *[Symbol.asyncIterator]() {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1,
        uuid: "result-1",
      }
    },
  }
  session.q = q

  await session.consume(q)

  expect(session.consuming).toBe(false)
  expect(session.generating).toBe(false)
  expect(session.queueProcessing).toBe(false)
  expect(session.q).toBe(null)
  expect(session.idleTimer).not.toBe(null)
  expect(session.history.filter((msg: any) => msg.type === "result")).toHaveLength(1)
})

test("consume starts the next queued message after old turn cleanup", async () => {
  const loopId = `consume-queue-${process.pid}`
  mkdirSync(join(process.env.LOOPAT_HOME!, "loops", loopId), { recursive: true })
  const session: any = getSession(loopId)
  sessionsToDestroy.push(session)

  const q = {
    async interrupt() {},
    async *[Symbol.asyncIterator]() {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1,
        uuid: "result-1",
      }
    },
  }
  session.q = q
  session.messageQueue.push({
    text: "queued follow-up",
    authenticatedUserId: "loopat-user",
    authenticatedCallerId: "123456",
    a2aRequest: true,
  })

  let queuedInput: any
  let queuedArgs: any[] = []
  let releaseQueued!: () => void
  const queuedStarted = new Promise<void>((resolve) => {
    session._pushUserMessage = async (...args: any[]) => {
      queuedInput = session.input
      queuedArgs = args
      resolve()
      await new Promise<void>((release) => {
        releaseQueued = release
      })
    }
  })

  await session.consume(q)
  await queuedStarted

  expect(session.queueProcessing).toBe(true)
  expect(session.input).toBe(queuedInput)
  expect(session.messageQueue).toHaveLength(0)
  expect(queuedArgs[5]).toBe("loopat-user")
  expect(queuedArgs[6]).toBe("123456")
  expect(queuedArgs[7]).toBe(true)
  expect(session.history.filter((msg: any) => msg.type === "result")).toHaveLength(1)
  // Regression: during the handoff boot window (consuming=false,
  // queueProcessing=true) no idle timer may exist — one firing here would
  // destroy the session under the starting queued turn.
  expect(session.idleTimer).toBe(null)

  releaseQueued()
})

test("idle cleanup never arms during the queued handoff boot window", () => {
  const loopId = `idle-guard-${process.pid}`
  mkdirSync(join(process.env.LOOPAT_HOME!, "loops", loopId), { recursive: true })
  const session: any = getSession(loopId)
  sessionsToDestroy.push(session)

  // Handoff window state: finally cleared consuming, processNextInQueue set
  // queueProcessing, and the successor turn hasn't reached consume() yet.
  session.consuming = false
  session.queueProcessing = true
  session.scheduleIdleCleanup()
  expect(session.idleTimer).toBe(null)

  // Once the handoff completes (or fails and resets the flag), idle cleanup
  // arms normally again.
  session.queueProcessing = false
  session.scheduleIdleCleanup()
  expect(session.idleTimer).not.toBe(null)
})
