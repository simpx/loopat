import type { A2AExecutionRoute } from "./a2a-execution-router"

type ToolResult = {
  name: string
  ok?: boolean
}

const TOOL_LABELS: Array<[RegExp, string]> = [
  [/(?:^|__)(?:trace_(?:request|query)|uni_trace)$/i, "请求链路"],
  [/(?:deployment_(?:traffic|latency|errors)|inference_metrics|metrics)$/i, "运行指标"],
  [/(?:user_request_history)$/i, "请求历史"],
  [/(?:sls_query)$/i, "日志"],
  [/(?:WebSearch|WebFetch|documentation|docs?)/i, "官方产品资料"],
]

function diagnosisSubject(route?: A2AExecutionRoute): string {
  const requestCount = route?.params.requestIds.length ?? 0
  switch (route?.intent) {
    case "request_diagnosis":
      return requestCount > 1 ? `${requestCount} 个请求的异常诊断` : "请求异常诊断"
    case "model_availability":
      return "模型可用性核查"
    case "ttft_comparison":
      return "模型响应时延分析"
    case "throttling_analysis":
      return "限流与配额分析"
    case "product_behavior":
      return "产品行为核查"
    case "integration_config":
      return "接入与配置核查"
    case "mixed":
      return "请求链路与产品行为联合核查"
    default:
      return "答疑请求"
  }
}

function initialDirection(route?: A2AExecutionRoute): string {
  const usUnitraceOnly = !!route
    && route.params.requestIds.length > 0
    && route.params.regions.some((region) => region === "us" || region.startsWith("us-"))
  if (usUnitraceOnly) {
    return "属于美国区域请求，将仅通过 UniTrace 核查，不使用 SLS、其他 Trace 工具或文档查询。"
  }
  switch (route?.intent) {
    case "request_diagnosis":
      return "属于请求链路诊断，将优先核查请求 Trace、执行状态和错误信号，暂不判断具体责任方。"
    case "model_availability":
      return "属于可用性核查，将检查请求成功率、错误分布和影响时间范围。"
    case "ttft_comparison":
      return "属于响应时延分析，将对比首 Token 时延及关键执行阶段。"
    case "throttling_analysis":
      return "属于限流与配额分析，将核查流量、限流类型和生效阈值。"
    case "product_behavior":
      return "属于产品行为核查，将以版本匹配的官方规则或可复现实验作为判断依据。"
    case "integration_config":
      return "属于接入配置核查，将验证当前 API、模型和版本对应的参数契约。"
    case "mixed":
      return "同时涉及运行链路和产品行为，将分别核查 Trace 与官方规则，避免用执行成功推断模型行为。"
    default:
      return "正在识别问题类型并整理相关信息。"
  }
}

function estimatedDuration(route?: A2AExecutionRoute): string {
  const requestCount = route?.params.requestIds.length ?? 0
  if (route?.intent === "request_diagnosis" && requestCount > 5) return "约 3～8 分钟"
  if (route?.intent === "request_diagnosis" && requestCount > 1) return "约 2～5 分钟"
  if (route) return "约 1～3 分钟"
  return "约 1～2 分钟"
}

export function buildA2AStartProgress(route?: A2AExecutionRoute): string {
  return [
    "### 已开始诊断",
    "",
    `已收到：${diagnosisSubject(route)}。`,
    `初步判断：${initialDirection(route)}`,
    `预计耗时：${estimatedDuration(route)}。`,
    "",
  ].join("\n")
}

function toolLabel(name: string): string | undefined {
  return TOOL_LABELS.find(([pattern]) => pattern.test(name))?.[1]
}

export class A2AProgressTracker {
  private readonly tools = new Map<string, ToolResult>()
  private evidenceEmitted = false
  private resultEmitted = false

  constructor(private readonly diagnostic: boolean) {}

  onToolCall(data: unknown): void {
    if (!data || typeof data !== "object") return
    const record = data as Record<string, unknown>
    if (typeof record.tool_use_id !== "string") return
    this.tools.set(record.tool_use_id, {
      name: typeof record.tool === "string" ? record.tool : "unknown",
    })
  }

  onToolResult(data: unknown): void {
    if (!data || typeof data !== "object") return
    const record = data as Record<string, unknown>
    if (typeof record.tool_use_id !== "string") return
    const existing = this.tools.get(record.tool_use_id)
    this.tools.set(record.tool_use_id, {
      name: existing?.name ?? "unknown",
      ok: record.ok === true,
    })
  }

  takeEvidenceProgress(): string | null {
    if (!this.diagnostic || this.evidenceEmitted || this.tools.size === 0) return null
    const results = [...this.tools.values()]
    if (results.some((result) => result.ok === undefined)) return null
    this.evidenceEmitted = true

    const succeeded = results.filter((result) => result.ok).length
    const failed = results.length - succeeded
    const labels = [...new Set(results.filter((result) => result.ok).map((result) => toolLabel(result.name)).filter((label): label is string => !!label))]
    if (succeeded === 0) {
      return [
        "### 证据收集结束",
        "",
        `诊断查询未返回可验证证据（失败 ${failed} 项），最终结论将明确说明证据缺口和需要补充的信息。`,
        "",
      ].join("\n")
    }

    const scope = labels.length ? labels.join("、") : "诊断证据"
    const failureNote = failed ? `，另有 ${failed} 项查询失败` : ""
    return [
      "### 证据收集完成",
      "",
      `已完成${scope}核查（成功 ${succeeded} 项${failureNote}），正在基于现有证据生成诊断结论。`,
      "",
    ].join("\n")
  }

  takeEvidenceFallback(): string | null {
    if (!this.diagnostic || this.evidenceEmitted) return null
    this.evidenceEmitted = true
    return [
      "### 证据收集结束",
      "",
      "本次未执行到可用的诊断证据查询，最终结论将明确说明当前可验证范围和需要补充的信息。",
      "",
    ].join("\n")
  }

  takeResultProgress(): string | null {
    if (this.resultEmitted) return null
    this.resultEmitted = true
    return this.diagnostic ? "### 诊断结果\n\n" : "### 答疑结果\n\n"
  }
}
