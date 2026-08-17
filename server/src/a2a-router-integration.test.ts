import { describe, expect, test } from "bun:test"
import { isolateCiReportTurn, prepareA2ATurn } from "./a2a"

describe("prepareA2ATurn", () => {
  test("routes Bailian-SRE Batch status requests to the dedicated skill", () => {
    const batchId = "batch_acdfabf9-6209-46fd-b7b0-2f51dedc0963"
    const prepared = prepareA2ATurn({
      text: `查询batch任务${batchId}执行情况`,
      source: "aone-ai",
      cardName: "Bailian-SRE",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
    })

    expect(prepared.routing).toMatchObject({ routed: true, intent: "batch_task_status" })
    expect(prepared.route?.params.batchIds).toEqual([batchId])
    expect(prepared.route?.executionPolicy?.allowedSkills).toEqual(["batch-task-query"])
    expect(prepared.route?.executionPolicy?.protectBatchQuery).toBe(true)
    expect(prepared.text).toContain("exact Batch task status query")
  })

  test("routes user-level Batch summaries to the dedicated skill and isolates prior context", () => {
    const parsed = {
      text: "查询用户1808342417264262 batch任务执行情况",
      source: "aone-ai",
      cardName: "Bailian-SRE",
      contextId: "shared-batch-context",
      sessionId: "old-batch-loop",
      rawMetadata: { source: "aone-ai" },
      importParts: [],
    }
    const prepared = prepareA2ATurn(parsed, { profiles: ["sre"] })

    expect(prepared.routing).toMatchObject({ routed: true, intent: "user_batch_task_summary" })
    expect(prepared.route?.params.userId).toBe("1808342417264262")
    expect(prepared.route?.executionPolicy?.allowedSkills).toEqual(["user-batch-task-summary"])
    expect(prepared.route?.executionPolicy?.protectBatchQuery).toBe(true)
    expect(prepared.text).toContain("Do not try guessed /list, /search or /query endpoints")

    const isolated = isolateCiReportTurn(parsed, prepared, "summary-turn")
    expect(isolated.contextId).toBe("ctx_user_batch_summary-turn")
    expect(isolated.sessionId).toBeUndefined()
    expect(isolated.rawMetadata).toMatchObject({
      parentContextId: "shared-batch-context",
      parentSessionId: "old-batch-loop",
    })
  })

  test("does not route a bare numeric user id without Batch summary semantics", () => {
    const text = "查询用户1808342417264262的信息"
    const prepared = prepareA2ATurn({ text, source: "aone-ai", importParts: [] }, { profiles: ["sre"] })
    expect(prepared.route).toBeUndefined()
    expect(prepared.text).toBe(text)
  })

  test("injects the complete CI failed-case contract for 研小喵", () => {
    const report = "unici_chimp_nightly_chat-ms_unici-v2-glm-5.2-ci-for-modelcicd_20260804_202608031600-ed31.yaml"
    const prepared = prepareA2ATurn({
      text: `诊断 CI 报告中的所有失败 case：https://dashscope-spectrum.alibaba-inc.com/console/devops/ci-summary/detail?cnm=${report}&wid=670185ef`,
      source: "aone-ai",
      skillId: "pipeline_diagnose",
      cardName: "研小喵",
      importParts: [],
    }, {
      a2aRouterEnabled: false,
      a2aRouterRolloutPercent: 0,
      profiles: ["sre"],
    })

    expect(prepared.routing).toMatchObject({ routed: true, intent: "ci_report_diagnosis" })
    expect(prepared.routing.rolloutPercent).toBe(0)
    expect(prepared.route?.params.ciReportFile).toBe(report)
    expect(prepared.route?.params.workspaceId).toBe("670185ef")
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toEqual([])
    expect(prepared.route?.executionPolicy?.deniedToolCapabilities).toContain("trace_request")
    expect(prepared.route?.executionPolicy?.protectBashSecrets).toBe(true)
    expect(prepared.text).toContain("complete CI report failed-case diagnosis")
    expect(prepared.text).toContain("It deterministically executes every original parser batch with at most four")
    expect(prepared.text).toContain("Do not invoke STAROps")
  })

  test("isolates each explicit CI report from unrelated A2A conversation history", () => {
    const report = "unici_chimp_nightly_chat-ms_unici-v2-glm-5.2-ci-for-modelcicd_20260804_202608031600-ed31.yaml"
    const parsed = {
      text: `诊断：https://dashscope-spectrum.alibaba-inc.com/console/devops/ci-summary/detail?cnm=${report}&wid=670185ef`,
      source: "aone-ai",
      contextId: "shared-group-context",
      sessionId: "old-loop-id",
      rawMetadata: { source: "aone-ai" },
      importParts: [],
    }
    const prepared = prepareA2ATurn(parsed, { profiles: ["sre"] })
    const isolated = isolateCiReportTurn(parsed, prepared, "5844ee6c-336a-49c4-88a2-d2e6394733db")

    expect(isolated.contextId).toBe("ctx_ci_5844ee6c-336a-49c4-88a2-d2e6394733db")
    expect(isolated.sessionId).toBeUndefined()
    expect(isolated.rawMetadata).toMatchObject({
      parentContextId: "shared-group-context",
      parentSessionId: "old-loop-id",
    })
  })

  test("keeps ordinary routed turns in their caller context", () => {
    const parsed = {
      text: "查询 qwen3.7-plus 的可用性",
      source: "aone-ai",
      contextId: "shared-group-context",
      importParts: [],
    }
    const prepared = prepareA2ATurn(parsed, { profiles: ["sre"] })

    expect(isolateCiReportTurn(parsed, prepared, "turn-id")).toBe(parsed)
  })

  test("does not force incomplete pipeline diagnosis without a report reference", () => {
    const text = "帮我看看这次 CI 流水线为什么失败"
    const prepared = prepareA2ATurn({
      text,
      source: "aone-ai",
      skillId: "pipeline_diagnose",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 0,
      profiles: ["sre"],
    })

    expect(prepared.text).toBe(text)
    expect(prepared.route).toBeUndefined()
    expect(prepared.routing).toMatchObject({
      eligible: true,
      routed: false,
      intent: "ci_report_diagnosis",
      reason: "rollout_control",
    })
  })

  test("routes a PTU shared-pool request even when the caller omits skillId", () => {
    const id = "15ace74a-18a0-4f65-aadb-7d9e7c31f947"
    const prepared = prepareA2ATurn({
      text: `诊断 request_id=${id} 对应请求是否溢出到了共享池，请提供溢出判断依据和路由路径分析。`,
      source: "aone-ai",
      cardName: "Bailian-SRE",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
    })

    expect(prepared.routing).toMatchObject({ routed: true, intent: "quota_request_diagnosis" })
    expect(prepared.route?.executionPolicy?.requiredInitialToolInput).toEqual({ fast_mode: true, merge_log: true })
    expect(prepared.text).toContain("Use Trace only to establish topology/request time")
    expect(prepared.text).toContain("make exactly one targeted spectrum-mcp sls_query")
    expect(prepared.text).toContain("ds-api-req")
  })

  test("routes aone-ai customer-support turns when enabled", () => {
    const prepared = prepareA2ATurn({
      text: "glm-5.2模型的增速限流配置",
      source: "aone-ai",
      skillId: "service_status_check",
      cardName: "Bailian SRE Customer Support",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
    })

    expect(prepared.route?.intent).toBe("throttling_analysis")
    expect(prepared.route?.profile).toBe("customer-support-diagnostics")
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toContain("trace_request")
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).not.toContain("sls_query")
    expect(prepared.route?.executionPolicy?.deniedToolCapabilities).toContain("sls_query")
    expect(prepared.text).toContain("Execution template: customer-safe throttling analysis")
    expect(prepared.text).toContain("Raw SLS is not allowed")
    expect(prepared.text).toContain("Those wrappers may query SLS internally")
  })

  test("routes Aone AI by default but respects opt-out and other callers", () => {
    const text = "glm-5.2模型的增速限流配置"
    expect(prepareA2ATurn({ text, source: "aone-ai", importParts: [] }, {}).route?.intent).toBe("throttling_analysis")
    expect(prepareA2ATurn({ text, source: "aone-ai", importParts: [] }, { a2aRouterEnabled: false }).text).toBe(text)
    expect(prepareA2ATurn({ text, source: "other", importParts: [] }, { a2aRouterEnabled: true }).text).toBe(text)
  })

  test("keeps the unified Bailian skill on the UniTrace-first execution contract", () => {
    const id = "4e2302b4-4337-9bea-9d45-bfbe4b6a9793"
    const prepared = prepareA2ATurn({
      text: `诊断百炼应用的问题：${id}`,
      source: "aone-ai",
      skillId: "bailian_app_mcp_agent_diagnose",
      cardName: "Bailian-SRE",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
    })

    expect(prepared.routing.routed).toBe(true)
    expect(prepared.route?.intent).toBe("request_diagnosis")
    expect(prepared.route?.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace", "sls_query"])
    expect(prepared.route?.executionPolicy?.deniedToolCapabilities).toEqual(["trace_request", "trace_query"])
    expect(prepared.text).toContain("Bailian application, MCP and Agent diagnosis")
    expect(prepared.text).not.toContain("call spectrum-mcp trace_request before any raw SLS query")
  })

  test("keeps Agent Card clients on the unified contract when they omit skillId", () => {
    const id = "4e2302b4-4337-9bea-9d45-bfbe4b6a9793"
    const prepared = prepareA2ATurn({
      text: `排查百炼应用请求问题，request_id=${id}\n\n[structured input]\n- request_ids: ${id}\n- category: application`,
      source: "aone-ai",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
      card: { name: "Bailian-SRE", description: "internal diagnostics" },
    })

    expect(prepared.routing.routed).toBe(true)
    expect(prepared.route?.params.skillId).toBeUndefined()
    expect(prepared.route?.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace", "sls_query"])
    expect(prepared.route?.executionPolicy?.allowedTools).toEqual([])
    expect(prepared.text).toContain("Bailian application, MCP and Agent diagnosis")
    expect(prepared.text).not.toContain("Execution template: request diagnosis")
  })

  test("forces the unified boundary when Agent Card clients omit source metadata", () => {
    const id = "4e2302b4-4337-9bea-9d45-bfbe4b6a9793"
    const text = `排查百炼应用请求问题，request_id=${id}\n\n[structured input]\n- category: application`
    const cases = [
      { source: undefined, cfg: { a2aRouterEnabled: true, a2aRouterRolloutPercent: 100 } },
      { source: "other", cfg: { a2aRouterEnabled: false, a2aRouterRolloutPercent: 0 } },
    ]

    for (const { source, cfg } of cases) {
      const prepared = prepareA2ATurn({
        text,
        source,
        importParts: [],
      }, {
        ...cfg,
        profiles: ["sre"],
        card: { name: "Bailian-SRE", description: "internal diagnostics" },
      })

      expect(prepared.routing.routed).toBe(true)
      expect(prepared.route?.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
      expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace", "sls_query"])
      expect(prepared.text).toContain("Bailian application, MCP and Agent diagnosis")
    }
  })

  test("does not apply the unified contract to an unrelated Bailian-SRE request", () => {
    const id = "4e2302b4-4337-9bea-9d45-bfbe4b6a9793"
    const prepared = prepareA2ATurn({
      text: `排查模型请求失败，request_id=${id}`,
      source: "aone-ai",
      cardName: "Bailian-SRE",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
    })

    expect(prepared.route?.executionPolicy?.requiredInitialToolCapability).toBe("trace_request")
    expect(prepared.text).toContain("Execution template: request diagnosis")
  })

  test("prepares a short 研小喵 new-gateway request with the APIG evidence contract", () => {
    const id = "971e4a78-5618-9fe6-b24f-ad48c6fe4b3c"
    const prepared = prepareA2ATurn({
      text: `诊断北京 openmind request_id=${id}`,
      source: "aone-ai",
      skillId: "request_diagnose",
      cardName: "Bailian-SRE",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
    })

    expect(prepared.routing).toMatchObject({ routed: true, intent: "request_diagnosis" })
    expect(prepared.route?.scenarioId).toBe("model_gateway_apig")
    expect(prepared.route?.params).toMatchObject({
      requestIds: [id],
      models: [],
      regions: ["cn-beijing"],
      gatewayAccount: "openmind",
    })
    expect(prepared.route?.executionPolicy?.requiredInitialToolCapability).toBe("trace_request")
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toContain("sls_query")
    expect(prepared.route?.executionPolicy?.maxKnowledgeReadCalls).toBe(2)
    expect(prepared.text).toContain("openmind maps to the Beijing account")
    expect(prepared.text).toContain("model-gateway-apig.md")
    expect(prepared.text).toContain("/loopat/context/knowledge/docs/sls.md")
    expect(prepared.text).toContain("apig-access-log")
    expect(prepared.text).toContain("apig-plugin-log")
    expect(prepared.text).toContain("unsupported legacy v1 key")
    expect(prepared.text).toContain("TokenPlan project/team membership")
    expect(prepared.text).not.toContain("Execution template: request diagnosis\n")
  })

  test("enforces the US UniTrace boundary outside rollout and router eligibility", () => {
    const id = "b4f287bb-9256-4bcc-af2b-37b4f55c79ab"
    const text = `检查美国站点请求 ${id} 的接入参数\nregion: us`
    const cases = [
      { source: "aone-ai", cfg: { a2aRouterEnabled: true, a2aRouterRolloutPercent: 0 } },
      { source: "aone-ai", cfg: { a2aRouterEnabled: false, a2aRouterRolloutPercent: 100 } },
      { source: "other", cfg: { a2aRouterEnabled: true, a2aRouterRolloutPercent: 100 } },
    ]

    for (const { source, cfg } of cases) {
      const prepared = prepareA2ATurn({
        text,
        source,
        skillId: "access_config_help",
        cardName: "Bailian SRE Customer Support",
        taskId: "task-rollout-bucket-does-not-matter",
        importParts: [],
      }, cfg)

      expect(prepared.routing.routed).toBe(true)
      expect(prepared.route?.intent).toBe("integration_config")
      expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace"])
      expect(prepared.route?.executionPolicy?.deniedToolCapabilities).toEqual(["sls_query", "trace_request", "trace_query"])
      expect(prepared.text).toContain("US request diagnosis (UniTrace only)")
    }
  })

  test("routes access configuration through versioned documentation evidence", () => {
    const text = "解释一下 AccessKey 怎么配置"
    const prepared = prepareA2ATurn({
      text,
      source: "aone-ai",
      skillId: "access_config_help",
      cardName: "Bailian SRE Customer Support",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
    })

    expect(prepared.text).toContain(text)
    expect(prepared.route?.intent).toBe("integration_config")
    expect(prepared.route?.executionPolicy?.allowedTools).toEqual(["WebSearch", "WebFetch"])
    expect(prepared.audience).toBe("customer")
  })
})
