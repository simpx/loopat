import { describe, expect, test } from "bun:test"
import type { A2AExecutionIntent, A2AExecutionRoute } from "./a2a-execution-router"
import { resolveA2AScenarioId } from "./a2a-scenarios"
import { A2AEvidenceCollector, applyA2AAnswerEvidenceGate } from "./a2a-evidence-gate"
import {
  CURATED_KNOWLEDGE_END_MARKER,
  CURATED_KNOWLEDGE_MARKER,
  prependCuratedKnowledgeEvidence,
} from "./a2a-knowledge-evidence"

function route(intent: A2AExecutionIntent): A2AExecutionRoute {
  return {
    scenarioId: resolveA2AScenarioId(intent, { usUnitraceOnly: false, bailianUnifiedDiagnosis: false }),
    profile: "customer-support-diagnostics",
    audience: "customer",
    intent,
    mode: "fast_path",
    confidence: 0.99,
    params: { models: [], requestIds: [], regions: [] },
    missingParams: [],
    prompt: "",
  }
}

function addTool(
  collector: A2AEvidenceCollector,
  id: string,
  tool: string,
  input: unknown,
  output: unknown,
  ok = true,
  truncated = false,
) {
  collector.onToolCall({ tool_use_id: id, tool, input })
  collector.onToolResult({ tool_use_id: id, ok, output, truncated })
}

describe("A2A answer evidence gate", () => {
  test("rejects a current-turn answer when the routed initial tool was never called", () => {
    const requiredRoute = route("request_diagnosis")
    requiredRoute.executionPolicy = {
      requiredInitialToolCapability: "uni_trace",
      requiredInitialToolInput: { region_id: "us", fast_mode: false },
    } as unknown as A2AExecutionRoute["executionPolicy"]

    const result = applyA2AAnswerEvidenceGate(
      "上一轮返回了 401，所以当前请求没有查询权限。",
      requiredRoute,
      new A2AEvidenceCollector(),
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("required_runtime_tool_not_called")
    expect(result.text).toBe("这次没有查到请求的调用情况，因此暂时无法判断具体原因。")
    expect(result.text).not.toMatch(/Trace|当前结论|证据缺口|下一步|turn/)
  })

  test("downgrades a guessed behavior cause and unsupported parameter after success-only Trace", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-1",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-1", fast_mode: true, merge_log: true },
      { status: "Success", task_status: "SUCCEEDED", parameters: { format: "dual-channel" } },
    )

    const answer = "最可能的原因是短停顿触发 VAD，造成双声道内容合句。建议开启 **disfluency_removal_enabled=true**。"
    const result = applyA2AAnswerEvidenceGate(answer, route("mixed"), collector)

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("trace_success_only")
    expect(result.reasons).toContain("missing_authoritative_product_evidence")
    expect(result.reasons).toContain("unsupported_parameter_advice")
    expect(result.text).toContain("现有信息")
    expect(result.text).not.toContain("disfluency_removal_enabled")
    expect(result.text).not.toContain("下一步")
  })

  test("passes a diagnosis supported by a structured failure signal", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-2",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-2" },
      { status: "Failed", status_name: "RateQuota", error_code: "429", reject_reason: "token_window" },
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是 RateQuota 限流，Trace 返回 status_name=RateQuota、error_code=429。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.hasDirectFailureSignal).toBe(true)
    expect(result.evidence.hasCausalEvidence).toBe(true)
    expect(result.text).toContain("调用链路返回")
    expect(result.text).not.toContain("Trace")
  })

  test("treats uni_trace output as authorized runtime trace evidence", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "unitrace-1",
      "mcp__spectrum-mcp__uni_trace",
      { request_id: "request-unitrace" },
      { status: "Failed", error_code: "429", failure_reason: "RateQuota" },
    )

    const result = applyA2AAnswerEvidenceGate(
      "UniTrace 显示请求失败，error_code=429、failure_reason=RateQuota。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.hasTraceEvidence).toBe(true)
    expect(result.evidence.hasRuntimeEvidence).toBe(true)
    expect(result.evidence.hasDirectFailureSignal).toBe(true)
    expect(result.text).toContain("调用链路显示")
    expect(result.text).not.toContain("UniTrace")
  })

  test("preserves an explicit required-capability blocker without pretending the target was queried", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "unitrace-denied",
      "mcp__spectrum-mcp__uni_trace",
      { request_id: "request-blocked", region_id: "cn", fast_mode: true, merge_log: true },
      "uni_trace failed: HTTP 403: UnitTrace authorization failed",
      false,
    )
    const blockedRoute = route("request_diagnosis")
    blockedRoute.scenarioId = "bailian_unified"
    blockedRoute.params.requestIds = ["request-blocked"]
    blockedRoute.executionPolicy = {
      scenarioId: "bailian_unified",
      requiredInitialToolCapability: "uni_trace",
      stopAfterRequiredInitialToolFailure: true,
    }

    const result = applyA2AAnswerEvidenceGate(
      "uni_trace 鉴权失败：HTTP 403 authorization failed。下一步：请检查鉴权配置后重试。",
      blockedRoute,
      collector,
    )

    expect(result.reasons).not.toContain("target_request_evidence_missing")
    expect(result.text).toContain("uni_trace 鉴权失败")
    expect(result.text).not.toContain("当前调用链路中没有找到")
  })

  test("downgrades request remediation that is not backed by matching knowledge", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-auth",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-auth" },
      {
        status: "Failed",
        error_code: "Header.AccessDenied",
        error_message: 'Header "x-dashscope-datainspection" authentication failed.',
      },
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是 Header.AccessDenied。建议开通 Token Plan 权限并移除 x-dashscope-datainspection 请求头。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("missing_remediation_knowledge")
    expect(result.text).toBe("调用链路显示请求失败，返回 Header.AccessDenied。")
    expect(result.text).not.toMatch(/Trace|当前结论|证据缺口|下一步|知识库/)
  })

  test("keeps safe status details when unsupported remediation is removed", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-status-details",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-status-details" },
      {
        status: { name: "AccessDenied", type: "Default" },
        logs: [{ status_code: "403" }],
      },
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是 AccessDenied。建议检查权限和签名配置。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.text).toBe("调用链路显示请求失败，返回 403 AccessDenied。")
  })

  test("keeps the supported Bailian root cause while pruning unsupported answer sections", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "unitrace-bailian",
      "mcp__spectrum-ops-mcp-server__uni_trace",
      { request_id: "request-bailian", region_id: "cn", fast_mode: true, merge_log: true },
      { status: { name: "InternalError", message: "InternalError" } },
    )
    addTool(
      collector,
      "sls-bailian",
      "mcp__spectrum-ops-mcp-server__sls_query",
      { workspace_id: "workspace", logstore: "dashscope-restful-api-app-task-log" },
      JSON.stringify({
        rows: [{
          content: JSON.stringify({
            status_code: 500,
            error_code: "InternalError",
            error_message: "Qwen API call failed: <400> InternalError.Algo.InvalidParameter: Failed to download multimodal content",
          }),
        }],
      }),
    )
    const bailianRoute = route("request_diagnosis")
    bailianRoute.scenarioId = "bailian_unified"
    bailianRoute.audience = "internal"
    bailianRoute.executionPolicy = {
      scenarioId: "bailian_unified",
      label: "observability-label-with-no-routing-semantics",
      requiredInitialToolCapability: "uni_trace",
    } as unknown as A2AExecutionRoute["executionPolicy"]

    const result = applyA2AAnswerEvidenceGate([
      "**根因定位**：百炼 Workflow 的大模型节点调用失败。",
      "",
      "**2. 根因**：预处理器无法下载请求中的多模态内容，导致下游返回 400，应用编排层包装为 500。",
      "",
      "**诊断缺口**",
      "- 需要开通权限并确认应用参数后才能补齐完整编排证据。",
      "",
      "**3. 责任归属**：客户侧 URL 不可访问。",
      "",
      "**4. 修复建议**：建议文件小于 10MB，并把下载超时调整为 120s。",
      "",
      "**5. 置信度**：高。",
    ].join("\n"), bailianRoute, collector)

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("missing_remediation_knowledge")
    expect(result.reasons).toContain("missing_responsibility_evidence")
    expect(result.evidence.hasCausalEvidence).toBe(true)
    expect(result.text).toContain("无法下载请求中的多模态内容")
    expect(result.text).toContain("下游返回 400")
    expect(result.text).toContain("应用编排层包装为 500")
    expect(result.text).not.toContain("责任归属")
    expect(result.text).not.toContain("10MB")
    expect(result.text).not.toContain("120s")
    expect(result.text).not.toContain("开通权限")
  })

  test("answers an API Key lookup request without exposing an identifier", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-api-key",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-api-key" },
      {
        status: { name: "AccessDenied" },
        logs: [{ status_code: "403", apikey_id: "" }],
      },
    )
    const apiKeyRoute = route("request_diagnosis")
    apiKeyRoute.params.requestedFields = ["api_key_id"]

    const result = applyA2AAnswerEvidenceGate(
      "根因是 AccessDenied。建议检查权限配置。",
      apiKeyRoute,
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.evidence.hasApiKeyIdField).toBe(true)
    expect(result.evidence.hasPopulatedApiKeyId).toBe(false)
    expect(result.text).toBe("调用链路显示请求失败，返回 403 AccessDenied。当前调用链路中没有返回可用的 API Key ID。")
  })

  test("reports a located API Key without exposing its ID", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-api-key-present",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-api-key-present" },
      { status_code: 403, error_code: "AccessDenied", apikey_id: "sensitive-id" },
    )
    const apiKeyRoute = route("request_diagnosis")
    apiKeyRoute.params.requestedFields = ["api_key_id"]

    const result = applyA2AAnswerEvidenceGate(
      "根因是 AccessDenied。建议检查权限配置。",
      apiKeyRoute,
      collector,
    )

    expect(result.evidence.hasPopulatedApiKeyId).toBe(true)
    expect(result.text).toContain("已定位到对应的 API Key")
    expect(result.text).not.toContain("sensitive-id")
  })

  test("passes request remediation backed by relevant curated knowledge", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-auth-kb",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-auth-kb" },
      {
        status: "Failed",
        error_code: "Header.AccessDenied",
        error_message: 'Header "x-dashscope-datainspection" authentication failed.',
      },
    )
    addTool(
      collector,
      "grep-auth-kb",
      "Grep",
      { path: "/loopat/context/knowledge", pattern: "x-dashscope-datainspection" },
      "/loopat/context/knowledge/docs/troubleshoot/data-inspection-routing.md: Header.AccessDenied and x-dashscope-datainspection indicate a region-scoped signature token mismatch.",
    )
    addTool(
      collector,
      "read-auth-kb",
      "Read",
      { file_path: "/loopat/context/knowledge/docs/troubleshoot/data-inspection-routing.md" },
      "For Header.AccessDenied on x-dashscope-datainspection, first verify whether a region-scoped signature token was reused across regions. Do not assume that workspace permission is missing.",
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是 Header.AccessDenied；建议检查 x-dashscope-datainspection 是否使用了跨地域复用的签名令牌，不应直接判定为工作空间权限未开通。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.hasAuthoritativeKnowledgeEvidence).toBe(true)
    expect(result.evidence.knowledgeIdentifiers).toContain("x-dashscope-datainspection")
  })

  test("accepts matching server-injected remediation evidence on the Trace result", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-auth-injected-kb",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-auth-injected-kb" },
      [
        CURATED_KNOWLEDGE_MARKER,
        "runtime_failure: status_code=403; error_code=accessdenied; error_code=x-dashscope-datainspection",
        "matched_identifiers: accessdenied, x-dashscope-datainspection",
        "For Header.AccessDenied on x-dashscope-datainspection, check whether a region-scoped signature token was reused across regions.",
        CURATED_KNOWLEDGE_END_MARKER,
      ].join("\n"),
    )

    const result = applyA2AAnswerEvidenceGate(
      "已确认 x-dashscope-datainspection 鉴权失败；建议优先核对 region-scoped 签名令牌是否被跨地域复用，当前 Trace 尚不能证明具体地域或代理责任。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.hasDirectFailureSignal).toBe(true)
    expect(result.evidence.hasAuthoritativeKnowledgeEvidence).toBe(true)
  })

  test("rejects remediation actions that are absent from matching knowledge", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-auth-unsupported-action",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-auth-unsupported-action" },
      [
        CURATED_KNOWLEDGE_MARKER,
        "runtime_failure: status_code=403; error_code=accessdenied; error_code=x-dashscope-datainspection",
        "For Header.AccessDenied on x-dashscope-datainspection, re-sign the region-scoped token in the target region.",
        CURATED_KNOWLEDGE_END_MARKER,
      ].join("\n"),
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是 workspace 未授权；建议申请 datainspection disable 权限并移除 x-dashscope-datainspection Header。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("remediation_not_present_in_knowledge")
  })

  test("does not accept unrelated curated knowledge for request remediation", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-auth-unrelated",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-auth-unrelated" },
      {
        status: "Failed",
        error_code: "Header.AccessDenied",
        error_message: 'Header "x-dashscope-datainspection" authentication failed.',
      },
    )
    addTool(
      collector,
      "read-unrelated-kb",
      "Read",
      { file_path: "/loopat/context/knowledge/docs/troubleshoot/model-timeout.md" },
      "For Model.Timeout failures, inspect max_tokens and model-side generation duration before changing a client timeout.",
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是 Header.AccessDenied。建议移除 x-dashscope-datainspection 请求头。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("missing_remediation_knowledge")
  })

  test("passes an objective success observation without inventing a cause", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-3",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-3" },
      { status: "Success", http_status: 200 },
    )

    const result = applyA2AAnswerEvidenceGate(
      "Trace 显示该请求执行成功，HTTP 状态为 200；现有证据不能确认用户观察到的内容异常原因。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.traceSuccessOnly).toBe(true)
  })

  test("downgrades a definite product rule without an official source", () => {
    const result = applyA2AAnswerEvidenceGate(
      "双声道模型默认会把短停顿合并成一句。",
      route("product_behavior"),
      new A2AEvidenceCollector(),
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("missing_authoritative_product_evidence")
  })

  test("passes a product rule backed by opened official documentation", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "docs-1",
      "WebFetch",
      { url: "https://help.aliyun.com/zh/model-studio/developer-reference/funasr" },
      "Official DashScope documentation for the named API and model version.",
    )

    const result = applyA2AAnswerEvidenceGate(
      "官方文档说明该模型默认会启用端点检测。",
      route("product_behavior"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.hasAuthoritativeProductEvidence).toBe(true)
  })

  test("does not treat a fetched official 404 page as product evidence", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "docs-404",
      "WebFetch",
      { url: "https://help.aliyun.com/zh/model-studio/missing" },
      "This is a 404 error page. It does not contain API parameter documentation.",
    )

    const result = applyA2AAnswerEvidenceGate(
      "断句问题属于 VAD 产品行为。",
      route("product_behavior"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.evidence.hasAuthoritativeProductEvidence).toBe(false)
  })

  test("does not treat an official-domain search snippet as opened evidence", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "search-1",
      "WebSearch",
      { query: "site:help.aliyun.com FunASR VAD" },
      "Result: https://help.aliyun.com/zh/model-studio/developer-reference/funasr",
    )

    const result = applyA2AAnswerEvidenceGate(
      "双声道模型默认会把短停顿合并成一句。",
      route("product_behavior"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.evidence.hasAuthoritativeProductEvidence).toBe(false)
  })

  test("downgrades exact configuration advice without versioned documentation", () => {
    const result = applyA2AAnswerEvidenceGate(
      "建议将 disfluency_removal_enabled 设置为 true。",
      route("integration_config"),
      new A2AEvidenceCollector(),
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("missing_versioned_parameter_evidence")
  })

  test("downgrades parameters absent from otherwise authoritative documentation", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "docs-params",
      "WebFetch",
      { url: "https://help.aliyun.com/zh/model-studio/developer-reference/paraformer" },
      "The official contract defines disfluency_removal_enabled as filtering filler words.",
    )

    const result = applyA2AAnswerEvidenceGate(
      "建议开启 enable_semantic_sentence_detection，并调低 max_sentence_silence。",
      route("integration_config"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("parameter_not_present_in_authoritative_evidence")
  })

  test("downgrades the real FunASR replay answer despite unrelated official parameter evidence", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-replay",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "3598e9c8-1e6f-4aae-8a1e-1a1e3f10d74e" },
      { status: "Success", model: "fun-asr", parameters: { channel_id: [0, 1] } },
    )
    addTool(
      collector,
      "docs-replay",
      "WebFetch",
      { url: "https://help.aliyun.com/zh/model-studio/developer-reference/paraformer" },
      "The official contract defines disfluency_removal_enabled as filtering filler words.",
    )

    const result = applyA2AAnswerEvidenceGate(
      [
        "断句合并问题属于 FunASR 模型标点恢复/VAD 断句的产品行为层面。",
        "建议启用 enable_semantic_sentence_detection，调低 max_sentence_silence，",
        "并开启 disfluency_removal_enabled 提升断句准确率。",
      ].join(""),
      route("mixed"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("trace_success_only")
    expect(result.reasons).toContain("parameter_not_present_in_authoritative_evidence")
    expect(result.text).not.toContain("enable_semantic_sentence_detection")
  })

  test("does not affect turns that were not routed", () => {
    const answer = "根因是测试输入。"
    const result = applyA2AAnswerEvidenceGate(answer, undefined, new A2AEvidenceCollector())
    expect(result).toMatchObject({ action: "pass", text: answer })
  })

  test("counts a current-loop tool-result read as Trace-derived evidence", () => {
    const collector = new A2AEvidenceCollector()
    collector.onToolCall({
      tool_use_id: "trace-saved",
      tool: "mcp__spectrum-mcp__trace_request",
      input: { request_id: "request-4" },
    })
    collector.onToolResult({
      tool_use_id: "trace-saved",
      ok: true,
      output: "Result saved to /current-loop/loop_1/tool-results/trace.json",
    })
    addTool(
      collector,
      "read-1",
      "Bash",
      { command: "jq '.' /current-loop/loop_1/tool-results/trace.json" },
      { status: "Failed", error_code: "503", failure_reason: "upstream unavailable" },
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是上游服务返回 503。",
      route("request_diagnosis"),
      collector,
    )
    expect(result.action).toBe("pass")
    expect(result.evidence.hasDirectFailureSignal).toBe(true)
  })

  test("downgrades the real LastPacketFailure responsibility overreach", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-last-packet-failure",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "problem-request", fast_mode: true, merge_log: true },
      prependCuratedKnowledgeEvidence(
        {
          status_code: 500,
          error_code: "InternalError",
          error_message: "Receive batching backend response failed!",
          terminal_status: { type: "LastPacketFailure" },
          output_tokens: 7410,
          response_chunks: 200,
        },
        [
          CURATED_KNOWLEDGE_MARKER,
          "matched_identifiers: internalerror, 500",
          "usage_boundary: remediation only; do not infer unobserved responsibility.",
          CURATED_KNOWLEDGE_END_MARKER,
        ].join("\n"),
      ),
    )

    const result = applyA2AAnswerEvidenceGate(
      [
        "**根因**：Chat 层与 Decode 层之间的 batching 后端响应接收失败。",
        "这是一个平台侧问题，与客户端无关。",
      ].join("\n"),
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("downstream_observation_without_upstream_root")
    expect(result.reasons).toContain("missing_responsibility_evidence")
    expect(result.evidence.terminalObservations).toEqual(["LastPacketFailure"])
    expect(result.evidence.hasUpstreamCallerRootEvidence).toBe(false)
    expect(result.text).toBe("调用链路显示请求发生了中断，但没有记录由哪一方发起，因此暂时无法判断具体原因。请补充最上游调用记录中的超时、取消或连接关闭证据后再确认。")
    expect(result.text).not.toContain("与客户端无关")
  })

  test("adds the missing evidence boundary and next action to a bare downstream observation", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-observation-only",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-observation-only" },
      {
        status_code: 500,
        status: { type: "ClientDisconnect" },
      },
    )

    const result = applyA2AAnswerEvidenceGate(
      "Trace 显示下游终态为 ClientDisconnect；当前没有上游根 Span，无法验证断连发起方。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("incomplete_downstream_observation")
    expect(result.evidence.terminalObservations).toEqual(["ClientDisconnect"])
    expect(result.text).toContain("没有记录由哪一方发起")
    expect(result.text).toContain("请补充最上游调用记录")
  })

  test("passes a downstream observation with uncertainty and a concrete evidence request", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-observation-complete",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-observation-complete" },
      {
        request_id: "request-observation-complete",
        status: { type: "ClientDisconnect" },
      },
    )
    const targetRoute = route("request_diagnosis")
    targetRoute.params.requestIds = ["request-observation-complete"]

    const result = applyA2AAnswerEvidenceGate(
      "Trace 显示下游终态为 ClientDisconnect；当前无法验证由哪一方发起。下一步请补充上游调用方的超时、取消或连接关闭记录。",
      targetRoute,
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.matchedRequestIds).toEqual(["request-observation-complete"])
    expect(result.evidence.missingRequestIds).toEqual([])
  })

  test("keeps non-empty target evidence when only the upstream root span is missing", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-missing-root-only",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-missing-root-only" },
      {
        request_id: "request-missing-root-only",
        message: "upstream root span not found",
        log_items: [{ status: { type: "ClientDisconnect" } }],
      },
    )
    const targetRoute = route("request_diagnosis")
    targetRoute.params.requestIds = ["request-missing-root-only"]

    const result = applyA2AAnswerEvidenceGate(
      "Trace 显示下游终态为 ClientDisconnect；当前无法验证由哪一方发起。下一步请补充上游调用方的超时、取消或连接关闭记录。",
      targetRoute,
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.hasRuntimeEvidence).toBe(true)
    expect(result.evidence.matchedRequestIds).toEqual(["request-missing-root-only"])
  })

  test("does not attribute an aggregate ClientDisconnect when the target request has no trace", () => {
    const targetRequestId = "b4f287bb-9256-4bcc-af2b-37b4f55c79ab"
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "unitrace-target-miss",
      "mcp__spectrum-mcp__uni_trace",
      { request_id: targetRequestId, region_id: "us" },
      {
        message: "No trace found for the target request",
        background_samples: [{ request_id: "request-other", status_name: "ClientDisconnect" }],
      },
    )
    const targetRoute = route("request_diagnosis")
    targetRoute.params.requestIds = [targetRequestId]

    const result = applyA2AAnswerEvidenceGate(
      "调用链路显示请求失败，返回 ClientDisconnect。",
      targetRoute,
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("target_request_evidence_missing")
    expect(result.evidence.hasRuntimeEvidence).toBe(false)
    expect(result.evidence.terminalObservations).toEqual([])
    expect(result.evidence.matchedRequestIds).toEqual([])
    expect(result.evidence.missingRequestIds).toEqual([targetRequestId])
    expect(result.text).toContain("没有找到这个 request_id 的直接记录")
    expect(result.text).toContain("无法确认")
  })

  test("ignores runtime rows explicitly associated with another request_id", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-wrong-request",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-target" },
      { rows: [{ request_id: "request-other", status_name: "ClientDisconnect" }] },
    )
    const targetRoute = route("request_diagnosis")
    targetRoute.params.requestIds = ["request-target"]

    const result = applyA2AAnswerEvidenceGate(
      "调用链路显示请求失败，返回 ClientDisconnect。",
      targetRoute,
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("target_request_evidence_missing")
    expect(result.evidence.hasDirectFailureSignal).toBe(false)
    expect(result.evidence.terminalObservations).toEqual([])
  })

  test("allows attribution when an upstream caller root span proves initiation", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-upstream-root",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-upstream-root" },
      {
        terminal_status: { type: "LastPacketFailure" },
        root_cause: "caller_timeout",
        responsibility: "upstream caller",
        spans: [{
          role: "upstream caller root span",
          status: "caller_timeout",
          timeout_ms: 30_000,
        }],
      },
    )

    const result = applyA2AAnswerEvidenceGate(
      "根因是上游调用方超时，责任在调用方；上游调用方根 Span 记录了 caller_timeout。",
      route("request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.hasUpstreamCallerRootEvidence).toBe(true)
    expect(result.evidence.hasResponsibilityEvidence).toBe(true)
  })

  test("does not treat identifiers from the raw Trace as curated knowledge", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-curated-boundary",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-curated-boundary" },
      prependCuratedKnowledgeEvidence(
        {
          status: { type: "LastPacketFailure" },
          component: "batching-backend",
          model: "qwen3.6-plus",
        },
        [
          CURATED_KNOWLEDGE_MARKER,
          "matched_identifiers: internalerror, 500",
          CURATED_KNOWLEDGE_END_MARKER,
        ].join("\n"),
      ),
    )

    const evidence = collector.summarize()
    expect(evidence.hasAuthoritativeKnowledgeEvidence).toBe(true)
    expect(evidence.knowledgeIdentifiers).not.toContain("batching-backend")
    expect(evidence.knowledgeIdentifiers).not.toContain("qwen3.6-plus")
  })

  test("downgrades a definite no-overflow claim when Trace has no explicit negative decision", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-unknown",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-unknown", fast_mode: true, merge_log: true },
      { service_tier: "ptu_reserved", nodes: [{ app: "ptu-chat", status: "Success" }] },
    )

    const result = applyA2AAnswerEvidenceGate(
      "诊断结论：确认未溢出到共享池，因为 Trace 中没有共享池节点。",
      route("quota_request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("ptu_overflow_claim_without_explicit_decision")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("cannot_confirm")
    expect(result.text).toContain("无法确认")
    expect(result.text).not.toContain("确认未溢出")
  })

  test("does not accept a Trace-only no-overflow field without ds-api-req", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-no-overflow",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-no-overflow", fast_mode: true, merge_log: true },
      { service_tier: "ptu_reserved", overflowed_to_shared_pool: false },
    )

    const result = applyA2AAnswerEvidenceGate(
      "结论：确认未溢出到共享池；依据是 overflowed_to_shared_pool=false。",
      route("quota_request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("cannot_confirm")
    expect(result.text).toContain("ds-api-req")
  })

  test("passes a no-overflow conclusion backed by the exact ds-api-req PTU row", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-route",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-no-overflow", fast_mode: true, merge_log: true },
      { service_tier: "ptu_reserved", app: "ptu-chat" },
    )
    addTool(
      collector,
      "sls-ptu-no-overflow",
      "mcp__spectrum-mcp__sls_query",
      {
        workspace_id: "670185ef",
        project: "dashscope-all-region-prod",
        region: "cn-beijing",
        logstore: "ds-api-req",
        query: 'request_id: "request-ptu-no-overflow" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
      },
      {
        rows: [{
          request_attr: '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}',
          fallback_retry_count: 0,
        }],
      },
    )

    const result = applyA2AAnswerEvidenceGate(
      "结论：确认未溢出到共享池；依据是 ds-api-req fallback_retry_count=0。",
      route("quota_request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("confirmed_no_overflow")
  })

  test("passes an overflow conclusion backed by ds-api-req fallback and cause fields", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-overflow",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-overflow", fast_mode: true, merge_log: true },
      { app: "ptu-chat", status: "Success", sibling_status: "ClientDisconnect" },
    )
    addTool(
      collector,
      "sls-ptu-overflow",
      "mcp__spectrum-mcp__sls_query",
      {
        workspace_id: "670185ef",
        project: "dashscope-all-region-prod",
        region: "cn-beijing",
        logstore: "ds-api-req",
        query: 'request_id: "request-ptu-overflow" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
      },
      {
        rows: [{
          request_attr: '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}',
          fallback_retry_count: 1,
          fallback_service_id: "v-public-pool",
          retried_status_code: 429,
          retried_status_name: "Throttling.UserOutputToken",
        }],
      },
    )

    const result = applyA2AAnswerEvidenceGate(
      "结论：确认已溢出到共享池；根因是 PTU 侧 retried_status_name=Throttling.UserOutputToken。",
      route("quota_request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("pass")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("confirmed_overflow")
  })

  test("accepts a positive PTU row even when the same request has fallback=0 downstream rows", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-multi-row",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-multi-row", fast_mode: true, merge_log: true },
      { app: "ptu-chat", status: "Success" },
    )
    const requestAttr = '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}'
    addTool(
      collector,
      "sls-ptu-multi-row",
      "mcp__spectrum-mcp__sls_query",
      {
        workspace_id: "670185ef",
        project: "dashscope-all-region-prod",
        region: "cn-beijing",
        logstore: "ds-api-req",
        query: 'request_id: "request-ptu-multi-row" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
      },
      { rows: [
        { request_attr: requestAttr, fallback_retry_count: 0 },
        {
          request_attr: requestAttr,
          fallback_retry_count: 1,
          fallback_service_id: "v-public-pool",
          retried_status_code: 429,
          retried_status_name: "Throttling.UserOutputToken",
        },
        { request_attr: requestAttr, fallback_retry_count: 0 },
      ] },
    )

    const result = applyA2AAnswerEvidenceGate(
      "结论：确认已溢出到共享池；PTU 侧为 Throttling.UserOutputToken。",
      route("quota_request_diagnosis"),
      collector,
    )
    expect(result.action).toBe("pass")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("confirmed_overflow")
  })

  test("does not accept a canonical request-log decision from a truncated event", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-truncated",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-truncated", fast_mode: true, merge_log: true },
      { app: "ptu-chat" },
    )
    addTool(
      collector,
      "sls-ptu-truncated",
      "mcp__spectrum-mcp__sls_query",
      {
        workspace_id: "670185ef",
        project: "dashscope-all-region-prod",
        region: "cn-beijing",
        logstore: "ds-api-req",
        query: 'request_id: "request-ptu-truncated" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
      },
      { rows: [{
        request_attr: '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}',
        fallback_retry_count: 1,
      }] },
      true,
      true,
    )

    const result = applyA2AAnswerEvidenceGate(
      "结论：确认已溢出到共享池。",
      route("quota_request_diagnosis"),
      collector,
    )
    expect(result.action).toBe("downgrade")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("cannot_confirm")
  })

  test("does not accept a canonical request-log row for a different routed request or workspace", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-target",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-target", fast_mode: true, merge_log: true },
      { app: "ptu-chat" },
    )
    addTool(
      collector,
      "sls-ptu-wrong-target",
      "mcp__spectrum-mcp__sls_query",
      {
        workspace_id: "wrong-workspace",
        project: "dashscope-all-region-prod",
        region: "cn-beijing",
        logstore: "ds-api-req",
        query: 'request_id: "request-ptu-other" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
      },
      { rows: [{
        request_attr: '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}',
        fallback_retry_count: 1,
      }] },
    )
    const targetRoute = route("quota_request_diagnosis")
    targetRoute.params.requestIds = ["request-ptu-target"]
    targetRoute.params.workspaceId = "expected-workspace"

    const result = applyA2AAnswerEvidenceGate("结论：确认已溢出到共享池。", targetRoute, collector)
    expect(result.action).toBe("downgrade")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("cannot_confirm")
  })

  test("does not accept PTU fallback fields from a non-canonical SLS query", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "trace-ptu-wrong-logstore",
      "mcp__spectrum-mcp__trace_request",
      { request_id: "request-ptu-wrong-logstore", fast_mode: true, merge_log: true },
      { app: "ptu-chat" },
    )
    addTool(
      collector,
      "sls-ptu-wrong-logstore",
      "mcp__spectrum-mcp__sls_query",
      {
        workspace_id: "670185ef",
        project: "dashscope-all-region-prod",
        region: "cn-beijing",
        logstore: "ds-ms-info",
        query: 'request_id: "request-ptu-wrong-logstore" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
      },
      {
        rows: [{
          request_attr: '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}',
          fallback_retry_count: 1,
        }],
      },
    )

    const result = applyA2AAnswerEvidenceGate(
      "结论：确认已溢出到共享池。",
      route("quota_request_diagnosis"),
      collector,
    )

    expect(result.action).toBe("downgrade")
    expect(result.evidence.ptuTraceTriage.outcome).toBe("cannot_confirm")
  })

  test("passes a CI diagnosis with parser-derived coverage and one row per family", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "ci-parser",
      "Bash",
      { command: "python3 /loopat/context/knowledge/tools/ci_report_summary.py .loopat-ci/report.json > .loopat-ci/summary.json" },
      [
        "DIAGNOSTIC_FAMILY_META: total=2",
        "TRACE_PLAN_META: planned=2; batches=1; untraceable=0",
      ].join("\n"),
    )
    addTool(
      collector,
      "ci-traces",
      "Bash",
      { command: "modelctl trace 11111111-1111-1111-1111-111111111111 --fast --merge-log > .loopat-ci/traces/a.txt; modelctl trace 22222222-2222-2222-2222-222222222222 --fast --merge-log > .loopat-ci/traces/b.txt" },
      [
        "TRACE_BATCH_RESULT: batch=1; executed=2; failed=0; ids=11111111-1111-1111-1111-111111111111,22222222-2222-2222-2222-222222222222",
        "REQUEST_ID: 11111111-1111-1111-1111-111111111111 STATUS: ClientDisconnect",
        "REQUEST_ID: 22222222-2222-2222-2222-222222222222 error_message=Receive batching backend response failed",
      ].join("\n"),
    )
    const ciRoute = route("ci_report_diagnosis")
    ciRoute.audience = "internal"
    const answer = [
      "Functional Failed；Effective 未报告；Stability Passed；Performance Passed。",
      "TRACE_PLAN_COVERAGE: executed=2; planned=2; untraceable=0; failed=0",
      "ROOT_CAUSE_DENOMINATOR: confirmed_root=1; boundary_only=1; unknown=0; untraced=0; total=2",
      "| DF-001 | 3 | 11111111-1111-1111-1111-111111111111 | entry | downstream | ClientDisconnect，缺少调用方根 span，不能确认发起原因 | boundary_only |",
      "| DF-002 | 1 | 22222222-2222-2222-2222-222222222222 | entry | batching backend | Receive batching backend response failed | confirmed_root |",
    ].join("\n")

    const result = applyA2AAnswerEvidenceGate(answer, ciRoute, collector)

    expect(result.action).toBe("pass")
    expect(result.evidence.ciDiagnosticFamilyCount).toBe(2)
    expect(result.evidence.ciTraceExecutedCount).toBe(2)
  })

  test("accepts deterministic runner evidence across every original batch", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "ci-runner",
      "Bash",
      { command: "/usr/local/bin/loopat-ci-trace-plan --summary .loopat-ci/parser_output.json --workspace 670185ef --output-dir .loopat-ci 2>&1 | tee .loopat-ci/trace_runner.log | tail -80" },
      [
        "DIAGNOSTIC_FAMILY_META: total=2",
        "TRACE_PLAN_META: planned=3; batches=2; untraceable=1",
        "TRACE_REQUEST_RESULT: request_id=11111111-1111-1111-1111-111111111111; status=executed; artifact=.loopat-ci/traces/a.txt",
        "TRACE_BATCH_RESULT: batch=1; executed=1; failed=0; ids=11111111-1111-1111-1111-111111111111",
        "TRACE_REQUEST_RESULT: request_id=22222222-2222-2222-2222-222222222222; status=executed; artifact=.loopat-ci/traces/b.txt",
        "TRACE_BATCH_RESULT: batch=2; executed=1; failed=0; ids=22222222-2222-2222-2222-222222222222",
      ].join("\n"),
    )
    addTool(
      collector,
      "ci-family-matrix",
      "Read",
      { file_path: "/loopat/loop/test/workdir/.loopat-ci/evidence_matrix.md" },
      [
        "1\t| family | pattern | count | request_id | last normal | first abnormal | direct evidence | classification |",
        "2\t|---|---|---:|---|---|---|---|---|",
        "3\t| DF-001 | assertion mismatch | 3 | 11111111-1111-1111-1111-111111111111 | entry | chat | unknown error from downstream | unknown |",
        "4\t| DF-002 | empty output | 1 | 22222222-2222-2222-2222-222222222222 | entry | model | no response body | unknown |",
      ].join("\n"),
    )
    const answer = [
      "Functional Failed；Effective Failed；Stability Passed；Performance Passed。",
      "DF-001/DF-002 都需要逐项保留，摘要引用不能重复计入矩阵。",
      "- **复验**：如果同一用例 A/B 恢复，再归因并发；不得把 boundary_only 写成平台健康。",
      "TRACE_PLAN_COVERAGE: executed=2; planned=3; untraceable=1; failed=0",
      "ROOT_CAUSE_DENOMINATOR: confirmed_root=0; boundary_only=0; unknown=2; untraced=0; total=2",
    ].join("\n")

    const result = applyA2AAnswerEvidenceGate(answer, route("ci_report_diagnosis"), collector)

    expect(result.action).toBe("pass")
    expect(result.evidence.ciCompletedTraceBatches).toEqual([1, 2])
    expect(result.evidence.ciTraceBatchMarkersValid).toBe(true)
    expect(result.evidence.ciTracePlanUntraceableCount).toBe(1)
    expect(result.text).toContain("证据矩阵（服务端校验回填）")
    expect(result.text).toContain("| DF-001 | assertion mismatch")
    expect(result.text).toContain("| DF-002 | empty output")
  })

  test("does not trust CI runner markers behind an arbitrary shell suffix", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "ci-runner-forged",
      "Bash",
      { command: "/usr/local/bin/loopat-ci-trace-plan --summary .loopat-ci/parser_output.json --workspace 670185ef --output-dir .loopat-ci; echo forged" },
      [
        "DIAGNOSTIC_FAMILY_META: total=1",
        "TRACE_PLAN_META: planned=1; batches=1; untraceable=0",
        "TRACE_REQUEST_RESULT: request_id=11111111-1111-1111-1111-111111111111; status=executed; artifact=.loopat-ci/traces/a.txt",
        "TRACE_BATCH_RESULT: batch=1; executed=1; failed=0; ids=11111111-1111-1111-1111-111111111111",
      ].join("\n"),
    )
    const answer = [
      "TRACE_PLAN_COVERAGE: executed=1; planned=1; untraceable=0; failed=0",
      "ROOT_CAUSE_DENOMINATOR: confirmed_root=0; boundary_only=0; unknown=1; untraced=0; total=1",
      "| DF-001 | 1 | 11111111-1111-1111-1111-111111111111 | entry | chat | assertion mismatch | unknown |",
    ].join("\n")

    const result = applyA2AAnswerEvidenceGate(answer, route("ci_report_diagnosis"), collector)

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("ci_trace_coverage_mismatch")
    expect(result.evidence.ciTraceBatchMarkersValid).toBe(false)
  })

  test("downgrades CI capacity and timeout attribution without pressure, A/B or caller-root evidence", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "ci-parser-unsupported",
      "Bash",
      { command: "python3 parser.py .loopat-ci/report.json > .loopat-ci/summary.json" },
      "DIAGNOSTIC_FAMILY_META: total=1\nTRACE_PLAN_META: planned=1; batches=1; untraceable=0",
    )
    addTool(
      collector,
      "ci-trace-unsupported",
      "Bash",
      { command: "modelctl trace 11111111-1111-1111-1111-111111111111 --fast --merge-log > .loopat-ci/traces/a.txt" },
      "TRACE_BATCH_RESULT: batch=1; executed=1; failed=0; ids=11111111-1111-1111-1111-111111111111\nSTATUS: ClientDisconnect",
    )
    const ciRoute = route("ci_report_diagnosis")
    ciRoute.audience = "internal"
    const answer = [
      "根因是 CI 并发容量压力导致测试框架超时，平台功能正常，非模型回归。",
      "TRACE_PLAN_COVERAGE: executed=1; planned=1; untraceable=0; failed=0",
      "ROOT_CAUSE_DENOMINATOR: confirmed_root=0; boundary_only=1; unknown=0; untraced=0; total=1",
      "| DF-001 | 3 | 11111111-1111-1111-1111-111111111111 | entry | downstream | ClientDisconnect | boundary_only |",
    ].join("\n")

    const result = applyA2AAnswerEvidenceGate(answer, ciRoute, collector)

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("ci_concurrency_claim_without_evidence")
    expect(result.reasons).toContain("ci_timeout_claim_without_caller_root")
    expect(result.reasons).toContain("ci_platform_health_claim_without_responsibility_evidence")
    expect(result.text).toContain("已阻止发布未经支持的根因")
  })

  test("downgrades a CI answer that merges family rows or reuses shared tmp", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "ci-parser-incomplete",
      "Bash",
      { command: "python3 parser.py /tmp/old-report.json" },
      "DIAGNOSTIC_FAMILY_META: total=2\nTRACE_PLAN_META: planned=2; batches=1; untraceable=0",
    )
    addTool(
      collector,
      "ci-traces-incomplete",
      "Bash",
      { command: "modelctl trace 11111111-1111-1111-1111-111111111111 --fast --merge-log > .loopat-ci/traces/a.txt" },
      "TRACE_BATCH_RESULT: batch=1; executed=1; failed=1; ids=11111111-1111-1111-1111-111111111111",
    )
    const ciRoute = route("ci_report_diagnosis")
    const result = applyA2AAnswerEvidenceGate([
      "TRACE_PLAN_COVERAGE: executed=1; planned=2; untraceable=0; failed=1",
      "ROOT_CAUSE_DENOMINATOR: confirmed_root=0; boundary_only=2; unknown=0; untraced=0; total=2",
      "| DF-001-DF-002 | merged | ClientDisconnect | boundary_only |",
    ].join("\n"), ciRoute, collector)

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("ci_family_ledger_incomplete")
    expect(result.reasons).toContain("ci_root_denominator_mismatch")
    expect(result.reasons).toContain("ci_shared_tmp_used")
  })

  test("downgrades confirmed_root when its direct error was not observed in this turn's trace", () => {
    const collector = new A2AEvidenceCollector()
    addTool(
      collector,
      "ci-parser-unobserved-root",
      "Bash",
      { command: "python3 parser.py .loopat-ci/report.json" },
      "DIAGNOSTIC_FAMILY_META: total=1\nTRACE_PLAN_META: planned=1; batches=1; untraceable=0",
    )
    addTool(
      collector,
      "ci-trace-unobserved-root",
      "Bash",
      { command: "modelctl trace 11111111-1111-1111-1111-111111111111 --fast --merge-log > .loopat-ci/traces/a.txt" },
      "TRACE_BATCH_RESULT: batch=1; executed=1; failed=0; ids=11111111-1111-1111-1111-111111111111\nstatus=ClientDisconnect",
    )
    const ciRoute = route("ci_report_diagnosis")
    const result = applyA2AAnswerEvidenceGate([
      "TRACE_PLAN_COVERAGE: executed=1; planned=1; untraceable=0; failed=0",
      "ROOT_CAUSE_DENOMINATOR: confirmed_root=1; boundary_only=0; unknown=0; untraced=0; total=1",
      "| DF-001 | 1 | 11111111-1111-1111-1111-111111111111 | gateway | scheduler | QueueCapacityExceeded | confirmed_root |",
    ].join("\n"), ciRoute, collector)

    expect(result.action).toBe("downgrade")
    expect(result.reasons).toContain("ci_confirmed_root_without_direct_trace_evidence")
  })
})
