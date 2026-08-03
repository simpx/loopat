import type { A2AExecutionRoute } from "./a2a-execution-router"
import { isDocumentationLookupMiss, isKnowledgeReader, toolCapability } from "./turn-execution-policy"
import { extractCuratedKnowledgeEvidence } from "./a2a-knowledge-evidence"

type ToolEvidence = {
  name: string
  input?: unknown
  output?: unknown
  ok?: boolean
}

export type A2AEvidenceSummary = {
  toolCalls: number
  successfulTools: number
  attemptedToolCapabilities: string[]
  hasTraceEvidence: boolean
  hasRuntimeEvidence: boolean
  hasRuntimeFailureEvidence: boolean
  traceSuccessOnly: boolean
  hasDirectFailureSignal: boolean
  hasCausalEvidence: boolean
  hasResponsibilityEvidence: boolean
  hasUpstreamCallerRootEvidence: boolean
  terminalObservations: string[]
  hasAuthoritativeProductEvidence: boolean
  hasAuthoritativeKnowledgeEvidence: boolean
  hasRecommendationEvidence: boolean
  documentedParameters: string[]
  knowledgeIdentifiers: string[]
  knowledgeRemediationSignals: string[]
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
const CAUSE_FIELD_RE = /^(?:root_?cause|cause|error_?code|error_?message|failure_?reason|reject_?reason|status_?code|status_?name|diagnosis|responsibility)$/i
const CAUSAL_FIELD_RE = /^(?:root_?cause|cause|error_?code|error_?message|failure_?reason|reject_?reason|diagnosis)$/i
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
    return JSON.stringify(value)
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

function normalizeAnswerClaims(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[^>]+>/g, " ")
    .replace(/[*_~`>#]/g, "")
    .replace(/[ \t]+/g, " ")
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
  terminalObservations: Set<string>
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
  const terminalObservations = new Set<string>()
  const seen = new Set<unknown>()
  const visit = (current: unknown, depth: number) => {
    if (depth > 8 || current === null || current === undefined || seen.has(current)) return
    if (typeof current !== "object") {
      const text = safeString(current)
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
      if (CAUSE_FIELD_RE.test(key) && isFailureValue(child)) failure = true
      if (CAUSAL_FIELD_RE.test(key) && isFailureValue(child)) causal = true
      if (RESPONSIBILITY_FIELD_RE.test(key) && safeString(child).trim()) responsibility = true
      if (key === "status" && child && typeof child === "object" && !Array.isArray(child)) {
        const status = child as Record<string, unknown>
        if (["name", "message", "code"].some((field) => isFailureValue(status[field]))) failure = true
      }
      if (RECOMMENDATION_FIELD_RE.test(key) && safeString(child).trim()) recommendation = true
      visit(child, depth + 1)
    }
  }
  visit(root, 0)

  if (typeof root === "string") {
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
    terminalObservations,
  }
}

function isDerivedTraceRead(record: ToolEvidence, hasTraceCall: boolean): boolean {
  if (!hasTraceCall || !/^(?:Bash|Read|Grep|Glob)$/i.test(record.name)) return false
  return /\/tool-results\//.test(safeString(record.input))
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
    })
  }

  summarize(): A2AEvidenceSummary {
    const records = [...this.calls.values()]
    const successful = records.filter((record) => record.ok)
    const hasTraceCall = records.some((record) => TRACE_TOOL_RE.test(record.name))
    const traceRecords = successful.filter((record) => TRACE_TOOL_RE.test(record.name) || isDerivedTraceRead(record, hasTraceCall))
    const runtimeRecords = successful.filter((record) => RUNTIME_TOOL_RE.test(record.name) || isDerivedTraceRead(record, hasTraceCall))
    let hasDirectFailureSignal = false
    let hasRecommendationEvidence = false
    let hasCausalEvidence = false
    let hasResponsibilityEvidence = false
    let hasUpstreamCallerRootEvidence = false
    const terminalObservations = new Set<string>()
    for (const record of runtimeRecords) {
      const inspected = inspectStructuredEvidence(record.output)
      hasDirectFailureSignal ||= inspected.failure
      hasRecommendationEvidence ||= inspected.recommendation
      hasCausalEvidence ||= inspected.causal
      hasResponsibilityEvidence ||= inspected.responsibility
      hasUpstreamCallerRootEvidence ||= inspected.upstreamCallerRoot
      inspected.terminalObservations.forEach((observation) => terminalObservations.add(observation))
    }
    const traceText = traceRecords.map((record) => safeString(record.output)).join("\n")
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
    return {
      toolCalls: records.length,
      successfulTools: successful.length,
      attemptedToolCapabilities: [...new Set(records.map((record) => toolCapability(record.name)))],
      hasTraceEvidence,
      hasRuntimeEvidence: runtimeRecords.length > 0,
      hasRuntimeFailureEvidence: hasDirectFailureSignal,
      traceSuccessOnly,
      hasDirectFailureSignal,
      hasCausalEvidence,
      hasResponsibilityEvidence,
      hasUpstreamCallerRootEvidence,
      terminalObservations: [...terminalObservations],
      hasAuthoritativeProductEvidence: authoritativeProductRecords.length > 0,
      hasAuthoritativeKnowledgeEvidence: authoritativeKnowledgeRecords.length > 0,
      hasRecommendationEvidence,
      documentedParameters,
      knowledgeIdentifiers,
      knowledgeRemediationSignals,
    }
  }
}

function safeFallback(
  intent: A2AExecutionRoute["intent"],
  evidence: A2AEvidenceSummary,
  reasons: string[],
): string {
  if (reasons.includes("required_runtime_tool_not_called")) {
    return [
      "当前结论：本次诊断未执行路由要求的运行时工具，不能复用上一轮证据或错误作为本轮结论。",
      "证据缺口：当前 turn 没有产生必需的 Trace 工具调用记录。",
      "下一步：在当前 A2A turn 中直接调用指定的 Trace 工具后重新生成结论。",
    ].join("\n")
  }
  if (reasons.includes("downstream_observation_without_upstream_root")) {
    return [
      "当前结论：下游断连已确认；当前 Trace 未包含上游调用方根 Span，发起断连的具体根因及责任归属无法验证。",
      `已确认：Trace 的下游终态为 ${evidence.terminalObservations.join("、")}，这只能证明断连被观察到，不能证明由平台、客户端、网络或代理发起。`,
      "下一步：请补充上游调用方根 Span 的超时、取消或连接关闭证据后再确认责任归属。",
    ].join("\n")
  }
  if (
    intent === "request_diagnosis"
    && reasons.some((reason) => [
      "missing_remediation_knowledge",
      "remediation_not_present_in_knowledge",
    ].includes(reason))
  ) {
    return [
      "当前结论：运行证据已确认请求失败，但具体处置方式缺少匹配的知识库或工具建议，无法确认。",
      "已确认：错误码、状态和失败位置以本次 Trace 返回为准。",
      "下一步：请按 Trace 中的精确错误标识补充对应产品文档或知识条目，再确认权限、请求头、签名、令牌或地域配置的修改方式。",
    ].join("\n")
  }
  if (intent === "product_behavior" || intent === "mixed") {
    return [
      "当前结论：现有证据不足，无法确认该产品行为的具体根因。",
      evidence.hasTraceEvidence
        ? "已确认：Trace 只能证明请求或任务的执行状态，未提供模型内部行为、VAD、标点或效果原因的直接证据。"
        : "证据缺口：本次未取得版本匹配的官方产品规则或可复现实验证据。",
      "下一步：请补充对应 API/模型版本的官方规则，或使用相同输入做单变量对照验证后再确认。",
    ].join("\n")
  }
  if (intent === "integration_config") {
    return [
      "当前结论：缺少当前 API、模型及版本匹配的权威参数定义，无法确认该配置结论。",
      "下一步：请先核对官方参数说明和适用范围，再通过单变量请求验证配置是否生效。",
    ].join("\n")
  }
  return [
    "当前结论：现有证据不足，无法确认具体根因或责任归属。",
    evidence.traceSuccessOnly
      ? "已确认：Trace 仅证明请求或任务执行状态，未提供答案所述因果关系的直接证据。"
      : evidence.hasRuntimeEvidence
        ? "已确认：已取得运行证据，但尚不足以直接支持答案中的确定性根因。"
        : "证据缺口：本次未取得可验证的运行证据。",
    "下一步：补充与候选根因直接对应的错误字段、上游根 Span、权威规则或单变量回放结果后再确认。",
  ].join("\n")
}

export function applyA2AAnswerEvidenceGate(
  answer: string,
  route: A2AExecutionRoute | undefined,
  collector: A2AEvidenceCollector,
): A2AAnswerGateResult {
  const evidence = collector.summarize()
  if (!route || !answer.trim()) return { text: answer, action: "pass", reasons: [], evidence }

  const normalizedClaims = normalizeAnswerClaims(answer)
  const definiteCause = DEFINITE_CAUSE_RE.test(normalizedClaims)
  const unsupportedLikelyCause = UNSUPPORTED_LIKELY_CAUSE_RE.test(normalizedClaims)
  const responsibility = RESPONSIBILITY_RE.test(normalizedClaims)
  const parameterAdvice = PARAMETER_ADVICE_RE.test(answer)
  const productRule = PRODUCT_RULE_RE.test(answer)
  const caseProductAttribution = CASE_PRODUCT_ATTRIBUTION_RE.test(answer)
  const remediationClaim = route.intent === "request_diagnosis" && REMEDIATION_CLAIM_RE.test(answer)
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
  const requiredCapability = route.executionPolicy?.requiredInitialToolCapability
  if (
    requiredCapability
    && !evidence.attemptedToolCapabilities.includes(requiredCapability)
  ) {
    reasons.push("required_runtime_tool_not_called")
  }
  const diagnosisIntent = ["request_diagnosis", "model_availability", "ttft_comparison", "throttling_analysis", "mixed"].includes(route.intent)
  const downstreamObservationWithoutRoot = evidence.terminalObservations.length > 0
    && !evidence.hasUpstreamCallerRootEvidence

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

  if (reasons.length === 0) return { text: answer, action: "pass", reasons, evidence }
  return {
    text: safeFallback(route.intent, evidence, reasons),
    action: "downgrade",
    reasons: [...new Set(reasons)],
    evidence,
  }
}
