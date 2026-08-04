export type PtuTraceTriage = {
  ptuRouteMarker: boolean
  sharedPoolMarker: boolean
  explicitOverflowMarker: boolean
  explicitNoOverflowMarker: boolean
  outcome: "confirmed_overflow" | "confirmed_no_overflow" | "cannot_confirm"
}

export const PTU_TRACE_TRIAGE_INSTRUCTIONS = `[Loopat server-enforced PTU secondary triage]
The required compact trace_request has returned. Triage this request from that result before selecting any follow-up:
- PTU-path evidence requires an exact route/tier marker such as ptu-chat or service_tier=ptu_*. A PTU term in the user's question is not evidence that the request used PTU.
- Shared-pool overflow requires an explicit transition/decision in the trace, such as overflowed_to_shared_pool=true, an overflow/fallback target of tpm-chat/shared_pool, or a linked PTU source attempt followed by the named shared-pool target.
- The coexistence of ptu-chat and tpm-chat, retry_count=1, fallback_retry_count, temporal adjacency, or a later successful node does not by itself prove overflow or successful delivery.
- Confirmed no-overflow also requires an explicit negative decision such as overflowed_to_shared_pool=false. The absence of a shared-pool node or transition is not proof of no overflow.
- State one of three outcomes: confirmed overflow, confirmed no overflow, or cannot confirm from the current trace. Cite the exact marker/field supporting the outcome.
- If the server-side scan says cannot_confirm, the final conclusion must say cannot confirm. Do not rewrite it as "未溢出", "没有溢出", or an equivalent definite negative conclusion.
- Start no broad log search. If one decisive transition field is absent, make at most one targeted trace_query or full trace_request for that named field; otherwise stop and answer from the compact trace.`

const PTU_ROUTE_RE = /\bptu-chat\b|\bservice_tier\b\s*["'=:\s]+\s*["']?ptu_[a-z0-9_-]+|\bsubtype\b\s*["'=:\s]+\s*["']?ptu(?:[_-][a-z0-9_-]+)?/i
const PTU_ROUTE_FIELD_RE = /^(?:service_tier|subtype)$/i
const PTU_ROUTE_VALUE_RE = /^(?:ptu-chat|ptu(?:[_-][a-z0-9_-]+))$/i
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

/**
 * Produce a deliberately conservative server-side summary of PTU routing
 * evidence. Route-name co-occurrence is recorded, but never upgraded to an
 * overflow decision without an explicit decision/target field.
 */
export function summarizePtuTraceEvidence(value: unknown): PtuTraceTriage {
  const raw = typeof value === "string" ? value : ""
  let ptuRouteMarker = PTU_ROUTE_RE.test(raw)
  let sharedPoolMarker = SHARED_POOL_RE.test(raw)
  let explicitOverflowMarker = /["']?(?:overflowed_to_shared_pool|shared_pool_overflow|overflow_to_shared_pool)["']?\s*[:=]\s*(?:true|["'](?:true|yes|1|overflowed|shared_pool)["'])/i.test(raw)
  let explicitNoOverflowMarker = /["']?(?:overflowed_to_shared_pool|shared_pool_overflow|overflow_to_shared_pool)["']?\s*[:=]\s*(?:false|["'](?:false|no|0|not_overflowed|dedicated_pool)["'])/i.test(raw)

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

    // A structured from/to transition is accepted only when the same object
    // names both endpoints and contains a transition action/reason.
    if (hasPtuSource && hasTransitionSignal) {
      const hasNamedTarget = entries.some(([key, item]) => OVERFLOW_TARGET_KEY_RE.test(key) && SHARED_POOL_RE.test(scalarText(item)))
      explicitOverflowMarker ||= hasNamedTarget
    }
  }
  visit(root, 0)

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

export function buildPtuTraceTriageContext(value: unknown): string {
  const summary = summarizePtuTraceEvidence(value)
  return `[Loopat server-side PTU trace scan]
Exact PTU route/tier marker observed: ${summary.ptuRouteMarker}.
Exact shared-pool route marker observed: ${summary.sharedPoolMarker}.
Explicit overflow transition/decision observed: ${summary.explicitOverflowMarker}.
Explicit no-overflow decision observed: ${summary.explicitNoOverflowMarker}.
Conservative scan outcome: ${summary.outcome}.
This scan intentionally does not treat route-name co-occurrence, retry counters, timing adjacency or a later Success node as overflow evidence. Verify the cited field in the trace before using a confirmed outcome; conflicting or absent explicit decisions remain cannot_confirm.`
}
