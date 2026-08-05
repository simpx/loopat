import { clampA2ARouterRolloutPercent, type A2AUserConfig } from "./config"
import {
  routeA2ATurn,
  type A2AExecutionAudience,
  type A2AExecutionRoute,
} from "./a2a-execution-router"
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

  // These are fail-closed policies, not experimental router behavior. Never
  // let feature opt-outs, rollout buckets, or optional caller-source metadata
  // fall back to an unrestricted turn that can reuse stale evidence or reach
  // legacy Trace/raw SLS.
  if (
    candidateRoute
    && isForcedA2AScenario(candidateRoute.scenarioId)
    && (enforceUsUnitraceBoundary || enforceBailianUnifiedBoundary || enforceCiReportBoundary)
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

/** CI reports are self-contained investigations and must not inherit unrelated
 * conversation evidence. Keep this case-isolation policy beside routing. */
export function isolateCiReportTurn<T extends A2ARoutableMessage>(
  parsed: T,
  prepared: PreparedA2ATurn,
  turnId: string,
): T {
  const explicitReport = prepared.route?.scenarioId === "ci_report"
    && !!(prepared.route.params.ciReportUrl || prepared.route.params.ciReportFile)
  if (!explicitReport) return parsed
  return {
    ...parsed,
    contextId: `ctx_ci_${turnId}`,
    sessionId: undefined,
    rawMetadata: {
      ...(parsed.rawMetadata ?? {}),
      ...(parsed.contextId ? { parentContextId: parsed.contextId } : {}),
      ...(parsed.sessionId ? { parentSessionId: parsed.sessionId } : {}),
    },
  }
}
