import type { A2AExecutionRoute } from "./a2a-execution-router"
import { isDocumentationLookupMiss, isKnowledgeReader, toolCapability } from "./turn-execution-policy"
import { extractCuratedKnowledgeEvidence } from "./a2a-knowledge-evidence"
import {
  isCanonicalPtuApiRequestQueryInput,
  ptuApiRequestQueryRequestId,
  summarizePtuTraceEvidence,
  type PtuTraceTriage,
} from "./a2a-ptu-triage"

type ToolEvidence = {
  name: string
  input?: unknown
  output?: unknown
  ok?: boolean
  truncated?: boolean
}

export type A2AEvidenceSummary = {
  toolCalls: number
  successfulTools: number
  attemptedToolCapabilities: string[]
  runtimeStatusCodes: string[]
  runtimeFailureNames: string[]
  hasApiKeyIdField: boolean
  hasPopulatedApiKeyId: boolean
  hasTraceEvidence: boolean
  hasRuntimeEvidence: boolean
  hasRuntimeFailureEvidence: boolean
  traceSuccessOnly: boolean
  hasDirectFailureSignal: boolean
  hasCausalEvidence: boolean
  hasResponsibilityEvidence: boolean
  hasUpstreamCallerRootEvidence: boolean
  terminalObservations: string[]
  matchedRequestIds: string[]
  missingRequestIds: string[]
  hasAuthoritativeProductEvidence: boolean
  hasAuthoritativeKnowledgeEvidence: boolean
  hasRecommendationEvidence: boolean
  documentedParameters: string[]
  knowledgeIdentifiers: string[]
  knowledgeRemediationSignals: string[]
  ptuTraceTriage: PtuTraceTriage
  ciDiagnosticFamilyCount: number | null
  ciTracePlanCount: number | null
  ciTracePlanBatchCount: number | null
  ciTracePlanUntraceableCount: number | null
  ciTraceExecutedCount: number
  ciTraceFailedCount: number
  ciCompletedTraceBatches: number[]
  ciTraceBatchMarkersValid: boolean
  ciTraceErrorSignals: string[]
  ciUsedSharedTmp: boolean
  ciHasConcurrencyPressureEvidence: boolean
  ciHasControlledAbRecoveryEvidence: boolean
}

export type A2AAnswerGateResult = {
  text: string
  action: "pass" | "downgrade"
  reasons: string[]
  evidence: A2AEvidenceSummary
}

const TRACE_TOOL_RE = /(?:^|__)(?:trace_(?:request|query)|uni_trace)$/i
const RUNTIME_TOOL_RE = /(?:(?:trace_(?:request|query)|uni_trace)|sls_query|deployment_(?:traffic|latency|errors)|inference_metrics|metrics|user_request_history)$/i
const OFFICIAL_SOURCE_RE = /(?:https?:\/\/)?(?:help\.aliyun\.com|www\.alibabacloud\.com\/help|aliyun\.com\/product|dashscope\.aliyuncs\.com)\b/i
const SUCCESS_RE = /\b(?:success|succeeded|completed|complete|ok|normal|passed|200|2\d\d)\b/i
const FAILURE_RE = /\b(?:429|5\d\d|failed|failure|error|timeout|timed[_ -]?out|throttl|ratequota|burst(?:rate)?|allocationquota|reject(?:ed|_reason)?|cancelled|disconnect)\b/i
const CAUSE_FIELD_RE = /^(?:root_?cause|cause|error_?code|error_?message|failure_?reason|reject_?reason|status_?code|status_?name|retried_status_(?:code|name)|diagnosis|responsibility)$/i
const CAUSAL_FIELD_RE = /^(?:root_?cause|cause|error_?code|error_?message|failure_?reason|reject_?reason|retried_status_(?:code|name)|diagnosis)$/i
const RESPONSIBILITY_FIELD_RE = /^(?:responsibility|responsible_?(?:party|component)|initiated_?by|caused_?by|owner)$/i
const RECOMMENDATION_FIELD_RE = /^(?:next_?action|recommendation|remediation|suggestion)$/i

const DEFINITE_CAUSE_RE = /(?:根因|直接原因|具体原因)\s*(?:是|为|在于|[:：])|(?:原因是|原因在于)|(?:由于|因为).{0,80}(?:导致|造成)/s
const UNSUPPORTED_LIKELY_CAUSE_RE = /(?:最可能|大概率|基本可以判断|推测|倾向于).{0,40}(?:原因|根因|导致|造成)|(?:原因|根因).{0,12}(?:可能是|大概率是)/
const RESPONSIBILITY_RE = /(?:非|不是)(?:平台|服务端|客户端|客户侧|调用方)(?:侧)?(?:问题|故障|责任)|(?:平台|服务端|客户端|客户侧|调用方)(?:侧)?(?:无|没有)(?:问题|故障|责任)|(?:平台|服务端|客户端|客户侧|调用方)(?:侧)?(?:问题|故障|责任|根因|导致|造成)|与(?:平台|服务端|客户端|客户侧|调用方)(?:侧)?无关|责任(?:在于|属于|归于|归属|是|为)/
const TERMINAL_OBSERVATION_RE = /\b(?:LastPacketFailure|ClientDisconnect)\b/gi
const UPSTREAM_ROOT_SCOPE_RE = /(?:upstream|caller|调用方|上游).{0,80}(?:root[_ -]?span|根\s*span)|(?:root[_ -]?span|根\s*span).{0,80}(?:upstream|caller|调用方|上游)/i
const UPSTREAM_INITIATION_RE = /\b(?:upstream|caller)[_-]?(?:timeout|cancel(?:led|ation)?|connection[_-]?(?:close|closed))\b|(?:timeout|cancel(?:led|ation)?|connection[_-]?(?:close|closed))[_-]?(?:by[_-]?)?(?:upstream|caller)\b|(?:上游|调用方).{0,80}(?:超时|取消|关闭连接|连接关闭)|(?:超时|取消|关闭连接|连接关闭).{0,80}(?:上游|调用方)/i
const MISSING_UPSTREAM_ROOT_RE = /(?:未|没有|缺少|缺失|无|not|without|missing|absent).{0,40}(?:upstream|caller|调用方|上游).{0,40}(?:root[_ -]?span|根\s*span)|(?:upstream|caller|调用方|上游).{0,40}(?:root[_ -]?span|根\s*span).{0,40}(?:未|没有|缺少|缺失|无|not|without|missing|absent)/i
const PARAMETER_ADVICE_RE = /(?:建议|需要|应当|可以|请)(?:将|把)?\s*(?:开启|启用|关闭|设置|修改|调整|增加|降低|调高|调低)?\s*(?:\*\*|`|["'“”])?[a-z][a-z0-9_.-]{2,}(?:\*\*|`|["'“”])?(?:\s*(?:=|设置为|修改为|调整为|为|到)\s*[^\s，。；]+)?/i
const PRODUCT_RULE_RE = /(?:产品|模型|VAD|标点模型|端点检测|断句|声纹|双声道).{0,50}(?:一定|默认会|不会|只会|必然|就是|导致|造成)/i
const CASE_PRODUCT_ATTRIBUTION_RE = /(?:问题|异常|现象|合句|断句).{0,24}(?:属于|归因于|源于|是).{0,30}(?:产品行为|模型行为|VAD|标点|端点检测)|(?:VAD|标点模型|端点检测|双声道).{0,50}(?:导致|造成|归因于|源于)/i
const PARAMETER_IDENTIFIER_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gi
const TECHNICAL_IDENTIFIER_RE = /\b(?:x-[a-z0-9]+(?:-[a-z0-9]+)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+|[a-z][a-z0-9]+(?:-[a-z0-9]+)+)\b/gi
const REMEDIATION_CLAIM_RE = /(?:(?:建议|下一步|处理方式|修复方式|解决方式|需要|应当|应该).{0,160}|请\s*)(?:检查|确认|开通|启用|关闭|移除|删除|替换|重签|重新签名|调整|修改|配置|核对)(?:.{0,120}(?:权限|请求头|header|签名|令牌|token|地域|region|配置|参数))?/is
const KNOWLEDGE_MISS_RE = /(?:no matches found|no files found|not found|没有匹配|未找到|不存在|无法读取|permission denied|enoent)/i
const RUNTIME_NO_DATA_RE = /\b(?:no (?:matching )?(?:trace|record|result|request)s? found|no (?:trace|record|result)s?|zero hits?|0 (?:trace|record|result)s?|request not found)\b|(?:未查到|未找到|没有找到|零命中|无)(?:任何)?(?:相关|匹配|对应|目标)?(?:调用链路|链路|trace|请求记录|记录|结果)/i
const REQUEST_ID_FIELD_RE = /^(?:request_?id|request_?uuid|x[-_]?request[-_]?id)$/i
const DOWNSTREAM_UNCERTAINTY_RE = /(?:(?:无法|不能|不可|尚不能|未能).{0,40}(?:确认|判断|验证).{0,40}(?:断连|中断|发起方|哪一方|根因|责任)|(?:断连|中断).{0,40}(?:发起方|哪一方|根因|责任).{0,24}(?:未知|不明|无法|不能|未能))/is
const DOWNSTREAM_NEXT_ACTION_RE = /(?:(?:下一步|请|需要|建议).{0,120}(?:补充|提供|查询|检查|核对).{0,120}(?:上游|调用方|最上游|根\s*span|超时|取消|连接关闭|关闭连接))/is
const NO_TARGET_EVIDENCE_ANSWER_RE = /(?:未查到|未找到|没有找到|零命中|无)(?:任何)?(?:相关|匹配|对应|目标)?(?:调用链路|链路|trace|请求记录|记录|结果)|no (?:matching )?(?:trace|record|result|request)s? found/i
const REQUIRED_CAPABILITY_BLOCKER_RE = /(?:uni_trace|trace_request).{0,120}(?:HTTP\s*40[13]|鉴权失败|授权失败|authorization failed|unauthorized|forbidden|不可用|被拒绝|denied)/is
const PTU_UNCERTAIN_ANSWER_RE = /(?:(?:无法|不能|不可|尚不能|未能|证据不足).{0,36}(?:确认|判断)?.{0,24}溢出|溢出.{0,36}(?:无法|不能|不可|尚不能|未能|证据不足)|cannot\s+confirm.{0,36}overflow|insufficient\s+evidence.{0,36}overflow)/i
const PTU_NO_OVERFLOW_ANSWER_RE = /(?:(?:确认|结论[:：]?)?.{0,16}(?:未|没有|无)(?:发生)?(?:到)?(?:共享池)?溢出|(?:did\s+not|no)\s+overflow)/i
const PTU_OVERFLOW_ANSWER_RE = /(?:(?:确认|结论[:：]?).{0,20}(?:已|发生)?(?:到)?(?:共享池)?溢出|(?:已|发生了?|存在).{0,12}(?:到)?(?:共享池)?溢出|overflowed?\s+to\s+(?:the\s+)?shared)/i
const CI_CONCURRENCY_CAUSE_RE = /(?:(?:根因|直接原因|主因|归因|导致|造成).{0,80}(?:并发|容量压力|排队|队列压力)|(?:并发|容量压力|排队|队列压力).{0,80}(?:根因|主因|导致|造成|归因))/i
const CI_TIMEOUT_CAUSE_RE = /(?:(?:根因|直接原因|主因|归因|导致|造成).{0,80}(?:测试框架超时|调用方超时|客户端超时)|(?:测试框架超时|调用方超时|客户端超时).{0,80}(?:根因|主因|导致|造成|归因))/i
const CI_PLATFORM_HEALTH_RE = /(?:平台|服务端).{0,12}(?:功能正常|正常|健康|无故障|没有问题)|(?:非|不是)(?:模型|平台|服务端)(?:本身)?(?:问题|故障|回归|根因)/i
const CI_EXPLICIT_UNCERTAINTY_RE = /(?:无法|不能|不可|不得|不应|不要|禁止|不足以|证据不足|未证实|未确认|不可归因|不能归因|unknown|untraced)/i
const CI_CONDITIONAL_TEST_PLAN_RE = /(?:^|[:：；。]\s*)(?:若|如果|假如).{0,160}(?:则|再|可|才能)?|(?:^|\*\*)复验(?:\*\*)?[:：]/i
const CI_FAMILY_META_RE = /DIAGNOSTIC_FAMILY_META:\s*total=(\d+)/gi
const CI_TRACE_META_RE = /TRACE_PLAN_META:\s*planned=(\d+);\s*batches=(\d+);\s*untraceable=(\d+)/gi
const CI_TRACE_BATCH_RE = /TRACE_BATCH_RESULT:\s*batch=(\d+);\s*executed=(\d+);\s*failed=(\d+);\s*ids=([^\n\r]+)/gi
const CI_TRACE_RUNNER_RESULT_RE = /TRACE_REQUEST_RESULT:\s*request_id=([0-9a-f-]{36});\s*status=(executed|failed);\s*artifact=([^\n\r;]+)/gi
const CI_TRACE_RUNNER_COMMAND_RE = /^\/usr\/local\/bin\/loopat-ci-trace-plan\s+--summary\s+\.loopat-ci\/parser_output\.json\s+--workspace\s+[A-Za-z0-9][A-Za-z0-9_-]{3,127}\s+--output-dir\s+\.loopat-ci(?:\s+2>&1\s*\|\s*(?:tee\s+\.loopat-ci\/trace_runner\.log\s*\|\s*)?tail\s+-[1-9]\d{0,2})?\s*$/
const CI_TRACE_COVERAGE_RE = /TRACE_PLAN_COVERAGE:\s*executed=(\d+);\s*planned=(\d+);\s*untraceable=(\d+);\s*failed=(\d+)/i
const CI_ROOT_DENOMINATOR_RE = /ROOT_CAUSE_DENOMINATOR:\s*confirmed_root=(\d+);\s*boundary_only=(\d+);\s*unknown=(\d+);\s*untraced=(\d+);\s*total=(\d+)/i
const CI_FAMILY_ROW_START_RE = /^\s*\|\s*DF-\d{3}\s*\|/
const CI_FAMILY_ROW_RE = /^\s*\|\s*DF-(\d{3})\s*\|.*\|\s*(confirmed_root|boundary_only|unknown|untraced)\s*\|\s*$/
const GENERIC_TECHNICAL_IDENTIFIERS = new Set([
  "fast_mode",
  "merge_log",
  "request_id",
  "status_code",
  "trace_request",
  "uni_trace",
])

function remediationSignals(text: string): string[] {
  const signals: string[] = []
  if (/(?:重新签发|重签|re-?sign|region-scoped)/i.test(text)) signals.push("region_resign")
  if (/(?:移除|删除|去掉|不传|remove).{0,80}(?:x-[a-z0-9-]+|header)|(?:x-[a-z0-9-]+|header).{0,80}(?:移除|删除|去掉|不传|remove)/i.test(text)) {
    signals.push("header_removal")
  }
  if (/(?:(?:申请|开通|授予|grant|enable).{0,80}(?:权限|授权|permission|workspace)|(?:权限|授权|permission|workspace).{0,80}(?:申请|开通|授予|grant|enable))/i.test(text)) {
    signals.push("permission_enablement")
  }
  if (/(?:(?:代理|proxy|higress|envoy).{0,80}(?:注入|改写|篡改|inject|rewrite)|(?:注入|改写|篡改|inject|rewrite).{0,80}(?:代理|proxy|higress|envoy))/i.test(text)) {
    signals.push("proxy_rewrite")
  }
  return [...new Set(signals)]
}

function assertedRemediationSignals(text: string): string[] {
  const assertionText = text
    .split(/\n/)
    .filter((line) => !/(?:未证实|无法确认|不能确认|尚不能|可能|假设|待确认|不应|不要|不建议)/.test(line))
    .join("\n")
  return remediationSignals(assertionText)
}

function toolName(data: unknown): string {
  if (!data || typeof data !== "object") return "unknown"
  const value = (data as Record<string, unknown>).tool
  return typeof value === "string" ? value : "unknown"
}

function toolUseId(data: unknown): string {
  if (!data || typeof data !== "object") return ""
  const value = (data as Record<string, unknown>).tool_use_id
  return typeof value === "string" ? value : ""
}

function safeString(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return ""
  }
}

function parsedValue(value: unknown): unknown {
  if (typeof value !== "string") return value
  const trimmed = value.trim()
  if (!trimmed || !["{", "["].includes(trimmed[0] ?? "")) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

function normalizedExpectedRequestIds(requestIds: string[]): string[] {
  return [...new Set(requestIds.map((id) => id.trim().toLowerCase()).filter(Boolean))]
}

function targetedRequestIds(record: ToolEvidence, expectedRequestIds: string[]): string[] {
  const input = safeString(record.input).toLowerCase()
  return expectedRequestIds.filter((id) => input.includes(id))
}

function outputRequestIds(value: unknown): string[] {
  const root = parsedValue(value)
  const requestIds = new Set<string>()
  const seen = new Set<unknown>()
  const visit = (current: unknown, depth: number) => {
    if (depth > 8 || current === null || current === undefined || seen.has(current)) return
    if (typeof current !== "object") {
      const nested = parsedValue(current)
      if (nested !== current) visit(nested, depth + 1)
      return
    }
    seen.add(current)
    if (Array.isArray(current)) {
      current.slice(0, 500).forEach((item) => visit(item, depth + 1))
      return
    }
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      if (REQUEST_ID_FIELD_RE.test(key) && typeof child === "string" && child.trim()) {
        requestIds.add(child.trim().toLowerCase())
      }
      visit(child, depth + 1)
    }
  }
  visit(root, 0)
  return [...requestIds]
}

function hasExplicitRuntimeNoData(output: unknown): boolean {
  const root = parsedValue(output)
  if (typeof root === "string") return RUNTIME_NO_DATA_RE.test(root)
  if (!root || typeof root !== "object" || Array.isArray(root)) return false
  const record = root as Record<string, unknown>
  const resultContainers = ["log_items", "rows", "traces", "records", "results"]
    .filter((key) => Object.prototype.hasOwnProperty.call(record, key))
    .map((key) => record[key])
  if (resultContainers.some((value) => Array.isArray(value) && value.length > 0)) return false
  if (resultContainers.length > 0 && resultContainers.every((value) => Array.isArray(value) && value.length === 0)) return true
  return ["message", "error", "detail", "reason"]
    .some((key) => typeof record[key] === "string" && RUNTIME_NO_DATA_RE.test(record[key] as string))
}

function runtimeRecordRequestMatch(
  record: ToolEvidence,
  expectedRequestIds: string[],
  inheritTargetedTrace: boolean,
): { relevant: boolean; matchedRequestIds: string[] } {
  if (expectedRequestIds.length === 0) return { relevant: true, matchedRequestIds: [] }
  const targeted = targetedRequestIds(record, expectedRequestIds)
  const effectiveTargets = targeted.length > 0
    ? targeted
    : inheritTargetedTrace && isDerivedTraceRead(record, true)
      ? expectedRequestIds
      : []
  if (effectiveTargets.length === 0 || hasExplicitRuntimeNoData(record.output)) {
    return { relevant: false, matchedRequestIds: [] }
  }
  const explicitOutputIds = outputRequestIds(record.output)
  if (explicitOutputIds.length === 0) return { relevant: true, matchedRequestIds: effectiveTargets }
  const matchedRequestIds = effectiveTargets.filter((id) => explicitOutputIds.includes(id))
  return { relevant: matchedRequestIds.length > 0, matchedRequestIds }
}

function normalizeAnswerClaims(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[^>]+>/g, " ")
    .replace(/[*_~`>#]/g, "")
    .replace(/[ \t]+/g, " ")
}

function ptuAnswerOutcomeClaim(text: string): PtuTraceTriage["outcome"] | undefined {
  if (PTU_UNCERTAIN_ANSWER_RE.test(text)) return "cannot_confirm"
  if (PTU_NO_OVERFLOW_ANSWER_RE.test(text)) return "confirmed_no_overflow"
  if (PTU_OVERFLOW_ANSWER_RE.test(text)) return "confirmed_overflow"
  return undefined
}

function isExactPtuApiRequestQuery(
  record: ToolEvidence,
  expectedRequestIds: string[],
  expectedWorkspaceId?: string,
): boolean {
  if (!/sls_query$/i.test(record.name) || !isCanonicalPtuApiRequestQueryInput(record.input)) return false
  const requestId = ptuApiRequestQueryRequestId(record.input)?.toLowerCase()
  if (expectedRequestIds.length > 0 && !expectedRequestIds.some((id) => id.toLowerCase() === requestId)) return false
  if (expectedWorkspaceId) {
    const workspaceId = (record.input as Record<string, unknown>).workspace_id
    if (workspaceId !== expectedWorkspaceId) return false
  }
  return true
}

function combinedPtuTraceTriage(
  records: ToolEvidence[],
  expectedRequestIds: string[],
  expectedWorkspaceId?: string,
): PtuTraceTriage {
  const classified = records.map((record) => {
    const apiRequestLog = isExactPtuApiRequestQuery(record, expectedRequestIds, expectedWorkspaceId)
    return {
      apiRequestLog,
      summary: summarizePtuTraceEvidence(record.output, apiRequestLog ? "api_request_log" : "trace"),
    }
  })
  const summaries = classified.map(({ summary }) => summary)
  const decisionSummaries = classified
    .filter(({ apiRequestLog }, index) => apiRequestLog && records[index]?.truncated !== true)
    .map(({ summary }) => summary)
  const ptuRouteMarker = summaries.some((summary) => summary.ptuRouteMarker)
  const sharedPoolMarker = summaries.some((summary) => summary.sharedPoolMarker)
  // Even an explicit-looking field in Trace is not enough for this route:
  // PTU overflow and no-overflow decisions must come from ds-api-req.
  const explicitOverflowMarker = decisionSummaries.some((summary) => summary.explicitOverflowMarker)
  const explicitNoOverflowMarker = decisionSummaries.some((summary) => summary.explicitNoOverflowMarker)
  const outcome = ptuRouteMarker && explicitOverflowMarker && !explicitNoOverflowMarker
    ? "confirmed_overflow"
    : ptuRouteMarker && explicitNoOverflowMarker && !explicitOverflowMarker
      ? "confirmed_no_overflow"
      : "cannot_confirm"
  return { ptuRouteMarker, sharedPoolMarker, explicitOverflowMarker, explicitNoOverflowMarker, outcome }
}

function isFailureValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0) return false
  const text = safeString(value).trim()
  if (!text || /^(?:none|null|unknown|success|succeeded|completed|ok|normal|passed|200|2\d\d)$/i.test(text)) return false
  return FAILURE_RE.test(text) || text.length > 0
}

type RuntimeSemantics = {
  failure: boolean
  recommendation: boolean
  causal: boolean
  responsibility: boolean
  upstreamCallerRoot: boolean
  statusCodes: Set<string>
  failureNames: Set<string>
  apiKeyIdField: boolean
  populatedApiKeyId: boolean
  terminalObservations: Set<string>
}

const GENERIC_FAILURE_NAMES = new Set(["default", "error", "failed", "failure", "unknown"])

function runtimeStatusCode(key: string, value: unknown): string | undefined {
  if (!/^(?:http_?)?status_?code$|^http_status$|^error_code$/i.test(key)) return undefined
  const text = safeString(value).trim()
  return /^[45]\d\d$/.test(text) ? text : undefined
}

function runtimeFailureName(key: string, value: unknown): string | undefined {
  if (!/^(?:error_code|status_name|failure_reason|reject_reason|name)$/i.test(key)) return undefined
  const text = safeString(value).trim()
  if (
    !text
    || GENERIC_FAILURE_NAMES.has(text.toLowerCase())
    || !/^[a-z][a-z0-9_.-]{2,80}$/i.test(text)
    || /^[45]\d\d$/.test(text)
  ) return undefined
  return text
}

function isPopulatedIdentifier(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && value > 0
  if (typeof value !== "string") return false
  const text = value.trim()
  return !!text && !/^(?:null|none|unknown|redacted|masked|-|\*+)$/i.test(text)
}

function hasExplicitUpstreamCallerRootEvidence(text: string): boolean {
  if (MISSING_UPSTREAM_ROOT_RE.test(text)) return false
  if (!UPSTREAM_ROOT_SCOPE_RE.test(text)) return false
  return UPSTREAM_INITIATION_RE.test(text)
}

function inspectStructuredEvidence(value: unknown): RuntimeSemantics {
  const root = parsedValue(value)
  let failure = false
  let recommendation = false
  let causal = false
  let responsibility = false
  let upstreamCallerRoot = false
  const statusCodes = new Set<string>()
  const failureNames = new Set<string>()
  let apiKeyIdField = false
  let populatedApiKeyId = false
  const terminalObservations = new Set<string>()
  const seen = new Set<unknown>()
  const visit = (current: unknown, depth: number) => {
    if (depth > 8 || current === null || current === undefined || seen.has(current)) return
    if (typeof current !== "object") {
      const text = safeString(current)
      // SLS rows commonly carry their real business payload as a JSON string
      // in `content`. Inspect that nested object as evidence instead of seeing
      // only the outer query envelope and status code.
      const nested = parsedValue(current)
      if (nested !== current) visit(nested, depth + 1)
      for (const match of text.matchAll(TERMINAL_OBSERVATION_RE)) {
        terminalObservations.add(match[0].toLowerCase() === "clientdisconnect" ? "ClientDisconnect" : "LastPacketFailure")
      }
      upstreamCallerRoot ||= hasExplicitUpstreamCallerRootEvidence(text)
      return
    }
    seen.add(current)
    if (Array.isArray(current)) {
      current.slice(0, 500).forEach((item) => visit(item, depth + 1))
      return
    }
    const objectText = safeString(current)
    for (const match of objectText.matchAll(TERMINAL_OBSERVATION_RE)) {
      terminalObservations.add(match[0].toLowerCase() === "clientdisconnect" ? "ClientDisconnect" : "LastPacketFailure")
    }
    upstreamCallerRoot ||= hasExplicitUpstreamCallerRootEvidence(objectText)
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      if (/^(?:api_?key_?id|apikey_id)$/i.test(key)) {
        apiKeyIdField = true
        populatedApiKeyId ||= isPopulatedIdentifier(child)
      }
      const statusCode = runtimeStatusCode(key, child)
      if (statusCode) statusCodes.add(statusCode)
      const failureName = key.toLowerCase() === "name" ? undefined : runtimeFailureName(key, child)
      if (failureName && isFailureValue(child)) failureNames.add(failureName)
      if (CAUSE_FIELD_RE.test(key) && isFailureValue(child)) failure = true
      if (CAUSAL_FIELD_RE.test(key) && isFailureValue(child)) causal = true
      if (RESPONSIBILITY_FIELD_RE.test(key) && safeString(child).trim()) responsibility = true
      if (key === "status" && child && typeof child === "object" && !Array.isArray(child)) {
        const status = child as Record<string, unknown>
        if (["name", "message", "code"].some((field) => isFailureValue(status[field]))) failure = true
        for (const field of ["name", "code"]) {
          const statusCode = runtimeStatusCode(field === "code" ? "status_code" : field, status[field])
          if (statusCode) statusCodes.add(statusCode)
          const failureName = runtimeFailureName(field, status[field])
          if (failureName && isFailureValue(status[field])) failureNames.add(failureName)
        }
      }
      if (RECOMMENDATION_FIELD_RE.test(key) && safeString(child).trim()) recommendation = true
      visit(child, depth + 1)
    }
  }
  visit(root, 0)

  if (typeof root === "string") {
    apiKeyIdField ||= /(?:api_?key_?id|apikey_id)/i.test(root)
    for (const match of root.matchAll(/(?:api_?key_?id|apikey_id)\s*[:=]\s*(?:["']([^"']*)["']|([^,\s}\]]+))/gi)) {
      populatedApiKeyId ||= isPopulatedIdentifier(match[1] ?? match[2])
    }
    for (const match of root.matchAll(/(?:status_?code|http_?status|error_?code)\s*[:=]\s*["']?([45]\d\d)\b/gi)) {
      statusCodes.add(match[1])
    }
    for (const match of root.matchAll(/(?:error_?code|status_?name|failure_?reason|reject_?reason)\s*[:=]\s*["']?([a-z][a-z0-9_.-]{2,80})/gi)) {
      const value = match[1]
      if (!GENERIC_FAILURE_NAMES.has(value.toLowerCase()) && !/^[45]\d\d$/.test(value)) failureNames.add(value)
    }
    const labeledFailure = root.match(/(?:root_?cause|error_?code|failure_?reason|reject_?reason|status_?name)\s*[:=]\s*["']?([^"',;\n}]+)/i)
    if (labeledFailure && isFailureValue(labeledFailure[1])) failure = true
    const labeledCause = root.match(/(?:root_?cause|cause|error_?code|error_?message|failure_?reason|reject_?reason|diagnosis)\s*[:=]\s*["']?([^"',;\n}]+)/i)
    if (labeledCause && isFailureValue(labeledCause[1])) causal = true
    const labeledResponsibility = root.match(/(?:responsibility|responsible_?(?:party|component)|initiated_?by|caused_?by|owner)\s*[:=]\s*["']?([^"',;\n}]+)/i)
    if (labeledResponsibility?.[1]?.trim()) responsibility = true
    if (/(?:next_?action|recommendation|remediation)\s*[:=]/i.test(root)) recommendation = true
  }
  responsibility ||= upstreamCallerRoot
  return {
    failure,
    recommendation,
    causal,
    responsibility,
    upstreamCallerRoot,
    statusCodes,
    failureNames,
    apiKeyIdField,
    populatedApiKeyId,
    terminalObservations,
  }
}

function isDerivedTraceRead(record: ToolEvidence, hasTraceCall: boolean): boolean {
  if (!hasTraceCall || !/^(?:Bash|Read|Grep|Glob)$/i.test(record.name)) return false
  return /\/tool-results\//.test(safeString(record.input))
}

function isModelctlTrace(record: ToolEvidence): boolean {
  return record.name === "Bash" && /\bmodelctl\s+trace\b/i.test(commandInput(record))
}

function parameterIdentifiers(text: string): string[] {
  return [...new Set((text.match(PARAMETER_IDENTIFIER_RE) ?? []).map((value) => value.toLowerCase()))]
}

function technicalIdentifiers(text: string): string[] {
  return [...new Set(
    (text.match(TECHNICAL_IDENTIFIER_RE) ?? [])
      .map((value) => value.toLowerCase())
      .filter((value) => !GENERIC_TECHNICAL_IDENTIFIERS.has(value)),
  )]
}

function commandInput(record: ToolEvidence): string {
  if (!record.input || typeof record.input !== "object" || Array.isArray(record.input)) return ""
  const command = (record.input as Record<string, unknown>).command
  return typeof command === "string" ? command : ""
}

function lastNumberMatch(text: string, pattern: RegExp): number | null {
  let value: number | null = null
  for (const match of text.matchAll(pattern)) value = Number.parseInt(match[1], 10)
  return value
}

type CiEvidence = Pick<
  A2AEvidenceSummary,
  | "ciDiagnosticFamilyCount"
  | "ciTracePlanCount"
  | "ciTracePlanBatchCount"
  | "ciTracePlanUntraceableCount"
  | "ciTraceExecutedCount"
  | "ciTraceFailedCount"
  | "ciCompletedTraceBatches"
  | "ciTraceBatchMarkersValid"
  | "ciTraceErrorSignals"
  | "ciUsedSharedTmp"
  | "ciHasConcurrencyPressureEvidence"
  | "ciHasControlledAbRecoveryEvidence"
>

function summarizeCiEvidence(records: ToolEvidence[]): CiEvidence {
  const outputs = records.filter((record) => record.ok).map((record) => safeString(record.output)).join("\n")
  const inputs = records.map((record) => safeString(record.input)).join("\n")
  const invokedRequestIds = new Set<string>()
  for (const record of records) {
    for (const match of commandInput(record).matchAll(/\bmodelctl(?:\s+(?:-w|--workspace)\s+\S+)?\s+trace\s+([0-9a-f-]{36})\b/gi)) {
      invokedRequestIds.add(match[1].toLowerCase())
    }
    if (CI_TRACE_RUNNER_COMMAND_RE.test(commandInput(record)) && record.ok) {
      for (const match of safeString(record.output).matchAll(new RegExp(CI_TRACE_RUNNER_RESULT_RE.source, "gi"))) {
        if (match[2].toLowerCase() === "executed") invokedRequestIds.add(match[1].toLowerCase())
      }
    }
  }
  const familyCount = lastNumberMatch(outputs, new RegExp(CI_FAMILY_META_RE.source, "gi"))
  let tracePlanCount: number | null = null
  let tracePlanBatchCount: number | null = null
  let tracePlanUntraceableCount: number | null = null
  for (const match of outputs.matchAll(new RegExp(CI_TRACE_META_RE.source, "gi"))) {
    tracePlanCount = Number.parseInt(match[1], 10)
    tracePlanBatchCount = Number.parseInt(match[2], 10)
    tracePlanUntraceableCount = Number.parseInt(match[3], 10)
  }
  const batches = new Map<number, { executed: number; failed: number; ids: string[] }>()
  for (const match of outputs.matchAll(new RegExp(CI_TRACE_BATCH_RE.source, "gi"))) {
    const ids = match[4].trim().toLowerCase() === "none"
      ? []
      : match[4].split(",").map((id) => id.trim().toLowerCase()).filter(Boolean)
    batches.set(Number.parseInt(match[1], 10), {
      executed: Number.parseInt(match[2], 10),
      failed: Number.parseInt(match[3], 10),
      ids,
    })
  }
  const batchValues = [...batches.values()]
  const reportedIds = batchValues.flatMap((batch) => batch.ids)
  const traceBatchMarkersValid = batchValues.every((batch) => (
    batch.ids.length === batch.executed
    && new Set(batch.ids).size === batch.ids.length
    && batch.ids.every((id) => invokedRequestIds.has(id))
  )) && new Set(reportedIds).size === reportedIds.length
  const artifactOutputs = records
    .filter((record) => safeString(record.input).includes(".loopat-ci"))
    .map((record) => safeString(record.output))
    .join("\n")
  const traceArtifactOutputs = records
    .filter((record) => isModelctlTrace(record) || /\.loopat-ci\/traces\//i.test(safeString(record.input)))
    .map((record) => safeString(record.output))
    .join("\n")
  const traceErrorSignals = new Set<string>()
  const addTraceErrorSignal = (value: string) => {
    const normalized = value.replace(/[│|]/g, " ").replace(/\s+/g, " ").trim().toLowerCase()
    if (
      normalized.length < 4
      || normalized.length > 200
      || /^(?:error|failed|failure|unknown|clientdisconnect|lastpacketfailure|[45]\d\d)$/i.test(normalized)
      || /trace_batch_result/i.test(normalized)
    ) return
    traceErrorSignals.add(normalized)
  }
  for (const match of traceArtifactOutputs.matchAll(/(?:root_?cause|error_?code|error_?message|failure_?reason|reject_?reason|status_?name)\s*[:=]\s*["']?([^"';\n}]+)/gi)) {
    addTraceErrorSignal(match[1])
  }
  for (const match of traceArtifactOutputs.matchAll(/\b[a-z][a-z0-9]*(?:error|exception)\.[a-z0-9_.-]+\b/gi)) {
    addTraceErrorSignal(match[0])
  }
  for (const line of traceArtifactOutputs.split("\n")) {
    for (const cell of line.split(/[│|]/)) {
      if (FAILURE_RE.test(cell) || /\bnot found\b/i.test(cell)) addTraceErrorSignal(cell)
    }
  }
  return {
    ciDiagnosticFamilyCount: familyCount,
    ciTracePlanCount: tracePlanCount,
    ciTracePlanBatchCount: tracePlanBatchCount,
    ciTracePlanUntraceableCount: tracePlanUntraceableCount,
    ciTraceExecutedCount: batchValues.reduce((sum, batch) => sum + batch.executed, 0),
    ciTraceFailedCount: batchValues.reduce((sum, batch) => sum + batch.failed, 0),
    ciCompletedTraceBatches: [...batches.keys()].sort((a, b) => a - b),
    ciTraceBatchMarkersValid: traceBatchMarkersValid,
    ciTraceErrorSignals: [...traceErrorSignals],
    ciUsedSharedTmp: /(?:^|[\s'"=])\/+tmp(?:\/|\b)/i.test(inputs),
    ciHasConcurrencyPressureEvidence: /(?:queue_depth|queued_requests|waiting_requests|active_requests)\s*[:=]\s*\d+/i.test(artifactOutputs),
    ciHasControlledAbRecoveryEvidence: /(?:same[- ]case|同一(?:用例|case)).{0,120}(?:a\/?b|对照).{0,120}(?:recover|恢复|pass|通过)/i.test(artifactOutputs),
  }
}

export class A2AEvidenceCollector {
  private readonly calls = new Map<string, ToolEvidence>()

  onToolCall(data: unknown): void {
    const id = toolUseId(data)
    if (!id) return
    const record = data as Record<string, unknown>
    this.calls.set(id, {
      name: toolName(data),
      input: record.input,
    })
  }

  onToolResult(data: unknown): void {
    const id = toolUseId(data)
    if (!id) return
    const record = data as Record<string, unknown>
    const existing = this.calls.get(id)
    this.calls.set(id, {
      name: existing?.name ?? "unknown",
      input: existing?.input,
      output: record.output,
      ok: record.ok === true,
      truncated: record.truncated === true,
    })
  }

  trustedCiFamilyLedgerRows(): string[] {
    const rows = new Map<number, string>()
    for (const record of this.calls.values()) {
      if (record.name !== "Read" || !record.ok || record.truncated) continue
      const path = record.input && typeof record.input === "object" && !Array.isArray(record.input)
        ? (record.input as Record<string, unknown>).file_path
        : undefined
      if (typeof path !== "string" || !/(?:^|\/)\.loopat-ci\/evidence_matrix\.md$/.test(path)) continue
      for (const rawLine of safeString(record.output).split("\n")) {
        const line = rawLine.replace(/^\s*\d+(?:→|\t)\s*/, "")
        const match = line.match(CI_FAMILY_ROW_RE)
        if (match) rows.set(Number.parseInt(match[1], 10), line.trim())
      }
    }
    return [...rows.entries()].sort(([a], [b]) => a - b).map(([, row]) => row)
  }

  summarize(expectedRequestIds: string[] = [], expectedPtuWorkspaceId?: string): A2AEvidenceSummary {
    const records = [...this.calls.values()]
    const successful = records.filter((record) => record.ok)
    const normalizedRequestIds = normalizedExpectedRequestIds(expectedRequestIds)
    const hasTraceCall = records.some((record) => TRACE_TOOL_RE.test(record.name) || isModelctlTrace(record))
    const hasTargetedTraceCall = successful.some((record) => (
      TRACE_TOOL_RE.test(record.name) && targetedRequestIds(record, normalizedRequestIds).length > 0
    ))
    const runtimeMatches = successful
      .filter((record) => RUNTIME_TOOL_RE.test(record.name) || isModelctlTrace(record) || isDerivedTraceRead(record, hasTraceCall))
      .map((record) => ({
        record,
        match: runtimeRecordRequestMatch(record, normalizedRequestIds, hasTargetedTraceCall),
      }))
    const runtimeRecords = runtimeMatches.filter(({ match }) => match.relevant).map(({ record }) => record)
    const traceRecords = runtimeRecords.filter((record) => TRACE_TOOL_RE.test(record.name) || isModelctlTrace(record) || isDerivedTraceRead(record, hasTraceCall))
    const matchedRequestIds = new Set(runtimeMatches.flatMap(({ match }) => match.matchedRequestIds))
    let hasDirectFailureSignal = false
    let hasRecommendationEvidence = false
    let hasCausalEvidence = false
    let hasResponsibilityEvidence = false
    let hasUpstreamCallerRootEvidence = false
    const runtimeStatusCodes = new Set<string>()
    const runtimeFailureNames = new Set<string>()
    let hasApiKeyIdField = false
    let hasPopulatedApiKeyId = false
    const terminalObservations = new Set<string>()
    for (const record of runtimeRecords) {
      const inspected = inspectStructuredEvidence(record.output)
      hasDirectFailureSignal ||= inspected.failure
      hasRecommendationEvidence ||= inspected.recommendation
      hasCausalEvidence ||= inspected.causal
      hasResponsibilityEvidence ||= inspected.responsibility
      hasUpstreamCallerRootEvidence ||= inspected.upstreamCallerRoot
      inspected.statusCodes.forEach((code) => runtimeStatusCodes.add(code))
      inspected.failureNames.forEach((name) => runtimeFailureNames.add(name))
      hasApiKeyIdField ||= inspected.apiKeyIdField
      hasPopulatedApiKeyId ||= inspected.populatedApiKeyId
      inspected.terminalObservations.forEach((observation) => terminalObservations.add(observation))
    }
    const traceText = traceRecords.map((record) => safeString(record.output)).join("\n")
    // PTU route topology comes from Trace, while the authoritative fallback
    // decision and cause come from the exact ds-api-req sls_query row.
    const ptuTraceTriage = combinedPtuTraceTriage(runtimeRecords, normalizedRequestIds, expectedPtuWorkspaceId)
    const hasTraceEvidence = traceRecords.length > 0
    const traceSuccessOnly = hasTraceEvidence
      && SUCCESS_RE.test(traceText)
      && !hasDirectFailureSignal
    const authoritativeProductRecords = successful.filter((record) => {
      // Search results are discovery only. Require an opened official page or
      // an explicit documentation capability before accepting a product rule.
      // A 404, index page, or explicit "parameter not found" response is a
      // failed lookup, not evidence merely because its URL is official.
      if (!/(?:WebFetch|documentation|docs?)/i.test(record.name)) return false
      const input = safeString(record.input)
      const output = safeString(record.output)
      return OFFICIAL_SOURCE_RE.test(input)
        && output.trim().length >= 40
        && !isDocumentationLookupMiss("WebFetch", output)
    })
    const authoritativeKnowledgeRecords = successful.flatMap((record) => {
      const output = safeString(record.output).trim()
      const explicitKnowledgeRead = isKnowledgeReader(record.name, record.input)
      const curatedEvidence = TRACE_TOOL_RE.test(record.name)
        ? extractCuratedKnowledgeEvidence(output)
        : ""
      const evidenceText = explicitKnowledgeRead ? output : curatedEvidence
      if (!evidenceText || evidenceText.length < 40 || KNOWLEDGE_MISS_RE.test(evidenceText)) return []
      return [{ evidenceText }]
    })
    const documentedParameters = parameterIdentifiers(
      authoritativeProductRecords.map((record) => safeString(record.output)).join("\n"),
    )
    const knowledgeIdentifiers = technicalIdentifiers(
      authoritativeKnowledgeRecords.map(({ evidenceText }) => evidenceText).join("\n"),
    )
    const knowledgeRemediationSignals = remediationSignals(
      authoritativeKnowledgeRecords.map(({ evidenceText }) => evidenceText).join("\n"),
    )
    const ciEvidence = summarizeCiEvidence(records)
    return {
      toolCalls: records.length,
      successfulTools: successful.length,
      attemptedToolCapabilities: [...new Set(records.map((record) => toolCapability(record.name)))],
      runtimeStatusCodes: [...runtimeStatusCodes],
      runtimeFailureNames: [...runtimeFailureNames],
      hasApiKeyIdField,
      hasPopulatedApiKeyId,
      hasTraceEvidence,
      hasRuntimeEvidence: runtimeRecords.length > 0,
      hasRuntimeFailureEvidence: hasDirectFailureSignal,
      traceSuccessOnly,
      hasDirectFailureSignal,
      hasCausalEvidence,
      hasResponsibilityEvidence,
      hasUpstreamCallerRootEvidence,
      terminalObservations: [...terminalObservations],
      matchedRequestIds: normalizedRequestIds.filter((id) => matchedRequestIds.has(id)),
      missingRequestIds: normalizedRequestIds.filter((id) => !matchedRequestIds.has(id)),
      hasAuthoritativeProductEvidence: authoritativeProductRecords.length > 0,
      hasAuthoritativeKnowledgeEvidence: authoritativeKnowledgeRecords.length > 0,
      hasRecommendationEvidence,
      documentedParameters,
      knowledgeIdentifiers,
      knowledgeRemediationSignals,
      ptuTraceTriage,
      ...ciEvidence,
    }
  }
}

function requestedFieldSummary(route: A2AExecutionRoute, evidence: A2AEvidenceSummary): string | undefined {
  if (!route.params.requestedFields?.includes("api_key_id")) return undefined
  return evidence.hasPopulatedApiKeyId
    ? "调用链路中已定位到对应的 API Key。"
    : "当前调用链路中没有返回可用的 API Key ID。"
}

function runtimeFailureSummary(route: A2AExecutionRoute, evidence: A2AEvidenceSummary): string {
  const details = [evidence.runtimeStatusCodes[0], evidence.runtimeFailureNames[0]].filter(Boolean)
  const failure = details.length
    ? `调用链路显示请求失败，返回 ${details.join(" ")}。`
    : "调用链路显示请求未成功完成。"
  return [failure, requestedFieldSummary(route, evidence)].filter(Boolean).join("")
}

function userFacingTerminology(text: string, route: A2AExecutionRoute): string {
  if (route.audience !== "customer") return text
  return text
    .replace(/\bUniTrace\b\s*/gi, "调用链路")
    .replace(/\bTrace\b\s*/gi, "调用链路")
    .replace(/(?:上游调用方|上游)?根\s*Span/gi, "最上游调用记录")
}

function markdownSectionHeading(line: string): string | undefined {
  const bold = line.match(/^\s*\*\*(.+?)\*\*\s*[:：]?/)
  const hash = line.match(/^\s*#{1,6}\s+(.+?)\s*$/)
  const heading = (bold?.[1] ?? hash?.[1])?.trim()
  if (!heading) return undefined
  const numbered = heading.match(/^\s*\d+[.、]\s*(.+)$/)
  if (numbered) return numbered[1].trim()
  return /^(?:结论|根因定位|链路分解|调用链路|涉及组件|证据|根因|责任(?:归属|判断|分析)?|(?:修复|处理|处置)?建议|下一步|行动|置信度|影响)$/i.test(heading)
    ? heading
    : undefined
}

function stripMarkdownSections(text: string, sectionPattern: RegExp): string {
  const kept: string[] = []
  let dropping = false
  for (const line of text.split("\n")) {
    const heading = markdownSectionHeading(line)
    if (heading !== undefined) {
      dropping = sectionPattern.test(heading)
      if (dropping) continue
    }
    if (!dropping) kept.push(line)
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

function stripUnsupportedRemediationLines(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (!REMEDIATION_CLAIM_RE.test(line)) return line
      const actionStart = line.search(/(?:下一步|建议|处理方式|修复方式|解决方式|需要|应当|应该)\s*[:：]?/i)
      return actionStart > 0 ? line.slice(0, actionStart).trim() : ""
    })
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function pruneUnsupportedBailianSections(answer: string, reasons: string[]): string {
  let pruned = answer
  if (reasons.some((reason) => ["missing_remediation_knowledge", "remediation_not_present_in_knowledge"].includes(reason))) {
    pruned = stripMarkdownSections(pruned, /^(?:修复|处理|处置)?建议|^下一步|^行动/i)
    // Models also place actionable advice inside an evidence-gap paragraph.
    // Remove those individual lines so a supported root cause survives even
    // when the section heading is not one of the recognized action headings.
    pruned = stripUnsupportedRemediationLines(pruned)
  }
  if (reasons.includes("missing_responsibility_evidence")) {
    pruned = stripMarkdownSections(pruned, /^责任(?:归属|判断|分析)?$/i)
  }
  return pruned
}

function safeFallback(
  route: A2AExecutionRoute,
  evidence: A2AEvidenceSummary,
  reasons: string[],
): string {
  if (route.intent === "ci_report_diagnosis" && reasons.some((reason) => reason.startsWith("ci_"))) {
    const labels: Record<string, string> = {
      ci_parser_contract_missing: "解析器覆盖元数据缺失",
      ci_trace_batches_incomplete: "trace 批次未完整执行",
      ci_trace_coverage_mismatch: "trace 覆盖数字与实际执行不一致",
      ci_confirmed_root_without_direct_trace_evidence: "confirmed_root 未命中本轮 trace 的直接错误证据",
      ci_family_ledger_incomplete: "diagnostic family 未逐项列全",
      ci_root_denominator_mismatch: "根因分类分母不守恒",
      ci_shared_tmp_used: "使用了可能跨 loop 污染的 /tmp 证据",
      ci_concurrency_claim_without_evidence: "并发/容量归因缺少压力指标与同 case A/B",
      ci_timeout_claim_without_caller_root: "超时归因缺少调用方根 span",
      ci_platform_health_claim_without_responsibility_evidence: "平台正常或责任归属缺少证据",
    }
    const failures = [...new Set(reasons.filter((reason) => reason.startsWith("ci_")).map((reason) => labels[reason] ?? reason))]
    return `本次 CI 报告诊断未通过证据完整性校验，已阻止发布未经支持的根因。校验失败：${failures.join("；")}。请在当前独立 loop 中补齐证据后重试。`
  }
  if (reasons.some((reason) => reason.startsWith("ptu_overflow_claim_"))) {
    const triage = evidence.ptuTraceTriage
    if (triage.outcome === "confirmed_overflow") {
      return "精确请求日志包含 PTU fallback 决策，因此确认已溢出到共享池。"
    }
    if (triage.outcome === "confirmed_no_overflow") {
      return "精确请求日志包含 PTU fallback=0 决策，因此确认未溢出到共享池。"
    }
    const routeMarker = triage.ptuRouteMarker
      ? "已观察到可核验的 PTU 路由标记"
      : "未观察到可核验的 PTU 路由标记"
    const sharedMarker = triage.sharedPoolMarker
      ? "；同时出现了共享池路由标记，但没有显式的溢出关联"
      : ""
    return `${routeMarker}${sharedMarker}，但缺少精确 ds-api-req PTU 行中的 fallback 决策，因此当前证据无法确认该请求是否溢出到共享池。`
  }
  if (reasons.includes("required_runtime_tool_not_called")) {
    return "这次没有查到请求的调用情况，因此暂时无法判断具体原因。"
  }
  if (reasons.includes("target_request_evidence_missing")) {
    return "当前调用链路中没有找到这个 request_id 的直接记录，因此无法确认请求是否失败、是否返回 ClientDisconnect，或由哪一方中断。请补充调用方日志、准确的 endpoint、调用时间和调用身份后重试。"
  }
  if (
    reasons.includes("downstream_observation_without_upstream_root")
    || reasons.includes("incomplete_downstream_observation")
  ) {
    return "调用链路显示请求发生了中断，但没有记录由哪一方发起，因此暂时无法判断具体原因。请补充最上游调用记录中的超时、取消或连接关闭证据后再确认。"
  }
  if (
    route.intent === "request_diagnosis"
    && reasons.some((reason) => [
      "missing_remediation_knowledge",
      "remediation_not_present_in_knowledge",
    ].includes(reason))
  ) {
    return runtimeFailureSummary(route, evidence)
  }
  if (route.intent === "product_behavior" || route.intent === "mixed") {
    return evidence.hasTraceEvidence
      ? "调用链路只能说明请求的执行情况，现有信息还不能解释这次产品表现。"
      : "现有信息还不能解释这次产品表现。"
  }
  if (route.intent === "integration_config") {
    return "目前没有找到与当前 API、模型和版本对应的参数说明，暂时无法判断这项配置是否适用。"
  }
  if (evidence.hasRuntimeFailureEvidence) return runtimeFailureSummary(route, evidence)
  if (evidence.traceSuccessOnly) return "调用链路显示请求已执行，但现有信息还不能解释这次异常表现。"
  if (evidence.hasRuntimeEvidence) return "已查到相关调用信息，但还不能据此确定具体原因。"
  return "暂时没有查到足以判断原因的信息。"
}

export function applyA2AAnswerEvidenceGate(
  answer: string,
  route: A2AExecutionRoute | undefined,
  collector: A2AEvidenceCollector,
): A2AAnswerGateResult {
  const evidence = collector.summarize(route?.params.requestIds ?? [], route?.params.workspaceId)
  if (!route || !answer.trim()) return { text: answer, action: "pass", reasons: [], evidence }

  if (route.intent === "ci_report_diagnosis" && evidence.ciDiagnosticFamilyCount !== null) {
    const trustedRows = collector.trustedCiFamilyLedgerRows()
    if (trustedRows.length === evidence.ciDiagnosticFamilyCount) {
      const answerWithoutFamilyRows = answer
        .split("\n")
        .filter((line) => !CI_FAMILY_ROW_START_RE.test(line))
        .join("\n")
        .trimEnd()
      answer = [
        answerWithoutFamilyRows,
        "",
        "## 证据矩阵（服务端校验回填）",
        "",
        "| family | pattern | count | request_id | last normal | first abnormal | direct evidence | classification |",
        "|---|---|---:|---|---|---|---|---|",
        ...trustedRows,
      ].join("\n")
    }
  }

  const normalizedClaims = normalizeAnswerClaims(answer)
  const definiteCause = DEFINITE_CAUSE_RE.test(normalizedClaims)
  const unsupportedLikelyCause = UNSUPPORTED_LIKELY_CAUSE_RE.test(normalizedClaims)
  const assertedResponsibilityClaims = normalizedClaims
    .split("\n")
    .filter((line) => !DOWNSTREAM_UNCERTAINTY_RE.test(line) && !DOWNSTREAM_NEXT_ACTION_RE.test(line))
    .join("\n")
  const responsibility = RESPONSIBILITY_RE.test(assertedResponsibilityClaims)
  const parameterAdvice = PARAMETER_ADVICE_RE.test(answer)
  const productRule = PRODUCT_RULE_RE.test(answer)
  const caseProductAttribution = CASE_PRODUCT_ATTRIBUTION_RE.test(answer)
  const remediationClaim = route.intent === "request_diagnosis"
    && REMEDIATION_CLAIM_RE.test(answer)
    && !DOWNSTREAM_NEXT_ACTION_RE.test(normalizedClaims)
  const answerIdentifiers = technicalIdentifiers(answer)
  const hasRelevantKnowledgeEvidence = evidence.hasAuthoritativeKnowledgeEvidence
    && answerIdentifiers.some((identifier) => evidence.knowledgeIdentifiers.includes(identifier))
  const assertedKnowledgeActions = assertedRemediationSignals(answer)
  const unsupportedKnowledgeActions = assertedKnowledgeActions.filter(
    (signal) => !evidence.knowledgeRemediationSignals.includes(signal),
  )
  const advisedParameters = parameterAdvice ? parameterIdentifiers(answer) : []
  const unsupportedParameters = advisedParameters.filter(
    (parameter) => !evidence.documentedParameters.includes(parameter),
  )
  const reasons: string[] = []
  if (route.intent === "ci_report_diagnosis") {
    const expectedFamilies = evidence.ciDiagnosticFamilyCount
    const expectedTraces = evidence.ciTracePlanCount
    const expectedBatches = evidence.ciTracePlanBatchCount
    const expectedUntraceable = evidence.ciTracePlanUntraceableCount
    if (expectedFamilies === null || expectedTraces === null || expectedBatches === null || expectedUntraceable === null) {
      reasons.push("ci_parser_contract_missing")
    }
    if (
      expectedBatches !== null
      && (evidence.ciCompletedTraceBatches.length !== expectedBatches
        || evidence.ciCompletedTraceBatches.some((batch, index) => batch !== index + 1))
    ) {
      reasons.push("ci_trace_batches_incomplete")
    }
    const traceCoverage = answer.match(CI_TRACE_COVERAGE_RE)
    if (
      !traceCoverage
      || expectedTraces === null
      || expectedUntraceable === null
      || Number.parseInt(traceCoverage[1], 10) !== evidence.ciTraceExecutedCount
      || Number.parseInt(traceCoverage[2], 10) !== expectedTraces
      || Number.parseInt(traceCoverage[3], 10) !== expectedUntraceable
      || Number.parseInt(traceCoverage[4], 10) !== evidence.ciTraceFailedCount
      || Number.parseInt(traceCoverage[1], 10) + Number.parseInt(traceCoverage[3], 10) + Number.parseInt(traceCoverage[4], 10) !== Number.parseInt(traceCoverage[2], 10)
      || !evidence.ciTraceBatchMarkersValid
    ) {
      reasons.push("ci_trace_coverage_mismatch")
    }
    const familyRows = answer.split("\n").filter((line) => CI_FAMILY_ROW_START_RE.test(line))
    const familyLabels = familyRows.flatMap((line) => {
      const match = line.match(CI_FAMILY_ROW_RE)
      return match ? [Number.parseInt(match[1], 10)] : []
    })
    const uniqueFamilyLabels = [...new Set(familyLabels)].sort((a, b) => a - b)
    const familyClassifications = familyRows.map((line) => line.match(CI_FAMILY_ROW_RE)?.[2] ?? null)
    if (
      expectedFamilies === null
      || familyRows.length !== expectedFamilies
      || familyLabels.length !== expectedFamilies
      || uniqueFamilyLabels.length !== expectedFamilies
      || uniqueFamilyLabels.some((label, index) => label !== index + 1)
      || familyClassifications.some((classification) => classification === null)
    ) {
      reasons.push("ci_family_ledger_incomplete")
    }
    const denominator = answer.match(CI_ROOT_DENOMINATOR_RE)
    const classificationCounts = familyClassifications.reduce<Record<string, number>>((counts, classification) => {
      if (classification) counts[classification] = (counts[classification] ?? 0) + 1
      return counts
    }, {})
    if (
      !denominator
      || expectedFamilies === null
      || Number.parseInt(denominator[5], 10) !== expectedFamilies
      || Number.parseInt(denominator[1], 10) !== (classificationCounts.confirmed_root ?? 0)
      || Number.parseInt(denominator[2], 10) !== (classificationCounts.boundary_only ?? 0)
      || Number.parseInt(denominator[3], 10) !== (classificationCounts.unknown ?? 0)
      || Number.parseInt(denominator[4], 10) !== (classificationCounts.untraced ?? 0)
      || [1, 2, 3, 4].reduce((sum, index) => sum + Number.parseInt(denominator[index], 10), 0) !== Number.parseInt(denominator[5], 10)
    ) {
      reasons.push("ci_root_denominator_mismatch")
    }
    const confirmedRows = familyRows.filter((_, index) => familyClassifications[index] === "confirmed_root")
    if (confirmedRows.some((row) => {
      const normalizedRow = row.replace(/\s+/g, " ").toLowerCase()
      return !evidence.ciTraceErrorSignals.some((signal) => normalizedRow.includes(signal))
    })) {
      reasons.push("ci_confirmed_root_without_direct_trace_evidence")
    }
    if (evidence.ciUsedSharedTmp) reasons.push("ci_shared_tmp_used")
    const decisiveLines = normalizedClaims
      .split("\n")
      .filter((line) => !CI_EXPLICIT_UNCERTAINTY_RE.test(line) && !CI_CONDITIONAL_TEST_PLAN_RE.test(line))
      .join("\n")
    if (
      CI_CONCURRENCY_CAUSE_RE.test(decisiveLines)
      && (!evidence.ciHasConcurrencyPressureEvidence || !evidence.ciHasControlledAbRecoveryEvidence)
    ) {
      reasons.push("ci_concurrency_claim_without_evidence")
    }
    if (CI_TIMEOUT_CAUSE_RE.test(decisiveLines) && !evidence.hasUpstreamCallerRootEvidence) {
      reasons.push("ci_timeout_claim_without_caller_root")
    }
    if (CI_PLATFORM_HEALTH_RE.test(decisiveLines) && !evidence.hasResponsibilityEvidence) {
      reasons.push("ci_platform_health_claim_without_responsibility_evidence")
    }
  }
  const ptuAnswerClaim = route.intent === "quota_request_diagnosis"
    ? ptuAnswerOutcomeClaim(normalizedClaims)
    : undefined
  if (
    ptuAnswerClaim
    && ptuAnswerClaim !== "cannot_confirm"
    && ptuAnswerClaim !== evidence.ptuTraceTriage.outcome
  ) {
    reasons.push(evidence.ptuTraceTriage.outcome === "cannot_confirm"
      ? "ptu_overflow_claim_without_explicit_decision"
      : "ptu_overflow_claim_conflicts_with_trace")
  }
  const requiredCapability = route.executionPolicy?.requiredInitialToolCapability
  if (
    requiredCapability
    && !evidence.attemptedToolCapabilities.includes(requiredCapability)
  ) {
    reasons.push("required_runtime_tool_not_called")
  }
  const diagnosisIntent = ["request_diagnosis", "quota_request_diagnosis", "model_availability", "ttft_comparison", "throttling_analysis", "mixed"].includes(route.intent)
  const downstreamObservationWithoutRoot = evidence.terminalObservations.length > 0
    && !evidence.hasUpstreamCallerRootEvidence
  const targetRequestEvidenceMissing = route.params.requestIds.length > 0
    && evidence.missingRequestIds.length > 0
  const explicitRequiredCapabilityBlocker = !!route.executionPolicy?.requiredInitialToolCapability
    && REQUIRED_CAPABILITY_BLOCKER_RE.test(answer)
  const confirmedPtuFallbackCause = route.intent === "quota_request_diagnosis"
    && evidence.ptuTraceTriage.outcome === "confirmed_overflow"
    && !responsibility

  if (
    diagnosisIntent
    && targetRequestEvidenceMissing
    && !explicitRequiredCapabilityBlocker
    && !NO_TARGET_EVIDENCE_ANSWER_RE.test(normalizedClaims)
  ) {
    reasons.push("target_request_evidence_missing")
  }

  if (
    diagnosisIntent
    && downstreamObservationWithoutRoot
    && !confirmedPtuFallbackCause
    && (!DOWNSTREAM_UNCERTAINTY_RE.test(normalizedClaims) || !DOWNSTREAM_NEXT_ACTION_RE.test(normalizedClaims))
  ) {
    reasons.push("incomplete_downstream_observation")
  }

  if (
    diagnosisIntent
    && (definiteCause || unsupportedLikelyCause || responsibility || (route.intent === "mixed" && caseProductAttribution))
    && !evidence.hasDirectFailureSignal
  ) {
    reasons.push(evidence.traceSuccessOnly ? "trace_success_only" : "missing_direct_runtime_cause")
  }

  if (
    diagnosisIntent
    && (definiteCause || unsupportedLikelyCause || (route.intent === "mixed" && caseProductAttribution))
    && !evidence.hasCausalEvidence
  ) {
    reasons.push("missing_causal_evidence")
  }

  if (diagnosisIntent && responsibility && !evidence.hasResponsibilityEvidence) {
    reasons.push("missing_responsibility_evidence")
  }

  if (
    diagnosisIntent
    && downstreamObservationWithoutRoot
    && (definiteCause || unsupportedLikelyCause || responsibility)
    // retried_status_* is the PTU attempt's direct rejection cause. A sibling
    // ClientDisconnect/LastPacketFailure does not require caller-root evidence
    // unless the answer also assigns responsibility for that disconnect.
    && !confirmedPtuFallbackCause
  ) {
    reasons.push("downstream_observation_without_upstream_root")
  }

  if (
    ["product_behavior", "mixed"].includes(route.intent)
    && (definiteCause || unsupportedLikelyCause || productRule || caseProductAttribution || parameterAdvice)
    && !evidence.hasAuthoritativeProductEvidence
  ) {
    reasons.push("missing_authoritative_product_evidence")
  }

  if (
    route.intent === "integration_config"
    && (productRule || parameterAdvice || definiteCause)
    && !evidence.hasAuthoritativeProductEvidence
  ) {
    reasons.push("missing_versioned_parameter_evidence")
  }

  if (
    ["product_behavior", "integration_config", "mixed"].includes(route.intent)
    && parameterAdvice
    && unsupportedParameters.length > 0
  ) {
    reasons.push("parameter_not_present_in_authoritative_evidence")
  }

  if (
    ["product_behavior", "integration_config", "mixed"].includes(route.intent)
    && parameterAdvice
    && !evidence.hasAuthoritativeProductEvidence
    && !evidence.hasRecommendationEvidence
  ) {
    reasons.push("unsupported_parameter_advice")
  }

  if (
    remediationClaim
    && !hasRelevantKnowledgeEvidence
    && !evidence.hasRecommendationEvidence
  ) {
    reasons.push("missing_remediation_knowledge")
  }

  if (
    route.intent === "request_diagnosis"
    && hasRelevantKnowledgeEvidence
    && unsupportedKnowledgeActions.length > 0
  ) {
    reasons.push("remediation_not_present_in_knowledge")
  }

  if (reasons.length === 0) {
    return { text: userFacingTerminology(answer, route), action: "pass", reasons, evidence }
  }

  // The unified Bailian route intentionally forbids filesystem knowledge
  // reads. When the model includes a clearly separated but unsupported
  // remediation or responsibility section, remove only those sections and
  // preserve the independently supported runtime root cause. Re-run the same
  // gate on the reduced answer so no unsupported causal claim slips through.
  if (route.scenarioId === "bailian_unified") {
    const pruned = pruneUnsupportedBailianSections(answer, reasons)
    if (pruned && pruned !== answer) {
      const rechecked = applyA2AAnswerEvidenceGate(pruned, route, collector)
      if (rechecked.action === "pass") {
        return {
          ...rechecked,
          action: "downgrade",
          reasons: [...new Set(reasons)],
        }
      }
    }
  }
  return {
    text: userFacingTerminology(safeFallback(route, evidence, reasons), route),
    action: "downgrade",
    reasons: [...new Set(reasons)],
    evidence,
  }
}
