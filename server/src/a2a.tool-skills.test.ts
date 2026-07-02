import { describe, expect, test } from "bun:test"
import { a2aRouterRolloutBucket, agentCard, parseMessage, prepareA2ATurn } from "./a2a"
import type { A2AUserConfig } from "./config"

const BASE = "https://example.test"

describe("agentCard — tool-style skill overrides", () => {
  test("renders inputModes / outputModes / inputJsonSchema overrides", () => {
    const cfg: A2AUserConfig = {
      card: {
        name: "Tooly",
        description: "tool agent",
        skills: [{
          id: "diamond_diag",
          name: "Diamond Diagnose",
          description: "diag",
          inputModes: ["application/json"],
          inputJsonSchema: {
            type: "object",
            properties: {
              userInput: { type: "string", description: "自然语言输入" },
              dataid: { type: "string" },
            },
            required: ["userInput"],
          },
        }],
      },
    }
    const card = agentCard("u", BASE, cfg)
    const sk = card.skills[0] as any
    expect(sk.inputModes).toEqual(["application/json"])
    // outputModes not overridden → falls back to streaming default
    expect(sk.outputModes).toEqual(["text/plain", "text/event-stream"])
    expect(sk.inputJsonSchema?.required).toEqual(["userInput"])
    // card still advertises streaming because a skill streams
    expect(card.capabilities.streaming).toBe(true)
  })

  test("outputModes override (application/json) drops streaming for that skill", () => {
    const cfg: A2AUserConfig = {
      card: {
        name: "Tooly",
        description: "d",
        skills: [{
          id: "t",
          name: "T",
          description: "d",
          inputModes: ["application/json"],
          outputModes: ["application/json"],
        }],
      },
    }
    const card = agentCard("u", BASE, cfg)
    const sk = card.skills[0] as any
    expect(sk.outputModes).toEqual(["application/json"])
    // no skill streams → card-level streaming false
    expect(card.capabilities.streaming).toBe(false)
  })

  test("plain skill (no overrides) keeps current defaults", () => {
    const cfg: A2AUserConfig = {
      card: { name: "X", description: "d", skills: [{ id: "a", name: "A", description: "d" }] },
    }
    const sk = agentCard("u", BASE, cfg).skills[0] as any
    expect(sk.inputModes).toEqual(["text/plain", "application/json"])
    expect(sk.outputModes).toEqual(["text/plain", "text/event-stream"])
    expect(sk.inputJsonSchema).toBeUndefined()
  })
})

describe("parseMessage — structured tool input folding", () => {
  const wrap = (data: any) => ({ message: { role: "user", parts: [{ kind: "data", data }] } })

  test("folds userInput + scalar params into turn text", () => {
    const p = parseMessage(wrap({ userInput: "查下监听异常", dataid: "cfg-1", ip: "10.0.0.1", env: "pre" }))
    expect(p.text).toContain("查下监听异常")
    expect(p.text).toContain("[structured input]")
    expect(p.text).toContain("- dataid: cfg-1")
    expect(p.text).toContain("- ip: 10.0.0.1")
    expect(p.text).toContain("- env: pre")
    // userInput itself isn't duplicated as a param line
    expect(p.text).not.toContain("- userInput:")
  })

  test("userInput-only message has no structured-input block", () => {
    const p = parseMessage(wrap({ userInput: "hello" }))
    expect(p.text).toBe("hello")
    expect(p.text).not.toContain("[structured input]")
  })

  test("legacy data part (message/text) still works", () => {
    expect(parseMessage(wrap({ message: "legacy msg" })).text).toBe("legacy msg")
    expect(parseMessage(wrap({ text: "legacy text" })).text).toBe("legacy text")
  })

  test("plain text part unaffected", () => {
    const p = parseMessage({ message: { role: "user", parts: [{ kind: "text", text: "hi" }] } })
    expect(p.text).toBe("hi")
  })
})

describe("prepareA2ATurn — settings gate", () => {
  const text = "查询 qwen3.7-plus 最近 1 小时的限流情况"

  test("is disabled by default", () => {
    const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    expect(prepareA2ATurn(parsed, {}).text).toBe(text)
    expect(prepareA2ATurn(parsed, {}).route).toBeUndefined()
  })

  test("routes Meow SRE turns when the user setting is enabled", () => {
    const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    const prepared = prepareA2ATurn(parsed, { a2aRouterEnabled: true })
    expect(prepared.route?.intent).toBe("throttling_analysis")
    expect(prepared.route?.profile).toBe("sre-diagnostics")
    expect(prepared.text).toContain("[Loopat A2A execution policy]")
  })

  test("supports rollout percentage gates", () => {
    const parsed = parseMessage({ message: { messageId: "msg_rollout", metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    expect(prepareA2ATurn(parsed, { a2aRouterEnabled: true, a2aRouterRolloutPercent: 0 }).text).toBe(text)
    expect(prepareA2ATurn(parsed, { a2aRouterEnabled: true, a2aRouterRolloutPercent: 100 }).route?.profile).toBe("sre-diagnostics")
  })

  test("uses stable rollout buckets", () => {
    expect(a2aRouterRolloutBucket("same-task")).toBe(a2aRouterRolloutBucket("same-task"))
    expect(a2aRouterRolloutBucket("same-task")).toBeGreaterThanOrEqual(0)
    expect(a2aRouterRolloutBucket("same-task")).toBeLessThan(100)
  })

  test("keeps legacy SRE router settings compatible", () => {
    const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    expect(prepareA2ATurn(parsed, { sreRouterEnabled: true }).route?.profile).toBe("sre-diagnostics")
  })

  test("does not affect other A2A callers", () => {
    const parsed = parseMessage({ message: { metadata: { source: "another-agent" }, parts: [{ kind: "text", text }] } })
    expect(prepareA2ATurn(parsed, { a2aRouterEnabled: true }).text).toBe(text)
  })

  test("supports an emergency environment kill switch", () => {
    const previous = process.env.LOOPAT_A2A_ROUTER
    process.env.LOOPAT_A2A_ROUTER = "0"
    try {
      const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
      expect(prepareA2ATurn(parsed, { a2aRouterEnabled: true }).text).toBe(text)
    } finally {
      if (previous === undefined) delete process.env.LOOPAT_A2A_ROUTER
      else process.env.LOOPAT_A2A_ROUTER = previous
    }
  })

  test("keeps the legacy emergency kill switch compatible", () => {
    const previous = process.env.LOOPAT_A2A_SRE_ROUTER
    process.env.LOOPAT_A2A_SRE_ROUTER = "0"
    try {
      const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
      expect(prepareA2ATurn(parsed, { a2aRouterEnabled: true }).text).toBe(text)
    } finally {
      if (previous === undefined) delete process.env.LOOPAT_A2A_SRE_ROUTER
      else process.env.LOOPAT_A2A_SRE_ROUTER = previous
    }
  })

  test("supports an emergency rollout percentage override", () => {
    const previous = process.env.LOOPAT_A2A_ROUTER_ROLLOUT_PERCENT
    process.env.LOOPAT_A2A_ROUTER_ROLLOUT_PERCENT = "0"
    try {
      const parsed = parseMessage({ message: { messageId: "msg_env_rollout", metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
      expect(prepareA2ATurn(parsed, { a2aRouterEnabled: true, a2aRouterRolloutPercent: 100 }).text).toBe(text)
    } finally {
      if (previous === undefined) delete process.env.LOOPAT_A2A_ROUTER_ROLLOUT_PERCENT
      else process.env.LOOPAT_A2A_ROUTER_ROLLOUT_PERCENT = previous
    }
  })
})
