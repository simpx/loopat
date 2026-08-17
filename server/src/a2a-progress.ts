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
    case "batch_task_status":
      return (route.params.batchIds.length > 1 ? `${route.params.batchIds.length} 个 Batch 任务` : "这个 Batch 任务")
    case "user_batch_task_summary":
      return "该用户的 Batch 任务汇总"
    case "request_diagnosis":
      return requestCount > 1 ? `${requestCount} 个请求的异常情况` : "这个请求的异常情况"
    case "ci_report_diagnosis":
      return "CI 报告中的全部失败 case 和根因"
    case "quota_request_diagnosis":
      return requestCount > 1 ? `${requestCount} 个请求的 PTU 与共享池路由` : "这个请求的 PTU 与共享池路由"
    case "model_availability":
      return "模型可用性情况"
    case "ttft_comparison":
      return "模型响应时间"
    case "throttling_analysis":
      return "限流和配额情况"
    case "product_behavior":
      return "这次产品表现"
    case "integration_config":
      return "接入和配置情况"
    case "mixed":
      return "请求和产品表现"
    default:
      return "相关问题"
  }
}

function initialDirection(route?: A2AExecutionRoute): string {
  const usUnitraceOnly = !!route
    && route.params.requestIds.length > 0
    && route.params.regions.some((region) => region === "us" || region.startsWith("us-"))
  if (usUnitraceOnly) {
    return "会先查看该区域请求的调用情况。"
  }
  switch (route?.intent) {
    case "batch_task_status":
      return "会通过 Batch 专用状态接口核对实时进度和失败信息。"
    case "user_batch_task_summary":
      return "会通过 Batch 专用汇总接口核对该用户的实时任务分布。"
    case "request_diagnosis":
      return "会先查看请求的调用链路和返回状态。"
    case "ci_report_diagnosis":
      return "会先读取完整报告、生成失败族覆盖计划，再逐批核对请求链路与 runtime 版本。"
    case "quota_request_diagnosis":
      return "会先定位调用链路，再从精确请求日志核对 PTU 溢出决策和原因。"
    case "model_availability":
      return "会查看请求成功情况、错误分布和影响时间。"
    case "ttft_comparison":
      return "会对比首次响应时间和关键执行阶段。"
    case "throttling_analysis":
      return "会查看流量和限流情况。"
    case "product_behavior":
      return "会结合对应版本的产品说明核对现象。"
    case "integration_config":
      return "会核对当前 API、模型和版本的参数说明。"
    case "mixed":
      return "会分别查看调用情况和相关产品规则。"
    default:
      return "会整理相关信息。"
  }
}

function estimatedDuration(route?: A2AExecutionRoute): string {
  const requestCount = route?.params.requestIds.length ?? 0
  if (route?.intent === "ci_report_diagnosis") return "约 5～15 分钟"
  if (["request_diagnosis", "quota_request_diagnosis"].includes(route?.intent ?? "") && requestCount > 5) return "约 3～8 分钟"
  if (["request_diagnosis", "quota_request_diagnosis"].includes(route?.intent ?? "") && requestCount > 1) return "约 2～5 分钟"
  if (route) return "约 1～3 分钟"
  return "约 1～2 分钟"
}

export function buildA2AStartProgress(route?: A2AExecutionRoute): string {
  return [
    `正在查看${diagnosisSubject(route)}。${initialDirection(route)}`,
    `预计需要${estimatedDuration(route)}。`,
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
    const labels = [...new Set(results.filter((result) => result.ok).map((result) => toolLabel(result.name)).filter((label): label is string => !!label))]
    if (succeeded === 0) {
      return "暂时没有查到更多相关信息，正在整理现有结果。\n\n"
    }

    const scope = labels.length ? labels.join("和") : "相关信息"
    return `已完成${scope}查询，正在整理结果。\n\n`
  }

  takeEvidenceFallback(): string | null {
    if (!this.diagnostic || this.evidenceEmitted) return null
    this.evidenceEmitted = true
    return "正在整理现有信息。\n\n"
  }

  takeResultProgress(): string | null {
    if (this.resultEmitted) return null
    this.resultEmitted = true
    return null
  }
}
