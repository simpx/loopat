export type PtuTraceTriage = {
  ptuRouteMarker: boolean
  sharedPoolMarker: boolean
  explicitOverflowMarker: boolean
  explicitNoOverflowMarker: boolean
  outcome: "confirmed_overflow" | "confirmed_no_overflow" | "cannot_confirm"
}

export type PtuEvidenceSource = "trace" | "api_request_log"

const PTU_API_REQUEST_MAX_QUERY_SECONDS = 14 * 86_400
const PTU_TRACE_WINDOW_PADDING_SECONDS = 10 * 60

export function ptuApiRequestQueryRequestId(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined
  const query = (input as Record<string, unknown>).query
  if (typeof query !== "string") return undefined
  return query.match(/\brequest_id\s*:\s*["']?([a-z0-9][a-z0-9_-]{7,})["']?/i)?.[1]
}

export function isCanonicalPtuApiRequestQueryInput(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false
  const fields = input as Record<string, unknown>
  const query = typeof fields.query === "string" ? fields.query : ""
  return typeof fields.workspace_id === "string"
    && /^[a-z0-9][a-z0-9_-]{3,127}$/i.test(fields.workspace_id)
    && fields.project === "dashscope-all-region-prod"
    && fields.region === "cn-beijing"
    && fields.logstore === "ds-api-req"
    && ptuApiRequestQueryRequestId(input) !== undefined
    && /\bNOT\s+replicated\s*:\s*["']?true["']?/i.test(query)
    && /\bNOT\s+replicated_v2\s*:\s*["']?true["']?/i.test(query)
    && !query.includes("|")
}

/**
 * Exact request-id lookups are cheap but sls_query otherwise defaults to a
 * short window around "now". Historical support cases then return no rows and
 * tempt the model into repeated time-conversion retries. Keep caller-supplied
 * valid bounds; otherwise enforce the ds-api-req tool's maximum query window.
 */
export function ensurePtuApiRequestTimeBounds(
  input: unknown,
  nowEpoch = Math.floor(Date.now() / 1000),
  traceEpoch?: number,
): Record<string, unknown> | undefined {
  if (!isCanonicalPtuApiRequestQueryInput(input)) return undefined
  const fields = input as Record<string, unknown>
  const fromEpoch = typeof fields.from_epoch === "number" ? fields.from_epoch : Number.NaN
  const toEpoch = typeof fields.to_epoch === "number" ? fields.to_epoch : Number.NaN
  if (typeof traceEpoch === "number" && Number.isFinite(traceEpoch) && traceEpoch > 0) {
    const desiredFrom = Math.floor(traceEpoch) - PTU_TRACE_WINDOW_PADDING_SECONDS
    const desiredTo = Math.floor(traceEpoch) + PTU_TRACE_WINDOW_PADDING_SECONDS
    if (fromEpoch === desiredFrom && toEpoch === desiredTo) return undefined
    return { ...fields, from_epoch: desiredFrom, to_epoch: desiredTo }
  }
  if (
    Number.isFinite(fromEpoch)
    && Number.isFinite(toEpoch)
    && fromEpoch >= 0
    && toEpoch > fromEpoch
    && toEpoch - fromEpoch <= PTU_API_REQUEST_MAX_QUERY_SECONDS
  ) {
    return undefined
  }
  return {
    ...fields,
    from_epoch: nowEpoch - PTU_API_REQUEST_MAX_QUERY_SECONDS,
    to_epoch: nowEpoch,
  }
}

/** Extract the millisecond epoch carried by Trace span ids from either the
 * compact Trace result or the server-approved jq projection. */
export function extractPtuTraceEventEpoch(value: unknown): number | undefined {
  const root = parseStructured(value)
  const candidates: number[] = []
  const seen = new Set<unknown>()
  const visit = (current: unknown, depth: number, inSpan = false) => {
    if (depth > 10 || !current) return
    if (typeof current === "string") {
      const parsed = parseStructured(current)
      if (parsed !== current) visit(parsed, depth + 1, inSpan)
      return
    }
    if (typeof current !== "object" || seen.has(current)) return
    seen.add(current)
    if (Array.isArray(current)) {
      current.forEach((item) => visit(item, depth + 1, inSpan))
      return
    }
    for (const [key, item] of Object.entries(current as Record<string, unknown>)) {
      const nextInSpan = inSpan || /^span$/i.test(key)
      if (nextInSpan && /^(?:id|parent_span_id)$/i.test(key)) {
        const text = scalarText(item).trim()
        if (/^\d{13}$/.test(text)) {
          const epoch = Math.floor(Number(text) / 1000)
          if (epoch >= 1_577_836_800 && epoch <= 4_102_444_800) candidates.push(epoch)
        }
      }
      visit(item, depth + 1, nextInSpan)
    }
  }
  visit(root, 0)
  // Some outer Trace span ids encode the unzoned Asia/Shanghai clock as if it
  // were UTC (eight hours early), while downstream request spans carry the
  // real epoch. The latest candidate stays within the same request and selects
  // the authoritative downstream timestamp.
  return candidates.length ? Math.max(...candidates) : undefined
}

export const PTU_TRACE_TRIAGE_INSTRUCTIONS = `[Loopat server-enforced PTU secondary triage]
The required compact trace_request has returned. Use it only to establish the request topology and obtain a trusted workspace_id when available. PTU overflow and its cause require a second, exact request_id lookup in ds-api-req:
- PTU-path evidence requires an exact route/tier marker such as ptu-chat or service_tier=ptu_*. A PTU term in the user's question is not evidence that the request used PTU.
- For an internal SRE turn, query dashscope-all-region-prod/cn-beijing/ds-api-req exactly once with the current request_id, excluding replicated and replicated_v2 traffic. workspace_id must come from structured user input, Trace, or object metadata; never guess it.
- Always include the server-normalized from_epoch/to_epoch. The server derives a narrow window from Trace span time when available, otherwise it enforces the 14-day maximum query window; do not omit or recalculate it.
- For a customer-support turn, raw sls_query remains forbidden. Require the equivalent redacted fields from a customer-safe wrapper; if none is exposed, return cannot confirm instead of querying ds-api-req directly.
- In exact PTU ds-api-req rows, x-dashscope-inner-model-type=PTU_BASE_MODEL_FOR_USER establishes PTU. Any fallback_retry_count>0 establishes fallback/overflow; fallback_retry_count=0 establishes no overflow only when no matching PTU row has a positive count. fallback_service_id identifies the public-pool target. retried_status_code and retried_status_name provide the PTU-side rejection and root cause.
- overflow_strategy from x-dashscope-inner-model-meta.ptu_limit must be reported when present: fallback>0 with strategy=disable is an abnormal policy violation; strategy=enable requires classifying retried_status_name as capacity throttling versus an internal PTU failure.
- When overflow_strategy/ptu_limit is absent, report the strategy as unknown. fallback_retry_count>0 proves that fallback happened, but it does not prove the configured strategy value was enable.
- The coexistence of ptu-chat and tpm-chat, retry_count=1, fallback_retry_count, temporal adjacency, or a later successful node does not by itself prove overflow or successful delivery.
- A fallback_retry_count is decisive only when it comes from the exact ds-api-req PTU row; a similarly named counter in Trace is not decisive. Absence of a shared-pool Trace node is never proof of no overflow.
- State one of three outcomes: confirmed overflow, confirmed no overflow, or cannot confirm. Cite the exact ds-api-req fields supporting the outcome and, for overflow, the retried_status_name root cause.
- If the server-side scan says cannot_confirm, the final conclusion must say cannot confirm. Do not rewrite it as "未溢出", "没有溢出", or an equivalent definite negative conclusion.
- Do not inspect a second Trace node or call trace_query to replace ds-api-req. If the trusted workspace_id is unavailable, or the exact ds-api-req lookup returns no usable PTU row, state that blocker and cannot confirm.`

const PTU_ROUTE_RE = /\bptu-chat\b|\bPTU_BASE_MODEL_FOR_USER\b|\bservice_tier\b\s*["'=:\s]+\s*["']?ptu_[a-z0-9_-]+|\bsubtype\b\s*["'=:\s]+\s*["']?ptu(?:[_-][a-z0-9_-]+)?/i
const PTU_ROUTE_FIELD_RE = /^(?:service_tier|subtype)$/i
const PTU_ROUTE_VALUE_RE = /^(?:ptu-chat|PTU_BASE_MODEL_FOR_USER|ptu(?:[_-][a-z0-9_-]+))$/i
const SHARED_POOL_RE = /\btpm-chat\b|\bshared[_ -]pool\b/i
const OVERFLOW_DECISION_KEY_RE = /^(?:overflowed_to_shared_pool|shared_pool_overflow|overflow_to_shared_pool)$/i
const OVERFLOW_TARGET_KEY_RE = /^(?:overflow_target|fallback_target|route_target|target_(?:pool|service)|routed_to)$/i
const SOURCE_KEY_RE = /^(?:source|from|source_(?:pool|service|route)|previous_(?:pool|service|route))$/i
const TRANSITION_SIGNAL_RE = /overflow|fallback|spill|retry|溢出|降级/i

function scalarText(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

function searchableText(value: unknown): string {
  const scalar = scalarText(value)
  if (scalar) return scalar
  try {
    return JSON.stringify(value)
  } catch {
    return ""
  }
}

function parseStructured(value: unknown): unknown {
  if (typeof value !== "string") return value
  const trimmed = value.trim()
  if (!trimmed || !["{", "["].includes(trimmed[0] ?? "")) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

function booleanDecision(value: unknown): boolean | undefined {
  if (value === true || value === false) return value
  if (typeof value !== "string") return undefined
  if (/^(?:true|yes|1|overflowed|shared_pool)$/i.test(value.trim())) return true
  if (/^(?:false|no|0|not_overflowed|dedicated_pool)$/i.test(value.trim())) return false
  return undefined
}

function numericDecision(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?$/.test(value.trim())) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function populated(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === "string") return !/^(?:|0|-|none|null|unknown)$/i.test(value.trim())
  return typeof value === "number" ? value !== 0 : true
}

/**
 * Produce a deliberately conservative server-side summary of PTU routing
 * evidence. Trace route-name co-occurrence is recorded but never upgraded;
 * ds-api-req fallback decisions are accepted only under the explicit source.
 */
export function summarizePtuTraceEvidence(
  value: unknown,
  source: PtuEvidenceSource = "trace",
): PtuTraceTriage {
  const raw = typeof value === "string" ? value : ""
  let ptuRouteMarker = PTU_ROUTE_RE.test(raw)
  let sharedPoolMarker = SHARED_POOL_RE.test(raw)
  let explicitOverflowMarker = /["']?(?:overflowed_to_shared_pool|shared_pool_overflow|overflow_to_shared_pool)["']?\s*[:=]\s*(?:true|["'](?:true|yes|1|overflowed|shared_pool)["'])/i.test(raw)
  let explicitNoOverflowMarker = /["']?(?:overflowed_to_shared_pool|shared_pool_overflow|overflow_to_shared_pool)["']?\s*[:=]\s*(?:false|["'](?:false|no|0|not_overflowed|dedicated_pool)["'])/i.test(raw)
  let apiPtuFallbackPositive = false
  let apiPtuFallbackZero = false

  const root = parseStructured(value)
  const seen = new Set<unknown>()
  let visited = 0
  const visit = (current: unknown, depth: number) => {
    if (depth > 10 || visited >= 10_000 || !current || typeof current !== "object" || seen.has(current)) return
    seen.add(current)
    visited += 1
    if (Array.isArray(current)) {
      current.forEach((item) => visit(item, depth + 1))
      return
    }

    const entries = Object.entries(current as Record<string, unknown>)
    const objectText = entries.map(([key, item]) => (
      `${key}=${/^request_attr$/i.test(key) ? searchableText(item) : scalarText(item)}`
    )).join(" ")
    const objectHasPtuMarker = PTU_ROUTE_RE.test(objectText)
    const hasPtuSource = entries.some(([key, item]) => SOURCE_KEY_RE.test(key) && PTU_ROUTE_RE.test(scalarText(item)))
      || entries.some(([, item]) => PTU_ROUTE_RE.test(scalarText(item)))
    const hasTransitionSignal = entries.some(([key, item]) => TRANSITION_SIGNAL_RE.test(key) || TRANSITION_SIGNAL_RE.test(scalarText(item)))

    for (const [key, item] of entries) {
      const itemText = scalarText(item)
      ptuRouteMarker ||= PTU_ROUTE_RE.test(itemText)
      ptuRouteMarker ||= PTU_ROUTE_FIELD_RE.test(key) && PTU_ROUTE_VALUE_RE.test(itemText)
      sharedPoolMarker ||= SHARED_POOL_RE.test(itemText)

      if (OVERFLOW_DECISION_KEY_RE.test(key)) {
        const decision = booleanDecision(item)
        explicitOverflowMarker ||= decision === true
        explicitNoOverflowMarker ||= decision === false
      }
      if (
        OVERFLOW_TARGET_KEY_RE.test(key)
        && SHARED_POOL_RE.test(itemText)
        && (hasPtuSource || /overflow/i.test(key))
        && (hasTransitionSignal || /overflow/i.test(key))
      ) {
        explicitOverflowMarker = true
      }
      visit(item, depth + 1)
    }

    // ds-api-req is the authoritative per-request fallback decision source.
    // Keep this source-bound so a counter copied into a Trace span is never
    // upgraded to an overflow conclusion.
    if (source === "api_request_log" && objectHasPtuMarker) {
      const fallbackCount = entries.find(([key]) => /^fallback_retry_count$/i.test(key))
      const fallbackService = entries.find(([key]) => /^fallback_service_id$/i.test(key))
      const count = numericDecision(fallbackCount?.[1])
      if (count !== undefined) {
        apiPtuFallbackPositive ||= count > 0
        apiPtuFallbackZero ||= count === 0
      }
      if (populated(fallbackService?.[1])) sharedPoolMarker = true
    }

    // A structured from/to transition is accepted only when the same object
    // names both endpoints and contains a transition action/reason.
    if (hasPtuSource && hasTransitionSignal) {
      const hasNamedTarget = entries.some(([key, item]) => OVERFLOW_TARGET_KEY_RE.test(key) && SHARED_POOL_RE.test(scalarText(item)))
      explicitOverflowMarker ||= hasNamedTarget
    }
  }
  visit(root, 0)

  // One request can produce several ds-api-req rows for gateway, PTU and
  // downstream services. A downstream fallback=0 must not cancel the PTU
  // entry row's fallback>0. Only an all-zero matching set proves no overflow.
  if (source === "api_request_log") {
    if (apiPtuFallbackPositive) {
      explicitOverflowMarker = true
      explicitNoOverflowMarker = false
    } else if (apiPtuFallbackZero && !explicitOverflowMarker) {
      explicitNoOverflowMarker = true
    }
  }

  const outcome = ptuRouteMarker && explicitOverflowMarker && !explicitNoOverflowMarker
    ? "confirmed_overflow"
    : ptuRouteMarker && explicitNoOverflowMarker && !explicitOverflowMarker
      ? "confirmed_no_overflow"
      : "cannot_confirm"
  return {
    ptuRouteMarker,
    sharedPoolMarker,
    explicitOverflowMarker,
    explicitNoOverflowMarker,
    outcome,
  }
}

export function buildPtuTraceTriageContext(
  value: unknown,
  source: PtuEvidenceSource = "trace",
): string {
  const summary = summarizePtuTraceEvidence(value, source)
  return `[Loopat server-side PTU trace scan]
Evidence source: ${source}.
Exact PTU route/tier marker observed: ${summary.ptuRouteMarker}.
Exact shared-pool route marker observed: ${summary.sharedPoolMarker}.
Explicit overflow transition/decision observed: ${summary.explicitOverflowMarker}.
Explicit no-overflow decision observed: ${summary.explicitNoOverflowMarker}.
Conservative scan outcome: ${summary.outcome}.
This scan intentionally treats fallback_retry_count as decisive only for exact ds-api-req PTU rows. Any positive count confirms overflow; zero confirms no overflow only when no matching PTU row has a positive count. A positive fallback count does not prove overflow_strategy=enable; when ptu_limit/overflow_strategy is absent, report the strategy as unknown. Trace route-name co-occurrence, retry counters, timing adjacency or a later Success node remain insufficient. Verify the cited source field before using a confirmed outcome; absent decisions remain cannot_confirm.`
}
