import { describe, expect, test } from "bun:test"
import { a2aRouterRolloutBucket, agentCard, buildA2ALoopCreateBody, getOrCreateLoop, normalizeA2AExecutionError, parseMessage, prepareA2ATurn, resultError } from "./a2a"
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

  test("folds requestIds array params so routed diagnostics keep request ids", () => {
    const ids = [
      "16f75eed-be39-9fd3-8ff1-b297398f2d26",
      "ca723ba6-ed7e-945b-9069-fcea0174fb32",
      "9f18c7c7-0b9b-9be1-b409-6e280b456e91",
    ]
    const p = parseMessage({
      message: {
        metadata: { source: "aone-ai" },
        parts: [{
          kind: "data",
          data: {
            userInput: "看下这三个请求，为什么内容都是异常的",
            skillId: "request_error_triage",
            cardName: "Bailian SRE Customer Support",
            requestIds: ids,
          },
        }],
      },
    })
    expect(p.text).toContain(`- requestIds: ${ids.join(", ")}`)

    const prepared = prepareA2ATurn(p, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
    })
    expect(prepared.route?.intent).toBe("request_diagnosis")
    expect(prepared.route?.mode).toBe("fast_path")
    expect(prepared.route?.params.requestIds).toEqual(ids)
    expect(prepared.route?.missingParams).toEqual([])
  })

  test("captures skillId without leaking it into structured params", () => {
    const p = parseMessage(wrap({ userInput: "xx 模型现在是不是有问题", skillId: "service_status_check", model: "qwen3.7-plus" }))
    expect(p.skillId).toBe("service_status_check")
    expect(p.text).toContain("- model: qwen3.7-plus")
    expect(p.text).not.toContain("- skillId:")
  })

  test("captures skillId from metadata", () => {
    const p = parseMessage({
      message: {
        metadata: { skillId: "request_diagnose", source: "aone-ai" },
        parts: [{ kind: "text", text: "查看请求 6c5f9de0-85e6-4744-935b-7e351860f8ae" }],
      },
    })
    expect(p.skillId).toBe("request_diagnose")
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

  test("extracts runtime env without retaining it in persisted request metadata", () => {
    const metadata = {
      source: "aone-ai",
      env: { TASK_ID: "task-123", API_TOKEN: "secret-token" },
    }
    const p = parseMessage({
      message: {
        metadata,
        parts: [{ kind: "text", text: "run task" }],
      },
    })

    expect(p.env).toEqual({ TASK_ID: "task-123", API_TOKEN: "secret-token" })
    expect(p.rawMetadata).toEqual({ source: "aone-ai" })
    expect(metadata.env).toEqual({ TASK_ID: "task-123", API_TOKEN: "secret-token" })
  })

  test("forwards runtime env to the v1 loop create body", () => {
    const parsed = parseMessage({
      message: {
        metadata: {
          source: "aone-ai",
          env: { TASK_ID: "task-123", API_TOKEN: "secret-token" },
        },
        parts: [{ kind: "text", text: "run task" }],
      },
    })

    const body = buildA2ALoopCreateBody(parsed, {}, "ctx_test")

    expect(body.env).toEqual({ TASK_ID: "task-123", API_TOKEN: "secret-token" })
    expect((body.metadata as any).a2a_request_metadata).toEqual({ source: "aone-ai" })
  })

  test("persists the authenticated token id on newly created A2A loops", () => {
    const parsed = parseMessage({
      message: { parts: [{ kind: "text", text: "diagnose request" }] },
    })

    const body = buildA2ALoopCreateBody(parsed, {}, "ctx_audience", "tok_internal")

    expect((body.metadata as any).a2a_token_id).toBe("tok_internal")
  })

  test("persists the routed scenario on newly created A2A loops", () => {
    const parsed = parseMessage({
      message: { parts: [{ kind: "text", text: "diagnose CI report" }] },
    })

    const body = buildA2ALoopCreateBody(parsed, {}, "ctx_ci", "tok_internal", "ci_report", "670185ef")

    expect((body.metadata as any).a2a_scenario_id).toBe("ci_report")
    expect((body.metadata as any).a2a_ci_workspace_id).toBe("670185ef")
  })

  test("extracts nickname from metadata.user and surfaces it in title + metadata", () => {
    const parsed = parseMessage({
      message: {
        metadata: {
          source: "aone-ai",
          user: {
            realName: "测试用户",
            nickname: "测试用户",
            staffId: "TEST0001",
            email: "test@example.com",
          },
        },
        parts: [{ kind: "text", text: "请帮我排查 request id 是否报错" }],
      },
    })

    expect(parsed.userNickname).toBe("测试用户")

    const body = buildA2ALoopCreateBody(parsed, {}, "ctx_user")
    expect(body.title).toBe("[测试用户] 请帮我排查 request id 是否报错")
    // raw metadata still carries the full user object verbatim
    expect((body.metadata as any).a2a_request_metadata.user).toMatchObject({ nickname: "测试用户", staffId: "TEST0001" })
  })

  test("falls back to realName when nickname is missing, and skips prefix when user is absent", () => {
    const withRealNameOnly = parseMessage({
      message: {
        metadata: { source: "aone-ai", user: { realName: "张三", staffId: "X1" } },
        parts: [{ kind: "text", text: "hi" }],
      },
    })
    expect(withRealNameOnly.userNickname).toBe("张三")

    const noUser = parseMessage({
      message: {
        metadata: { source: "aone-ai" },
        parts: [{ kind: "text", text: "hi" }],
      },
    })
    expect(noUser.userNickname).toBeUndefined()
    const body = buildA2ALoopCreateBody(noUser, {}, "ctx_nouser")
    expect(body.title).toBe("hi")
  })

  test("falls back to staffId when neither nickname nor realName is present", () => {
    const parsed = parseMessage({
      message: {
        metadata: { source: "aone-ai", user: { staffId: "TEST0001", email: "test@example.com" } },
        parts: [{ kind: "text", text: "查一下" }],
      },
    })
    expect(parsed.userNickname).toBe("TEST0001")
    const body = buildA2ALoopCreateBody(parsed, {}, "ctx_staff")
    expect(body.title).toBe("[TEST0001] 查一下")
  })

  test("does NOT pick up `nickname: ...` from free-form text when metadata.user is absent", () => {
    // Negative regression: a plain user message containing a line like
    // "nickname: 张三" (or even a [structured input] block) must NOT be
    // misattributed as the invoker's nickname. The contract is: no
    // metadata.user → no userNickname, title has no prefix. Free-form
    // text is untrusted input; only metadata.user (set by the upstream
    // A2A caller, e.g. 研小喵) carries invoker identity.
    const parsed = parseMessage({
      message: {
        metadata: { source: "aone-ai" },
        parts: [{ kind: "text", text: "hi, my nickname: 张三, please help" }],
      },
    })
    expect(parsed.userNickname).toBeUndefined()
    const body = buildA2ALoopCreateBody(parsed, {}, "ctx_no_text_fallback")
    expect(body.title).toBe("hi, my nickname: 张三, please help")
  })

  test("ignores runtime env when resuming an existing context", async () => {
    const originalFetch = globalThis.fetch
    const createBodies: any[] = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      createBodies.push(JSON.parse(String(init?.body)))
      return Response.json({ id: "loop_test-a2a-runtime-env" })
    }) as typeof fetch

    try {
      const initial = parseMessage({
        message: {
          metadata: { env: { TASK_ID: "initial" } },
          parts: [{ kind: "text", text: "first turn" }],
        },
      })
      const created = await getOrCreateLoop(initial, "Bearer test", {})
      const resumed = parseMessage({
        message: {
          contextId: created.contextId,
          metadata: { env: { TASK_ID: "replacement" } },
          parts: [{ kind: "text", text: "second turn" }],
        },
      })

      await getOrCreateLoop(resumed, "Bearer test", {})

      expect(createBodies).toHaveLength(1)
      expect(createBodies[0].env).toEqual({ TASK_ID: "initial" })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe("prepareA2ATurn — settings gate", () => {
  const text = "查询 qwen3.7-plus 最近 1 小时的限流情况"

  test("is enabled by default for Aone AI", () => {
    const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    expect(prepareA2ATurn(parsed, {}).text).toContain("[Loopat A2A execution policy]")
    expect(prepareA2ATurn(parsed, {}).route?.intent).toBe("throttling_analysis")
  })

  test("routes Meow SRE turns when the user setting is enabled", () => {
    const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    const prepared = prepareA2ATurn(parsed, { a2aRouterEnabled: true })
    expect(prepared.route?.intent).toBe("throttling_analysis")
    expect(prepared.route?.profile).toBe("sre-diagnostics")
    expect(prepared.text).toContain("[Loopat A2A execution policy]")
  })

  test("does not route non-model throttling alerts without a model anchor", () => {
    const alertText = "如何在uniops上查询RocketMQ实例的标签？告警是关于每分钟(Topic)发送被限流次数"
    const parsed = parseMessage({ message: { metadata: { source: "aone-ai", cardName: "Bailian-SRE" }, parts: [{ kind: "text", text: alertText }] } })
    const prepared = prepareA2ATurn(parsed, { a2aRouterEnabled: true })
    expect(prepared.route).toBeUndefined()
    expect(prepared.text).toBe(alertText)
    expect(prepared.routing).toMatchObject({ eligible: false, routed: false, reason: "general" })
  })

  test("routes customer-support token cards to the customer diagnostic profile", () => {
    const parsed = parseMessage({
      message: {
        metadata: { source: "aone-ai", skillId: "service_status_check" },
        parts: [{ kind: "text", text: "qwen3.7-plus 现在是不是有问题" }],
      },
    })
    const prepared = prepareA2ATurn(parsed, {
      a2aRouterEnabled: true,
      profiles: ["sre"],
      card: { name: "Bailian SRE Customer Support", description: "对客支持" },
    })
    expect(prepared.route?.profile).toBe("customer-support-diagnostics")
    expect(prepared.route?.audience).toBe("customer")
    expect(prepared.text).toContain("customer-support answer")
  })

  test("supports rollout percentage gates", () => {
    const parsed = parseMessage({ message: { messageId: "msg_rollout", metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    const control = prepareA2ATurn(parsed, { a2aRouterEnabled: true, a2aRouterRolloutPercent: 0 })
    expect(control.text).toBe(text)
    expect(control.routing).toMatchObject({
      eligible: true,
      routed: false,
      rolloutPercent: 0,
      reason: "rollout_control",
    })
    const routed = prepareA2ATurn(parsed, { a2aRouterEnabled: true, a2aRouterRolloutPercent: 100 })
    expect(routed.route?.profile).toBe("sre-diagnostics")
    expect(routed.routing).toMatchObject({ eligible: true, routed: true, reason: "routed" })
  })

  test("uses stable rollout buckets", () => {
    expect(a2aRouterRolloutBucket("same-task")).toBe(a2aRouterRolloutBucket("same-task"))
    expect(a2aRouterRolloutBucket("same-task")).toBeGreaterThanOrEqual(0)
    expect(a2aRouterRolloutBucket("same-task")).toBeLessThan(100)
    expect(a2aRouterRolloutBucket("")).toBe(0)
  })

  test("keeps legacy SRE router settings compatible", () => {
    const parsed = parseMessage({ message: { metadata: { source: "aone-ai" }, parts: [{ kind: "text", text }] } })
    expect(prepareA2ATurn(parsed, { sreRouterEnabled: true }).route?.profile).toBe("sre-diagnostics")
  })

  test("does not affect other A2A callers", () => {
    const parsed = parseMessage({ message: { metadata: { source: "another-agent" }, parts: [{ kind: "text", text }] } })
    const prepared = prepareA2ATurn(parsed, { a2aRouterEnabled: true })
    expect(prepared.text).toBe(text)
    expect(prepared.routing.reason).toBe("unsupported_source")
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

describe("A2A execution blockers", () => {
  test("turns a missing routed MCP capability into a user-safe blocker", () => {
    const message = normalizeA2AExecutionError(
      "A2A_REQUIRED_CAPABILITY_UNAVAILABLE:capability=trace_request;reason=capability_not_exposed;servers=spectrum:connected",
    )

    expect(message).toContain("诊断能力暂不可用")
    expect(message).toContain("trace_request")
    expect(message).toContain("不输出技术根因")
    expect(message).not.toContain("servers=")
  })

  test("turns an unavailable managed CI toolchain into a user-safe blocker", () => {
    const message = normalizeA2AExecutionError(
      "A2A_CI_TOOLCHAIN_UNAVAILABLE:reason=modelctl_prepare_failed",
    )

    expect(message).toContain("CI 诊断能力暂不可用")
    expect(message).toContain("modelctl")
    expect(message).not.toContain("reason=")
  })

  test("surfaces a policy breaker even when an old SDK omits is_error", () => {
    const message = resultError({
      type: "result",
      is_error: false,
      result: "A2A_POLICY_NO_PROGRESS:after_evidence",
    })

    expect(message).toBe("诊断执行异常：连续工具调用未能推进排查，本次不输出未经证据支持的技术根因。问题已记录，请重试或转人工处理。")
  })
})
