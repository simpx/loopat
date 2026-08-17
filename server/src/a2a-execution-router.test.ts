import { describe, expect, test } from "bun:test"
import { routeA2ATurn } from "./a2a-execution-router"
import { executionPolicyDenial } from "./turn-execution-policy"

describe("routeA2ATurn", () => {
  test("allows only the projected user Batch statistics query", () => {
    const route = routeA2ATurn("查询用户1808342417264262 batch任务执行情况", {
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })
    expect(route.intent).toBe("user_batch_task_summary")
    expect(route.scenarioId).toBe("user_batch_task_summary")
    expect(route.params.userId).toBe("1808342417264262")
    expect(route.executionPolicy?.allowedSkills).toEqual(["user-batch-task-summary"])
    expect(executionPolicyDenial(route.executionPolicy, "Skill", { skill: "user-batch-task-summary" }, 1)).toBeNull()
    expect(executionPolicyDenial(route.executionPolicy, "Bash", {
      command: `curl --fail --silent --show-error --max-time 15 --location --request GET "https://dashscope-admin.aliyun-inc.com/api/robot/users/1808342417264262/batch-statistics?env=PROD&startTime=1786870800000" | jq -c '{success, data: [.data[] | {model: (.model | sub("^pre-"; "") | split("@")[0]), status, batchCount, total, running, pending, completed, failed, canceled}]}'`,
    }, 2)).toBeNull()
    expect(executionPolicyDenial(route.executionPolicy, "Bash", {
      command: `curl --location --request GET "https://dashscope-admin.aliyun-inc.com/api/robot/users/1808342417264262/list"`,
    }, 2)).toContain("jq-projected")
  })
  test("routes an exact batch ID to the live batch status skill", () => {
    const batchId = "batch_acdfabf9-6209-46fd-b7b0-2f51dedc0963"
    const route = routeA2ATurn(`查询batch任务${batchId}执行情况`, {
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("batch_task_status")
    expect(route.scenarioId).toBe("batch_task_status")
    expect(route.mode).toBe("fast_path")
    expect(route.params.batchIds).toEqual([batchId])
    expect(route.params.requestIds).toEqual([])
    expect(route.missingParams).toEqual([])
    expect(route.executionPolicy?.allowedSkills).toEqual(["batch-task-query"])
    expect(route.executionPolicy?.allowedTools).toEqual(["Skill", "Bash"])
    expect(route.executionPolicy?.maxToolCalls).toBe(3)
    expect(route.executionPolicy?.protectBatchQuery).toBe(true)
    expect(route.executionPolicy?.deniedTools).not.toContain("Skill")
    expect(route.executionPolicy?.deniedTools).not.toContain("Bash")
    expect(route.executionPolicy?.deniedToolCapabilities).toContain("sls_query")
    expect(route.prompt).toContain("exact Batch task status query")
    expect(route.prompt).toContain("batch-task-query")
    expect(route.prompt).toContain("Do not call /api/v1/tasks")
    expect(route.prompt).toContain("Never use Mock data")
    expect(executionPolicyDenial(route.executionPolicy, "Skill", { skill: "batch-task-query" }, 1)).toBeNull()
    expect(executionPolicyDenial(route.executionPolicy, "Skill", { skill: "sls-logs" }, 1)).toContain("not allowed")
    expect(executionPolicyDenial(route.executionPolicy, "mcp__spectrum-mcp__sls_query", {}, 1)).toContain("not allowed")
    expect(executionPolicyDenial(route.executionPolicy, "Bash", {
      command: `curl --fail --silent --show-error --max-time 15 --location --request GET "https://dashscope-admin.aliyun-inc.com/api/robot/batches/${batchId}?env=PROD" | jq -c '{success, data: (.data | {status, requestCounts, errors, batchTaskId})}'`,
    }, 2)).toBeNull()
    expect(executionPolicyDenial(route.executionPolicy, "Bash", {
      command: "curl https://example.com",
    }, 2)).toContain("jq-projected")
  })

  test("recognizes labeled UUID batch IDs but keeps bare UUIDs on request diagnosis", () => {
    const id = "4e611759-7d4b-4185-aca7-b69232190735"
    const batchRoute = routeA2ATurn(`batchId=${id} 状态`)
    expect(batchRoute.intent).toBe("batch_task_status")
    expect(batchRoute.params.batchIds).toEqual([id])
    expect(batchRoute.params.requestIds).toEqual([])

    const requestRoute = routeA2ATurn(`查看请求 ${id} 为什么失败`)
    expect(requestRoute.intent).toBe("request_diagnosis")
    expect(requestRoute.params.requestIds).toEqual([id])
    expect(requestRoute.params.batchIds).toEqual([])
  })

  test("does not confuse generic batch terminology with a concrete batch task", () => {
    const route = routeA2ATurn("这个接口的 batch size 应该设多大？")
    expect(route.intent).toBe("general")
    expect(route.params.batchIds).toEqual([])
  })

  test("routes Spectrum CI report URLs to complete failed-case diagnosis", () => {
    const reportFile = "unici_chimp_nightly_chat-ms_unici-v2-glm-5.2-ci-for-modelcicd_20260804_202608031600-ed31.yaml"
    const reportUrl = `https://dashscope-spectrum.alibaba-inc.com/console/devops/ci-summary/detail?spm=test&cnm=${reportFile}&wid=670185ef`
    const route = routeA2ATurn(`请诊断这个 CI 报告，分析所有失败 case 并定位根因：${reportUrl}`, {
      skillId: "pipeline_diagnose",
      cardName: "研小喵",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("ci_report_diagnosis")
    expect(route.scenarioId).toBe("ci_report")
    expect(route.executionPolicy?.scenarioId).toBe("ci_report")
    expect(route.profile).toBe("sre-diagnostics")
    expect(route.mode).toBe("fast_path")
    expect(route.params.ciReportFile).toBe(reportFile)
    expect(route.params.ciReportUrl).toContain("/console/devops/ci-summary/detail?")
    expect(route.params.workspaceId).toBe("670185ef")
    expect(route.missingParams).toEqual([])
    expect(route.prompt).toContain("complete CI report failed-case diagnosis")
    expect(route.prompt).toContain("ci_report_summary.py")
    expect(route.prompt).toContain("all parser batches finish in one tool call")
    expect(route.prompt).toContain("every diagnostic family")
    expect(route.prompt).toContain("Do not call it a model, test-design, client or non-platform root cause")
    expect(route.prompt).toContain("For unknown or untraced rows, do not add a possible/likely root cause")
    expect(route.prompt).toContain("confirmed_root + boundary_only + unknown + untraced")
    expect(route.prompt).toContain("modelctl runtime view")
    expect(route.prompt).toContain("base Podman sandbox does not bundle modelctl")
    expect(route.prompt).toContain("mounts a pinned, server-managed modelctl binary on demand")
    expect(route.prompt).toContain("pass `--workspace <wid>` on every modelctl invocation")
    expect(route.prompt).toContain("Do not invoke STAROps")
    expect(route.executionPolicy?.allowedTools).toEqual(["Bash", "Read", "Grep", "Glob"])
    expect(route.executionPolicy?.allowedToolCapabilities).toEqual([])
    expect(route.executionPolicy?.deniedToolCapabilities).toContain("trace_request")
    expect(route.executionPolicy?.protectBashSecrets).toBe(true)
    expect(route.executionPolicy?.protectCiArtifacts).toBe(true)
    expect(route.executionPolicy?.toolResultReadOnly).toBe(false)
    expect(route.executionPolicy?.effort).toBe("high")
    expect(route.executionPolicy?.deniedTools).toContain("Skill")
    expect(route.executionPolicy?.deniedTools).toContain("TaskCreate")
    expect(route.prompt).toContain("modelctl trace <request-id> --workspace <wid> --fast --merge-log")
    expect(route.prompt).toContain("/usr/local/bin/loopat-ci-trace-plan --summary .loopat-ci/parser_output.json --workspace <wid> --output-dir .loopat-ci")
    expect(route.prompt).toContain("do not call modelctl ci list/jobs")
    expect(route.prompt).toContain("DIAGNOSTIC_FAMILY_META")
    expect(route.prompt).toContain("TRACE_BATCH_RESULT")
    expect(route.prompt).toContain("DF-001")
    expect(route.prompt).toContain(".loopat-ci/")
    expect(route.prompt).toContain("Never inspect, reuse or write /tmp")
    expect(route.prompt).not.toContain("Temporary files under /tmp are allowed")
    expect(route.prompt).toContain("never call an MCP trace capability")
    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__starops__diagnose",
      {},
      1,
    )).toContain("outside the diagnostic capability allowlist")
  })

  test("recognizes an explicit CI report filename without an Agent Card skill", () => {
    const reportFile = "unici_chimp_manual_manual_unici-v2-glm-5.2-ci-for-modelcicd_20260802_202608011707-6e1a.yaml"
    const route = routeA2ATurn(`分析报告失败 case：${reportFile}`)

    expect(route.intent).toBe("ci_report_diagnosis")
    expect(route.params.ciReportFile).toBe(reportFile)
    expect(route.mode).toBe("fast_path")
  })

  test("keeps pipeline diagnosis on the CI route while requesting a missing report reference", () => {
    const route = routeA2ATurn("分析一下这次流水线为什么失败", {
      skillId: "pipeline_diagnose",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("ci_report_diagnosis")
    expect(route.mode).toBe("slow_path")
    expect(route.missingParams).toEqual(["ci_report"])
  })

  test("routes model availability with structured parameters to fast path", () => {
    const route = routeA2ATurn(`查询 qwen3.7-plus 今天下午13点到14点的服务可用性指标，是否跌破99%

[structured input]
- time_window: 2026-07-01 13:00~14:00
- model: qwen3.7-plus`)

    expect(route.intent).toBe("model_availability")
    expect(route.profile).toBe("sre-diagnostics")
    expect(route.mode).toBe("fast_path")
    expect(route.params.models).toContain("qwen3.7-plus")
    expect(route.params.timeRange).toBe("2026-07-01 13:00~14:00")
    expect(route.prompt).toContain("Execution template: model availability")
    expect(route.prompt).toContain("Spectrum MCP capabilities directly")
    expect(route.executionPolicy?.deniedTools).toContain("Skill")
    expect(route.executionPolicy?.allowedToolCapabilities).toContain("sls_query")
    expect(route.executionPolicy?.allowedMcpPrefixes).toEqual([])
  })

  test("routes request diagnosis by request id", () => {
    const id = "6c5f9de0-85e6-4744-935b-7e351860f8ae"
    const route = routeA2ATurn(`查看请求 ${id}，分析重复输出和内部重试`)

    expect(route.intent).toBe("request_diagnosis")
    expect(route.scenarioId).toBe("request_diagnosis")
    expect(route.executionPolicy?.scenarioId).toBe("request_diagnosis")
    expect(route.mode).toBe("fast_path")
    expect(route.params.requestIds).toEqual([id])
    expect(route.prompt).toContain("retry_count")
    expect(route.prompt).toContain("Trace-first invariant")
    expect(route.prompt).toContain("call spectrum-mcp trace_request before any raw SLS query")
    expect(route.prompt).toContain("at most three successful exact-field SLS queries total")
    expect(route.prompt).toContain("Only after trace_request")
    expect(route.prompt).toContain("Do not continue with full-text search")
    expect(route.prompt).toContain("fast_mode=false")
    expect(route.prompt).not.toContain("fast_mode=true")
    expect(route.prompt).toContain("merge_log=true")
    expect(route.prompt).toContain("region_id=us requires a verified employee identity bound to the current loop")
    expect(route.prompt).toContain("do not retry or use a fallback identity")
    expect(route.prompt).toContain("never reject it based on its format")
    expect(route.prompt).toContain("Do not run shell commands merely to announce")
    expect(route.prompt).toContain("Do not repeat a query whose result is already present")
    expect(route.prompt).toContain("ClientDisconnect, CANCELLED, UC or connection termination")
    expect(route.prompt).toContain("does not prove a successful retry")
    expect(route.prompt).toContain("A successful child span or model completion does not rule out an upstream timeout")
    expect(route.executionPolicy?.maxConsecutivePolicyDenials).toBe(3)
    expect(route.executionPolicy?.allowedToolCapabilities).toContain("uni_trace")
    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__uni_trace",
      { request_id: id },
      2,
      { acceptedToolCapabilities: ["trace_request"] },
    )).toBeNull()
    expect(route.executionPolicy).not.toHaveProperty("maxToolCalls")
  })

  test("routes Beijing openmind requests through the curated APIG workflow", () => {
    const id = "971e4a78-5618-9fe6-b24f-ad48c6fe4b3c"
    const route = routeA2ATurn(`诊断北京 openmind request_id=${id}`, {
      skillId: "request_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.scenarioId).toBe("model_gateway_apig")
    expect(route.params.gatewayAccount).toBe("openmind")
    expect(route.params.regions).toContain("cn-beijing")
    expect(route.executionPolicy?.scenarioId).toBe("model_gateway_apig")
    expect(route.executionPolicy?.label).toBe("a2a-route:sre-diagnostics:request_diagnosis:model-gateway-apig")
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("trace_request")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({ fast_mode: false, merge_log: true })
    expect(route.executionPolicy?.allowedToolCapabilities).toContain("sls_query")
    expect(route.executionPolicy?.knowledgeReadOnly).toBe(true)
    expect(route.executionPolicy?.maxKnowledgeReadCalls).toBe(2)
    expect(route.executionPolicy?.maxToolResultReadCalls).toBe(1)
    expect(route.prompt).toContain("Execution template: new model gateway APIG request diagnosis")
    expect(route.prompt).toContain("openmind maps to the Beijing account")
    expect(route.prompt).toContain("/loopat/context/knowledge/docs/troubleshoot/model-gateway-apig.md")
    expect(route.prompt).toContain("/loopat/context/knowledge/docs/sls.md")
    expect(route.prompt).toContain("Exact-request mode needs only gatewayAccount plus request_id")
    expect(route.prompt).toContain("Query the matching account's apig-access-log")
    expect(route.prompt).toContain("also query apig-plugin-log")
    expect(route.prompt).toContain("Do not substitute dashscope-all-region-prod/ds-api-req")
    expect(route.prompt).toContain("via_upstream alone proves only passthrough")
    expect(route.prompt).toContain("unsupported legacy v1 key")
    expect(route.prompt).toContain("TokenPlan project/team membership")
    expect(route.prompt).toContain("Generic AccessDenied.Unpurchased")
    expect(route.prompt).toContain("never an environment or model name")
    expect(route.prompt).not.toContain("at most three successful exact-field SLS queries total")
  })

  test("requires live dsgw-auth evidence for APIG 401 and 403 instead of generic Trace labels", () => {
    for (const id of [
      "53a50d7d-95ec-449c-8ba9-d20b31ee3226",
      "ce6ecbcc-d246-4b65-bdbc-d01b65f06673",
    ]) {
      const route = routeA2ATurn(`诊断北京 openmind request_id=${id}`, {
        skillId: "request_diagnose",
        cardName: "Bailian-SRE",
        profiles: ["sre"],
      })

      expect(route.scenarioId).toBe("model_gateway_apig")
      expect(route.executionPolicy?.maxKnowledgeReadCalls).toBe(2)
      expect(route.prompt).toContain("live dsgw-auth/plugin evidence")
      expect(route.prompt).toContain("Generic invalid_api_key")
      expect(route.prompt).toContain("Generic AccessDenied.Unpurchased")
      expect(route.prompt).toContain("not an exact root cause")
    }
  })

  test("routes Singapore daschscope-intl requests through the APIG workflow", () => {
    const id = "9542fd19-3d66-4733-8949-24c7e5a56f17"
    const route = routeA2ATurn(`诊断新加坡 daschscope-intl request_id=${id}`, {
      skillId: "request_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.scenarioId).toBe("model_gateway_apig")
    expect(route.params.gatewayAccount).toBe("daschscope-intl")
    expect(route.params.regions).toContain("ap-southeast-1")
    expect(route.prompt).toContain("daschscope-intl maps to the Singapore account")
  })

  test("keeps customer-facing new-gateway requests on customer-safe wrappers", () => {
    const id = "53a50d7d-95ec-449c-8ba9-d20b31ee3226"
    const route = routeA2ATurn(`诊断北京 openmind request_id=${id}`, {
      skillId: "request_error_triage",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.audience).toBe("customer")
    expect(route.scenarioId).toBe("request_diagnosis")
    expect(route.params.gatewayAccount).toBe("openmind")
    expect(route.executionPolicy?.deniedToolCapabilities).toContain("sls_query")
    expect(route.prompt).not.toContain("Execution template: new model gateway APIG request diagnosis")
  })

  test("routes the unified Bailian diagnosis skill through UniTrace and targeted SLS only", () => {
    const id = "4e2302b4-4337-9bea-9d45-bfbe4b6a9793"
    const route = routeA2ATurn(`排查百炼应用请求失败原因，request_id=${id}`, {
      skillId: "bailian_app_mcp_agent_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.scenarioId).toBe("bailian_unified")
    expect(route.executionPolicy?.scenarioId).toBe("bailian_unified")
    expect(route.audience).toBe("internal")
    expect(route.prompt).toContain("Bailian application, MCP and Agent diagnosis")
    expect(route.prompt).toContain("call spectrum-mcp uni_trace first")
    expect(route.prompt).toContain("dashscope-restful-api-app-task-log")
    expect(route.prompt).toContain("broadscope-bailian-online/cn-beijing/orchestra-monitor")
    expect(route.prompt).toContain("Never query logs-from-bailian")
    expect(route.prompt).toContain("Do not generate or inline HTML")
    expect(route.prompt).not.toContain("call spectrum-mcp trace_request before any raw SLS query")
    expect(route.prompt).not.toContain("/current-loop/LOOP_ID/tool-results")
    expect(route.executionPolicy?.allowedTools).toEqual([])
    expect(route.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace", "sls_query"])
    expect(route.executionPolicy?.deniedToolCapabilities).toEqual(["trace_request", "trace_query"])
    expect(route.executionPolicy?.maxToolResultReadCalls).toBe(0)
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({
      region_id: "cn",
      fast_mode: true,
      merge_log: true,
    })
    expect(route.executionPolicy?.stopAfterRequiredInitialToolFailure).toBe(true)
    expect(route.executionPolicy?.label).toBe("a2a-route:sre-diagnostics:request_diagnosis:bailian-unitrace")

    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__uni_trace",
      { request_id: id, region_id: "cn", fast_mode: true, merge_log: true },
      1,
    )).toBeNull()
    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__trace_request",
      { request_id: id, fast_mode: false, merge_log: true },
      1,
    )).toContain("Call uni_trace before any other tool")
  })

  test("keeps explicit unified Bailian PTU questions on the UniTrace contract", () => {
    const id = "15ace74a-18a0-4f65-aadb-7d9e7c31f947"
    const route = routeA2ATurn(`排查百炼应用 PTU overflow，request_id=${id}`, {
      skillId: "bailian_app_mcp_agent_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.prompt).toContain("Bailian application, MCP and Agent diagnosis")
    expect(route.prompt).not.toContain("per-request PTU, quota and shared-pool diagnosis")
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
    expect(route.executionPolicy?.label).toBe("a2a-route:sre-diagnostics:request_diagnosis:bailian-unitrace")
  })

  test("routes structured US request diagnosis through UniTrace only", () => {
    const id = "b4f287bb-9256-4bcc-af2b-37b4f55c79ab"
    const route = routeA2ATurn(`诊断美国区域百炼调用异常的原因

[structured input]
- request_ids: ${id}
- region: us`, {
      skillId: "request_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.scenarioId).toBe("us_request")
    expect(route.executionPolicy?.scenarioId).toBe("us_request")
    expect(route.params.regions).toEqual(["us"])
    expect(route.prompt).toContain("Execution template: US request diagnosis (UniTrace only)")
    expect(route.prompt).toContain("call spectrum-mcp uni_trace directly with region_id=us and fast_mode=false")
    expect(route.prompt).toContain("Do not call trace_request, trace_query, sls_query")
    expect(route.prompt).toContain("There is no SLS or legacy Trace fallback")
    expect(route.prompt).not.toContain("Trace-first invariant")
    expect(route.executionPolicy?.label).toBe("a2a-route:sre-diagnostics:request_diagnosis:us-unitrace-only")
    expect(route.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace"])
    expect(route.executionPolicy?.deniedToolCapabilities).toEqual(["sls_query", "trace_request", "trace_query"])
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({ region_id: "us", fast_mode: false })
    expect(route.executionPolicy?.stopAfterRequiredInitialToolFailure).toBe(true)

    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__uni_trace",
      { request_id: id, region_id: "us", fast_mode: false },
      1,
    )).toBeNull()
    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__uni_trace",
      { request_id: id, region_id: "us", fast_mode: true },
      1,
    )).toContain("requires fast_mode=false")
    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__trace_request",
      { request_id: id, fast_mode: false, merge_log: true },
      1,
    )).toContain("Call uni_trace before any other tool")
    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__sls_query",
      {},
      2,
      { acceptedToolCapabilities: ["uni_trace"] },
    )).toContain("sls_query is not allowed")
    expect(executionPolicyDenial(
      route.executionPolicy,
      "mcp__spectrum-mcp__trace_query",
      {},
      2,
      { acceptedToolCapabilities: ["uni_trace"] },
    )).toContain("trace_query is not allowed")
  })

  test("recognizes US request aliases without requiring the tool name", () => {
    const id = "46c7bdfa-30c0-9df1-a832-cc01027240a3"
    const examples = [
      `排查美国站点请求 ${id} 的失败原因`,
      `排查美区请求 ${id} 的失败原因`,
      `diagnose request_id: ${id}\nregion_id=us`,
      `diagnose request_id: ${id}\nregion: us-east-1`,
    ]

    for (const input of examples) {
      const route = routeA2ATurn(input, { skillId: "request_diagnose", profiles: ["sre"] })
      expect(route.params.regions.some((region) => region === "us" || region.startsWith("us-"))).toBe(true)
      expect(route.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace"])
      expect(route.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
    }
  })

  test("keeps US mixed cases on the UniTrace-only runtime boundary", () => {
    const id = "46705f9a-4a17-473b-b388-a78e5680032a"
    const route = routeA2ATurn(`美国区域请求 ${id} 执行成功，但输出内容异常，是什么原因？`, {
      skillId: "model_behavior_help",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("mixed")
    expect(route.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace"])
    expect(route.executionPolicy?.allowedTools).toEqual(["Bash", "Read", "Grep", "Glob"])
    expect(executionPolicyDenial(
      route.executionPolicy,
      "WebSearch",
      { query: "irrelevant" },
      2,
      { acceptedToolCapabilities: ["uni_trace"] },
    )).toContain("outside the diagnostic capability allowlist")
    expect(route.prompt).toContain("US request diagnosis (UniTrace only)")
  })

  test("applies the US UniTrace-only boundary regardless of classified intent", () => {
    const id = "46705f9a-4a17-473b-b388-a78e5680032a"
    const route = routeA2ATurn(`检查美国站点请求 ${id} 的接入参数`, {
      skillId: "access_config_help",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("integration_config")
    expect(route.executionPolicy?.allowedToolCapabilities).toEqual(["uni_trace"])
    expect(route.executionPolicy?.deniedToolCapabilities).toEqual(["sls_query", "trace_request", "trace_query"])
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("uni_trace")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({ region_id: "us", fast_mode: false })
    expect(route.prompt).toContain("US request diagnosis (UniTrace only)")
  })

  test("request-id throttling questions stay on request diagnosis", () => {
    const id = "48cc5885-c66f-9084-9a3a-36f536d12f71"
    const route = routeA2ATurn(`请帮我排查这个请求ID的限流原因：${id}`, {
      skillId: "service_status_check",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.mode).toBe("fast_path")
    expect(route.params.requestIds).toEqual([id])
  })

  test("routes a PTU shared-pool request through Trace plus exact ds-api-req triage", () => {
    const id = "15ace74a-18a0-4f65-aadb-7d9e7c31f947"
    const route = routeA2ATurn(`诊断 request_id=${id} 对应请求是否溢出到了共享池，请提供溢出判断依据和路由路径分析。`, {
      skillId: "quota_throttling_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("quota_request_diagnosis")
    expect(route.scenarioId).toBe("ptu_overflow")
    expect(route.executionPolicy?.scenarioId).toBe("ptu_overflow")
    expect(route.mode).toBe("fast_path")
    expect(route.params.requestIds).toEqual([id])
    expect(route.prompt).toContain("per-request PTU, quota and shared-pool diagnosis")
    expect(route.prompt).toContain("fast_mode=true and merge_log=true")
    expect(route.prompt).toContain("coexisting ptu-chat/tpm-chat nodes")
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("trace_request")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({ fast_mode: true, merge_log: true })
    expect(route.executionPolicy?.stopAfterRequiredInitialToolFailure).toBeUndefined()
    expect(route.executionPolicy?.allowedTools).toEqual([])
    expect(route.executionPolicy?.maxToolResultReadCalls).toBe(0)
    expect(route.prompt).toContain("logstore=ds-api-req")
    expect(route.prompt).toContain('query=request_id: "<current-id>"')
    expect(route.prompt).toContain("any matching fallback_retry_count>0 confirms fallback/overflow")
    expect(route.prompt).toContain("server derives a narrow window from verified Trace span time")
    expect(route.prompt).toContain("14-day maximum query window")
    expect(route.prompt).toContain("retried_status_code and retried_status_name")
    expect(route.prompt).toContain("does not prove the configured strategy was enable")
    expect(route.prompt).toContain("Built-in filesystem and shell tools are not available on this route")
    expect(route.prompt).not.toContain("Reserve the second current-loop tool-result read for sls_query")
    expect(route.executionPolicy?.label).toBe("a2a-route:sre-diagnostics:quota_request_diagnosis")
  })

  test("extracts a structured workspace for the PTU ds-api-req lookup", () => {
    const route = routeA2ATurn(`诊断 request_id=15ace74a-18a0-4f65-aadb-7d9e7c31f947 是否 PTU 溢出\n- workspace_id: 670185ef`, {
      cardName: "Bailian-SRE",
    })

    expect(route.intent).toBe("quota_request_diagnosis")
    expect(route.params.workspaceId).toBe("670185ef")
    expect(route.prompt).toContain('"workspaceId":"670185ef"')
  })

  test("keeps aggregate model throttling separate from per-request PTU triage", () => {
    const aggregate = routeA2ATurn("分析 qwen-plus PTU 限流", {
      skillId: "quota_throttling_diagnose",
      cardName: "Bailian-SRE",
    })
    const missingRequest = routeA2ATurn("PTU 429 为什么没有溢出共享池？", {
      skillId: "quota_throttling_diagnose",
      cardName: "Bailian-SRE",
    })

    expect(aggregate.intent).toBe("throttling_analysis")
    expect(aggregate.mode).toBe("fast_path")
    expect(missingRequest.intent).toBe("quota_request_diagnosis")
    expect(missingRequest.mode).toBe("slow_path")
    expect(missingRequest.missingParams).toEqual(["request_id"])
    expect(missingRequest.executionPolicy?.requiredInitialToolCapability).toBeUndefined()
    expect(missingRequest.prompt).toContain("Do not call a diagnostic tool")
  })

  test("does not force an unrelated quota-card request into PTU triage", () => {
    const id = "48cc5885-c66f-9084-9a3a-36f536d12f71"
    const route = routeA2ATurn(`排查请求 ${id} 的普通 429 限流原因`, {
      skillId: "quota_throttling_diagnose",
      cardName: "Bailian-SRE",
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({ fast_mode: false, merge_log: true })
  })

  test("records API Key ID as a requested diagnostic field", () => {
    const id = "1a5d6cd1-3f18-9de7-8633-be5cfb22d61d"
    const route = routeA2ATurn(`${id} 排查这个链路，重点看看能否查到调用的 API Key 的 ID`, {
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.params.requestedFields).toEqual(["api_key_id"])
  })

  test("request-id TTFT questions stay on request diagnosis", () => {
    const id = "ffef861e-4baf-9748-8359-04bb9edc9689"
    const route = routeA2ATurn(`请求 ${id} 首包慢（TTFT 偏高），帮我排查原因`, {
      skillId: "service_status_check",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.mode).toBe("fast_path")
    expect(route.params.requestIds).toEqual([id])
  })

  test("resolves an explicit request timestamp for fallback queries without shell conversion", () => {
    const id = "ffef861e-4baf-9748-8359-04bb9edc9689"
    const route = routeA2ATurn(`请求 ${id} 首包慢，请排查。请求发生时间为 2026-07-02 00:24（Asia/Shanghai）`)

    expect(route.params.timeRange).toBe("2026-07-02 00:24")
    expect(route.prompt).toContain("Resolved supplied event timestamp")
    expect(route.prompt).toContain("from_epoch=1782922740, to_epoch=1782923340")
    expect(route.prompt).toContain("+/- 5 minutes")
    expect(route.prompt).toContain("do not relabel them as UTC")
    expect(route.prompt).toContain("do not invoke Bash")
  })

  test("extracts x-request-id labels for request diagnosis", () => {
    const id = "ccab3ca9-3e9a-9ec8-b209-7642339b3838"
    const route = routeA2ATurn(`分析请求 x-request-id: ${id}，用户反馈被拦截`, {
      skillId: "request_error_triage",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.mode).toBe("fast_path")
    expect(route.params.requestIds).toEqual([id])
  })

  test("does not accept truncated request id fragments from loop titles", () => {
    const route = routeA2ATurn("帮我排查这个 request_id 的报错原因\n\n[structured input]\n- request_id: 82", {
      skillId: "request_error_triage",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.mode).toBe("slow_path")
    expect(route.missingParams).toEqual(["request_id"])
    expect(route.params.requestIds).toEqual([])
  })

  test("does not accept plain hyphenated phrases as request ids", () => {
    const route = routeA2ATurn("帮我排查这个 request_id 的报错原因\n\n[structured input]\n- request_id: this-is-a-plain-hyphenated-phrase", {
      skillId: "request_error_triage",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.mode).toBe("slow_path")
    expect(route.missingParams).toEqual(["request_id"])
    expect(route.params.requestIds).toEqual([])
  })

  test("does not mix uid tokens into request ids", () => {
    const id = "6fbafbdb-e3d1-92db-818f-0c0c5fd9c88b"
    const route = routeA2ATurn(`requestId:${id} uid:188501741，调用返回异常`, {
      skillId: "request_error_triage",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.mode).toBe("fast_path")
    expect(route.params.requestIds).toEqual([id])
  })

  test("routes TTFT comparison and extracts models and regions", () => {
    const route = routeA2ATurn("对比 us-east-1 和 cn-beijing 的 glm-5.2 首包耗时，按 input 长度分桶")

    expect(route.intent).toBe("ttft_comparison")
    expect(route.mode).toBe("fast_path")
    expect(route.params.models).toContain("glm-5.2")
    expect(route.params.regions).toEqual(["us-east-1", "cn-beijing"])
    expect(route.prompt).toContain("<=8k, 8k-16k, 16k-32k and 32k-64k")
  })

  test("does not treat ordinary words as model names", () => {
    const route = routeA2ATurn("I want to know whether the service is healthy")

    expect(route.params.models).toEqual([])
  })

  test("filters unknown region candidates", () => {
    const route = routeA2ATurn("对比 cn-xyz 和 cn-beijing 的 glm-5.2 首包耗时")

    expect(route.params.regions).toEqual(["cn-beijing"])
  })

  test("ignores invalid explicit clock ranges", () => {
    const route = routeA2ATurn("查询 qwen3.7-plus 25:00~26:00 的可用性")

    expect(route.params.timeRange).toBeUndefined()
    expect(route.missingParams).toContain("time_range")
  })

  test("routes throttling analysis", () => {
    const route = routeA2ATurn("查询 glm-5.2 最近15分钟的 BurstRate、RPM、TPM 和并发限流配置")

    expect(route.intent).toBe("throttling_analysis")
    expect(route.mode).toBe("fast_path")
    expect(route.prompt).toContain("incr_rate_limit")
    expect(route.prompt).toContain("short sliding window")
    expect(route.prompt).toMatch(/Resolved time range: from_epoch=\d+, to_epoch=\d+/)
    expect(route.prompt).toContain("Use exactly these epoch values")
  })

  test("guards overly wide relative ranges", () => {
    const route = routeA2ATurn("查询 glm-5.2 最近999999天的 BurstRate 限流配置")

    expect(route.prompt).toContain("outside the supported diagnostic bound")
    expect(route.prompt).toContain("Do not query")
  })

  test("uses customer-support card skills as the routing contract", () => {
    const route = routeA2ATurn("xx 模型现在是不是有问题", {
      skillId: "service_status_check",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("model_availability")
    expect(route.audience).toBe("customer")
    expect(route.profile).toBe("customer-support-diagnostics")
    expect(route.executionPolicy?.label).toBe("a2a-route:customer-support-diagnostics:model_availability")
    expect(route.executionPolicy).not.toHaveProperty("maxToolCalls")
    expect(route.prompt).toContain("customer-support answer")
    expect(route.prompt).toContain("active answer data-boundary policy")
  })

  test("customer request diagnosis retains complete Spectrum trace evidence", () => {
    const route = routeA2ATurn("排查请求 6c5f9de0-85e6-4744-935b-7e351860f8ae", {
      skillId: "request_error_triage",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.audience).toBe("customer")
    expect(route.prompt).toContain("fast_mode=false and merge_log=true")
    expect(route.prompt).not.toContain("fast_mode=true")
    expect(route.prompt).toContain("every independent trace_request tool call together in the same assistant turn")
    expect(route.prompt).toContain("Do not call raw sls_query")
    expect(route.prompt).toContain("If the wrapper result is saved because it is too large")
    expect(route.prompt).toContain("Name a client, proxy, workflow or platform component as the initiator only")
    expect(route.executionPolicy?.allowedToolCapabilities).toContain("trace_request")
    expect(route.executionPolicy?.allowedToolCapabilities).toContain("uni_trace")
    expect(route.executionPolicy?.deniedToolCapabilities).toContain("sls_query")
    expect(route.executionPolicy?.allowedTools).toEqual(["Bash", "Read", "Grep", "Glob"])
    expect(route.executionPolicy?.toolResultReadOnly).toBe(true)
    expect(route.executionPolicy?.maxToolResultReadCalls).toBe(2)
    expect(route.executionPolicy?.knowledgeReadOnly).toBe(true)
    expect(route.executionPolicy?.maxKnowledgeReadCalls).toBe(2)
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("trace_request")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({ fast_mode: false, merge_log: true })
    expect(route.executionPolicy?.effort).toBe("low")
    expect(route.prompt).toContain("one exact Grep")
    expect(route.prompt).toContain("/loopat/context/knowledge")
    expect(route.prompt).toContain("specific remediation is unverified")
    expect(route.prompt).toContain("ClientDisconnect and LastPacketFailure as downstream observations")
    expect(route.prompt).toContain("abnormal node with the greatest duration")
    expect(route.prompt).toContain("first 10 raw log entries")
    expect(route.prompt).toContain("never query keys afterward")
    expect(route.prompt).toContain("After the second current-loop tool-result Bash/Read/Grep/Glob call")
    expect(route.prompt).toContain("separate two-call /loopat/context/knowledge budget remains available")
    expect(route.prompt).toContain("Successful inference nodes alone do not prove")
    expect(route.prompt).toContain("Keep the final answer focused")
    expect(route.prompt).toContain("Do not reveal internal model aliases")
    expect(route.prompt).toContain("actual serving model names")
    expect(route.prompt).toContain("serving application names/aliases")
    expect(route.prompt).toContain("Prefill/Decode worker mapping")
    expect(route.prompt).toContain("internal implementation is not externally disclosed")
    expect(route.prompt).not.toContain("300 Chinese characters")
    expect(route.prompt).toContain("发起断连的根因无法验证")
    expect(route.prompt).toContain("rather than assuming a client-side cause")
    expect(route.executionPolicy?.deniedTools).not.toContain("Bash")
    expect(route.executionPolicy?.deniedTools).not.toContain("Read")
    expect(route.executionPolicy?.deniedTools).toContain("Agent")
    expect(route.prompt).toContain("cat /current-loop/LOOP_ID/tool-results/FILE | jq 'FILTER'")
    expect(route.prompt).toContain(".log_items | to_entries")
    expect(route.prompt).toContain("at most one more jq query")
  })

  test("keeps the internal Bailian-SRE card on the internal diagnostic profile", () => {
    const route = routeA2ATurn("查看请求 6c5f9de0-85e6-4744-935b-7e351860f8ae 是否有内部重试", {
      skillId: "request_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("request_diagnosis")
    expect(route.audience).toBe("internal")
    expect(route.profile).toBe("sre-diagnostics")
    expect(route.executionPolicy).not.toHaveProperty("maxToolCalls")
    expect(route.prompt).toContain("internal SRE answer")
    expect(route.prompt).not.toContain("internal implementation is not externally disclosed")
  })

  test("uses the internal quota skill as the throttling routing contract", () => {
    const route = routeA2ATurn("分析 glm-5.2 这个账号的限制情况", {
      skillId: "quota_throttling_diagnose",
      cardName: "Bailian-SRE",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("throttling_analysis")
    expect(route.audience).toBe("internal")
    expect(route.profile).toBe("sre-diagnostics")
    expect(route.mode).toBe("fast_path")
    expect(route.executionPolicy?.label).toBe("a2a-route:sre-diagnostics:throttling_analysis")
  })

  test("customer card wins over an accidentally internal skill id", () => {
    const route = routeA2ATurn("对比 us-east-1 和 cn-beijing 的 glm-5.2 首包耗时", {
      skillId: "sls_log_query",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("ttft_comparison")
    expect(route.audience).toBe("customer")
    expect(route.profile).toBe("customer-support-diagnostics")
    expect(route.executionPolicy).not.toHaveProperty("maxToolCalls")
    expect(route.executionPolicy?.allowedToolCapabilities).toContain("trace_request")
    expect(route.executionPolicy?.allowedToolCapabilities).not.toContain("sls_query")
    expect(route.executionPolicy?.deniedToolCapabilities).toContain("sls_query")
    expect(route.prompt).toContain("Execution template: customer-safe TTFT comparison")
    expect(route.prompt).toContain("Raw SLS is not allowed")
    expect(route.prompt).toContain("Those wrappers may query SLS internally")
  })

  test("strong text intent wins over coarse customer-support skill id", () => {
    const route = routeA2ATurn("glm-5.2模型的增速限流配置", {
      skillId: "service_status_check",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("throttling_analysis")
    expect(route.audience).toBe("customer")
    expect(route.profile).toBe("customer-support-diagnostics")
    expect(route.executionPolicy).not.toHaveProperty("maxToolCalls")
  })

  test("routes model behavior help to authoritative product evidence", () => {
    const route = routeA2ATurn("FunASR 双声道为什么会把两句话合并？", {
      skillId: "model_behavior_help",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("product_behavior")
    expect(route.audience).toBe("customer")
    expect(route.prompt).toContain("Execution template: customer-safe product behavior")
    expect(route.prompt).toContain("successful request only proves execution status")
    expect(route.executionPolicy?.allowedTools).toEqual(["WebSearch", "WebFetch"])
    expect(route.executionPolicy?.deniedTools).not.toContain("WebSearch")
  })

  test("routes behavior questions with request ids to the mixed evidence path", () => {
    const id = "46705f9a-4a17-473b-b388-a78e5680032a"
    const route = routeA2ATurn(`请求 ${id} 执行成功，但 FunASR 双声道断句被合并，是什么原因？`, {
      skillId: "model_behavior_help",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("mixed")
    expect(route.params.requestIds).toEqual([id])
    expect(route.prompt).toContain("runtime plus product behavior")
    expect(route.prompt).toContain("Trace success cannot establish why")
    expect(route.prompt).toContain("fast_mode=false")
    expect(route.prompt).not.toContain("fast_mode=true")
    expect(route.executionPolicy?.allowedToolCapabilities).toContain("trace_request")
    expect(route.executionPolicy?.requiredInitialToolCapability).toBe("trace_request")
    expect(route.executionPolicy?.requiredInitialToolInput).toEqual({ fast_mode: false, merge_log: true })
    expect(route.executionPolicy?.allowedTools).toContain("WebFetch")
    expect(route.executionPolicy?.deniedToolCapabilities).toContain("sls_query")
  })

  test("routes access configuration help to versioned parameter evidence", () => {
    const route = routeA2ATurn("disfluency_removal_enabled 应该怎么设置？", {
      skillId: "access_config_help",
      cardName: "Bailian SRE Customer Support",
      profiles: ["sre"],
    })

    expect(route.intent).toBe("integration_config")
    expect(route.prompt).toContain("version-matched official parameter contract")
    expect(route.executionPolicy?.allowedTools).toEqual(["WebSearch", "WebFetch"])
  })

  test("falls back when required parameters are missing", () => {
    const route = routeA2ATurn("今天服务可用性有没有跌破 99%？")

    expect(route.intent).toBe("model_availability")
    expect(route.mode).toBe("slow_path")
    expect(route.missingParams).toEqual(["model"])
    expect(route.prompt).toContain("Missing parameters: model")
  })

  test("leaves general turns unchanged", () => {
    const text = "解释一下这个仓库的架构"
    const route = routeA2ATurn(text)

    expect(route.intent).toBe("general")
    expect(route.profile).toBe("general")
    expect(route.mode).toBe("slow_path")
    expect(route.prompt).toBe(text)
  })

  test("the policy isolates current-turn entities from prior turns", () => {
    const route = routeA2ATurn("查询 qwen3.7-plus 最近 1 小时的限流情况")

    expect(route.prompt).toContain("applies only to the current turn")
    expect(route.prompt).toContain("do not inherit model, request_id, region or time range")
  })
})
