/**
 * A2A caller attribution — parseMessage extracts the originating human caller
 * (e.g. 研小喵 end-user) so getOrCreateLoop can persist a2a_caller_id /
 * a2a_caller_name to loop metadata. Two sources, metadata wins over text:
 *   1. message.metadata.{caller_id,caller_name} (and aliases userId/userName…)
 *   2. a `[structured input]` block in the turn text (`- caller_id: …`)
 */
import { test, expect, describe } from "bun:test"

process.env.LOOPAT_HOME ??= `/tmp/loopat-a2a-caller-${process.pid}`
const { parseMessage } = await import("../src/a2a")

const textMsg = (text: string, metadata?: Record<string, unknown>) => ({
  message: { parts: [{ kind: "text", text }], ...(metadata ? { metadata } : {}) },
})

describe("parseMessage — caller from [structured input] text", () => {
  test("pulls caller_id + caller_name out of the structured-input block", () => {
    const p = parseMessage(textMsg(
      "用户消息：\n查询 xxx\n\n[structured input]\n- caller_id: 299453\n- caller_name: 雪禅\n- model: qwen-plus-prem",
    ))
    expect(p.callerId).toBe("299453")
    expect(p.callerName).toBe("雪禅")
  })

  test("tolerates full-width colon and leading whitespace", () => {
    const p = parseMessage(textMsg("[structured input]\n -  caller_id ： 12345"))
    expect(p.callerId).toBe("12345")
    expect(p.callerName).toBeUndefined()
  })

  test("absent → both undefined (no false positives)", () => {
    const p = parseMessage(textMsg("just a plain question about caller stuff"))
    expect(p.callerId).toBeUndefined()
    expect(p.callerName).toBeUndefined()
  })
})

describe("parseMessage — caller from metadata (wins over text)", () => {
  test("explicit metadata caller_id/caller_name take priority", () => {
    const p = parseMessage(textMsg(
      "[structured input]\n- caller_id: 111\n- caller_name: from-text",
      { caller_id: "299453", caller_name: "雪禅" },
    ))
    expect(p.callerId).toBe("299453")
    expect(p.callerName).toBe("雪禅")
  })

  test("accepts aliases userId / userName", () => {
    const p = parseMessage(textMsg("q", { userId: "888", userName: "someone" }))
    expect(p.callerId).toBe("888")
    expect(p.callerName).toBe("someone")
  })

  test("caps overlong values at 128 chars", () => {
    const long = "x".repeat(500)
    const p = parseMessage(textMsg("q", { caller_id: long }))
    expect(p.callerId?.length).toBe(128)
  })
})
