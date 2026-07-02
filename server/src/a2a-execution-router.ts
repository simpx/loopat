export type A2AExecutionIntent =
  | "model_availability"
  | "request_diagnosis"
  | "ttft_comparison"
  | "throttling_analysis"
  | "general"

export type A2AExecutionRoute = {
  profile: "sre-diagnostics" | "general"
  intent: A2AExecutionIntent
  mode: "fast_path" | "slow_path"
  confidence: number
  params: {
    models: string[]
    requestIds: string[]
    regions: string[]
    timeRange?: string
  }
  missingParams: string[]
  executionPolicy?: {
    allowedSkills: string[]
    deniedTools: string[]
    allowedMcpPrefixes: string[]
    maxToolCalls: number
    label: string
  }
  prompt: string
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const MODEL_PREFIX_RE = /\b(?:qwen|glm|deepseek|llama|kimi|wan|qwq|baichuan|yi|minimax|doubao)[a-z0-9._-]*\b/gi
const REGION_RE = /\b(?:cn|us|ap|eu|me|sa)-[a-z0-9-]+\b/gi

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function extractLabeledValues(text: string, key: string): string[] {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const re = new RegExp(`^\\s*-?\\s*${escaped}\\s*:\\s*(.+)$`, "gim")
  return [...text.matchAll(re)].flatMap((match) => match[1].split(/[,\s]+/))
}

function extractLabeledRaw(text: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = text.match(new RegExp(`^\\s*-?\\s*${escaped}\\s*:\\s*(.+)$`, "im"))
  return match?.[1].trim()
}

function extractModels(text: string): string[] {
  return unique([
    ...(text.match(MODEL_PREFIX_RE) ?? []),
    ...extractLabeledValues(text, "model"),
    ...extractLabeledValues(text, "models"),
  ])
}

function extractRequestIds(text: string): string[] {
  const labeled = [
    ...extractLabeledValues(text, "request_id"),
    ...extractLabeledValues(text, "requestId"),
  ]
  return unique([...(text.match(UUID_RE) ?? []), ...labeled])
}

function extractRegions(text: string): string[] {
  return unique([
    ...(text.match(REGION_RE) ?? []),
    ...extractLabeledValues(text, "region"),
    ...extractLabeledValues(text, "regions"),
  ])
}

function extractTimeRange(text: string): string | undefined {
  const labeled = extractLabeledRaw(text, "time_window")
    ?? extractLabeledRaw(text, "timeRange")
  if (labeled) return labeled

  const explicitRange = text.match(/(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}\s*)?\d{1,2}:\d{2}\s*(?:~|～|-|—|至|到)\s*(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}\s*)?\d{1,2}:\d{2}/)
  if (explicitRange) return explicitRange[0]

  const relative = text.match(/(?:今天|今日|昨天|昨日|最近|近)\s*(?:上午|下午|晚上|\d+\s*(?:分钟|小时|天))?/)
  return relative?.[0]
}

function formatCst(date: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date)
}

function resolveRelativeRange(timeRange: string | undefined, now: Date): string | undefined {
  if (!timeRange) return undefined
  const match = timeRange.match(/(?:最近|近)\s*(\d+)\s*(分钟|小时|天)/)
  if (!match) return undefined
  const amount = Number(match[1])
  const unitMs = match[2] === "分钟" ? 60_000 : match[2] === "小时" ? 3_600_000 : 86_400_000
  const start = new Date(now.getTime() - amount * unitMs)
  return `Resolved time range: from_epoch=${Math.floor(start.getTime() / 1000)}, to_epoch=${Math.floor(now.getTime() / 1000)}; Asia/Shanghai=${formatCst(start)} ~ ${formatCst(now)}. Use exactly these epoch values for MCP calls and exactly this clock label in the answer.`
}

function classify(text: string, requestIds: string[]): { intent: A2AExecutionIntent; confidence: number } {
  const lower = text.toLowerCase()
  const has = (...terms: string[]) => terms.some((term) => lower.includes(term))

  if (has("ttft", "首包", "首 token", "首token", "first token", "first_latency", "time_to_first_token")) {
    return { intent: "ttft_comparison", confidence: 0.98 }
  }
  if (has("限流", "burst", "throttling", "rpm", "tpm", "ratequota", "allocationquota", "并发限制")) {
    return { intent: "throttling_analysis", confidence: 0.97 }
  }
  if (has("可用性", "成功率", "错误率", "跌破99", "跌破 99", "5xx率", "5xx 率")) {
    return { intent: "model_availability", confidence: 0.97 }
  }
  if (requestIds.length > 0 && has("请求", "request", "报错", "失败", "异常", "重试", "重复输出", "链路")) {
    return { intent: "request_diagnosis", confidence: 0.96 }
  }
  return { intent: "general", confidence: 0 }
}

function missingFor(intent: A2AExecutionIntent, models: string[], requestIds: string[], timeRange?: string): string[] {
  switch (intent) {
    case "model_availability":
      return [...(models.length ? [] : ["model"]), ...(timeRange ? [] : ["time_range"])]
    case "request_diagnosis":
      return requestIds.length ? [] : ["request_id"]
    case "ttft_comparison":
      return models.length ? [] : ["model"]
    case "throttling_analysis":
      return models.length ? [] : ["model"]
    default:
      return []
  }
}

const TEMPLATE_BY_INTENT: Record<Exclude<A2AExecutionIntent, "general">, string> = {
  model_availability: `
Execution template: model availability
1. Call spectrum-mcp sls_query with project=dashscope-all-region-prod, region=cn-beijing and logstore=ds-api-req unless the user explicitly selects another source.
2. Query total requests, 2xx, 4xx and 5xx concurrently; exclude replicated traffic.
3. Calculate strict success rate and server availability excluding 4xx.
4. Query 5-minute availability buckets and top status_name/status_code errors concurrently.
5. Stop when the totals, availability, time buckets and top errors are available. Return the conclusion first.
`,
  request_diagnosis: `
Execution template: request diagnosis
1. Call spectrum-mcp sls_query with project=dashscope-all-region-prod, region=cn-beijing and logstore=ds-api-req. Query every request_id first and capture model, region, status_code, status_name, retry_count and fallback_retry_count.
2. Only query ds-ms-error/ds-ms-info or Spectrum trace when the API row requires downstream evidence.
3. For retry questions, compare attempts and prompt/input evidence explicitly; do not infer retry content without logs.
4. Stop when the four user questions can be answered from evidence. Separate facts from inference.
`,
  ttft_comparison: `
Execution template: TTFT comparison
1. Call spectrum-mcp sls_query against dashscope-all-region-prod/cn-beijing. Use the verified TTFT field for the selected log source; state the logstore, field and unit.
2. Compare requested regions with input-token buckets <=8k, 8k-16k, 16k-32k and 32k-64k.
3. Run region/bucket aggregations in one query when possible and return count, avg, p50, p95 and p99.
4. Stop after the comparison table and material differences are available. Do not explore unrelated deployment data.
`,
  throttling_analysis: `
Execution template: throttling analysis
1. Call spectrum-mcp sls_query with project=dashscope-all-region-prod, region=cn-beijing and logstore=ds-api-req. Never substitute dashscope-hz-test.
2. Use indexed fields model and status_code (not http_status). Exclude replicated_v2=true and replicated=true. Query total model traffic and 429 responses; group 429 by status_name and region.
3. Inspect incr_rate_limit only for representative 429 samples needed to report request_window, token_window, request_limit, token_limit and reject_reason.
4. Distinguish BurstRate, RateQuota, AllocationQuota and concurrency; do not equate a short sliding window with RPM/TPM.
5. Stop after at most three successful queries when active limit types, effective thresholds, region distribution and the operational recommendation are available.
6. Report observed rates without calling them normal, low or acceptable unless a baseline or SLO was queried. retry_count/retry_delay in a rejected row does not prove that a retry succeeded.
7. Every causal or comparative conclusion must be supported by returned rows. Do not compare regional rates without total traffic by region, do not treat estimate_* fields as proof that a longer quota window was unsaturated, and describe retry_* only as logged metadata unless the retry attempt was traced.
`,
}

function buildPrompt(original: string, route: Omit<A2AExecutionRoute, "prompt">): string {
  if (route.intent === "general") return original
  const params = JSON.stringify(route.params)
  const now = new Date()
  const nowEpoch = Math.floor(now.getTime() / 1000)
  const nowCst = formatCst(now)
  const resolvedRelativeRange = resolveRelativeRange(route.params.timeRange, now)
  const execution = TEMPLATE_BY_INTENT[route.intent]
  const missing = route.missingParams.length
    ? `Missing parameters: ${route.missingParams.join(", ")}. Infer them only when the user supplied an unambiguous relative value; otherwise use the safest documented default and disclose it.`
    : "All required routing parameters were extracted. Do not re-discover them from prior turns."
  return `[Loopat A2A execution policy]
This policy applies only to the current turn. Treat the current message as a new case and do not inherit model, request_id, region or time range from earlier turns.
Profile: ${route.profile}; route: ${route.intent}; mode: ${route.mode}; confidence: ${route.confidence.toFixed(2)}
Extracted parameters: ${params}
Routing timestamp: epoch=${nowEpoch}; Asia/Shanghai=${nowCst}. For relative ranges, derive from_epoch/to_epoch from this timestamp exactly once. Do not apply an additional timezone offset to epoch values, and do not print a converted clock range unless it has been verified against these values.
${resolvedRelativeRange ?? ""}
${missing}
Do not use AskUserQuestion: the A2A caller cannot answer interactively.
Use the configured spectrum-mcp tools directly for SLS and trace queries. Do not invoke Skill plugins, alert parsing, CI, code search or documentation tools.
If spectrum-mcp or its credentials are unavailable, perform at most one direct MCP preflight, report the blocker, and stop. Do not search the filesystem, web or documentation for substitutes.
Run independent queries in parallel. Once the required evidence is complete, stop exploring and answer.
${execution.trim()}

[Current user request]
${original}`
}

function executionPolicyFor(intent: A2AExecutionIntent): A2AExecutionRoute["executionPolicy"] {
  if (intent === "general") return undefined
  return {
    allowedSkills: [],
    deniedTools: ["AskUserQuestion", "Agent", "Skill", "WebSearch", "WebFetch", "Glob", "Grep", "Read", "Write", "Edit", "NotebookEdit"],
    allowedMcpPrefixes: ["mcp__spectrum-mcp__"],
    maxToolCalls: 12,
    label: `a2a-route:sre-diagnostics:${intent}`,
  }
}

export function routeA2ATurn(text: string): A2AExecutionRoute {
  const models = extractModels(text)
  const requestIds = extractRequestIds(text)
  const regions = extractRegions(text)
  const timeRange = extractTimeRange(text)
  const { intent, confidence } = classify(text, requestIds)
  const missingParams = missingFor(intent, models, requestIds, timeRange)
  const profile: A2AExecutionRoute["profile"] = intent === "general" ? "general" : "sre-diagnostics"
  const mode: A2AExecutionRoute["mode"] = intent !== "general" && confidence >= 0.9 && missingParams.length === 0
    ? "fast_path"
    : "slow_path"
  const base = { profile, intent, mode, confidence, params: { models, requestIds, regions, timeRange }, missingParams, executionPolicy: executionPolicyFor(intent) }
  return { ...base, prompt: buildPrompt(text, base) }
}
