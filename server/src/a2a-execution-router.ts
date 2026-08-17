import type { TurnExecutionPolicy } from "./turn-execution-policy"
import {
  resolveA2AScenarioId,
  type A2AExecutionIntent,
  type A2AScenarioId,
} from "./a2a-scenarios"
import type { IntentClassifyOutcome, IntentFailure } from "./a2a-intent-classifier"

export type { A2AExecutionIntent, A2AScenarioId } from "./a2a-scenarios"

export type A2AExecutionAudience = "internal" | "customer" | "default"
export type A2AExecutionProfile = "sre-diagnostics" | "customer-support-diagnostics" | "general"
export type ModelGatewayAccount = "openmind" | "daschscope-intl"

export type A2AExecutionRoute = {
  scenarioId: A2AScenarioId
  profile: A2AExecutionProfile
  audience: A2AExecutionAudience
  intent: A2AExecutionIntent
  mode: "fast_path" | "slow_path"
  confidence: number
  params: {
    batchIds: string[]
    userId?: string
    models: string[]
    requestIds: string[]
    regions: string[]
    workspaceId?: string
    skillId?: string
    cardName?: string
    timeRange?: string
    requestedFields?: string[]
    ciReportUrl?: string
    ciReportFile?: string
    gatewayAccount?: ModelGatewayAccount
  }
  missingParams: string[]
  executionPolicy?: TurnExecutionPolicy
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
const A2A_DIAGNOSTIC_TIME_ZONE = "Asia/Shanghai"
const DEFAULT_SLS_PROJECT = "dashscope-all-region-prod"
const DEFAULT_SLS_REGION = "cn-beijing"
const API_REQUEST_LOGSTORE = "ds-api-req"
const MODEL_SERVICE_ACCESS_LOGSTORE = "ds-ms-access"
const MODEL_SERVICE_ERROR_LOGSTORE = "ds-ms-error"
const MODEL_SERVICE_INFO_LOGSTORE = "ds-ms-info"
const CI_REPORT_URL_RE = /https?:\/\/dashscope-spectrum\.alibaba-inc\.com\/console\/devops\/ci-summary\/detail\?[^\s<>"']+/gi
const CI_REPORT_FILE_RE = /\bunici_chimp_[a-z0-9._-]+\.ya?ml\b/gi
const GENERIC_REQUEST_ID_MIN_LENGTH = 24
const RAW_SLS_CAPABILITIES = ["sls_query"]
const INTERNAL_DIAGNOSTIC_CAPABILITIES = ["sls_query", "trace_request", "trace_query", "uni_trace"]
// Customer-facing A2A must use semantic/controller-backed diagnosis tools.
// These tools may query SLS internally, but their contract is fixed-schema,
// redacted summaries instead of caller-supplied project/logstore/query rows.
const CUSTOMER_SAFE_DIAGNOSTIC_CAPABILITIES = [
  "trace_request",
  "trace_query",
  "uni_trace",
  "deployment_traffic",
  "deployment_latency",
  "deployment_errors",
  "inference_metrics",
  "metrics",
  "user_request_history",
]
const CUSTOMER_IMPLEMENTATION_OUTPUT_BOUNDARY = [
  "Customer-facing output boundary: internal evidence may support the diagnosis but is not public output.",
  "Do not reveal actual serving model names or serving application names/aliases.",
  "Do not reveal internal model aliases, weight or quantization versions, deployment/service/instance identifiers, Prefill/Decode worker mapping, PD-split topology, routing paths or scheduler decisions.",
  "State only the public model ID supplied by the caller or returned by a public contract. If asked which internal model serves a stage, explain that the internal implementation is not externally disclosed.",
].join("\n")

const REQUEST_DIAGNOSIS_EVIDENCE_GUARD = `
Evidence guard for the final diagnosis:
- Separate directly observed facts from inference and unknowns. Before answering, check every causal, responsibility, retry and final-state claim against the returned evidence; downgrade unsupported claims to "cannot confirm".
- ClientDisconnect, CANCELLED, UC or connection termination proves where cancellation was observed, not who initiated it. Name a client, proxy, workflow or platform component as the initiator only when an upstream initiating span/log or a matching configured timeout threshold directly proves it.
- A retry setting, retry_count, temporal adjacency or a later Success span does not prove a successful retry. Require an explicit parent/link/source-request field connecting the attempts plus evidence that the linked result reached the caller.
- Do not turn cache misses, GPU load, queueing, cross-region signing, product activation or a specific permission item into the root cause unless the returned evidence records that exact cause. Present plausible alternatives only as hypotheses and state the missing evidence needed to choose among them.
- A successful child span or model completion does not rule out an upstream timeout, cancellation or delivery failure. State which layers the trace covers and do not infer unobserved caller or orchestration behavior.
`

// Supported request identifiers currently seen from DashScope API and model
// service logs. Keep these regexes narrow; broad labels are handled separately.
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const BATCH_PREFIX_ID_RE = /\bbatch_[a-z0-9][a-z0-9._-]*/gi
const LABELED_BATCH_ID_RE = /(?:batch[_\s-]?(?:task[_\s-]?)?id|批次(?:任务)?\s*(?:id|ID|号)?)\s*[:=：]?\s*(batch_[a-z0-9][a-z0-9._-]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
const LABELED_USER_ID_RE = /(?:用户(?:\s*ID)?|uid|user\s*id|userid)\s*[:=：]?\s*(\d{6,20})/i
const USER_BATCH_SUMMARY_RE = /(?:batch|批次|批量任务).{0,24}(?:执行情况|任务情况|状态|进度|汇总|概览|所有|全部)|(?:执行情况|任务情况|状态|进度|汇总|概览|所有|全部).{0,24}(?:batch|批次|批量任务)/i
const CHATCMPL_RE = /\bchatcmpl-[a-z0-9-]+\b/gi
const LABELED_REQUEST_ID_RE = /(?:request[_\s-]?id|requestid|x-request-id|请求\s*id|请求ID|请求号|请求)\s*(?:的[\u4e00-\u9fa5a-z0-9_\s-]*)?[:：]?\s*(chatcmpl-[a-z0-9-]+|[a-z0-9][a-z0-9_-]{7,}(?:-[a-z0-9_-]{2,})*)/gi
const MODEL_PREFIXES = ["qwen", "glm", "deepseek", "llama", "kimi", "wan", "qwq", "baichuan", "yi", "minimax", "doubao"] as const
const MODEL_PREFIX_RE = new RegExp(`\\b(?:${MODEL_PREFIXES.join("|")})(?=[0-9._-])[a-z0-9._-]*\\b`, "gi")
const REGION_CANDIDATE_RE = /\b(?:cn|us|ap|eu|me|sa)-[a-z0-9-]+\b/gi
const US_REGION_TEXT_RE = /(?:美国(?:区域|站点|站|区)?|美区|美东|美西|弗吉尼亚(?:区域|站点|站)?|\b(?:US|USA|United States)\s*(?:region|site)\b)/i
const US_REGION_FIELD_RE = /(?:^|\n)\s*-?\s*region(?:_?id|Id)?\s*[:=]\s*(?:us|usa|us-(?:east|west)-\d+|美国|美区)\s*(?:$|\n)/im
const KNOWN_REGIONS = new Set([
  "us",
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
const ABSOLUTE_TIMESTAMP_RE = /\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\b/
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

const BAILIAN_UNIFIED_DIAGNOSIS_SKILL_ID = "bailian_app_mcp_agent_diagnose"
const MODEL_GATEWAY_APIG_KNOWLEDGE_PATH = "/loopat/context/knowledge/docs/troubleshoot/model-gateway-apig.md"
const MODEL_GATEWAY_SLS_KNOWLEDGE_PATH = "/loopat/context/knowledge/docs/sls.md"
const BAILIAN_UNIFIED_CATEGORY_RE = /^\s*-\s*category\s*:\s*(?:application|workflow|agent(?:1\.0|2\.0)?|mcp)\s*$/im
const BAILIAN_UNIFIED_COMPONENT_RE = /(?:百炼\s*应用|百炼\s*(?:workflow|工作流|agent(?:\s*[12]\.0)?|mcp)|(?:workflow|工作流|agent\s*[12]\.0|mcp).{0,16}(?:排查|诊断|问题)|(?:排查|诊断).{0,16}(?:workflow|工作流|agent\s*[12]\.0|mcp))/i

function isBailianSreCard(cardName: string | undefined): boolean {
  return cardName?.trim().toLowerCase().replace(/[^a-z0-9]+/g, "") === "bailiansre"
}

function extractModelGatewayAccount(text: string): ModelGatewayAccount | undefined {
  if (/\bdaschscope-intl\b/i.test(text)) return "daschscope-intl"
  if (/\bopenmind\b/i.test(text)) return "openmind"
  return undefined
}

function isBailianUnifiedDiagnosis(
  text: string,
  requestIds: string[],
  context: Pick<A2ARoutingContext, "skillId" | "cardName">,
): boolean {
  if (normalizeSkillId(context.skillId) === BAILIAN_UNIFIED_DIAGNOSIS_SKILL_ID) return true
  if (!requestIds.length || !isBailianSreCard(context.cardName)) return false
  return BAILIAN_UNIFIED_CATEGORY_RE.test(text) || BAILIAN_UNIFIED_COMPONENT_RE.test(text)
}

const INTERNAL_SRE_SKILLS = new Set([
  BAILIAN_UNIFIED_DIAGNOSIS_SKILL_ID,
  "request_diagnose",
  "pipeline_diagnose",
  "resource_pool_status",
  "sls_log_query",
  "ops_knowledge",
  "transfer_task_diagnose",
  "incident_triage",
  "quota_throttling_diagnose",
  "spectrum_oncall_triage",
  "spectrum_trace_analysis",
  "troubleshoot_finetune_pre",
  "uniops",
])

const SKILL_INTENTS: Record<string, A2AExecutionIntent | "classify"> = {
  [BAILIAN_UNIFIED_DIAGNOSIS_SKILL_ID]: "request_diagnosis",
  request_diagnose: "request_diagnosis",
  request_error_triage: "request_diagnosis",
  spectrum_trace_analysis: "request_diagnosis",
  service_status_check: "model_availability",
  sls_log_query: "classify",
  incident_triage: "classify",
  quota_throttling_diagnose: "throttling_analysis",
  model_behavior_help: "product_behavior",
  access_config_help: "integration_config",
  platform_concept_qa: "general",
  ops_knowledge: "general",
  pipeline_diagnose: "ci_report_diagnosis",
  "batch-task-query": "batch_task_status",
  "user-batch-task-summary": "user_batch_task_summary",
  resource_pool_status: "general",
  transfer_task_diagnose: "general",
  spectrum_oncall_triage: "general",
  troubleshoot_finetune_pre: "general",
  uniops: "general",
}

type CiReportReference = {
  url?: string
  reportFile?: string
  workspaceId?: string
}

function validCiReportFile(value: string | null | undefined): string | undefined {
  const normalized = value?.trim()
  return normalized && /^[a-z0-9._-]+\.ya?ml$/i.test(normalized) ? normalized : undefined
}

function extractCiReportReference(text: string): CiReportReference | undefined {
  const matchedUrl = text.match(CI_REPORT_URL_RE)?.[0]
    ?.replace(/&amp;/gi, "&")
    .replace(/[),.;!?，。！？；）\]]+$/g, "")
  let url: string | undefined
  let reportFile: string | undefined
  let workspaceId: string | undefined

  if (matchedUrl) {
    try {
      const parsed = new URL(matchedUrl)
      if (
        parsed.hostname === "dashscope-spectrum.alibaba-inc.com"
        && parsed.pathname === "/console/devops/ci-summary/detail"
      ) {
        url = parsed.toString()
        reportFile = validCiReportFile(parsed.searchParams.get("cnm"))
        const wid = parsed.searchParams.get("wid")?.trim()
        if (wid && /^[a-z0-9][a-z0-9_-]{3,127}$/i.test(wid)) workspaceId = wid
      }
    } catch {
      // A malformed link is not a trusted report reference. The filename
      // fallback below can still recover an explicitly supplied cnm value.
    }
  }

  reportFile ??= validCiReportFile(text.match(CI_REPORT_FILE_RE)?.[0])
  return url || reportFile ? { url, reportFile, workspaceId } : undefined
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

function normalizeRegion(region: string): string {
  const normalized = region.trim().toLowerCase()
  if (["us", "usa", "united-states", "united_states", "美国", "美区"].includes(normalized)) return "us"
  return normalized
}

function isUsRegion(region: string): boolean {
  const normalized = normalizeRegion(region)
  return normalized === "us" || normalized.startsWith("us-")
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

function extractBatchIds(text: string): string[] {
  const trimTrailingPunctuation = (value: string) => value.replace(/[.,;:!?，。；：！？）\]}]+$/g, "")
  return unique([
    ...(text.match(BATCH_PREFIX_ID_RE) ?? []),
    ...[...text.matchAll(LABELED_BATCH_ID_RE)].map((match) => match[1]),
  ].map(trimTrailingPunctuation))
}

function extractUserBatchSummaryId(text: string): string | undefined {
  if (!USER_BATCH_SUMMARY_RE.test(text)) return undefined
  return text.match(LABELED_USER_ID_RE)?.[1]
}

function extractRequestIds(text: string, batchIds: readonly string[] = []): string[] {
  const isLikelyRequestId = (value: string) => {
    const trimmed = value.trim()
    if (/^(?:x-?request-?id|request[_\s-]?id|requestid)$/i.test(trimmed)) return false
    if (!/^[a-z0-9_-]+$/i.test(trimmed)) return false
    if (/^chatcmpl-[a-z0-9-]{16,}$/i.test(trimmed)) return true
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return true
    return trimmed.length >= GENERIC_REQUEST_ID_MIN_LENGTH && trimmed.includes("-") && /[a-z]/i.test(trimmed) && /\d/.test(trimmed)
  }
  const chatCompletions = text.match(CHATCMPL_RE) ?? []
  const uuids = (text.match(UUID_RE) ?? []).filter((uuid) => (
    !chatCompletions.some((id) => id.includes(uuid))
    && !batchIds.some((id) => id.toLowerCase() === uuid.toLowerCase())
  ))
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
  const candidates = [
    ...(text.match(REGION_CANDIDATE_RE) ?? []),
    ...extractLabeledValues(text, "region"),
    ...extractLabeledValues(text, "regions"),
    ...extractLabeledValues(text, "region_id"),
    ...extractLabeledValues(text, "regionId"),
    ...(US_REGION_TEXT_RE.test(text) || US_REGION_FIELD_RE.test(text) ? ["us"] : []),
  ].map(normalizeRegion)
  return unique(candidates.filter(isKnownRegion))
}

function extractWorkspaceId(text: string): string | undefined {
  const candidates = [
    ...extractLabeledValues(text, "workspace_id"),
    ...extractLabeledValues(text, "workspaceId"),
    ...extractLabeledValues(text, "workspace id"),
    ...extractLabeledValues(text, "workspace"),
  ]
  return unique(candidates.map((value) => value.trim()).filter((value) => /^[a-z0-9][a-z0-9_-]{3,127}$/i.test(value)))[0]
}

function extractRequestedFields(text: string): string[] {
  const fields: string[] = []
  if (/(?:api\s*key|apikey)(?:\s*(?:id|编号))?/i.test(text)) fields.push("api_key_id")
  return fields
}

function isUsRequest(requestIds: readonly string[], regions: readonly string[]): boolean {
  return requestIds.length > 0 && regions.some(isUsRegion)
}

function extractTimeRange(text: string): string | undefined {
  const labeled = extractLabeledRaw(text, "time_window")
    ?? extractLabeledRaw(text, "timeRange")
  if (labeled) return labeled

  const explicitRange = text.match(EXPLICIT_TIME_RANGE_RE)
  if (explicitRange && validClock(explicitRange[1], explicitRange[2]) && validClock(explicitRange[3], explicitRange[4])) return explicitRange[0]

  const timestamp = text.match(ABSOLUTE_TIMESTAMP_RE)
  if (timestamp && validClock(timestamp[4], timestamp[5])) return timestamp[0]

  const relative = text.match(/(?:今天|今日|昨天|昨日|最近|近)\s*(?:上午|下午|晚上|\d+\s*(?:分钟|小时|天))?/)
  return relative?.[0]
}

function resolveAbsoluteTimestamp(timeRange: string | undefined): string | undefined {
  const match = timeRange?.match(ABSOLUTE_TIMESTAMP_RE)
  if (!match) return undefined
  const [, yearText, monthText, dayText, hourText, minuteText, secondText = "0"] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const second = Number(secondText)
  if (month < 1 || month > 12 || day < 1 || day > 31 || !validClock(hourText, minuteText) || second < 0 || second > 59) return undefined

  // Asia/Shanghai has a fixed UTC+08:00 offset for the supported 20xx range.
  const dayCheck = new Date(Date.UTC(year, month - 1, day))
  if (dayCheck.getUTCFullYear() !== year || dayCheck.getUTCMonth() !== month - 1 || dayCheck.getUTCDate() !== day) return undefined
  const centerMs = Date.UTC(year, month - 1, day, hour - 8, minute, second)
  const paddingMinutes = 5
  const paddingMs = paddingMinutes * 60_000
  return `Resolved supplied event timestamp: from_epoch=${Math.floor((centerMs - paddingMs) / 1000)}, to_epoch=${Math.floor((centerMs + paddingMs) / 1000)}; ${A2A_DIAGNOSTIC_TIME_ZONE}=${match[0]} (+/- ${paddingMinutes} minutes). Use these epoch values directly for fallback SLS calls; do not invoke Bash or another tool to convert the time.`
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

function resolveUserBatchStartTime(timeRange: string | undefined, now: Date): string {
  const match = timeRange?.match(/(?:最近|近)\s*(\d+)\s*(分钟|小时|天)/)
  const amount = match ? Number(match[1]) : 1
  const unitMs = match?.[2] === "分钟" ? 60_000 : match?.[2] === "小时" ? 3_600_000 : 86_400_000
  const boundedAmount = Number.isSafeInteger(amount) && amount > 0
    ? amount
    : 1
  const startTime = now.getTime() - boundedAmount * unitMs
  return `Batch statistics query bound: startTime=${startTime} (13-digit epoch milliseconds), endTime=${now.getTime()}; use this exact startTime in the single allowed command and do not invoke Bash to calculate it.`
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

function classify(
  text: string,
  batchIds: string[],
  userId: string | undefined,
  requestIds: string[],
  skillId: string | undefined,
  ciReport: CiReportReference | undefined,
): { intent: A2AExecutionIntent; confidence: number } {
  const skillIntent = skillId ? SKILL_INTENTS[skillId] : undefined

  const lower = text.toLowerCase()
  const has = (...terms: string[]) => terms.some((term) => lower.includes(term))
  if (batchIds.length > 0) {
    return { intent: "batch_task_status", confidence: 0.99 }
  }
  if (userId) {
    return { intent: "user_batch_task_summary", confidence: 0.99 }
  }
  if (ciReport || skillIntent === "ci_report_diagnosis") {
    return { intent: "ci_report_diagnosis", confidence: ciReport ? 0.99 : 0.95 }
  }
  const productBehavior = has(
    "模型行为",
    "输出内容",
    "生成结果",
    "效果异常",
    "断句",
    "合句",
    "黑屏",
    "有声音",
    "vad",
    "标点模型",
    "双声道",
    "说话人",
  )

  // Card skills carry stronger semantics than broad request-id keywords.
  // A behavior question with a request id needs both runtime and product-rule
  // evidence, rather than being treated as a pure request failure.
  if (skillIntent === "product_behavior") {
    return requestIds.length > 0
      ? { intent: "mixed", confidence: 0.99 }
      : { intent: "product_behavior", confidence: 0.99 }
  }
  if (skillIntent === "integration_config") {
    return { intent: "integration_config", confidence: 0.99 }
  }
  if (requestIds.length > 0 && productBehavior) {
    return { intent: "mixed", confidence: 0.96 }
  }

  const ptuRoutingQuestion = has(
    "ptu",
    "ptu-chat",
    "tpm-chat",
    "共享池",
    "shared pool",
    "shared_pool",
    "溢出",
    "overflow",
    "service_tier",
  )
  if (
    (requestIds.length > 0 && ptuRoutingQuestion)
    || (ptuRoutingQuestion && has("共享池", "shared pool", "shared_pool", "溢出", "overflow"))
  ) {
    return { intent: "quota_request_diagnosis", confidence: requestIds.length > 0 ? 0.99 : 0.94 }
  }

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

function requiresModelAnchor(intent: A2AExecutionIntent): boolean {
  return intent === "throttling_analysis"
}

function missingFor(
  intent: A2AExecutionIntent,
  models: string[],
  requestIds: string[],
  userId?: string,
  timeRange?: string,
  ciReport?: CiReportReference,
): string[] {
  switch (intent) {
    case "user_batch_task_summary":
      return userId ? [] : ["user_id"]
    case "ci_report_diagnosis":
      return ciReport?.url || ciReport?.reportFile ? [] : ["ci_report"]
    case "model_availability":
      return [...(models.length ? [] : ["model"]), ...(timeRange ? [] : ["time_range"])]
    case "request_diagnosis":
    case "quota_request_diagnosis":
      return requestIds.length ? [] : ["request_id"]
    case "ttft_comparison":
      return models.length ? [] : ["model"]
    case "throttling_analysis":
      return models.length ? [] : ["model"]
    default:
      return []
  }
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

function toolAccessGuidance(
  audience: A2AExecutionAudience,
  intent: A2AExecutionIntent,
  usUnitraceOnly = false,
): string {
  if (usUnitraceOnly) {
    return [
      "This is a US request. uni_trace is the only permitted runtime MCP capability for this turn.",
      "Do not call trace_request, trace_query, sls_query or any other trace/log fallback. If uni_trace is unavailable, denied or returns no trace, stop and report that exact evidence gap.",
    ].join("\n")
  }
  if (intent === "ci_report_diagnosis") {
    return [
      "Use modelctl and the read-only Spectrum CI report APIs through Bash to obtain the complete report and failed-case facts. Read /loopat/context/knowledge/docs/cicd/README.md before the first CI data query, then use its exact cnm download endpoint and the mounted /loopat/context/knowledge/tools/ci_report_summary.py parser instead of manually recounting a large report.",
      "The base Podman sandbox does not bundle modelctl. For this routed CI turn Loopat mounts a pinned, server-managed modelctl binary on demand; ordinary sandboxes are unchanged. The selected vault must provide Spectrum credentials. Run `command -v modelctl && modelctl -v` once as the preflight. Never install modelctl, create or edit ~/.modelctl/config.json, synthesize credential aliases, enumerate environment variables, or search any vault/credential path. If the preflight fails, record one external capability blocker and stop.",
      "Parse the exact wid from the supplied report URL and pass `--workspace <wid>` on every modelctl invocation; do not depend on a global workspace alias.",
      "For request evidence, do not schedule individual modelctl calls yourself. After parsing, invoke the mounted `/usr/local/bin/loopat-ci-trace-plan --summary .loopat-ci/parser_output.json --workspace <wid> --output-dir .loopat-ci` exactly once. It deterministically executes every original parser batch with at most four `modelctl trace <request-id> --workspace <wid> --fast --merge-log` processes, so eleven batches cannot be confused with eleven completed traces. Never add `-o json` and never call an MCP trace capability on this route.",
      "Create `.loopat-ci/` in the current fresh loop workdir and save the exact downloaded report, parser JSON and ledger there; save trace tables specifically under `.loopat-ci/traces/`. Never inspect, reuse or write /tmp; it is shared infrastructure and may contain evidence from another loop.",
      "Let loopat-ci-trace-plan execute all batches in one tool call. After it exits, read `.loopat-ci/trace_runner_ledger.json` and `.loopat-ci/evidence_matrix.md`; do not manually rerun or regroup any trace.",
      "For an unknown or untraced family, a report-side assertion, empty field, invalid format or client timeout is only an observation. Do not call it a model, test-design, client or non-platform root cause, even as a likely/possible cause, unless current-turn Trace, contract or code evidence proves that attribution.",
      "Do not invoke STAROps, any starops MCP capability, raw SLS, web search, helper agents or write-capable CI commands for this diagnosis.",
      "Never enumerate or print environment variables. A documented credential variable may be referenced directly in an Authorization header, but its value must not be echoed, grepped or included in notes/output.",
    ].join("\n")
  }
  if (intent === "product_behavior" || intent === "integration_config") {
    return [
      "Use WebSearch/WebFetch only for official, version-matched Alibaba Cloud or DashScope documentation. Do not use community posts, search snippets or memory as authoritative evidence.",
      "A product behavior statement requires an official rule or a reproducible single-variable experiment. A parameter statement requires the exact API/model/version contract. If neither is available, state the evidence gap and stop.",
    ].join("\n")
  }
  if (intent === "mixed") {
    const runtimeGuidance = audience === "customer"
      ? "Use customer-safe trace_request/trace_query/uni_trace for runtime facts; raw SLS is forbidden."
      : "Use trace_request/trace_query/uni_trace for runtime facts; raw SLS is only a targeted fallback."
    return [
      runtimeGuidance,
      "Use WebSearch/WebFetch only for official, version-matched Alibaba Cloud or DashScope documentation needed to verify product behavior or parameter semantics.",
      "Keep runtime evidence and product-rule evidence separate. Trace success does not prove why a model produced particular content or formatting.",
    ].join("\n")
  }
  if (audience === "customer") {
    return [
      "Use only customer-safe spectrum diagnostic tools. Raw SLS is not allowed: do not call mcp__spectrum-mcp__sls_query, do not ask for project/logstore/query, and do not fall back to raw SLS if a safe wrapper is unavailable.",
      "Allowed customer-safe wrappers are semantic diagnosis tools such as trace_request/trace_query/uni_trace, deployment_traffic, deployment_latency, deployment_errors, inference_metrics, metrics and user_request_history when they are exposed by spectrum-mcp.",
      "Those wrappers may query SLS internally, but you may only use their fixed-schema, redacted summaries/breakdowns/samples. Never output raw rows, internal log source names, exact region/IDC/AZ/cluster/card/resource-pool values, SQL or query text.",
      "If the required customer-safe wrapper is unavailable or cannot answer within the budget, stop and return a customer-safe blocker plus the exact public identifier or time range needed from the caller.",
    ].join("\n")
  }
  return [
    "Use the configured Spectrum MCP capabilities directly for SLS and trace queries. MCP server prefixes vary by environment, so select tools by the capability suffix (for example trace_request, uni_trace or sls_query), not by a hard-coded server name. Do not invoke Skill plugins, alert parsing, CI, code search or documentation tools.",
    "If spectrum-mcp or its credentials are unavailable, perform at most one direct MCP preflight, report the blocker, and stop. Do not search the filesystem, web or documentation for substitutes.",
  ].join("\n")
}

// These defaults are part of the A2A diagnostic profile contract: the router
// should give repeatable guidance for the same support case across dev/pre/prod.
const TEMPLATE_BY_INTENT: Record<Exclude<A2AExecutionIntent, "general">, string> = {
  batch_task_status: `
Execution template: exact Batch task status query
1. Invoke the batch-task-query skill exactly once with every extracted batch_id. This skill is the authoritative internal Batch admin query path for this turn.
2. Do not search SLS, Trace, the web or local files. Do not call /api/v1/tasks and do not substitute the public OpenAI-compatible Batch endpoint.
3. Use only live data returned by the skill. If the skill or internal API is unavailable, times out, returns an error, or does not find the batch, report that exact result. Never use Mock data, cached examples or a guessed status.
4. Return the batch_id, normalized status, request-count distribution and returned failure messages only. Redact uid, model deployment suffixes, create_time, ds_name, credentials and internal request metadata.
`,
  user_batch_task_summary: `
Execution template: user Batch task summary
1. Invoke the user-batch-task-summary skill exactly once with the extracted user_id and requested time range. It is the only authoritative user-level Batch statistics path for this turn.
2. Do not try guessed /list, /search or /query endpoints. Do not use the single-batch endpoint, SLS, Trace, MCP, web, filesystem, prior turns or Mock data as a fallback.
3. Use only the live, allowlisted fields returned by the skill. On timeout, API error, missing skill or no records, report that exact result and stop.
4. Return the masked user ID, requested time window and per-model aggregate counts only. Never include a concrete batch_id or result from an earlier turn.
`,
  ci_report_diagnosis: `
Execution template: complete CI report failed-case diagnosis
0. The task is to explain why the report's tests failed. A pipeline/report summary, a list of test counts, or a few arbitrary traces is not a diagnosis and must not be the final answer.
1. Parse the exact cnm and wid from the supplied Spectrum report URL. Read /loopat/context/knowledge/docs/cicd/README.md before querying CI. When cnm is present, do not call modelctl ci list/jobs and do not guess a pipeline run name. Download the complete report directly with this exact command: curl -fsS -H "Authorization: Bearer \${SPECTRUM_API_KEY}" "https://dashscope-controller.alibaba-inc.com/api/v1/ci-reports/<exact-cnm>" -o .loopat-ci/report.json. Do not treat the top-level pipeline status as the test verdict. Only after the report provides the authoritative pipeline run may modelctl ci view be used as secondary metadata.
2. Run: python3 /loopat/context/knowledge/tools/ci_report_summary.py .loopat-ci/report.json > .loopat-ci/parser_output.json. Copy stage_totals, warnings, diagnostic_families, trace_plan and trace_plan_coverage from parser output; do not manually recount them.
   Store both the exact report and parser output under .loopat-ci/. Do not list or read /tmp and do not accept a pre-existing file as the report for this turn.
3. Invoke /usr/local/bin/loopat-ci-trace-plan --summary .loopat-ci/parser_output.json --workspace <wid> --output-dir .loopat-ci exactly once immediately after parsing. Do not inspect trace_plan first, do not issue individual modelctl trace commands, and do not create your own batch loop. This server-managed runner emits DIAGNOSTIC_FAMILY_META, TRACE_PLAN_META, every TRACE_BATCH_RESULT and TRACE_RUN_SUMMARY from the parser JSON while executing all original batches with at most four processes. Its untraceable count means invalid entries inside trace_plan; families that have no plan entry belong in the root-cause denominator as untraced instead.
4. Require the runner to exit successfully, then read .loopat-ci/trace_runner_ledger.json and .loopat-ci/evidence_matrix.md once each. The matrix contains one conservative row for every parser diagnostic family. Paste all rows into the final answer in their original DF order; you may promote a row from unknown only when the current-turn ledger contains the direct evidence required below. Do not omit, merge, renumber or manually reconstruct rows. Do not treat an old file or a request traced outside this turn as executed.
5. For each family, record the last normal layer, first abnormal layer, direct error evidence, excluded causes and one of confirmed_root, boundary_only, unknown or untraced. A successful HTTP/Trace, terminal 500, ClientDisconnect, timeout, large input or one request is insufficient by itself to confirm a code root cause.
   Use confirmed_root only when that row's direct-evidence field copies a specific error code or error message verbatim from a current-turn table under .loopat-ci/traces/. Otherwise classify it boundary_only, unknown or untraced.
   For unknown or untraced rows, do not add a possible/likely root cause or assign them to model behavior, test design, client code or a non-platform bucket. Report only the observed failure signature and the exact evidence needed to attribute it.
6. Only after Trace identifies the responsible layer, extract dependent_deployments runtime name/version from the report, resolve component commits with modelctl runtime view <runtime-name> <runtime-version> --workspace <wid> --commits -o json, and compare only relevant components with a comparable green run. Without a green baseline, commit diff or code evidence, keep code attribution probable/unknown.
7. Audit accuracy/effective failures separately. Do not attribute an accuracy drop to configured concurrency limits without observed concurrency pressure plus a controlled same-case A/B recovery. Do not call a missing performance baseline a performance regression.
8. Before answering, verify: planned_case_detail_ratio >= 0.95 or list every uncovered family/job; every diagnostic family appears exactly once in the root-cause denominator; the runner's executed + untraceable + failed equals its planned value; confirmed_root + boundary_only + unknown + untraced equals total diagnostic families.
9. Final answer must contain these machine-checkable lines exactly once:
   TRACE_PLAN_COVERAGE: executed=<integer>; planned=<integer>; untraceable=<integer>; failed=<integer>
   ROOT_CAUSE_DENOMINATOR: confirmed_root=<integer>; boundary_only=<integer>; unknown=<integer>; untraced=<integer>; total=<integer>
   The trace numbers must satisfy executed + untraceable + failed = planned. The denominator numbers must sum to total.
10. The evidence matrix must contain every row from .loopat-ci/evidence_matrix.md, labeled consecutively DF-001, DF-002, ... through the parser-reported total. Do not use ranges such as "DF-001-DF-022", do not merge rows, and do not count effective jobs as diagnostic families. Each row must include count, representative request_id or none, last normal layer, first abnormal layer, direct evidence and exactly one classification: confirmed_root, boundary_only, unknown or untraced.
11. Return true stage verdicts first, then the two coverage lines, the per-family matrix, runtime/commit evidence, prioritized fix, minimal retest set and explicit evidence gaps. Never say "其余类似" and never claim all failures are diagnosed while any family or batch remains untraced. ClientDisconnect without an upstream caller/root span remains boundary_only; it cannot support claims such as CI concurrency pressure, caller timeout, test-framework timeout, platform healthy or non-model regression. Concurrency is a root cause only with observed pressure metrics and controlled same-case A/B recovery.
`,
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
0. Trace-first invariant: for every extracted request_id/x-request-id, call spectrum-mcp trace_request before any raw SLS query. The first and normally only call must set fast_mode=false and merge_log=true so the diagnosis retains the complete log evidence. A UUID-shaped request_id is valid input; never reject it based on its format.
1. If the caller explicitly requests UniTrace, call uni_trace with that request_id after the required initial trace_request; the MCP service will authorize the current caller for that trace. A uni_trace call with region_id=us requires a verified employee identity bound to the current loop. The first trusted A2A turn binds message.metadata.user.staffId; later A2A or Web turns reuse that immutable binding. If no binding exists, report that caller identity is required; do not retry or use a fallback identity. Otherwise, if the compact trace result contains the request timeline, use its status and timing evidence directly. If it is saved because it is too large, inspect that current-loop tool-result file with the read-only tools described above. Query raw SLS only for one specifically named fact that the compact trace does not contain. Do not repeat trace_request with another merge mode or start a helper agent.
2. If trace_request explicitly reports no matching trace or is unavailable, use the no-row fallback: at most three successful exact-field SLS queries total, in ${API_REQUEST_LOGSTORE}, ${MODEL_SERVICE_ERROR_LOGSTORE} and ${MODEL_SERVICE_INFO_LOGSTORE}. Use project=${DEFAULT_SLS_PROJECT} and region=${DEFAULT_SLS_REGION} unless the caller supplied another source. A full-text search is forbidden in this branch.
3. Only after trace_request and all applicable exact-field fallbacks return no match may the answer say no platform trace was found. Do not continue with full-text search, de-hyphenated variants, wider time ranges or other regions unless the caller supplied those alternatives before the search began.
4. When a matching trace or exact row exists, capture the fields needed by the question, such as model, region, status_code, status_name, retry_count, fallback_retry_count and phase timings. Treat full-text references inside context/prompt fields as non-matches unless the row's request_id or documented trace field equals the target id.
5. For TTFT or latency questions, identify the longest pre-first-token phase from returned timing evidence. If the compact trace lacks phase timing and no targeted capability can supply it, say that the phase-level root cause is not verifiable; do not replace it with generic causes.
6. For retry questions, compare attempts and prompt/input evidence explicitly; do not infer retry content without logs. If evidence is absent, answer "cannot confirm" rather than describing generic retry behavior as fact.
7. If the runtime evidence involves an authentication/permission error, request header, signature, region-scoped token, configuration or parameter and the answer will recommend a remediation, search the mounted curated knowledge before answering. Run one exact Grep for the returned error/header/parameter under /loopat/context/knowledge, then Read at most one exact matching file. This separate knowledge budget is two calls total. Runtime tools establish what happened; knowledge may support the remediation but must not override the observed runtime facts.
8. If no matching knowledge entry is found, report the confirmed runtime error but mark the specific remediation as unverified. Do not infer that a permission must be opened, a header removed, a token replaced or a region changed.
9. Stop when the current question is answered or when the trace-first plus exact-row absence condition is established. Separate facts from inference.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`,
  quota_request_diagnosis: `
Execution template: per-request PTU, quota and shared-pool diagnosis
0. Trace-first: for every request_id / x-request-id, first call spectrum-mcp trace_request (fast_mode=true, merge_log=true). UUID format is valid input. Use Trace to establish topology and request time, and identify whether the request hit a PTU deployment (deployment name contains ptu-/tpm- or x-dashscope-inner-model-type=PTU_BASE_MODEL_FOR_USER).
1. After Trace, make one spectrum-mcp sls_query: project=${DEFAULT_SLS_PROJECT}, region=${DEFAULT_SLS_REGION}, logstore=${API_REQUEST_LOGSTORE}, limit=20, reverse=true. Query must be exactly: request_id: "<current-id>" AND NOT replicated: "true" AND NOT replicated_v2: "true". Do not use full-text variants, SQL aggregation, another logstore or another region. Always include from_epoch/to_epoch: server derives a narrow window from verified Trace span time when available, otherwise enforces 14-day maximum window. Never omit or replace these bounds.
2. Make one spectrum-mcp sls_query against ${MODEL_SERVICE_ACCESS_LOGSTORE}: project=${DEFAULT_SLS_PROJECT}, region=${DEFAULT_SLS_REGION}, logstore=${MODEL_SERVICE_ACCESS_LOGSTORE}, limit=20, reverse=true. Query must be exactly: request_id: "<current-id>" AND NOT replicated: "true" AND NOT replicated_v2: "true". Use the same from_epoch/to_epoch window as step 1. Extract overflow_strategy from ds_header_attributes (path: x-dashscope-inner-model-meta.ptu_limit.overflow_strategy); if absent, report as "unknown".
3. Use ds-api-req PTU rows as the decision source: x-dashscope-inner-model-type=PTU_BASE_MODEL_FOR_USER confirms PTU; fallback_retry_count>0 confirms overflow; all matching PTU rows with fallback_retry_count=0 confirms no overflow. fallback_service_id identifies the public-pool target. A similarly named counter in Trace is not decisive. overflow_strategy comes from the ${MODEL_SERVICE_ACCESS_LOGSTORE} query in step 2; do not look for it in ds-api-req.
4. Classify by overflow_strategy + fallback state:
   - disable + fallback=0 → normal
   - disable + fallback>0 → abnormal (config/routing violation)
   - enable + fallback=0 → normal (capacity sufficient)
   - enable + fallback>0 → sub-classify by retried_status_name: Throttling.* = normal capacity overflow; InternalError.* = abnormal (deployment issue); InvalidParameter.* = usage constraint
   retried_status_* describes the PTU-side rejection, not the public-pool result; if final status≠200, analyze public-pool failure separately.
5. Return one of: confirmed overflow, confirmed no overflow, or cannot confirm. Cite fallback_retry_count, fallback_service_id, retried_status_code/name, and overflow_strategy from the decisive row. If ds-api-req PTU rows are missing or incomplete, keep conclusion as "cannot confirm" and state the specific missing field.
6. When overflow is confirmed, provide recommendation by root-cause attribution:
   - User quota (Throttling.UserInputToken/UserOutputToken) → advise customer: increase purchased PTU capacity / optimize usage (shorten input, stagger requests, reduce concurrency)
   - Internal error (InternalError.*) → advise R&D: provide investigation direction
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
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
  product_behavior: `
Execution template: product behavior
1. Identify the exact API, model and version involved. Search only official Alibaba Cloud or DashScope documentation for the documented behavior.
2. Treat search snippets as discovery only. Open the official page and verify the statement in the page content before citing it.
3. A 404 page, documentation index, or page that lacks the requested parameter is a completed negative lookup. Do not retry guessed URL variants or broaden to a different API; report the evidence gap.
4. If official documentation does not define the observed behavior, require a reproducible single-variable experiment. Do not infer VAD, punctuation, model internals, client compatibility or product defaults from a successful request.
5. Do not recommend an exact parameter or value unless the same API/model/version documentation defines it and supports the intended effect.
6. Return verified behavior, unknowns and one verification step. If no authoritative evidence is available, say that the behavior root cause cannot be confirmed.
`,
  integration_config: `
Execution template: integration and configuration
1. Identify the exact API, model, SDK and version. Open the version-matched official parameter contract.
2. Verify the parameter name, type, allowed values, default, scope and incompatible options. Do not reuse a similarly named parameter from another API or model.
3. Recommend at most one configuration change at a time and include a single-variable verification request.
4. If the official contract cannot be found or the caller did not identify the applicable API/model/version, state the missing evidence instead of guessing.
`,
  mixed: `
Execution template: runtime plus product behavior
1. Split the case into two independent questions: runtime execution status and product behavior/configuration.
2. For each request_id, call trace_request first with fast_mode=false and merge_log=true so the diagnosis retains the complete log evidence. Use Trace only for directly observed runtime status, errors and timings.
3. Verify any model behavior, output semantics or parameter claim against version-matched official Alibaba Cloud or DashScope documentation, or a reproducible single-variable experiment.
4. A 404 page, documentation index, or page that lacks the requested parameter is a completed negative lookup. Do not retry guessed URL variants or broaden to a different API; leave the behavior conclusion unconfirmed.
5. Never turn a successful Trace into proof of why the model produced specific text, segmentation, audio, video or formatting. Never turn a product hypothesis into platform/caller responsibility.
6. Return separate runtime and behavior conclusions. When only runtime evidence exists, explicitly leave the behavior root cause unconfirmed.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`,
}

const CUSTOMER_TEMPLATE_BY_INTENT: Record<Exclude<A2AExecutionIntent, "general">, string> = {
  batch_task_status: `
Execution template: customer-safe exact Batch task status query
1. Invoke the batch-task-query skill exactly once with every extracted batch_id.
2. Do not search SLS, Trace, the web or local files, and do not use /api/v1/tasks or a guessed public endpoint as a fallback.
3. Use only the live skill result. On timeout, unavailability, API error or no match, state that exact evidence gap; never return Mock/example data.
4. Return only batch_id, normalized status, request counts and customer-safe failure messages. Do not expose uid, internal model/deployment tags, create_time, ds_name or internal request metadata.
`,
  user_batch_task_summary: `
Execution template: customer-safe user Batch task summary
1. Invoke user-batch-task-summary exactly once with the extracted user_id and requested time range.
2. Do not use guessed list/search/query endpoints, the single-batch endpoint, SLS, Trace, web, local files, prior-turn data or Mock examples.
3. Return only the masked user ID and aggregate status counts supplied by the live skill. On any blocker, report it exactly and stop.
`,
  ci_report_diagnosis: `
Execution template: customer-safe CI report failed-case diagnosis
1. Read the complete report and enumerate every failed or incomplete stage and normalized diagnostic family; do not stop at the pipeline status or a few sample traces.
2. Execute every batch in the report parser's trace_plan. Four traces is a per-batch concurrency bound, not a global limit. Use trace_request with fast_mode=true and merge_log=true for one representative request per distinct family and failing job.
3. Keep raw internal topology, code locations and infrastructure identifiers out of the answer. Report confirmed evidence, unknowns, coverage and customer-safe next actions.
4. Never claim a root cause for an untraced family, and never describe an unreported stage as passed.
`,
  model_availability: `
Execution template: customer-safe model availability
1. Use a customer-safe deployment/model traffic or availability wrapper when exposed by spectrum-mcp. Do not call raw sls_query.
2. Query only aggregate availability evidence for the requested model and time range. Do not request or print SLS project, region, logstore, SQL or raw rows.
3. Return conclusion first: whether the platform evidence indicates availability impact, the confidence level, and the next action.
4. If no safe wrapper is available or model/time range is missing, stop and say the evidence is insufficient; ask for the missing public model/time window only.
5. Do not expose exact region/IDC/AZ/cluster/card/resource-pool values. Use abstract buckets unless the caller supplied the exact public value and it is required for the answer.
`,
  request_diagnosis: `
Execution template: customer-safe request diagnosis
1. Use trace_request, trace_query or uni_trace for the request_id when exposed by Spectrum MCP. For trace_request, start with fast_mode=false and merge_log=true so complete log evidence is retained while duplicate info logs are merged into a bounded result. If the caller explicitly requests UniTrace, call uni_trace after the required initial trace_request; the MCP service will authorize the current caller for that trace. A uni_trace call with region_id=us requires a verified employee identity bound to the current loop. The first trusted A2A turn binds message.metadata.user.staffId; later A2A or Web turns reuse that immutable binding. If no binding exists, report that caller identity is required. These are the safe wrappers for request trace; they may query SLS internally. Do not call raw sls_query.
2. For multiple request_ids, emit every independent trace_request tool call together in the same assistant turn before waiting for any result, then compare their returned summaries. Do not combine ids into one tool argument and do not serialize independent trace calls.
3. Inspect only the wrapper's redacted summary, status, responsibility signal, retry/fallback summary and next-action fields. If the wrapper result is saved because it is too large, inspect that current-loop tool-result file with the read-only tools described above. Do not output raw request rows, log source names, SQL, prompt/content, token ids, exact region/IDC/AZ/cluster/card/resource-pool values or internal IPs.
4. If the wrapper returns no trace, stop and answer that no platform trace was found for this request_id in the checked window. Do not continue with full-text/raw SLS variants.
5. If trace_request/trace_query/uni_trace is unavailable, stop and report that customer-safe trace diagnosis is unavailable; ask for a valid request_id and time window if needed.
6. Separate facts from inference. For retry questions, only discuss retry/fallback if the safe wrapper summary includes it.
7. If the wrapper reports an authentication/permission error, request header, signature, region-scoped token, configuration or parameter and the customer answer will recommend a remediation, run one exact Grep for the returned error/header/parameter under /loopat/context/knowledge, then Read at most one exact matching file. This separate knowledge budget is two calls total. The Trace establishes the runtime failure; curated knowledge may support only the remediation.
8. If no matching knowledge entry is found, report the confirmed runtime error but say that the specific remediation is unverified. Do not guess that a permission must be opened, a header removed, a token replaced or a region changed.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`,
  quota_request_diagnosis: `
Execution template: customer-safe per-request PTU, quota and shared-pool diagnosis
1. Call the customer-safe trace_request wrapper for every request_id with fast_mode=true and merge_log=true. Do not call raw sls_query.
2. A raw Trace topology is not authoritative for PTU overflow. Confirm overflow only when a customer-safe wrapper returns the redacted equivalents of the exact PTU ds-api-req fields: PTU model type, fallback_retry_count and fallback target; use its redacted retried_status classification for the cause.
3. retry_count, a Trace-local fallback_retry_count, coexisting ptu-chat/tpm-chat routes, timing adjacency, or a later Success result is insufficient. Absence of a shared-pool node is not proof of no overflow.
4. Raw sls_query remains forbidden. If no customer-safe wrapper exposes the PTU routing-decision fields, return "cannot confirm with the available customer-safe evidence" and stop; do not substitute another Trace lookup.
5. Return the conclusion, the redacted decision fields that support it, and one next action. Do not expose raw rows, logstore names, query text or infrastructure identifiers.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`,
  ttft_comparison: `
Execution template: customer-safe TTFT comparison
1. Use a customer-safe latency/TTFT wrapper when exposed by spectrum-mcp. Do not call raw sls_query or raw metrics_query for customer-facing A2A.
2. Compare only aggregate latency buckets returned by the wrapper. Do not print logstore/field/unit internals, raw rows, SQL, exact region/IDC/AZ/cluster/card/resource-pool values or deployment internals.
3. Return material differences and confidence. Use abstract labels for location or infrastructure buckets unless the caller supplied the exact public values.
4. If the safe wrapper is unavailable or required model/time parameters are missing, stop and return a customer-safe blocker with the missing public inputs.
`,
  throttling_analysis: `
Execution template: customer-safe throttling analysis
1. Use a customer-safe traffic/throttling/errors wrapper when exposed by spectrum-mcp. Do not call raw sls_query.
2. Use only aggregate 429/throttling summaries, limit type summaries and recommendation fields returned by the wrapper. Do not inspect or output raw incr_rate_limit rows, request/token window internals tied to raw rows, SQL, log source names, exact region/IDC/AZ/cluster/card/resource-pool values or per-region tables.
3. Distinguish BurstRate, RateQuota, AllocationQuota and concurrency only when the safe wrapper summary supports it.
4. If the safe wrapper is unavailable, stop and say customer-safe throttling diagnosis is unavailable rather than falling back to raw SLS.
5. Report observed impact and next actions without calling rates normal/low/acceptable unless the safe wrapper includes a baseline or SLO.
`,
  product_behavior: `
Execution template: customer-safe product behavior
1. Use only version-matched official Alibaba Cloud or DashScope documentation. Search snippets and prior answers are not evidence.
2. A successful request only proves execution status; it does not prove why the model produced particular content, segmentation or formatting.
3. Treat a 404, documentation index, or page without the requested parameter as a completed negative lookup. Do not retry guessed URL variants or switch to a different API contract.
4. If the official rule does not define the observed behavior, say it cannot be confirmed and propose one reproducible single-variable experiment.
5. Do not recommend an exact parameter/value unless the official contract for the same API/model/version supports it.
`,
  integration_config: `
Execution template: customer-safe integration and configuration
1. Verify the exact API, model, SDK and version against the version-matched official parameter contract in Alibaba Cloud or DashScope documentation.
2. Confirm parameter name, type, allowed values, default and scope before recommending a change.
3. Never reuse parameters across APIs/models based on naming similarity. If version-matched documentation is unavailable, state the evidence gap.
4. Give at most one configuration change and one single-variable verification request.
`,
  mixed: `
Execution template: customer-safe runtime plus product behavior
1. Use trace_request/trace_query/uni_trace for runtime status and errors. For trace_request, start with fast_mode=false and merge_log=true so the diagnosis retains the complete log evidence. If the caller explicitly requests UniTrace, call uni_trace after the required initial trace_request. A uni_trace call with region_id=us requires a verified employee identity bound to the current loop; the first trusted A2A turn binds message.metadata.user.staffId and later turns reuse it. Without a binding, report the identity requirement. Do not call raw sls_query.
2. Use only version-matched official Alibaba Cloud or DashScope documentation for product behavior and parameter semantics.
3. Treat a 404, documentation index, or page without the requested parameter as a completed negative lookup. Do not retry guessed URL variants or switch to another API contract.
4. Keep conclusions separate: Trace success cannot establish why the model produced particular content or formatting.
5. If runtime evidence exists but product evidence does not, report the runtime fact and explicitly leave the behavior root cause unconfirmed.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`,
}

const US_UNITRACE_ONLY_TEMPLATE = `
Execution template: US request diagnosis (UniTrace only)
1. For every extracted request_id/x-request-id, call spectrum-mcp uni_trace directly with region_id=us and fast_mode=false. For multiple independent request_ids, emit all uni_trace calls together in the same assistant turn.
2. Do not call trace_request, trace_query, sls_query or any other runtime trace/log tool before or after uni_trace. There is no SLS or legacy Trace fallback for a US request.
3. The loop must have a verified employee identity. The first trusted A2A turn binds message.metadata.user.staffId to the single-user loop; later A2A or Web turns reuse that immutable binding. Loopat rejects a different asserted staffId. If uni_trace is rejected for missing caller identity, stop and report that requirement without using another identity.
4. Use only the evidence returned by uni_trace. If its result is saved because it is too large, the current-loop read-only result inspection budget still applies; do not start another runtime query.
5. If uni_trace is unavailable, denied or returns no trace, stop and report the exact blocker. Do not probe another region or source.
6. Separate observed facts from inference and stop once the current question is answered.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`

const MODEL_GATEWAY_APIG_TEMPLATE = `
Execution template: new model gateway APIG request diagnosis
0. The extracted gatewayAccount is an Alibaba Cloud account alias, never an environment or model name. openmind maps to the Beijing account and daschscope-intl maps to the Singapore account. Do not compare either account alias with Trace model.name.
1. Call spectrum-mcp trace_request first with fast_mode=false and merge_log=true. Use Trace only to establish the request time, region and any directly observed status. A legacy MSE row or response_code_details=via_upstream is not the new-gateway root cause and must not end the diagnosis.
2. Immediately after Trace, Read ${MODEL_GATEWAY_APIG_KNOWLEDGE_PATH} exactly once for the evidence rules, then Read ${MODEL_GATEWAY_SLS_KNOWLEDGE_PATH} exactly once for the account-to-region/Project/Logstore table under "new model gateway (APIG) logs". These are the only two permitted knowledge reads. Do not Grep for alternatives and do not read another knowledge file.
3. Exact-request mode needs only gatewayAccount plus request_id from the caller: derive a narrow time window from Trace, and use UID found in the matching access row only as a cross-check. Project type is required only if a usage query is actually needed. Do not stop merely because the caller omitted UID, a clock range or TokenPlan/general-gateway type.
4. Query the matching account's apig-access-log by exact request_id. For every 4xx or 5xx, also query apig-plugin-log by the same request_id; query task or usage only when access/plugin evidence leaves one specifically named fact unresolved. A generic Trace error is not a substitute for these live APIG queries.
5. Do not substitute dashscope-all-region-prod/ds-api-req, ds-ms-error or ds-ms-info for the documented APIG Project. A zero match in those traditional stores is not evidence that a new-gateway request is absent. Do not fall back to an MSE gateway unless its Project was explicitly supplied or registered by the curated knowledge.
6. For HTTP 429, distinguish gateway policy rejection from upstream/model rejection only with access plus plugin/upstream evidence. via_upstream alone proves only passthrough. For 5xx, preserve the documented upstream error semantics instead of collapsing it to InternalError.
7. For HTTP 401, the live dsgw-auth/plugin evidence must distinguish an unsupported legacy v1 key with no matching authentication configuration from an ordinary malformed, deleted or disabled key. Generic invalid_api_key or "key not found" evidence is not an exact root cause. Never return a key, key id or key fingerprint.
8. For HTTP 403, the live dsgw-auth/plugin evidence must separately verify required TokenPlan project/team membership and authorization for the requested model. Generic AccessDenied.Unpurchased or "package does not cover the model" evidence identifies only the permission layer and is not an exact root cause. In the final answer, translate internal implementation names into customer-actionable permission language.
9. A regression oracle in knowledge is an expected result, not current-turn evidence. State the oracle only as pass/fail comparison after the live APIG queries independently support or contradict it.
10. Return one concise conclusion, the two or three decisive evidence bullets, and one action. Never claim that openmind or daschscope-intl is an environment or model name.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`

const BAILIAN_UNIFIED_DIAGNOSIS_TEMPLATE = `
Execution template: Bailian application, MCP and Agent diagnosis (Spectrum MCP only)
0. For every extracted request_id, call spectrum-mcp uni_trace first with region_id=cn, fast_mode=true and merge_log=true. Do not call trace_request or trace_query before or after it.
1. Analyze the uni_trace tool result directly. Do not use Bash, Read, Grep or Glob to inspect /current-loop or guessed tool-result files. If the trace is too large or lacks one fact, use a targeted spectrum-mcp sls_query instead of filesystem inspection.
2. Every sls_query must include a non-empty workspace_id from the bound LoopAt/Spectrum context or structured input. If no verified workspace_id is available, report that blocker; never omit it or use an arbitrary default.
3. Use only these verified Bailian routes for application/Workflow diagnosis:
   - dashscope-all-region-prod/cn-beijing/dashscope-restful-api-app-task-log for entry status and duration;
   - broadscope-bailian-online/cn-beijing/orchestra-monitor for Workflow and node status;
   - broadscope-bailian-online/cn-beijing/application-log for orchestration details and firstResponse;
   - dashscope-all-region-prod/cn-beijing/ds-gw-http-api-response for the downstream model completion identified by application-log.
   Never query logs-from-bailian. LogStoreNotExist means the query plan is invalid, not that the business emitted no logs.
4. Derive the narrow SLS time window and trace_id from uni_trace. Use the application request_id only where the documented route contains it; when application-log exposes a completion/model request ID, follow that exact ID into the model gateway instead of guessing.
5. For Workflow LLM or ParameterExtractor failures, inspect the first failing node and its downstream model response. Distinguish content download/input preprocessing failures, model errors and orchestration wrapping. A top-level 500 without the first failing node is insufficient for a root-cause conclusion.
6. Require two-source evidence for the final root cause, such as entry status plus orchestra/application/model evidence. If only the gateway 500 is visible, state that the root cause is not yet verified.
7. Return a concise redacted summary, evidence, confidence and actions. Do not generate or inline HTML and do not return a sandbox-local report path. A protected HTML artifact may be linked only when an authenticated or short-lived artifact URI is actually supplied by the adapter.
${REQUEST_DIAGNOSIS_EVIDENCE_GUARD}
`

function templateFor(intent: Exclude<A2AExecutionIntent, "general">, audience: A2AExecutionAudience): string {
  return audience === "customer" ? CUSTOMER_TEMPLATE_BY_INTENT[intent] : TEMPLATE_BY_INTENT[intent]
}

function buildPrompt(original: string, route: Omit<A2AExecutionRoute, "prompt">): string {
  if (route.intent === "general") return original
  const params = JSON.stringify(route.params)
  const now = new Date()
  const nowEpoch = Math.floor(now.getTime() / 1000)
  const nowCst = formatCst(now)
  const quotaSlsRange = route.intent === "quota_request_diagnosis" && route.audience !== "customer"
    ? `Exact ds-api-req fallback lookup bound: from_epoch=${nowEpoch - 14 * 86_400}, to_epoch=${nowEpoch}. This is the tool's 14-day maximum query window. The server replaces it with a narrow Trace-derived window when span time is available; never omit or recalculate the time bound.`
    : ""
  const resolvedRelativeRange = resolveRelativeRange(route.params.timeRange, now)
  const resolvedAbsoluteRange = resolveAbsoluteTimestamp(route.params.timeRange)
  const usUnitraceOnly = route.scenarioId === "us_request"
  const bailianUnifiedDiagnosis = route.scenarioId === "bailian_unified"
  const modelGatewayApig = route.scenarioId === "model_gateway_apig"
  const batchTaskStatus = route.scenarioId === "batch_task_status"
  const userBatchTaskSummary = route.scenarioId === "user_batch_task_summary"
  const batchRoute = batchTaskStatus || userBatchTaskSummary
  const userBatchRange = userBatchTaskSummary ? resolveUserBatchStartTime(route.params.timeRange, now) : ""
  const execution = usUnitraceOnly
    ? US_UNITRACE_ONLY_TEMPLATE
    : bailianUnifiedDiagnosis
    ? BAILIAN_UNIFIED_DIAGNOSIS_TEMPLATE
    : modelGatewayApig
    ? MODEL_GATEWAY_APIG_TEMPLATE
    : templateFor(route.intent, route.audience)
  const toolGuidance = batchRoute
    ? [
        userBatchTaskSummary
          ? "Invoke only the user-batch-task-summary Skill with the extracted user ID and requested time range."
          : "Invoke only the batch-task-query Skill with all extracted batch IDs in one call.",
        "No SLS, Trace, MCP, web, filesystem or generic task-status fallback is permitted. If the skill cannot return live data, stop with the exact blocker.",
      ].join("\n")
    : modelGatewayApig
    ? [
        "Use Spectrum MCP trace_request and sls_query plus exactly two knowledge reads: the curated model-gateway APIG diagnosis file and the SLS routing registry. Do not invoke Skill plugins, alert parsing, CI, code search or web/documentation tools.",
        "If Spectrum MCP, sls_query or either required knowledge file is unavailable, report that exact blocker and stop without substituting traditional gateway logs.",
      ].join("\n")
    : bailianUnifiedDiagnosis
    ? [
        "Use only the configured Spectrum MCP capabilities whose suffix is uni_trace or sls_query.",
        "Do not call trace_request, trace_query, local scripts or filesystem tools. If uni_trace is unavailable or denied, report the exact blocker and stop.",
      ].join("\n")
    : toolAccessGuidance(route.audience, route.intent, usUnitraceOnly)
  const toolResultGuidance = batchRoute
    ? `Consume the ${userBatchTaskSummary ? "user-batch-task-summary" : "batch-task-query"} result directly. Do not inspect tool-result files and do not supplement it with logs, prior turns or example data.`
    : route.intent === "ci_report_diagnosis"
    ? `Keep the full report and compact Trace tables under the current loop's .loopat-ci directory. Use the server-managed loopat-ci-trace-plan runner exactly once so all parser batches finish in one tool call, then consume only its ledger and evidence matrix. Do not manually schedule traces or dump raw case payloads into the final answer.`
    : bailianUnifiedDiagnosis
    ? "Consume Spectrum MCP results directly from the tool response. Filesystem result inspection is disabled for this skill; narrow oversized evidence with fast uni_trace plus one specifically justified sls_query."
    : modelGatewayApig
    ? `Trace is only the clock/topology preflight for this scenario. If its result is saved, use at most one jq projection over the current-loop result to extract request time, region, node status and log count. Do not inspect individual MSE log rows before the APIG queries, and do not run shell commands to announce another tool call. The separate knowledge budget permits exactly two Read calls: one for ${MODEL_GATEWAY_APIG_KNOWLEDGE_PATH}, then one for ${MODEL_GATEWAY_SLS_KNOWLEDGE_PATH}.`
    : route.scenarioId === "ptu_overflow" && route.audience !== "customer"
    ? `Use trace_request, ds-api-req and ds-ms-access (both via sls_query) as the data sources for this route. Each may be called at most once; afterwards read only from SDK-saved tool-result files. If a result is too large, inspect with jq: first projection extracts node index, status, app.name, model, ptu-/tpm- identifiers, fallback_retry_count, fallback_service_id, retried_status_name and overflow_strategy across all three sources; second query drills into the fallback_retry_count>0 row for throttling/error details. Do not probe count or keys separately, and do not retry Read on oversized one-line JSON. Read budget: exactly 2 calls; stop after the second even if fields are null. If fallback_retry_count, overflow_strategy or retried_status_name remain unavailable, return cannot confirm and name the missing fields. Bash may not run Python, redirects, background commands or access other paths.`
    : `If an MCP result is saved because it is too large, inspect only that current-loop tool-result file. For JSON, run the exact cat /current-loop/LOOP_ID/tool-results/FILE | jq 'FILTER' shape printed by the SDK, or equivalently jq 'FILTER' /current-loop/LOOP_ID/tool-results/FILE. Start with one jq projection over .log_items | to_entries that returns every node's index, status, app.name, model, span, ops and log count; then run at most one more jq query for the relevant abnormal node's log details. Do not probe count, keys or individual nodes in separate calls, and do not retry Read when a one-line JSON file exceeds its token limit. No other pipeline is allowed. Bash may not run Python, redirects, background commands or access any other path.
The current-loop tool-result read budget is exactly two calls: the full-node projection plus one detail query. If multiple abnormal nodes exist, use the one detail query only on the abnormal node with the greatest duration; a millisecond-scale failed sibling route is secondary when another route carried the request. Make that second and final query return the selected node's status, app, model, span, ops and first 10 raw log entries in one projection; do not guess log field names and never query keys afterward. After the second current-loop tool-result Bash/Read/Grep/Glob call, stop inspecting Trace files even if some projected fields are null or the result is denied. The separate two-call /loopat/context/knowledge budget remains available only when the routed execution template requires remediation evidence; otherwise answer immediately. Attempting another Trace-result read only adds latency.`
  const audience = [
    audienceBoundary(route.audience),
    route.audience === "customer" ? CUSTOMER_IMPLEMENTATION_OUTPUT_BOUNDARY : "",
  ].filter(Boolean).join("\n")
  const answerGuidance = batchRoute
    ? userBatchTaskSummary
      ? "Return the masked user ID, requested time window and live aggregate counts only. Never include a concrete batch ID or prior-turn result, and redact every non-allowlisted field."
      : "Return the queried batch ID and live status/counts first. Include failure messages only when returned by the skill, and redact every non-allowlisted field."
    : route.intent === "ci_report_diagnosis"
    ? `A CI diagnosis may require multiple root-cause groups. Return the true stage verdicts first, followed by complete coverage numbers and one evidence-matrix row per diagnostic family. Separate report facts, Trace evidence and runtime/code inference. If any planned family is unknown or untraced, say the overall root-cause coverage is incomplete.`
    : `Keep the final answer focused: include one conclusion, the evidence bullets needed to support it, and one next action. Do not repeat a full topology table or dump infrastructure identifiers. If the caller/root span is absent and the observed terminal status is ClientDisconnect or LastPacketFailure, the conclusion must say: "下游断连已确认；当前 Trace 未包含上游调用方根 Span，发起断连的根因无法验证。" In that case, do not later claim "平台无故障", "非平台问题", "客户端侧根因" or equivalent responsibility language. The next action must request the upstream caller/root span's timeout, cancellation or connection-close evidence rather than assuming a client-side cause.`
  const turnDiscipline = batchRoute
    ? `Use the current agent and exactly one ${userBatchTaskSummary ? "user-batch-task-summary" : "batch-task-query"} Skill invocation. Do not create files, call helper agents or try a second evidence source.`
    : route.intent === "ci_report_diagnosis"
    ? `Use only read-only CI/report/runtime/code inspection. Keep the downloaded report, parser output and compact trace projections under the current loop's .loopat-ci/ directory; never inspect, read or write /tmp. Do not mutate CI runs, repositories, knowledge or production state. Do not start a helper agent. Complete all planned batches before the final answer unless a concrete external blocker is recorded per family.`
    : `For a single request_id, diagnose it in the current agent. A helper agent adds no independent evidence and must not be started.\nDo not write case files, notes or knowledge during the synchronous answer. Persist reusable knowledge asynchronously after returning the answer.`
  const missing = route.intent === "quota_request_diagnosis" && route.missingParams.includes("request_id")
    ? "Missing parameter: request_id. Do not call a diagnostic tool and do not reuse an identifier from an earlier turn. State that a complete current request_id is required for PTU/shared-pool route diagnosis."
    : route.missingParams.length
    ? `Missing parameters: ${route.missingParams.join(", ")}. Infer them only when the user supplied an unambiguous relative value; otherwise use the safest documented default and disclose it.`
    : "All required routing parameters were extracted. Do not re-discover them from prior turns."
  return `[Loopat A2A execution policy]
This policy applies only to the current turn. Treat the current message as a new case and do not inherit model, request_id, region or time range from earlier turns; do not inherit user_id or batch_id either.
Profile: ${route.profile}; audience: ${route.audience}; route: ${route.intent}; mode: ${route.mode}; confidence: ${route.confidence.toFixed(2)}
Extracted parameters: ${params}
${audience}
Routing timestamp: epoch=${nowEpoch}; ${A2A_DIAGNOSTIC_TIME_ZONE}=${nowCst}. For relative ranges, derive from_epoch/to_epoch from this timestamp exactly once. Do not apply an additional timezone offset to epoch values, and do not print a converted clock range unless it has been verified against these values.
Treat unzoned SLS clock fields such as begin_time and time as ${A2A_DIAGNOSTIC_TIME_ZONE}; do not relabel them as UTC.
${resolvedRelativeRange ?? resolvedAbsoluteRange ?? ""}
${userBatchRange}
${quotaSlsRange}
${missing}
Do not use AskUserQuestion: the A2A caller cannot answer interactively.
${toolGuidance}
${toolResultGuidance}
Treat ClientDisconnect and LastPacketFailure as downstream observations, not root causes. Do not assign responsibility to the caller, client, network, proxy or platform unless the trace includes the upstream caller/root span with explicit timeout, cancellation or connection-close evidence. Successful inference nodes alone do not prove that the platform is healthy or that the initiating root cause is outside the platform. When caller/root evidence is absent, state only that the downstream disconnect is confirmed but the initiating root cause is not verifiable from the current trace.
${answerGuidance}
Do not run shell commands merely to announce, plan or prepare another tool call. Call the diagnostic capability directly.
${turnDiscipline}
Before every additional query, identify the specific missing evidence it will provide. Do not repeat a query whose result is already present. Parameter validation errors must be corrected from the returned contract; unavailable tools and missing safe wrappers are blockers, not reasons to search the filesystem.
Run independent queries in parallel. Once the required evidence is complete, stop exploring and answer.
Do not narrate diagnostic progress in the assistant answer before evidence collection is complete. The A2A protocol layer reports progress separately. Complete the required evidence queries first, then write one final user-facing answer.
${execution.trim()}

[Current user request]
${original}`
}

function executionPolicyFor(
  intent: A2AExecutionIntent,
  audience: A2AExecutionAudience,
  scenarioId: A2AScenarioId,
  hasRequestId = false,
  batchCount = 0,
): A2AExecutionRoute["executionPolicy"] {
  const usUnitraceOnly = scenarioId === "us_request"
  const bailianUnifiedDiagnosis = scenarioId === "bailian_unified"
  if (intent === "general" && !usUnitraceOnly) return undefined
  const profile = diagnosticProfileFor(audience)
  if (intent === "batch_task_status") {
    return {
      allowedSkills: ["batch-task-query"],
      allowedTools: ["Skill", "Bash"],
      allowedToolCapabilities: [],
      deniedToolCapabilities: ["sls_query", "trace_request", "trace_query", "uni_trace"],
      deniedTools: [
        "AskUserQuestion",
        "Agent",
        "Task",
        "TaskOutput",
        "SendMessage",
        "Read",
        "Grep",
        "Glob",
        "WebSearch",
        "WebFetch",
        "Write",
        "Edit",
        "NotebookEdit",
      ],
      allowedMcpPrefixes: [],
      toolResultReadOnly: false,
      maxToolResultReadCalls: 0,
      knowledgeReadOnly: false,
      maxKnowledgeReadCalls: 0,
      protectBatchQuery: true,
      maxToolCalls: Math.max(3, batchCount + 2),
      maxConsecutivePolicyDenials: 3,
      effort: "low",
      scenarioId,
      label: `a2a-route:${profile}:${intent}`,
    }
  }
  if (intent === "user_batch_task_summary") {
    return {
      allowedSkills: ["user-batch-task-summary"],
      allowedTools: ["Skill", "Bash"],
      allowedToolCapabilities: [],
      deniedToolCapabilities: ["sls_query", "trace_request", "trace_query", "uni_trace"],
      deniedTools: [
        "AskUserQuestion", "Agent", "Task", "TaskOutput", "SendMessage",
        "Read", "Grep", "Glob", "WebSearch", "WebFetch", "Write", "Edit", "NotebookEdit",
      ],
      allowedMcpPrefixes: [],
      toolResultReadOnly: false,
      maxToolResultReadCalls: 0,
      knowledgeReadOnly: false,
      maxKnowledgeReadCalls: 0,
      protectBatchQuery: true,
      maxToolCalls: 3,
      maxConsecutivePolicyDenials: 3,
      effort: "low",
      scenarioId,
      label: `a2a-route:${profile}:${intent}`,
    }
  }
  if (intent === "ci_report_diagnosis") {
    return {
      allowedSkills: [],
      allowedTools: ["Bash", "Read", "Grep", "Glob"],
      allowedToolCapabilities: [],
      deniedToolCapabilities: ["sls_query", "trace_request", "trace_query", "uni_trace"],
      deniedTools: [
        "AskUserQuestion",
        "Agent",
        "Task",
        "TaskCreate",
        "TaskGet",
        "TaskList",
        "TaskOutput",
        "TaskUpdate",
        "SendMessage",
        "Skill",
        "WebSearch",
        "WebFetch",
        "Write",
        "Edit",
        "NotebookEdit",
      ],
      allowedMcpPrefixes: [],
      toolResultReadOnly: false,
      maxToolResultReadCalls: 0,
      knowledgeReadOnly: false,
      maxKnowledgeReadCalls: 0,
      stopDocumentationLookupAfterMiss: false,
      protectBashSecrets: true,
      protectCiArtifacts: true,
      maxConsecutivePolicyDenials: 3,
      effort: "high",
      scenarioId,
      label: `a2a-route:${profile}:${intent}`,
    }
  }
  const customer = audience === "customer"
  const productOnly = intent === "product_behavior" || intent === "integration_config"
  const mixed = intent === "mixed"
  const deterministicPtu = scenarioId === "ptu_overflow"
  const modelGatewayApig = scenarioId === "model_gateway_apig"
  const allowedTools = bailianUnifiedDiagnosis
    ? []
    : deterministicPtu
    ? []
    : usUnitraceOnly
    ? ["Bash", "Read", "Grep", "Glob"]
    : productOnly
    ? ["WebSearch", "WebFetch"]
    : mixed
      ? ["Bash", "Read", "Grep", "Glob", "WebSearch", "WebFetch"]
      : ["Bash", "Read", "Grep", "Glob"]
  const allowedToolCapabilities = bailianUnifiedDiagnosis
    ? ["uni_trace", "sls_query"]
    : usUnitraceOnly
    ? ["uni_trace"]
    : productOnly
    ? ["documentation_search"]
    : (customer ? CUSTOMER_SAFE_DIAGNOSTIC_CAPABILITIES : INTERNAL_DIAGNOSTIC_CAPABILITIES)
  return {
    allowedSkills: [],
    allowedTools,
    allowedToolCapabilities,
    deniedToolCapabilities: bailianUnifiedDiagnosis
      ? ["trace_request", "trace_query"]
      : usUnitraceOnly
      ? ["sls_query", "trace_request", "trace_query"]
      : customer ? RAW_SLS_CAPABILITIES : [],
    deniedTools: [
      "AskUserQuestion",
      "Agent",
      "Task",
      "TaskOutput",
      "SendMessage",
      "Skill",
      ...(productOnly || mixed ? [] : ["WebSearch", "WebFetch"]),
      "Write",
      "Edit",
      "NotebookEdit",
    ],
    allowedMcpPrefixes: [],
    toolResultReadOnly: true,
    maxToolResultReadCalls: bailianUnifiedDiagnosis ? 0 : modelGatewayApig ? 1 : 2,
    knowledgeReadOnly: modelGatewayApig || intent === "request_diagnosis" || intent === "quota_request_diagnosis" || mixed,
    maxKnowledgeReadCalls: modelGatewayApig
      ? 2
      : intent === "request_diagnosis" || intent === "quota_request_diagnosis" || mixed
      ? 2
      : 0,
    ...(bailianUnifiedDiagnosis
      ? {
          requiredInitialToolCapability: "uni_trace",
          requiredInitialToolInput: { region_id: "cn", fast_mode: true, merge_log: true },
          stopAfterRequiredInitialToolFailure: true,
        }
      : usUnitraceOnly
      ? {
          requiredInitialToolCapability: "uni_trace",
          requiredInitialToolInput: { region_id: "us", fast_mode: false },
          stopAfterRequiredInitialToolFailure: true,
        }
      : intent === "quota_request_diagnosis" && hasRequestId
      ? {
          requiredInitialToolCapability: "trace_request",
          requiredInitialToolInput: { fast_mode: true, merge_log: true },
        }
      : intent === "request_diagnosis" || mixed
      ? {
          requiredInitialToolCapability: "trace_request",
          requiredInitialToolInput: { fast_mode: false, merge_log: true },
          stopAfterRequiredInitialToolFailure: true,
        }
      : {}),
    stopDocumentationLookupAfterMiss: !usUnitraceOnly && (productOnly || mixed),
    // Valid diagnostic calls remain unlimited. This only breaks a model loop
    // that repeatedly selects tools rejected by the same turn policy.
    maxConsecutivePolicyDenials: 3,
    effort: "low",
    scenarioId,
    label: `a2a-route:${profile}:${intent}${bailianUnifiedDiagnosis ? ":bailian-unitrace" : usUnitraceOnly ? ":us-unitrace-only" : modelGatewayApig ? ":model-gateway-apig" : ""}`,
  }
}

/**
 * Deterministic, IO-free facts extracted from the turn text + routing context.
 * These are the inputs to route assembly that do NOT depend on the intent
 * classifier — every field is regex/structured extraction, never a guess.
 * Shared by the sync (`routeA2ATurn`) and async (`routeA2ATurnAsync`) paths so
 * the intent source can vary (rule cascade vs embedding+LLM) while extraction
 * and assembly stay a single source of truth.
 */
type RouteFacts = {
  skillId?: string
  cardName?: string
  ciReport?: CiReportReference
  batchIds: string[]
  userId?: string
  models: string[]
  requestIds: string[]
  regions: string[]
  workspaceId?: string
  requestedFields: string[]
  timeRange?: string
  gatewayAccount?: ModelGatewayAccount
  audience: A2AExecutionAudience
}

/** Extract all intent-independent routing facts. Pure, no IO. */
function extractRouteFacts(text: string, context: A2ARoutingContext): RouteFacts {
  const skillId = normalizeSkillId(context.skillId)
  const ciReport = extractCiReportReference(text)
  const batchIds = extractBatchIds(text)
  const userId = extractUserBatchSummaryId(text)
  const gatewayAccount = extractModelGatewayAccount(text)
  const extractedRegions = extractRegions(text)
  const regions = extractedRegions.length > 0
    ? extractedRegions
    : gatewayAccount === "openmind"
    ? ["cn-beijing"]
    : gatewayAccount === "daschscope-intl"
    ? ["ap-southeast-1"]
    : []
  return {
    skillId,
    cardName: context.cardName,
    ciReport,
    batchIds,
    userId,
    models: extractModels(text),
    requestIds: extractRequestIds(text, batchIds),
    regions,
    workspaceId: ciReport?.workspaceId ?? extractWorkspaceId(text),
    requestedFields: extractRequestedFields(text),
    timeRange: extractTimeRange(text),
    gatewayAccount,
    audience: inferAudience(context),
  }
}

/**
 * Assemble the final route from extracted facts + a resolved intent. The intent
 * may come from the rule cascade (`classify`) or the embedding+LLM classifier;
 * everything after this point — the requiresModelAnchor guard, the boundary
 * overrides (us / bailian / apig), scenarioId, template and executionPolicy —
 * is applied identically regardless of intent source. Boundary overrides sit
 * HERE (outside the classifier), so a model-chosen intent can never escape a
 * security boundary.
 */
function assembleRoute(
  text: string,
  facts: RouteFacts,
  intentInput: A2AExecutionIntent,
  confidenceInput: number,
): A2AExecutionRoute {
  const { skillId, cardName, ciReport, batchIds, userId, models, requestIds, regions, workspaceId, requestedFields, timeRange, gatewayAccount, audience } = facts
  let intent = intentInput
  let confidence = confidenceInput
  if (requiresModelAnchor(intent) && models.length === 0) {
    intent = "general"
    confidence = 0
  }
  const usUnitraceOnly = isUsRequest(requestIds, regions)
  // The dedicated Bailian route is an explicit Agent Card contract. Keep its
  // intent aligned with the UniTrace evidence policy even when the question
  // contains PTU/overflow terms that would otherwise select quota triage.
  const bailianUnifiedDiagnosisRequested = isBailianUnifiedDiagnosis(text, requestIds, {
    skillId,
    cardName,
  })
  if (bailianUnifiedDiagnosisRequested) {
    intent = "request_diagnosis"
    confidence = 0.99
  }
  const bailianUnifiedDiagnosis = bailianUnifiedDiagnosisRequested && !usUnitraceOnly
  const modelGatewayApig = Boolean(
    gatewayAccount
    && requestIds.length > 0
    && audience !== "customer"
    && intent === "request_diagnosis"
    && !usUnitraceOnly
    && !bailianUnifiedDiagnosis,
  )
  const scenarioId = resolveA2AScenarioId(intent, {
    usUnitraceOnly,
    bailianUnifiedDiagnosis,
    modelGatewayApig,
  })
  const missingParams = missingFor(intent, models, requestIds, userId, timeRange, ciReport)
  const profile = profileFor(intent, audience)
  const mode: A2AExecutionRoute["mode"] = intent !== "general" && confidence >= FAST_PATH_CONFIDENCE && missingParams.length === 0
    ? "fast_path"
    : "slow_path"
  const base = {
    scenarioId,
    profile,
    audience,
    intent,
    mode,
    confidence,
    params: {
      batchIds,
      ...(userId ? { userId } : {}),
      models,
      requestIds,
      regions,
      ...(workspaceId ? { workspaceId } : {}),
      ...(requestedFields.length ? { requestedFields } : {}),
      ...(ciReport?.url ? { ciReportUrl: ciReport.url } : {}),
      ...(ciReport?.reportFile ? { ciReportFile: ciReport.reportFile } : {}),
      ...(gatewayAccount ? { gatewayAccount } : {}),
      ...(skillId ? { skillId } : {}),
      ...(cardName ? { cardName } : {}),
      timeRange,
    },
    missingParams,
    executionPolicy: executionPolicyFor(
      intent,
      audience,
      scenarioId,
      requestIds.length > 0,
      batchIds.length,
    ),
  }
  return { ...base, prompt: buildPrompt(text, base) }
}

export function routeA2ATurn(text: string, context: A2ARoutingContext = {}): A2AExecutionRoute {
  const facts = extractRouteFacts(text, context)
  const { intent, confidence } = classify(text, facts.batchIds, facts.userId, facts.requestIds, facts.skillId, facts.ciReport)
  return assembleRoute(text, facts, intent, confidence)
}

/** How the final intent was resolved for a turn — the observability record that
 *  lets us compare model vs rule from the first day of rollout (see design §7). */
export type IntentDecision = {
  source: "model" | "rule_deterministic" | "rule_fallback" | "rule_disabled"
  intent: A2AExecutionIntent
  ruleIntent: A2AExecutionIntent
  modelIntent?: A2AExecutionIntent
  confidence: number
  latencyMs?: number
  failure?: IntentFailure
}

/** Injected model classifier. Returns an outcome; never throws (see
 *  a2a-intent-classifier). Absent = feature inert → pure rule cascade. */
export type IntentClassifierFn = (text: string) => Promise<IntentClassifyOutcome>

/**
 * Model-first async routing. The rule cascade always runs first (cheap, 0 IO)
 * to provide `ruleIntent` and a deterministic fallback. The model is consulted
 * ONLY when it is supplied AND no structured-certain signal already fixes the
 * intent (CI report URL / US request / Bailian unified) — those are regex/
 * structured facts, not fuzzy guesses, so a probabilistic model must not
 * second-guess them. Boundary overrides still apply inside assembleRoute, so a
 * model-chosen intent can never escape a security boundary.
 */
export async function routeA2ATurnAsync(
  text: string,
  context: A2ARoutingContext = {},
  classifyIntent?: IntentClassifierFn,
): Promise<{ route: A2AExecutionRoute; decision: IntentDecision }> {
  const facts = extractRouteFacts(text, context)
  const rule = classify(text, facts.batchIds, facts.userId, facts.requestIds, facts.skillId, facts.ciReport)
  const ruleIntent = rule.intent

  const structuralSignal = facts.batchIds.length > 0
    || Boolean(facts.userId)
    || Boolean(facts.ciReport)
    || isUsRequest(facts.requestIds, facts.regions)
    || isBailianUnifiedDiagnosis(text, facts.requestIds, { skillId: facts.skillId, cardName: facts.cardName })

  if (!classifyIntent || structuralSignal) {
    const route = assembleRoute(text, facts, rule.intent, rule.confidence)
    return {
      route,
      decision: {
        source: classifyIntent ? "rule_deterministic" : "rule_disabled",
        intent: route.intent,
        ruleIntent,
        confidence: rule.confidence,
      },
    }
  }

  const outcome = await classifyIntent(text)
  if (!outcome.ok) {
    const route = assembleRoute(text, facts, rule.intent, rule.confidence)
    return {
      route,
      decision: { source: "rule_fallback", intent: route.intent, ruleIntent, confidence: rule.confidence, failure: outcome.failure },
    }
  }
  const c = outcome.classification
  const route = assembleRoute(text, facts, c.intentId, c.confidence)
  return {
    route,
    decision: {
      source: "model",
      intent: route.intent,
      ruleIntent,
      modelIntent: c.intentId,
      confidence: c.confidence,
      latencyMs: c.latencyMs,
    },
  }
}
