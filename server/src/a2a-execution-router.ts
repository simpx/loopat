export type A2AExecutionIntent =
  | "model_availability"
  | "request_diagnosis"
  | "ttft_comparison"
  | "throttling_analysis"
  | "general"

export type A2AExecutionAudience = "internal" | "customer" | "default"
export type A2AExecutionProfile = "sre-diagnostics" | "customer-support-diagnostics" | "general"

export type A2AExecutionRoute = {
  profile: A2AExecutionProfile
  audience: A2AExecutionAudience
  intent: A2AExecutionIntent
  mode: "fast_path" | "slow_path"
  confidence: number
  params: {
    models: string[]
    requestIds: string[]
    regions: string[]
    skillId?: string
    cardName?: string
    timeRange?: string
  }
  missingParams: string[]
  executionPolicy?: {
    allowedSkills: string[]
    allowedTools: string[]
    deniedTools: string[]
    allowedMcpPrefixes: string[]
    maxToolCalls: number
    label: string
  }
  prompt: string
}

export type A2ARoutingContext = {
  skillId?: string
  cardName?: string
  profiles?: string[]
}

const SRE_DIAGNOSTICS_PROFILE: A2AExecutionProfile = "sre-diagnostics"
const CUSTOMER_DIAGNOSTICS_PROFILE: A2AExecutionProfile = "customer-support-diagnostics"
const GENERAL_PROFILE: A2AExecutionProfile = "general"
const FAST_PATH_CONFIDENCE = 0.9
const CUSTOMER_MAX_TOOL_CALLS = 8
const INTERNAL_MAX_TOOL_CALLS = 12
const A2A_DIAGNOSTIC_TIME_ZONE = "Asia/Shanghai"
const DEFAULT_SLS_PROJECT = "dashscope-all-region-prod"
const DEFAULT_SLS_REGION = "cn-beijing"
const API_REQUEST_LOGSTORE = "ds-api-req"
const MODEL_SERVICE_ERROR_LOGSTORE = "ds-ms-error"
const MODEL_SERVICE_INFO_LOGSTORE = "ds-ms-info"
const GENERIC_REQUEST_ID_MIN_LENGTH = 24

// Supported request identifiers currently seen from DashScope API and model
// service logs. Keep these regexes narrow; broad labels are handled separately.
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const CHATCMPL_RE = /\bchatcmpl-[a-z0-9-]+\b/gi
const LABELED_REQUEST_ID_RE = /(?:request[_\s-]?id|requestid|x-request-id|请求\s*id|请求ID|请求号|请求)\s*(?:的[\u4e00-\u9fa5a-z0-9_\s-]*)?[:：]?\s*(chatcmpl-[a-z0-9-]+|[a-z0-9][a-z0-9_-]{7,}(?:-[a-z0-9_-]{2,})*)/gi
const MODEL_PREFIXES = ["qwen", "glm", "deepseek", "llama", "kimi", "wan", "qwq", "baichuan", "yi", "minimax", "doubao"] as const
const MODEL_PREFIX_RE = new RegExp(`\\b(?:${MODEL_PREFIXES.join("|")})(?=[0-9._-])[a-z0-9._-]*\\b`, "gi")
const REGION_CANDIDATE_RE = /\b(?:cn|us|ap|eu|me|sa)-[a-z0-9-]+\b/gi
const KNOWN_REGIONS = new Set([
  "cn-qingdao",
  "cn-beijing",
  "cn-zhangjiakou",
  "cn-huhehaote",
  "cn-wulanchabu",
  "cn-hangzhou",
  "cn-shanghai",
  "cn-shenzhen",
  "cn-heyuan",
  "cn-guangzhou",
  "cn-chengdu",
  "cn-hongkong",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-southeast-3",
  "ap-southeast-5",
  "ap-southeast-6",
  "ap-southeast-7",
  "ap-southeast-8",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-south-1",
  "ap-east-1",
  "us-east-1",
  "us-west-1",
  "eu-central-1",
  "eu-west-1",
  "me-east-1",
  "me-central-1",
  "sa-east-1",
])
const EXPLICIT_TIME_RANGE_RE = /(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}\s*)?(\d{1,2}):(\d{2})\s*(?:~|～|-|—|至|到)\s*(?:20\d{2}[-/]\d{1,2}[-/]\d{1,2}\s*)?(\d{1,2}):(\d{2})/
const MAX_LABELED_MATCHES = 50
const MAX_RELATIVE_MINUTES = 60 * 24 * 365
const MAX_RELATIVE_HOURS = 24 * 365
const MAX_RELATIVE_DAYS = 365

const CUSTOMER_SUPPORT_SKILLS = new Set([
  "request_error_triage",
  "model_behavior_help",
  "access_config_help",
  "platform_concept_qa",
  "service_status_check",
])

const INTERNAL_SRE_SKILLS = new Set([
  "request_diagnose",
  "pipeline_diagnose",
  "resource_pool_status",
  "sls_log_query",
  "ops_knowledge",
  "transfer_task_diagnose",
  "incident_triage",
  "spectrum_oncall_triage",
  "spectrum_trace_analysis",
  "troubleshoot_finetune_pre",
])

const SKILL_INTENTS: Record<string, A2AExecutionIntent | "classify"> = {
  request_diagnose: "request_diagnosis",
  request_error_triage: "request_diagnosis",
  spectrum_trace_analysis: "request_diagnosis",
  service_status_check: "model_availability",
  sls_log_query: "classify",
  incident_triage: "classify",
  model_behavior_help: "classify",
  access_config_help: "general",
  platform_concept_qa: "general",
  ops_knowledge: "general",
  pipeline_diagnose: "general",
  resource_pool_status: "general",
  transfer_task_diagnose: "general",
  spectrum_oncall_triage: "general",
  troubleshoot_finetune_pre: "general",
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function isKnownRegion(region: string): boolean {
  const normalized = region.toLowerCase()
  return KNOWN_REGIONS.has(normalized)
    || /^cn-[a-z0-9-]+-finance-\d+$/.test(normalized)
    || /^cn-[a-z0-9-]+-gov-\d+$/.test(normalized)
}

function validClock(hour: string, minute: string): boolean {
  const h = Number(hour)
  const m = Number(minute)
  return Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59
}

function extractLabeledValues(text: string, key: string): string[] {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const re = new RegExp(`^\\s*-?\\s*${escaped}\\s*:\\s*(.+)$`, "gim")
  return [...text.matchAll(re)].slice(0, MAX_LABELED_MATCHES).flatMap((match) => match[1].split(/[,\s]+/))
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
  const isLikelyRequestId = (value: string) => {
    const trimmed = value.trim()
    if (/^(?:x-?request-?id|request[_\s-]?id|requestid)$/i.test(trimmed)) return false
    if (!/^[a-z0-9_-]+$/i.test(trimmed)) return false
    if (/^chatcmpl-[a-z0-9-]{16,}$/i.test(trimmed)) return true
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return true
    return trimmed.length >= GENERIC_REQUEST_ID_MIN_LENGTH && trimmed.includes("-") && /[a-z]/i.test(trimmed) && /\d/.test(trimmed)
  }
  const chatCompletions = text.match(CHATCMPL_RE) ?? []
  const uuids = (text.match(UUID_RE) ?? []).filter((uuid) => !chatCompletions.some((id) => id.includes(uuid)))
  const labeled = [
    ...extractLabeledValues(text, "request_id"),
    ...extractLabeledValues(text, "requestId"),
    ...extractLabeledValues(text, "request id"),
    ...extractLabeledValues(text, "requestid"),
    ...extractLabeledValues(text, "x-request-id"),
  ].filter(isLikelyRequestId)
  const inline = [...text.matchAll(LABELED_REQUEST_ID_RE)].map((match) => match[1]).filter(isLikelyRequestId)
  return unique([...chatCompletions, ...uuids, ...labeled, ...inline])
}

function extractRegions(text: string): string[] {
  return unique([
    ...(text.match(REGION_CANDIDATE_RE) ?? []),
    ...extractLabeledValues(text, "region"),
    ...extractLabeledValues(text, "regions"),
  ].filter(isKnownRegion))
}

function extractTimeRange(text: string): string | undefined {
  const labeled = extractLabeledRaw(text, "time_window")
    ?? extractLabeledRaw(text, "timeRange")
  if (labeled) return labeled

  const explicitRange = text.match(EXPLICIT_TIME_RANGE_RE)
  if (explicitRange && validClock(explicitRange[1], explicitRange[2]) && validClock(explicitRange[3], explicitRange[4])) return explicitRange[0]

  const relative = text.match(/(?:今天|今日|昨天|昨日|最近|近)\s*(?:上午|下午|晚上|\d+\s*(?:分钟|小时|天))?/)
  return relative?.[0]
}

function formatCst(date: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: A2A_DIAGNOSTIC_TIME_ZONE,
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
  const maxAmount = match[2] === "分钟" ? MAX_RELATIVE_MINUTES : match[2] === "小时" ? MAX_RELATIVE_HOURS : MAX_RELATIVE_DAYS
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > maxAmount) {
    return `Relative time range "${timeRange}" is outside the supported diagnostic bound (${MAX_RELATIVE_DAYS} days max). Do not query; answer that the caller must provide a narrower time range.`
  }
  const unitMs = match[2] === "分钟" ? 60_000 : match[2] === "小时" ? 3_600_000 : 86_400_000
  const start = new Date(now.getTime() - amount * unitMs)
  return `Resolved time range: from_epoch=${Math.floor(start.getTime() / 1000)}, to_epoch=${Math.floor(now.getTime() / 1000)}; ${A2A_DIAGNOSTIC_TIME_ZONE}=${formatCst(start)} ~ ${formatCst(now)}. Use exactly these epoch values for MCP calls and exactly this clock label in the answer.`
}

function normalizeSkillId(skillId: string | undefined): string | undefined {
  const normalized = skillId?.trim()
  return normalized || undefined
}

function inferAudience(context: A2ARoutingContext): A2AExecutionAudience {
  const cardName = context.cardName?.toLowerCase() ?? ""
  if (cardName.includes("customer support") || cardName.includes("对客") || cardName.includes("customer")) return "customer"
  if (cardName.includes("bailian-sre") || cardName.includes("sre")) return "internal"

  const skillId = normalizeSkillId(context.skillId)
  if (skillId && CUSTOMER_SUPPORT_SKILLS.has(skillId)) return "customer"
  if (skillId && INTERNAL_SRE_SKILLS.has(skillId)) return "internal"

  const profiles = context.profiles ?? []
  if (profiles.some((profile) => /customer|support|对客/i.test(profile))) return "customer"
  if (profiles.some((profile) => /^sre$/i.test(profile))) return "internal"
  return "default"
}

function classify(text: string, requestIds: string[], skillId: string | undefined): { intent: A2AExecutionIntent; confidence: number } {
  const skillIntent = skillId ? SKILL_INTENTS[skillId] : undefined

  const lower = text.toLowerCase()
  const has = (...terms: string[]) => terms.some((term) => lower.includes(term))

  // Strong request semantics beat coarse Agent Card skill ids. Customer-facing
  // cards intentionally keep skills broad, so a service_status_check turn may
  // still ask for throttling or TTFT diagnostics.
  if (
    requestIds.length > 0
    && has("请求", "request", "request_id", "requestid", "x-request-id", "报错", "失败", "异常", "重试", "重复输出", "链路", "耗时", "首包", "限流", "拦截", "status", "原因")
  ) {
    return { intent: "request_diagnosis", confidence: 0.96 }
  }
  if (has("ttft", "首包", "首 token", "首token", "first token", "first_latency", "time_to_first_token")) {
    return { intent: "ttft_comparison", confidence: 0.98 }
  }
  if (has("限流", "burst", "throttling", "rpm", "tpm", "ratequota", "allocationquota", "并发限制")) {
    return { intent: "throttling_analysis", confidence: 0.97 }
  }
  if (has("可用性", "成功率", "错误率", "跌破99", "跌破 99", "5xx率", "5xx 率")) {
    return { intent: "model_availability", confidence: 0.97 }
  }
  if (skillIntent === "classify" && requestIds.length > 0) {
    return { intent: "request_diagnosis", confidence: 0.92 }
  }
  if (skillIntent && skillIntent !== "classify") {
    return { intent: skillIntent, confidence: 0.99 }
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

function requiresModelAnchor(intent: A2AExecutionIntent): boolean {
  return intent === "model_availability" || intent === "ttft_comparison" || intent === "throttling_analysis"
}

function diagnosticProfileFor(audience: A2AExecutionAudience): A2AExecutionProfile {
  return audience === "customer" ? CUSTOMER_DIAGNOSTICS_PROFILE : SRE_DIAGNOSTICS_PROFILE
}

function profileFor(intent: A2AExecutionIntent, audience: A2AExecutionAudience): A2AExecutionProfile {
  return intent === "general" ? GENERAL_PROFILE : diagnosticProfileFor(audience)
}

function audienceBoundary(audience: A2AExecutionAudience): string {
  if (audience === "customer") {
    return "Audience boundary: customer-support answer. Use diagnostic evidence internally and translate it into customer-facing conclusions, impact, platform-side vs caller-side responsibility, and next actions. Follow the active answer data-boundary policy from the A2A configuration or knowledge profile."
  }
  if (audience === "internal") {
    return "Audience boundary: internal SRE answer. You may cite internal diagnostic evidence needed for研发/值班排障, but still redact credentials, tokens and customer secrets."
  }
  return "Audience boundary: default A2A answer. Keep internal evidence minimal and redact secrets."
}

// These defaults are part of the A2A diagnostic profile contract: the router
// should give repeatable guidance for the same support case across dev/pre/prod.
const TEMPLATE_BY_INTENT: Record<Exclude<A2AExecutionIntent, "general">, string> = {
  model_availability: `
Execution template: model availability
1. Call spectrum-mcp sls_query with project=${DEFAULT_SLS_PROJECT}, region=${DEFAULT_SLS_REGION} and logstore=${API_REQUEST_LOGSTORE} unless the user explicitly selects another source.
2. Use the model name as a full-text search term unless an indexed field is already verified. Do not use model_id. Exclude replicated traffic with NOT replicated: "true" and NOT replicated_v2: "true".
3. In ${API_REQUEST_LOGSTORE} SQL, status_code behaves as varchar. Use status_code LIKE '2%', LIKE '4%' and LIKE '5%' or cast explicitly; do not compare status_code with integers.
4. Query total requests, 2xx, 4xx and 5xx in one aggregation before any sample inspection.
   Example shape: "<model>" AND NOT replicated: "true" AND NOT replicated_v2: "true" | SELECT count(*) AS total, sum(CASE WHEN status_code LIKE '2%' THEN 1 ELSE 0 END) AS s2xx, sum(CASE WHEN status_code LIKE '4%' THEN 1 ELSE 0 END) AS s4xx, sum(CASE WHEN status_code LIKE '5%' THEN 1 ELSE 0 END) AS s5xx
5. Calculate strict success rate and server availability excluding 4xx.
6. Query 5-minute availability buckets with (__time__ - __time__ % 300) and the same status_code LIKE buckets. Query top status_name/status_code errors only after the aggregate succeeds.
7. Never conclude availability stayed above 99% from raw sample rows. If total aggregation and 5-minute buckets cannot be queried within budget, say the evidence is insufficient and do not answer the SLA question as pass/fail.
8. Stop when the totals, availability, time buckets and top errors are available. Return the conclusion first.
`,
  request_diagnosis: `
Execution template: request diagnosis
0. No-row budget: when the only extracted entity is a request_id/x-request-id and exact request_id lookups keep returning zero rows, the no-row branch may use at most three successful SLS queries total: ${API_REQUEST_LOGSTORE}, ${MODEL_SERVICE_ERROR_LOGSTORE} and ${MODEL_SERVICE_INFO_LOGSTORE}. A full-text search is forbidden in this no-row branch.
1. Call spectrum-mcp sls_query with project=${DEFAULT_SLS_PROJECT}, region=${DEFAULT_SLS_REGION} and logstore=${API_REQUEST_LOGSTORE}. Query every request_id first by exact field match when possible and capture model, region, status_code, status_name, retry_count and fallback_retry_count.
2. If ${API_REQUEST_LOGSTORE} has zero exact request_id rows, query ${MODEL_SERVICE_ERROR_LOGSTORE} and ${MODEL_SERVICE_INFO_LOGSTORE} with exact request_id field match before saying there is no platform trace. Do not rely only on full-text hits.
3. Hard stop condition: if ${API_REQUEST_LOGSTORE}, ${MODEL_SERVICE_ERROR_LOGSTORE} and ${MODEL_SERVICE_INFO_LOGSTORE} all return zero exact request_id rows, stop immediately and answer that no platform trace was found for this request_id. This also applies when the user labels the id as x-request-id. Do not continue with full-text search, de-hyphenated variants, wider time ranges or other regions unless the current user explicitly supplied those alternatives before the search began.
4. Treat full-text hits inside context/prompt fields as references to the id, not as the target request's trace, unless the row's request_id (or documented equivalent trace field) equals the target id.
5. Only query Spectrum trace when an API or model-service row gives a trace_id/request_id that can anchor the trace.
6. For retry questions, compare attempts and prompt/input evidence explicitly; do not infer retry content without logs. If no exact platform row exists, answer "cannot confirm" rather than describing generic retry behavior as fact.
7. Stop when the user questions can be answered from evidence or when the exact-row absence condition is established. Separate facts from inference.
`,
  ttft_comparison: `
Execution template: TTFT comparison
1. Call spectrum-mcp sls_query against ${DEFAULT_SLS_PROJECT}/${DEFAULT_SLS_REGION}. Use the verified TTFT field for the selected log source; state the logstore, field and unit.
2. Compare requested regions with input-token buckets <=8k, 8k-16k, 16k-32k and 32k-64k.
3. Run region/bucket aggregations in one query when possible and return count, avg, p50, p95 and p99.
4. Stop after the comparison table and material differences are available. Do not explore unrelated deployment data.
`,
  throttling_analysis: `
Execution template: throttling analysis
1. Call spectrum-mcp sls_query with project=${DEFAULT_SLS_PROJECT}, region=${DEFAULT_SLS_REGION} and logstore=${API_REQUEST_LOGSTORE}. Never substitute dashscope-hz-test.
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
  const audience = audienceBoundary(route.audience)
  const missing = route.missingParams.length
    ? `Missing parameters: ${route.missingParams.join(", ")}. Infer them only when the user supplied an unambiguous relative value; otherwise use the safest documented default and disclose it.`
    : "All required routing parameters were extracted. Do not re-discover them from prior turns."
  return `[Loopat A2A execution policy]
This policy applies only to the current turn. Treat the current message as a new case and do not inherit model, request_id, region or time range from earlier turns.
Profile: ${route.profile}; audience: ${route.audience}; route: ${route.intent}; mode: ${route.mode}; confidence: ${route.confidence.toFixed(2)}
Extracted parameters: ${params}
${audience}
Routing timestamp: epoch=${nowEpoch}; ${A2A_DIAGNOSTIC_TIME_ZONE}=${nowCst}. For relative ranges, derive from_epoch/to_epoch from this timestamp exactly once. Do not apply an additional timezone offset to epoch values, and do not print a converted clock range unless it has been verified against these values.
${resolvedRelativeRange ?? ""}
${missing}
Do not use AskUserQuestion: the A2A caller cannot answer interactively.
Use the configured spectrum-mcp tools directly for SLS and trace queries. Do not invoke Skill plugins, alert parsing, CI, code search or documentation tools.
Do not use Bash, Read, Grep, Glob, file tools or helper agents to inspect MCP tool-result files; reason from the MCP results already returned in the conversation.
If spectrum-mcp or its credentials are unavailable, perform at most one direct MCP preflight, report the blocker, and stop. Do not search the filesystem, web or documentation for substitutes.
Run independent queries in parallel. Once the required evidence is complete, stop exploring and answer.
${execution.trim()}

[Current user request]
${original}`
}

function executionPolicyFor(intent: A2AExecutionIntent, audience: A2AExecutionAudience): A2AExecutionRoute["executionPolicy"] {
  if (intent === "general") return undefined
  const profile = diagnosticProfileFor(audience)
  return {
    allowedSkills: [],
    allowedTools: [
      "mcp__spectrum-mcp__sls_query",
      "mcp__spectrum-mcp__trace_request",
      "mcp__spectrum-mcp__trace_query",
    ],
    deniedTools: ["AskUserQuestion", "Agent", "Skill", "WebSearch", "WebFetch", "Glob", "Grep", "Read", "Write", "Edit", "NotebookEdit"],
    allowedMcpPrefixes: ["mcp__spectrum-mcp__"],
    maxToolCalls: audience === "customer" ? CUSTOMER_MAX_TOOL_CALLS : INTERNAL_MAX_TOOL_CALLS,
    label: `a2a-route:${profile}:${intent}`,
  }
}

export function routeA2ATurn(text: string, context: A2ARoutingContext = {}): A2AExecutionRoute {
  const skillId = normalizeSkillId(context.skillId)
  const models = extractModels(text)
  const requestIds = extractRequestIds(text)
  const regions = extractRegions(text)
  const timeRange = extractTimeRange(text)
  const audience = inferAudience(context)
  let { intent, confidence } = classify(text, requestIds, skillId)
  if (requiresModelAnchor(intent) && models.length === 0) {
    intent = "general"
    confidence = 0
  }
  const missingParams = missingFor(intent, models, requestIds, timeRange)
  const profile = profileFor(intent, audience)
  const mode: A2AExecutionRoute["mode"] = intent !== "general" && confidence >= FAST_PATH_CONFIDENCE && missingParams.length === 0
    ? "fast_path"
    : "slow_path"
  const base = {
    profile,
    audience,
    intent,
    mode,
    confidence,
    params: { models, requestIds, regions, ...(skillId ? { skillId } : {}), ...(context.cardName ? { cardName: context.cardName } : {}), timeRange },
    missingParams,
    executionPolicy: executionPolicyFor(intent, audience),
  }
  return { ...base, prompt: buildPrompt(text, base) }
}
