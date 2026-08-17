import { clampA2ARouterRolloutPercent, type A2AUserConfig } from "./config"
import {
  routeA2ATurn,
  routeA2ATurnAsync,
  type A2AExecutionAudience,
  type A2AExecutionRoute,
  type IntentDecision,
} from "./a2a-execution-router"
import { getIntentClassifier } from "./a2a-intent-loader"
import { isForcedA2AScenario } from "./a2a-scenarios"

export type A2ARoutableMessage = {
  text: string
  source?: string
  skillId?: string
  cardName?: string
  taskId?: string
  contextId?: string
  sessionId?: string
  rawMetadata?: Record<string, unknown>
  importParts?: readonly unknown[]
}

export type PreparedA2ATurn = {
  text: string
  route?: A2AExecutionRoute
  audience?: A2AExecutionAudience
  routing: {
    eligible: boolean
    routed: boolean
    rolloutPercent: number
    bucket: number | null
    intent: A2AExecutionRoute["intent"] | null
    reason: "routed" | "rollout_control" | "general" | "disabled" | "unsupported_source" | "empty"
    // Intent-source observability (present only when the model path was reached;
    // see design §7). ruleIntent is always the rule cascade's verdict.
    intentSource?: IntentDecision["source"]
    ruleIntent?: A2AExecutionRoute["intent"]
    modelIntent?: A2AExecutionRoute["intent"]
    intentConfidence?: number
    intentLatencyMs?: number
    intentFailure?: NonNullable<IntentDecision["failure"]>
  }
}

function routerRolloutPercent(cfg: A2AUserConfig): number {
  const configured = clampA2ARouterRolloutPercent(cfg.a2aRouterRolloutPercent, 100)
  const env = process.env.LOOPAT_A2A_ROUTER_ROLLOUT_PERCENT
  return env !== undefined && env.trim() !== "" ? clampA2ARouterRolloutPercent(env, configured) : configured
}

export function a2aRouterRolloutBucket(key: string): number {
  // prepareA2ATurn supplies text as the final fallback. Keep direct calls
  // deterministic instead of relying on the FNV offset bucket for empty keys.
  if (!key) return 0
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash % 100
}

function rolloutKey(parsed: A2ARoutableMessage): string {
  return parsed.taskId
    ?? parsed.contextId
    ?? parsed.sessionId
    ?? parsed.text
}

function debugA2ARouter(message: string): void {
  if (process.env.LOOPAT_A2A_ROUTER_DEBUG === "1") console.info(message)
}

/** Max query chars in the intent audit line. Keeps one turn to one grep-able
 *  line and bounds how much user text lands in the server log at rest. */
const INTENT_LOG_QUERY_CHARS = 160

/**
 * One always-on audit line per classified A2A turn, answering: what was asked,
 * how was it decided, what came out, and — when the rules decided — WHY the
 * model did not.
 *
 * This is NOT behind LOOPAT_A2A_ROUTER_DEBUG on purpose: a misconfigured
 * embedding key degrades silently to the rule cascade, and without this line
 * that failure is invisible in production.
 *
 * `source` already encodes the three very different reasons for a rule verdict:
 *   rule_disabled      → no classifier at all (missing key / kill switch)  ← config
 *   rule_deterministic → structured signal short-circuit, model skipped      ← by design
 *   rule_fallback      → model WAS called and failed; `failure` says how      ← real problem
 */
function logIntentDecision(
  parsed: A2ARoutableMessage,
  route: A2AExecutionRoute,
  decision: IntentDecision,
  percent: number,
  bucket: number,
  libSource?: string,
): void {
  const q = parsed.text.replace(/\s+/g, " ").slice(0, INTENT_LOG_QUERY_CHARS)
  const truncated = parsed.text.length > INTENT_LOG_QUERY_CHARS ? "…" : ""
  const parts = [
    `source=${decision.source}`,
    ...(libSource ? [`lib=${libSource}`] : []),
    `intent=${route.intent}`,
    `rule=${decision.ruleIntent}`,
    ...(decision.modelIntent ? [`model=${decision.modelIntent}`] : []),
    `conf=${route.confidence.toFixed(2)}`,
    ...(decision.latencyMs !== undefined ? [`latency=${decision.latencyMs}ms`] : []),
    ...(decision.failure ? [`failure=${decision.failure}`] : []),
    `scenario=${route.scenarioId}`,
    `mode=${route.mode}`,
    `rollout=${percent}%/bucket=${bucket}`,
  ]
  const line = `[a2a:intent] ${parts.join(" ")} q="${q}${truncated}"`
  // A model failure is an anomaly worth surfacing at warn level; everything
  // else is routine and stays at log level.
  if (decision.failure) console.warn(line)
  else console.log(line)
}

/** Resolve the scenario and rollout boundary without knowing anything about
 * JSON-RPC transport, task persistence or answer rendering. */
export function prepareA2ATurn(parsed: A2ARoutableMessage, cfg: A2AUserConfig): PreparedA2ATurn {
  const configured = cfg.a2aRouterEnabled ?? cfg.sreRouterEnabled ?? true
  const enabled = configured
    && process.env.LOOPAT_A2A_ROUTER !== "0"
    && process.env.LOOPAT_A2A_SRE_ROUTER !== "0"
  const percent = routerRolloutPercent(cfg)
  const candidateRoute = parsed.text
    ? routeA2ATurn(parsed.text, {
        skillId: parsed.skillId,
        cardName: parsed.cardName ?? cfg.card?.name,
        profiles: cfg.profiles,
      })
    : undefined
  const enforceUsUnitraceBoundary = candidateRoute?.scenarioId === "us_request"
  const enforceBailianUnifiedBoundary = candidateRoute?.scenarioId === "bailian_unified"
  const enforceCiReportBoundary = candidateRoute?.scenarioId === "ci_report"
    && !!(candidateRoute.params.ciReportUrl || candidateRoute.params.ciReportFile)
  const enforceBatchBoundary = candidateRoute?.scenarioId === "batch_task_status"
    || candidateRoute?.scenarioId === "user_batch_task_summary"

  // These are fail-closed policies, not experimental router behavior. Never
  // let feature opt-outs, rollout buckets, or optional caller-source metadata
  // fall back to an unrestricted turn that can reuse stale evidence or reach
  // legacy Trace/raw SLS.
  if (
    candidateRoute
    && isForcedA2AScenario(candidateRoute.scenarioId)
    && (enforceUsUnitraceBoundary || enforceBailianUnifiedBoundary || enforceCiReportBoundary || enforceBatchBoundary)
  ) {
    const bucket = a2aRouterRolloutBucket(rolloutKey(parsed) || parsed.text)
    debugA2ARouter(`[a2a:router] forced-${candidateRoute.scenarioId}-boundary profile=${candidateRoute.profile} intent=${candidateRoute.intent} mode=${candidateRoute.mode} bucket=${bucket}`)
    return {
      text: candidateRoute.prompt,
      route: candidateRoute,
      audience: candidateRoute.audience,
      routing: { eligible: true, routed: true, rolloutPercent: percent, bucket, intent: candidateRoute.intent, reason: "routed" },
    }
  }
  if (!enabled) {
    return {
      text: parsed.text,
      routing: { eligible: false, routed: false, rolloutPercent: percent, bucket: null, intent: null, reason: "disabled" },
    }
  }
  if (parsed.source !== "aone-ai") {
    return {
      text: parsed.text,
      routing: { eligible: false, routed: false, rolloutPercent: percent, bucket: null, intent: null, reason: "unsupported_source" },
    }
  }
  if (!parsed.text) {
    return {
      text: parsed.text,
      routing: { eligible: false, routed: false, rolloutPercent: percent, bucket: null, intent: null, reason: "empty" },
    }
  }
  const bucket = a2aRouterRolloutBucket(rolloutKey(parsed) || parsed.text)
  const route = candidateRoute!
  if (route.intent === "general") {
    return {
      text: parsed.text,
      audience: route.audience,
      routing: { eligible: false, routed: false, rolloutPercent: percent, bucket, intent: route.intent, reason: "general" },
    }
  }
  if (percent <= 0 || bucket >= percent) {
    return {
      text: parsed.text,
      audience: route.audience,
      routing: { eligible: true, routed: false, rolloutPercent: percent, bucket, intent: route.intent, reason: "rollout_control" },
    }
  }
  debugA2ARouter(`[a2a:router] scenario=${route.scenarioId} profile=${route.profile} intent=${route.intent} mode=${route.mode} confidence=${route.confidence.toFixed(2)} rollout=${percent}% bucket=${bucket} missing=${route.missingParams.join(",") || "none"}`)
  return {
    text: route.prompt,
    route,
    audience: route.audience,
    routing: { eligible: true, routed: true, rolloutPercent: percent, bucket, intent: route.intent, reason: "routed" },
  }
}

/**
 * Model-first async variant of prepareA2ATurn. Same gating and 6 exit reasons,
 * but consults the embedding+LLM classifier AFTER the rollout gate (so
 * gated-out turns never pay model latency), and only when a classifier is
 * available (kill switch on + vault has an embedding key). When no classifier
 * is available the result is identical to the rule cascade — today's behavior.
 */
export async function prepareA2ATurnAsync(
  parsed: A2ARoutableMessage,
  cfg: A2AUserConfig,
  user: string,
): Promise<PreparedA2ATurn> {
  const configured = cfg.a2aRouterEnabled ?? cfg.sreRouterEnabled ?? true
  const enabled = configured
    && process.env.LOOPAT_A2A_ROUTER !== "0"
    && process.env.LOOPAT_A2A_SRE_ROUTER !== "0"
  const percent = routerRolloutPercent(cfg)
  const routingContext = {
    skillId: parsed.skillId,
    cardName: parsed.cardName ?? cfg.card?.name,
    profiles: cfg.profiles,
  }
  // Rule route first (0 IO): drives forced-boundary detection and the rollout key.
  const candidateRoute = parsed.text ? routeA2ATurn(parsed.text, routingContext) : undefined
  const enforceUsUnitraceBoundary = candidateRoute?.scenarioId === "us_request"
  const enforceBailianUnifiedBoundary = candidateRoute?.scenarioId === "bailian_unified"
  const enforceCiReportBoundary = candidateRoute?.scenarioId === "ci_report"
    && !!(candidateRoute.params.ciReportUrl || candidateRoute.params.ciReportFile)
  const enforceBatchBoundary = candidateRoute?.scenarioId === "batch_task_status"
    || candidateRoute?.scenarioId === "user_batch_task_summary"

  // Fail-closed forced boundaries pre-empt everything, including the model.
  if (
    candidateRoute
    && isForcedA2AScenario(candidateRoute.scenarioId)
    && (enforceUsUnitraceBoundary || enforceBailianUnifiedBoundary || enforceCiReportBoundary || enforceBatchBoundary)
  ) {
    const bucket = a2aRouterRolloutBucket(rolloutKey(parsed) || parsed.text)
    return {
      text: candidateRoute.prompt,
      route: candidateRoute,
      audience: candidateRoute.audience,
      routing: { eligible: true, routed: true, rolloutPercent: percent, bucket, intent: candidateRoute.intent, reason: "routed" },
    }
  }
  if (!enabled) {
    return { text: parsed.text, routing: { eligible: false, routed: false, rolloutPercent: percent, bucket: null, intent: null, reason: "disabled" } }
  }
  if (parsed.source !== "aone-ai") {
    return { text: parsed.text, routing: { eligible: false, routed: false, rolloutPercent: percent, bucket: null, intent: null, reason: "unsupported_source" } }
  }
  if (!parsed.text) {
    return { text: parsed.text, routing: { eligible: false, routed: false, rolloutPercent: percent, bucket: null, intent: null, reason: "empty" } }
  }
  const bucket = a2aRouterRolloutBucket(rolloutKey(parsed) || parsed.text)
  if (percent <= 0 || bucket >= percent) {
    // Gated out: never pay model latency; keep the original text unrouted.
    return {
      text: parsed.text,
      audience: candidateRoute?.audience,
      routing: { eligible: true, routed: false, rolloutPercent: percent, bucket, intent: candidateRoute?.intent ?? null, reason: "rollout_control" },
    }
  }

  // Past the gate: consult the model when available, else pure rule cascade.
  const classifier = await getIntentClassifier(user, cfg.vault)
  const classifyIntent = classifier ? (t: string) => classifier.classify(t) : undefined
  const { route, decision } = await routeA2ATurnAsync(parsed.text, routingContext, classifyIntent)
  const obs = {
    intentSource: decision.source,
    ruleIntent: decision.ruleIntent,
    ...(decision.modelIntent ? { modelIntent: decision.modelIntent } : {}),
    intentConfidence: decision.confidence,
    ...(decision.latencyMs !== undefined ? { intentLatencyMs: decision.latencyMs } : {}),
    ...(decision.failure ? { intentFailure: decision.failure } : {}),
  }
  debugA2ARouter(`[a2a:router] scenario=${route.scenarioId} intent=${route.intent} source=${decision.source} mode=${route.mode} confidence=${route.confidence.toFixed(2)} rollout=${percent}% bucket=${bucket}`)
  logIntentDecision(parsed, route, decision, percent, bucket, classifier?.libSource)
  if (route.intent === "general") {
    return {
      text: parsed.text,
      audience: route.audience,
      routing: { eligible: false, routed: false, rolloutPercent: percent, bucket, intent: route.intent, reason: "general", ...obs },
    }
  }
  return {
    text: route.prompt,
    route,
    audience: route.audience,
    routing: { eligible: true, routed: true, rolloutPercent: percent, bucket, intent: route.intent, reason: "routed", ...obs },
  }
}

/** CI reports and Batch lookups are self-contained investigations and must not
 * inherit unrelated identifiers or results from the A2A conversation. Keep
 * this case-isolation policy beside routing. */
export function isolateCiReportTurn<T extends A2ARoutableMessage>(
  parsed: T,
  prepared: PreparedA2ATurn,
  turnId: string,
): T {
  const explicitReport = prepared.route?.scenarioId === "ci_report"
    && !!(prepared.route.params.ciReportUrl || prepared.route.params.ciReportFile)
  const exactBatch = prepared.route?.scenarioId === "batch_task_status"
    && prepared.route.params.batchIds.length > 0
  const userBatchSummary = prepared.route?.scenarioId === "user_batch_task_summary"
    && !!prepared.route.params.userId
  if (!explicitReport && !exactBatch && !userBatchSummary) return parsed
  const contextPrefix = explicitReport ? "ci" : userBatchSummary ? "user_batch" : "batch"
  return {
    ...parsed,
    contextId: `ctx_${contextPrefix}_${turnId}`,
    sessionId: undefined,
    rawMetadata: {
      ...(parsed.rawMetadata ?? {}),
      ...(parsed.contextId ? { parentContextId: parsed.contextId } : {}),
      ...(parsed.sessionId ? { parentSessionId: parsed.sessionId } : {}),
    },
  }
}
