/**
 * A2A (Agent-to-Agent) adapter — in-process, standard A2A (Google's Agent2Agent).
 *
 * Each loopat account is its own A2A agent:
 *   - GET  /a2a/<user>/agent-card.json   → that user's Agent Card
 *   - POST /a2a/<user>                   → JSON-RPC (message/send | message/stream)
 *
 * Auth is per-user: the caller presents that user's loopat API token
 * (`Authorization: Bearer la_…`). We validate the token resolves to <user> and
 * forward it to loopat's own `/api/v1` over loopback — which already does
 * per-token-user auth, loop creation, turn execution, and SSE — so this adapter
 * is a thin protocol translator (A2A ↔ /api/v1 SSE) that can't break web or
 * /api/v1. The A2A `contextId` (conversation) maps to a loopat loop.
 */
import { Hono, type Context } from "hono"
import { streamSSE } from "hono/streaming"
import { randomBytes, randomUUID } from "node:crypto"
import {
  resolveApiTokenFull,
  getTokenCardById,
  type A2ARequiredRequestField,
} from "./api-tokens"
import { clampA2ARouterRolloutPercent, loadA2AConfig, type A2AUserConfig } from "./config"
import { getLoop, patchLoopMeta } from "./loops"
import { routeA2ATurn, type A2AExecutionAudience, type A2AExecutionRoute } from "./a2a-execution-router"
import { sanitizeResponseText, type ResponseRedactionPolicy } from "./a2a-redaction"
import { A2AProgressTracker, buildA2AStartProgress } from "./a2a-progress"
import { A2AEvidenceCollector, applyA2AAnswerEvidenceGate } from "./a2a-evidence-gate"
import {
  callerIdFromA2AMetadata,
  registerA2ATurnCallerContext,
  resolveLoopCallerBinding,
} from "./caller-identity"
export { sanitizeResponseText as sanitizeA2AOutput } from "./a2a-redaction"
import {
  createImport as importsCreate,
  appendImport as importsAppend,
  patchImportManifest as importsPatchManifest,
} from "./imports"
import { detectSecretsInText } from "./secret-detector"
import { recordEvent } from "./tool-events"
import { A2A_POLICY_NO_PROGRESS_CODE } from "./turn-execution-policy"
import { A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE } from "./mcp-capability-preflight"

const A2A_PROTOCOL_VERSION = "0.3.0"
const SELF_BASE = `http://127.0.0.1:${process.env.PORT ?? 10001}`

// contextId (A2A conversation) → loopat loopId. In-memory: a restart starts a
// fresh conversation (acceptable for v1).
const ctxToLoop = new Map<string, string>()

// Serialize the first caller binding per loop. Two simultaneous first turns
// must not race and let different employee identities overwrite one another.
const loopCallerBindingLocks = new Map<string, Promise<void>>()

async function bindLoopCallerIdentity(
  loopId: string,
  assertedCallerId: string | null,
): Promise<string | null> {
  const id = loopId.replace(/^loop_/, "")
  const previous = loopCallerBindingLocks.get(id) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  const queued = previous.then(() => current)
  loopCallerBindingLocks.set(id, queued)
  await previous
  try {
    const meta = await getLoop(id)
    // A missing loop with no asserted identity can only occur in adapter tests
    // that stub the loopback create API. A real asserted identity must never be
    // accepted unless it can be persisted on the actual loop.
    if (!meta) {
      if (assertedCallerId) throw new Error(`loop ${id} not found while binding caller identity`)
      return null
    }
    const resolution = resolveLoopCallerBinding(meta.callerIdentity, assertedCallerId)
    if (resolution.binding) {
      await patchLoopMeta(id, { callerIdentity: resolution.binding })
      console.info(`[mcp-caller] loop=${id.slice(0, 8)} binding=created source=a2a`)
    }
    return resolution.callerId
  } finally {
    release()
    if (loopCallerBindingLocks.get(id) === queued) loopCallerBindingLocks.delete(id)
  }
}

// ── A2A async task store (message/send) ──────────────────────────────────
// A message/send turn can run for minutes (e.g. an SRE diagnosis querying SLS).
// A single JSON-RPC response can't keepalive, so a blocking send sits silent
// past client/proxy read timeouts (~60s) → the caller reports "Connection
// closed" even though the turn finishes server-side. Per the A2A task model we
// instead return a non-terminal task once the turn crosses a budget and let the
// client poll `tasks/get`; the turn keeps running in the background. Short turns
// still complete synchronously within the budget — no behavior change.
// In-memory: a server restart drops in-flight tasks (acceptable for v1).
type A2ATaskRecord = { state: "working" | "completed" | "failed"; contextId: string; loopId: string; artifacts: any[]; updatedAt: number }
const taskStore = new Map<string, A2ATaskRecord>()
const TASK_TTL_MS = 30 * 60 * 1000
// Block message/send up to this long before returning a "working" task. Kept
// under typical 60s client/proxy read timeouts.
const SEND_SYNC_BUDGET_MS = Number(process.env.LOOPAT_A2A_SEND_SYNC_MS) || 45000

function shouldRestrictSlsTools(cfg: A2AUserConfig): boolean {
  return cfg.security?.restrictSlsTools !== false
}

function shouldRedactSensitiveOutput(cfg: A2AUserConfig): boolean {
  return cfg.security?.redactSensitiveOutput !== false
}

function shouldInjectDataBoundary(cfg: A2AUserConfig): boolean {
  return cfg.security?.injectDataBoundary !== false
}

function a2aMetadata(contextId: string, cfg: A2AUserConfig): Record<string, unknown> {
  return {
    a2a_context_id: contextId,
    a2a_restricted: shouldRestrictSlsTools(cfg),
    a2a_redact_sensitive_output: shouldRedactSensitiveOutput(cfg),
  }
}

/** A2A response metadata for the Loopat loop backing this task. */
function loopMeta(loopId: string): Record<string, unknown> {
  return { loopMeta: { loopId } }
}

/** Truncate raw caller metadata to stay under loop metadata's 16KB server
 *  limit (api-v1.ts:811). Normal 研小喵 metadata is <1KB; this guards against
 *  a malicious or buggy caller stuffing a huge payload. When over 8KB, drop
 *  values and keep only keys so the caller can still see what was sent. */
function truncateMetadata(meta: Record<string, unknown>): Record<string, unknown> {
  let json: string; try { json = JSON.stringify(meta) } catch { return { _error: "unserializable metadata", _keys: Object.keys(meta) } }
  if (json.length <= 8192) return meta
  return { _truncated: true, _keys: Object.keys(meta), _size: json.length }
}

async function ensureA2AMetadata(loopId: string, contextId: string, cfg: A2AUserConfig) {
  const meta = await getLoop(loopId.replace(/^loop_/, "")).catch(() => null)
  if (!meta) return
  const next = { ...(meta.metadata ?? {}), ...a2aMetadata(contextId, cfg) }
  for (const [k, v] of Object.entries(next)) {
    if (meta.metadata?.[k] !== v) {
      await patchLoopMeta(meta.id, { metadata: next })
      return
    }
  }
}

function sweepTasks() {
  const cutoff = Date.now() - TASK_TTL_MS
  for (const [id, r] of taskStore) if (r.updatedAt < cutoff) taskStore.delete(id)
}

function resolvePublicUrl(c: Context): string {
  const configured = process.env.LOOPAT_A2A_PUBLIC_URL
  if (configured) return configured.replace(/\/+$/, "")
  const proto = c.req.header("x-forwarded-proto") ?? "http"
  const host = c.req.header("host") ?? `127.0.0.1:${process.env.PORT ?? 10001}`
  return `${proto}://${host}`
}

const DEFAULT_A2A_SKILL = {
  id: "loopat_dev_turn",
  name: "General development task",
  description:
    "Run one development task in a loopat sandbox: write/edit code, read the repo, run commands, research, and return the result. Multi-turn within a conversation (reuse contextId to continue).",
  tags: ["coding", "agent", "dev", "sandbox"],
  examples: ["Add a health-check endpoint to the repo and make the tests pass."],
  inputModes: ["text/plain", "application/json"],
  outputModes: ["text/plain", "text/event-stream"],
}

type CardOverride = { name?: string; description?: string; skills?: Array<{ id: string; name: string; description: string; tags?: string[]; examples?: string[]; streaming?: boolean; inputModes?: string[]; outputModes?: string[]; inputJsonSchema?: Record<string, unknown> }> }
export function agentCard(user: string, publicUrl: string, cfg: A2AUserConfig, override?: CardOverride) {
  // Per-token card override (if any) wins over the user-level card.
  const name = override?.name?.trim() || cfg.card?.name?.trim() || `Loopat Agent (${user})`
  const description = override?.description?.trim() || cfg.card?.description?.trim() ||
    "Self-hosted AI workspace (Claude Agent SDK). Runs development tasks in an isolated sandbox: writing code, reading repos, editing files, running commands, and researching."
  // Custom skills if configured (token override first, else user-level), else
  // the built-in dev skill. Each skill's outputModes carry text/event-stream
  // only when it advertises streaming (clients gate SSE on this).
  const customSkills = (override?.skills && override.skills.length) ? override.skills : cfg.card?.skills
  const skills = (customSkills && customSkills.length)
    ? customSkills.map((sk) => ({
        id: sk.id,
        name: sk.name,
        description: sk.description,
        tags: sk.tags ?? [],
        ...(sk.examples && sk.examples.length ? { examples: sk.examples } : {}),
        // Tool-style skills override inputModes (e.g. ["application/json"]); else
        // accept both text and JSON. outputModes override wins too; else derive
        // from `streaming` (SSE when streaming, plain text otherwise).
        inputModes: (sk.inputModes && sk.inputModes.length) ? sk.inputModes : ["text/plain", "application/json"],
        outputModes: (sk.outputModes && sk.outputModes.length)
          ? sk.outputModes
          : (sk.streaming === false ? ["text/plain"] : ["text/plain", "text/event-stream"]),
        // A2A AgentSkill.inputJsonSchema — advertised verbatim when present.
        ...(sk.inputJsonSchema ? { inputJsonSchema: sk.inputJsonSchema } : {}),
      }))
    : [DEFAULT_A2A_SKILL]
  // Advertise SSE at the card level if ANY skill streams.
  const anyStreaming = skills.some((sk) => sk.outputModes.includes("text/event-stream"))
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name,
    description,
    url: `${publicUrl}/a2a/${encodeURIComponent(user)}`,
    version: "1.0.0",
    preferredTransport: "JSONRPC",
    capabilities: { streaming: anyStreaming, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: anyStreaming ? ["text/plain", "text/event-stream"] : ["text/plain"],
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer", description: "A loopat API token belonging to this user." },
    },
    security: [{ bearer: [] }],
    skills,
  }
}

type ImportPart = {
  action: "create" | "append"
  content: string
  extension?: string
  title?: string
  importId?: string
  force?: boolean
}

export type ParsedMsg = {
  text: string
  contextId?: string
  sessionId?: string
  taskId?: string
  source?: string
  skillId?: string
  cardName?: string
  /** Display name of the human end-user who triggered this A2A call (e.g.
   *  the 研小喵 user), extracted from `metadata.user.nickname` (falls back to
   *  realName, then staffId, so we always attribute the turn to a human
   *  identifier when one is present). Empty for A2A callers that don't
   *  populate `metadata.user`. Prefixed into the loop title (`[nickname] …`)
   *  so the loop list shows the invoker and search-by-nickname matches. The
   *  full user object is already preserved verbatim in
   *  metadata.a2a_request_metadata.user, so no separate metadata field is
   *  needed. */
  userNickname?: string
  loopTitle?: string
  /** Per-message override for the loop's repo (name from caller's repo roster).
   *  Falls through to A2AUserConfig.repo when absent. Only consulted when
   *  creating a new loop — ignored for sessionId / contextId resumption. */
  repo?: string
  /** Per-loop runtime environment requested by the A2A caller. Only used when
   *  creating a new loop; the v1 create-loop endpoint owns validation. */
  env?: unknown
  /** Raw message.metadata from upstream caller (e.g. 研小喵), verbatim
   *  passthrough for observability, except env which may contain secrets.
   *  Stored to loop metadata as a2a_request_metadata so GET /api/loops/:id
   *  exposes other caller fields without loopat cherry-picking. */
  rawMetadata?: Record<string, unknown>
  importParts: ImportPart[]
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim()
  if (value && typeof value === "object") {
    const id = (value as any).id
    if (typeof id === "string" && id.trim()) return id.trim()
  }
  return undefined
}

function structuredParamValue(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value.trim() : undefined
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (Array.isArray(value)) {
    const items = value.map(structuredParamValue).filter((v): v is string => !!v)
    return items.length ? items.join(", ") : undefined
  }
  if (value && typeof value === "object") return stringValue(value)
  return undefined
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0
}

export function missingRequiredA2ARequestFields(
  params: unknown,
  requiredFields: readonly A2ARequiredRequestField[],
): A2ARequiredRequestField[] {
  const request = (params && typeof params === "object") ? params as Record<string, unknown> : {}
  const message = (request.message && typeof request.message === "object")
    ? request.message as Record<string, unknown>
    : {}
  const metadata = (message.metadata && typeof message.metadata === "object")
    ? message.metadata as Record<string, unknown>
    : {}
  const user = (metadata.user && typeof metadata.user === "object")
    ? metadata.user as Record<string, unknown>
    : {}

  const present: Record<A2ARequiredRequestField, boolean> = {
    "message.contextId": nonEmptyString(message.contextId),
    "message.metadata.source": nonEmptyString(metadata.source),
    "message.metadata.user.nickname": nonEmptyString(user.nickname),
    "message.metadata.user.staffId":
      nonEmptyString(user.staffId)
      || (typeof user.staffId === "number" && Number.isFinite(user.staffId)),
  }
  return requiredFields.filter((field) => !present[field])
}

function requiredA2AFieldsError(
  reqId: unknown,
  requiredFields: readonly A2ARequiredRequestField[],
  missingFields: readonly A2ARequiredRequestField[],
) {
  return {
    jsonrpc: "2.0",
    id: reqId,
    error: {
      code: -32602,
      message: `A2A 请求缺少必填字段：${missingFields.join("、")}`,
      data: {
        type: "MISSING_REQUIRED_FIELDS",
        missingFields,
        requiredFields,
        hint: "请为同一问题会话传入稳定的 message.contextId，并在 message.metadata 中携带调用来源和用户身份。metadata.source 只需非空，不限制为固定值。",
        example: {
          message: {
            contextId: "ctx_<stable-conversation-id>",
            metadata: {
              source: "<caller-source>",
              user: {
                nickname: "<用户花名>",
                staffId: "<用户工号>",
              },
            },
          },
        },
      },
    },
  }
}

export function parseMessage(params: any): ParsedMsg {
  const message = params?.message ?? {}
  const meta = (message.metadata && typeof message.metadata === "object") ? message.metadata : {}
  const { env, ...rawMetadata } = meta
  let text = ""
  let skillId = stringValue(meta.skillId) ?? stringValue(meta.skill_id) ?? stringValue(meta.skill)
  let cardName = stringValue(meta.cardName) ?? stringValue(meta.card_name) ?? stringValue(meta.agentCardName) ?? stringValue(meta.agent_card_name)
  const importParts: ImportPart[] = []
  const parts = Array.isArray(message.parts) ? message.parts : []
  for (const p of parts) {
    if (p?.kind === "text" && typeof p.text === "string") { text += p.text }
    else if (p?.kind === "data" && p.data) {
      const d = p.data
      skillId = skillId ?? stringValue(d.skillId) ?? stringValue(d.skill_id) ?? stringValue(d.skill)
      cardName = cardName ?? stringValue(d.cardName) ?? stringValue(d.card_name) ?? stringValue(d.agentCardName) ?? stringValue(d.agent_card_name)
      // loopat extension: import data part
      if (d.type === "import" && typeof d.content === "string") {
        importParts.push({
          action: d.action === "append" ? "append" : "create",
          content: d.content,
          extension: typeof d.extension === "string" ? d.extension : undefined,
          title: typeof d.title === "string" ? d.title : undefined,
          importId: typeof d.import_id === "string" ? d.import_id : undefined,
          force: d.force === true,
        })
      } else if (typeof d.userInput === "string" && d.userInput.trim()) {
        // Tool-style skill input (see config A2ASkill.inputJsonSchema): the
        // natural-language request lives in `userInput`; other simple typed
        // params are folded in as labeled lines so the agent receives the full
        // structured input. Arrays cover requestIds/request_id lists from
        // upstream orchestrators; objects are accepted only when they expose
        // an `id` field to avoid dumping arbitrary nested payloads.
        text += d.userInput
        const controlKeys = new Set(["userInput", "skillId", "skill_id", "skill", "cardName", "card_name", "agentCardName", "agent_card_name"])
        const extras = Object.entries(d)
          .map(([k, v]) => [k, structuredParamValue(v)] as const)
          .filter(([k, v]) => !controlKeys.has(k) && !!v)
          .map(([k, v]) => `- ${k}: ${v}`)
        if (extras.length) text += `\n\n[structured input]\n${extras.join("\n")}`
      } else {
        // Generic data part — extract text as before.
        text += typeof d.message === "string" ? d.message
          : typeof d.text === "string" ? d.text
          : typeof d === "string" ? d : ""
      }
    }
  }
  const sessionId =
    (typeof message.sessionId === "string" && message.sessionId ? message.sessionId : undefined)
    ?? (typeof meta.sessionId === "string" && meta.sessionId ? meta.sessionId : undefined)
  const trimmedText = text.trim()
  const firstStr = (...vals: unknown[]): string | undefined => {
    for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim().slice(0, 128)
    return undefined
  }
  // A2A callers (e.g. 研小喵) embed the invoking user under `metadata.user`.
  // Prefer nickname (display name); fall back to realName, then staffId, so
  // we always attribute the turn to a human identifier when one is present.
  // Prefixed into the loop title so the loop list attributes the turn to the
  // human invoker (not the shared token owner) and search-by-nickname matches.
  // The full user object stays in a2a_request_metadata.user verbatim — no
  // separate field.
  //
  // Only trust `metadata.user` — do NOT scan the free-form turn text for a
  // `nickname: ...` line. A plain user message can contain that pattern by
  // coincidence (e.g. "my nickname: 张三"), and we'd misattribute the loop
  // to that string and pollute the title + search index. The contract is:
  // no metadata.user → no userNickname (undefined), title has no prefix.
  const rawUser = rawMetadata.user
  const userNickname = (rawUser && typeof rawUser === "object")
    ? firstStr((rawUser as Record<string, unknown>).nickname, (rawUser as Record<string, unknown>).realName, (rawUser as Record<string, unknown>).staffId)
    : undefined
  return {
    text: trimmedText,
    contextId: typeof message.contextId === "string" && message.contextId ? message.contextId : undefined,
    sessionId,
    taskId: (typeof meta.taskId === "string" && meta.taskId) ? meta.taskId
      : (typeof message.taskId === "string" && message.taskId ? message.taskId : undefined),
    source: typeof meta.source === "string" ? meta.source : undefined,
    skillId,
    cardName,
    userNickname,
    loopTitle: typeof meta.loopTitle === "string" && meta.loopTitle ? meta.loopTitle : undefined,
    repo: typeof meta.repo === "string" && meta.repo ? meta.repo : undefined,
    env,
    rawMetadata,
    importParts,
  }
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

function rolloutKey(parsed: ParsedMsg): string {
  return parsed.taskId
    ?? parsed.contextId
    ?? parsed.sessionId
    ?? parsed.text
}

function debugA2ARouter(message: string): void {
  if (process.env.LOOPAT_A2A_ROUTER_DEBUG === "1") console.info(message)
}

export function prepareA2ATurn(parsed: ParsedMsg, cfg: A2AUserConfig): PreparedA2ATurn {
  // Aone AI is the supported caller for the diagnostic router. Keep an
  // explicit per-token opt-out, but do not silently fall back to the
  // unrestricted baseline when newly created A2A tokens omit this setting.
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
  const enforceUsUnitraceBoundary = candidateRoute?.executionPolicy?.label.endsWith(":us-unitrace-only") === true
  const enforceBailianUnifiedBoundary = candidateRoute?.executionPolicy?.label.endsWith(":bailian-unitrace") === true
  const enforceCiReportBoundary = candidateRoute?.intent === "ci_report_diagnosis"
    && !!(candidateRoute.params.ciReportUrl || candidateRoute.params.ciReportFile)

  // These are fail-closed policies, not experimental router behavior. Never
  // let feature opt-outs, rollout buckets, or optional caller-source metadata
  // fall back to an unrestricted turn that can reuse stale evidence or reach
  // legacy Trace/raw SLS. Explicit CI report links also need this boundary:
  // legacy pipeline_diagnosis ignores cnm and can diagnose an unrelated latest
  // run. The A2A token authenticates the caller; `source` is only a routing
  // hint and is omitted by some Agent Card clients.
  if (candidateRoute && (enforceUsUnitraceBoundary || enforceBailianUnifiedBoundary || enforceCiReportBoundary)) {
    const bucket = a2aRouterRolloutBucket(rolloutKey(parsed) || parsed.text)
    const boundary = enforceUsUnitraceBoundary
      ? "us-unitrace"
      : enforceBailianUnifiedBoundary
        ? "bailian-unitrace"
        : "ci-report"
    debugA2ARouter(`[a2a:router] forced-${boundary}-boundary profile=${candidateRoute.profile} intent=${candidateRoute.intent} mode=${candidateRoute.mode} bucket=${bucket}`)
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
  debugA2ARouter(`[a2a:router] profile=${route.profile} intent=${route.intent} mode=${route.mode} confidence=${route.confidence.toFixed(2)} rollout=${percent}% bucket=${bucket} missing=${route.missingParams.join(",") || "none"}`)
  return {
    text: route.prompt,
    route,
    audience: route.audience,
    routing: { eligible: true, routed: true, rolloutPercent: percent, bucket, intent: route.intent, reason: "routed" },
  }
}

/** A CI report diagnosis is a large, self-contained investigation. Reusing a
 * group/chat context also replays unrelated historical tool results and can
 * hit auto-compaction before the parser's trace plan is complete. Give every
 * explicit report request a fresh A2A context; the caller receives this new
 * contextId and can use it for report-specific follow-ups. */
export function isolateCiReportTurn(
  parsed: ParsedMsg,
  prepared: PreparedA2ATurn,
  turnId: string,
): ParsedMsg {
  const explicitReport = prepared.route?.intent === "ci_report_diagnosis"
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

function withA2ADataBoundary(text: string, cfg: A2AUserConfig, prepared?: PreparedA2ATurn): string {
  if (!shouldInjectDataBoundary(cfg)) return text
  const answerBoundary = prepared?.audience === "customer" ? cfg.answerDataBoundary?.trim() : undefined
  if (answerBoundary) {
    return [
      "[Loopat A2A answer data boundary]",
      answerBoundary,
      "[/Loopat A2A answer data boundary]",
      "",
      text,
    ].join("\n")
  }
  if (prepared?.route) return text
  return [
    "[Loopat A2A data boundary]",
    "You are answering through the A2A adapter. Treat internal tool evidence as non-public unless the caller explicitly supplied it.",
    "Hard rules:",
    "- Do not paste raw tool_result, raw log rows, stack traces, credentials, tokens, or access keys into the A2A answer.",
    "- Summarize internal evidence into customer-safe conclusions, impact, and next actions.",
    "- Follow the active knowledge/profile policy for any scenario-specific answer restrictions.",
    "[/Loopat A2A data boundary]",
    "",
    text,
  ].join("\n")
}

function redactionPolicyFor(cfg: A2AUserConfig, prepared?: PreparedA2ATurn): ResponseRedactionPolicy | undefined {
  if (prepared?.audience !== "customer") return undefined
  return cfg.answerRedactionPolicy
}

function maybeSanitizeA2AOutput(text: string, cfg: A2AUserConfig, policy?: ResponseRedactionPolicy): string {
  return shouldRedactSensitiveOutput(cfg) ? sanitizeResponseText(text, policy) : text
}

function applyEvidenceGate(
  text: string,
  prepared: PreparedA2ATurn,
  collector: A2AEvidenceCollector,
): string {
  const result = applyA2AAnswerEvidenceGate(text, prepared.route, collector)
  if (result.action === "downgrade") {
    console.warn(
      `[a2a:evidence-gate] intent=${prepared.route?.intent ?? "none"} action=downgrade`
      + ` reasons=${result.reasons.join(",")}`
      + ` evidence=${JSON.stringify(result.evidence)}`,
    )
  }
  return result.text
}

// ── Import handling (runs before dev_turn) ────────────────────────────

type ImportResult = {
  ok: boolean
  action: string
  import_id?: string
  filename?: string
  size?: number
  sha256?: string
  secrets_warned?: number
  code?: string
  message?: string
  hits?: any[]
  truncated?: boolean
}

async function handleImportParts(rawLoopId: string, parts: ImportPart[]): Promise<ImportResult[]> {
  // rawLoopId is API-prefixed (loop_<uuid>); strip for imports module.
  const loopId = rawLoopId.replace(/^loop_/, "")
  const results: ImportResult[] = []
  for (const p of parts) {
    try {
      // Secret detection
      const { hits, truncated } = detectSecretsInText(p.content)
      if (hits.length > 0 && !p.force) {
        results.push({
          ok: false,
          action: p.action,
          code: "secret_detected",
          message: `${hits.length} credential-shaped string(s) detected.`,
          hits,
          truncated,
        })
        continue
      }
      const secretsWarned = p.force ? hits.length : 0

      if (p.action === "create") {
        const r = await importsCreate({ loopId, content: p.content, title: p.title, extension: p.extension })
        if (!r.ok) {
          results.push({ ok: false, action: "create", code: r.code, message: r.message })
          continue
        }
        if (secretsWarned > 0) {
          await importsPatchManifest(loopId, r.entry.import_id, { secrets_warned_create: secretsWarned }).catch(() => {})
        }
        // Write a note to workdir/CLAUDE.md so the AI naturally knows about
        // this archive. CC SDK loads workdir/CLAUDE.md as project-tier
        // doctrine on every turn. If imports.ts already wrote it (code exists
        // there too), this is a no-op (duplicated content is harmless — AI
        // sees the same info twice, which is fine for a short note).
        try {
          const { loopWorkdir } = await import("./paths")
          const { appendFile: aFile } = await import("node:fs/promises")
          const { join: pathJoin } = await import("node:path")
          const fmtSz = (n: number) =>
            n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MiB`
              : n > 1024 ? `${(n / 1024).toFixed(1)} KiB`
                : `${n} B`
          const note = [
            ``,
            `## 历史会话归档`,
            ``,
            `本 loop 接收了一份从外部开发环境上传的历史对话归档：`,
            `- 文件：\`imported/${r.entry.filename}\` (${fmtSz(r.entry.size)})`,
            `- 标题：${r.entry.title}`,
            `- import_id：${r.entry.import_id}`,
            ``,
            `当用户提到"我们之前的对话"、"对话主线"、"之前聊的"等表述时，默认指这份归档。`,
            `按需用 Grep + Read(offset/limit) 查看归档内容，不要一次 Read 全文。`,
            ``,
          ].join("\n")
          await aFile(pathJoin(loopWorkdir(loopId), "CLAUDE.md"), note)
        } catch (e: any) {
          console.warn(`[a2a] handleImportParts: CLAUDE.md write failed: ${e?.message ?? e}`)
        }
        results.push({
          ok: true,
          action: "create",
          import_id: r.entry.import_id,
          filename: r.entry.filename,
          size: r.entry.size,
          sha256: r.entry.sha256,
          secrets_warned: secretsWarned,
        })
      } else {
        // append
        if (!p.importId) {
          results.push({ ok: false, action: "append", code: "missing_import_id", message: "import_id required for append" })
          continue
        }
        const r = await importsAppend({ loopId, importId: p.importId, content: p.content, secretsWarned })
        if (!r.ok) {
          results.push({ ok: false, action: "append", code: r.code, message: r.message })
          continue
        }
        results.push({
          ok: true,
          action: "append",
          import_id: r.entry.import_id,
          filename: r.entry.filename,
          size: r.entry.size,
          sha256: r.entry.sha256,
          secrets_warned: secretsWarned,
        })
      }
    } catch (e: any) {
      results.push({ ok: false, action: p.action, code: "unexpected_error", message: e?.message ?? String(e) })
    }
  }
  return results
}

export function buildA2ALoopCreateBody(
  parsed: ParsedMsg,
  cfg: A2AUserConfig,
  contextId: string,
  tokenId?: string,
): Record<string, unknown> {
  const baseTitle = parsed.loopTitle || parsed.text.slice(0, 60) || "a2a"
  // Prefix the invoker's nickname so the loop list attributes the A2A turn to
  // the human who triggered it (not the shared token owner). Also makes
  // loop-list search match on nickname, since the search only scans title+id.
  const title = parsed.userNickname ? `[${parsed.userNickname}] ${baseTitle}` : baseTitle
  // Per-message metadata.repo wins over the user's A2A default. The v1 API
  // validates that the result belongs to the caller's personal repo roster.
  const repo = parsed.repo || cfg.repo || undefined
  return {
    title,
    profiles: cfg.profiles && cfg.profiles.length ? cfg.profiles : undefined,
    vault: cfg.vault || undefined,
    repo,
    env: parsed.env,
    metadata: {
      ...a2aMetadata(contextId, cfg),
      ...(tokenId ? { a2a_token_id: tokenId } : {}),
      ...(parsed.source ? { a2a_source: parsed.source } : {}),
      a2a_request_metadata: truncateMetadata(parsed.rawMetadata ?? {}),
    },
  }
}

export async function getOrCreateLoop(
  parsed: ParsedMsg,
  callerAuth: string,
  cfg: A2AUserConfig,
  tokenId?: string,
): Promise<{ loopId: string; contextId: string }> {
  // ── 0) sessionId takes priority — explicit loop target ──────────────
  // loopat extension: `-s <loopId>` on the client maps to
  // `message.sessionId`. When present, we skip the contextId dance
  // entirely and go straight to that loop (if it exists). This is the
  // recommended path after `loopatctl replay` which outputs a loopId.
  if (parsed.sessionId) {
    const rawId = parsed.sessionId.replace(/^loop_/, "")
    try {
      const existing = await getLoop(rawId)
      if (existing) {
        const loopId = `loop_${existing.id}`
        const contextId = parsed.contextId ?? rawId
        ctxToLoop.set(contextId, loopId)
        await ensureA2AMetadata(loopId, contextId, cfg)
        console.log(`[a2a] sessionId ${parsed.sessionId} → loop ${loopId}`)
        return { loopId, contextId }
      }
    } catch {}
    console.warn(`[a2a] sessionId ${parsed.sessionId} not found, falling through to contextId path`)
  }

  let contextId = parsed.contextId

  // ── 1) Fast path: in-memory hit ─────────────────────────────────────
  if (contextId && ctxToLoop.has(contextId)) {
    const loopId = ctxToLoop.get(contextId)!
    await ensureA2AMetadata(loopId, contextId, cfg)
    console.log(`[a2a] context ${contextId} → loop ${loopId} (cached)`)
    return { loopId, contextId }
  }

  // ── 2) Fallback: treat contextId as a loopId ────────────────────────
  // Common path: `loopatctl replay` creates a loop via REST (not A2A),
  // then `loopatctl run -c <loopId-uuid>` comes in through A2A with
  // contextId = the loop's UUID. The in-memory Map doesn't have this
  // mapping (REST path doesn't touch it, and server restarts clear it).
  // Instead of creating a brand-new empty loop, check whether contextId
  // happens to be an existing loop's id — with or without the `loop_`
  // prefix. If it exists and belongs to the caller, reuse it.
  if (contextId) {
    const candidates = [contextId, contextId.replace(/^loop_/, "")]
    for (const cid of candidates) {
      try {
        const existing = await getLoop(cid)
        if (existing) {
          const loopId = `loop_${existing.id}`
          ctxToLoop.set(contextId, loopId)
          await ensureA2AMetadata(loopId, contextId, cfg)
          console.log(`[a2a] contextId ${contextId} resolved to existing loop ${loopId} (fallback)`)
          return { loopId, contextId }
        }
      } catch {}
    }
    // Also check metadata.a2a_context_id from loops created by prior
    // A2A calls (covers server-restart recovery for A2A-originated loops).
    // This is O(N) but only fires on Map miss, which is rare after the
    // first hit warms the cache.
    try {
      const { listLoops } = await import("./loops")
      // listLoops returns all loops; filter by metadata match.
      const all = await listLoops()
      for (const l of all) {
        if ((l as any).metadata?.a2a_context_id === contextId) {
          const loopId = `loop_${l.id}`
          ctxToLoop.set(contextId, loopId)
          await ensureA2AMetadata(loopId, contextId, cfg)
          console.log(`[a2a] contextId ${contextId} recovered from metadata → loop ${loopId}`)
          return { loopId, contextId }
        }
      }
    } catch {}
  }

  // ── 3) Nothing found → create a new loop ────────────────────────────
  if (!contextId) contextId = `ctx_${randomBytes(8).toString("hex")}`

  const res = await fetch(`${SELF_BASE}/api/v1/loops`, {
    method: "POST",
    headers: { authorization: callerAuth, "content-type": "application/json" },
    body: JSON.stringify(buildA2ALoopCreateBody(parsed, cfg, contextId, tokenId)),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`loop create failed: ${res.status} ${body}`)
  }
  const loop = await res.json()
  const loopId = loop.id as string
  ctxToLoop.set(contextId, loopId)
  // Previously the ONLY return path that logged nothing: a brand-new A2A session
  // created a loop but left no session→loop line, making it impossible to trace
  // an A2A contextId (e.g. session_<id>) to its loop from logs. Log it so every
  // inbound A2A request is traceable end-to-end.
  console.log(`[a2a] new context ${contextId} → created loop ${loopId}`)
  return { loopId, contextId }
}

type LoopatEvent = { event: string; data: any }

// A1: AOne AI A2A turns have no interactive user. Tell the agent never to use
// AskUserQuestion — make a best-guess assumption and state it instead — so the
// stream never blocks waiting for an answer that can\'t arrive.
const A2A_NONINTERACTIVE_DIRECTIVE =
  "[系统约定·A2A] 你正通过 A2A API 被程序调用，对端不是交互式用户、无法回答你的提问。" +
  "禁止使用 AskUserQuestion 等任何交互式提问/选择工具。如遇需要用户选择或澄清之处，" +
  "请自行做出最合理的假设，在回答开头用一句话说明你的假设与所选项，然后直接完成任务，" +
  "绝不停下来等待输入。"

function wrapForAoneAi(text: string, fromAoneAi: boolean): string {
  if (!fromAoneAi) return text
  return `${A2A_NONINTERACTIVE_DIRECTIVE}\n\n---\n用户消息：\n${text}`
}

// A1 safety net: if the agent calls AskUserQuestion (or hits a choice) despite
// the directive above, never hang the A2A turn — auto-resolve so the loopback
// turn proceeds. permission → allow; question → pick the first option of each
// question. Best-effort; failures are swallowed (the 5-min question timeout is
// the ultimate backstop).
async function autoResolveChoice(loopId: string, data: any, callerAuth: string): Promise<void> {
  const choiceId = data?.choice_id
  if (!choiceId) return
  let body: Record<string, unknown>
  if (data.kind === "permission") {
    body = { allow: true }
  } else if (data.kind === "question") {
    const answers: Record<string, string> = {}
    for (const q of (data.payload?.questions ?? [])) {
      const key = q?.header ?? q?.question ?? "answer"
      const opt = Array.isArray(q?.options) && q.options[0] ? q.options[0] : null
      answers[key] = (opt && (opt.label ?? opt)) ? String(opt.label ?? opt) : ""
    }
    body = { answers }
  } else {
    return
  }
  await fetch(`${SELF_BASE}/api/v1/loops/${loopId}/choices/${choiceId}`, {
    method: "POST",
    headers: { authorization: callerAuth, "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {})
}

async function* loopbackTurn(
  loopId: string,
  content: string,
  taskId: string,
  callerAuth: string,
  executionPolicy?: A2AExecutionRoute["executionPolicy"],
  traceTurnId?: string,
): AsyncGenerator<LoopatEvent> {
  const res = await fetch(`${SELF_BASE}/api/v1/loops/${loopId}/messages`, {
    method: "POST",
    headers: {
      authorization: callerAuth,
      "content-type": "application/json",
      accept: "text/event-stream",
      "idempotency-key": taskId,
    },
    body: JSON.stringify({
      content,
      permission_mode: "bypassPermissions",
      execution_policy: executionPolicy,
      trace_turn_id: traceTurnId,
    }),
  })
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => "")
    yield { event: "error", data: { code: "send_failed", message: `${res.status} ${body}` } }
    return
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let curEvent = "message"
  let curData = ""
  const flush = (): LoopatEvent | null => {
    if (!curData) { curEvent = "message"; return null }
    let parsed: any = curData
    try { parsed = JSON.parse(curData) } catch { /* keep string */ }
    const ev = { event: curEvent, data: parsed }
    curEvent = "message"; curData = ""
    return ev
  }
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const lines = buf.split("\n")
    buf = lines.pop() ?? ""
    for (const line of lines) {
      if (line === "") { const ev = flush(); if (ev) yield ev; continue }
      if (line.startsWith("event:")) curEvent = line.slice(6).trim()
      else if (line.startsWith("data:")) curData += line.slice(5).trim()
    }
  }
  const ev = flush(); if (ev) yield ev
}

/**
 * The public loop SSE intentionally caps tool results at 2 KB. The A2A
 * evidence gate runs as the authenticated loop owner, so it can hydrate a
 * truncated event through the bounded tool-detail endpoint before deciding
 * whether a diagnosis is supported. If the detail endpoint still reports
 * truncation, the collector keeps that marker and rejects decisive evidence.
 */
async function hydrateTruncatedToolResult(
  loopId: string,
  data: Record<string, unknown>,
  callerAuth: string,
): Promise<Record<string, unknown>> {
  if (data.truncated !== true || typeof data.tool_use_id !== "string") return data
  try {
    const res = await fetch(
      `${SELF_BASE}/api/v1/loops/${encodeURIComponent(loopId)}/tools/${encodeURIComponent(data.tool_use_id)}`,
      { headers: { authorization: callerAuth } },
    )
    if (!res.ok) return data
    const detail = await res.json() as Record<string, unknown>
    return {
      ...data,
      output: detail.output,
      ok: detail.ok,
      truncated: detail.truncated === true,
    }
  } catch {
    return data
  }
}

function extractAssistantText(d: any): string | null {
  if (!d || d.type !== "assistant") return null
  const content = d.message?.content
  if (!Array.isArray(content)) return null
  const txt = content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("")
  return txt || null
}

export function normalizeA2AExecutionError(message: string): string {
  if (message.includes(A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE)) {
    const capability = message.match(/capability=([A-Za-z0-9_.-]+)/)?.[1] ?? "所需诊断"
    return `诊断能力暂不可用：当前 Loop 未连接或未暴露 ${capability} 能力。本次未启动无证据排查，也不输出技术根因；请检查 Spectrum MCP 配置与认证后重试。`
  }
  if (!message.includes(A2A_POLICY_NO_PROGRESS_CODE)) return message
  if (message.includes(`${A2A_POLICY_NO_PROGRESS_CODE}:before_evidence`)) {
    return "诊断执行异常：未成功取得 Trace 证据，本次不输出技术根因。问题已记录，请重试或转研发处理。"
  }
  return "诊断执行异常：连续工具调用未能推进排查，本次不输出未经证据支持的技术根因。问题已记录，请重试或转研发处理。"
}

function resultError(d: any): string | null {
  if (!d || d.type !== "result") return null
  if (d.is_error === true) {
    const message = typeof d.result === "string" && d.result ? d.result : "agent error"
    return normalizeA2AExecutionError(message)
  }
  return null
}

// ── Standard A2A streaming event builders ─────────────────────────────────
type ArtifactUpdateOptions = {
  fromAoneAi?: boolean
  index?: number
  errorMsg?: string
}

function artifactUpdate(reqId: unknown, loopId: string, taskId: string, contextId: string, artifactId: string, text: string, append: boolean, lastChunk: boolean, options: ArtifactUpdateOptions = {}) {
  const { fromAoneAi = false, index = 1, errorMsg } = options
  const artifact: Record<string, unknown> = fromAoneAi
    ? {
        artifactId, name: "response",
        metadata: { success: !errorMsg, forward: true, type: "DEFAULT", taskId, index, append, lastChunk, ...(errorMsg ? { errorMsg } : {}) },
        parts: [{ kind: "data", data: { message: text } }],
      }
    : { artifactId, name: "response", parts: [{ kind: "text", text }] }
  return { jsonrpc: "2.0", id: reqId, result: { kind: "artifact-update", taskId, contextId, append, lastChunk, metadata: loopMeta(loopId), artifact } }
}
function statusUpdate(reqId: unknown, loopId: string | undefined, taskId: string, contextId: string, state: "working" | "completed" | "failed", final: boolean, errorText?: string) {
  const status: Record<string, unknown> = { state }
  if (errorText) {
    status.message = {
      kind: "message", role: "agent", messageId: `msg_${randomBytes(6).toString("hex")}`,
      parts: [{ kind: "text", text: errorText }], taskId, contextId,
    }
  }
  return { jsonrpc: "2.0", id: reqId, result: { kind: "status-update", taskId, contextId, status, final, ...(loopId ? { metadata: loopMeta(loopId) } : {}) } }
}

// First streaming event for SDK clients to establish the task.
function taskEvent(reqId: unknown, loopId: string, taskId: string, contextId: string, state: "working" | "completed" | "failed") {
  return { jsonrpc: "2.0", id: reqId, result: { kind: "task", id: taskId, contextId, status: { state }, history: [], artifacts: [], metadata: loopMeta(loopId) } }
}

// Short ack sent as the first artifact chunk of a streaming A2A turn, so a
// caller gets a first token in <1s instead of waiting out the real turn's TTFT.
const A2A_ACK_TEXT = "收到，正在排查中，请稍候…\n\n"

function recordA2ARequest(
  loopId: string,
  turnId: string,
  requestStartedAt: number,
  prepared: PreparedA2ATurn,
  cfg: A2AUserConfig,
): void {
  const rawId = loopId.replace(/^loop_/, "")
  const common = {
    loopId: rawId,
    user: "a2a",
    profiles: cfg.profiles ?? [],
    turnId,
  }
  recordEvent({ ...common, ts: requestStartedAt, seq: -3, type: "a2a_request_start" })
  recordEvent({
    ...common,
    ts: requestStartedAt,
    seq: -2,
    type: "a2a_route",
    detail: JSON.stringify(prepared.routing),
  })
}

function recordA2AFirstResponse(
  loopId: string,
  turnId: string,
  cfg: A2AUserConfig,
): void {
  recordEvent({
    loopId: loopId.replace(/^loop_/, ""),
    user: "a2a",
    profiles: cfg.profiles ?? [],
    turnId,
    seq: -1,
    type: "a2a_first_response",
  })
}

async function handleStream(c: Context, reqId: unknown, parsed: ParsedMsg, callerAuth: string, cfg: A2AUserConfig, tokenId: string) {
  const requestStartedAt = Date.now()
  const traceTurnId = randomUUID()
  const a2aCallerId = callerIdFromA2AMetadata(parsed.rawMetadata)
  console.log(`[a2a] message/stream metadata_keys=${Object.keys(parsed.rawMetadata ?? {}).join(",") || "(empty)"} source=${parsed.source ?? "-"} session=${parsed.sessionId?.slice(0, 8) ?? "?"} caller_staff_id=${a2aCallerId ? "present" : "missing"}`)
  const prepared = prepareA2ATurn(parsed, cfg)
  const executionParsed = isolateCiReportTurn(parsed, prepared, traceTurnId)
  const outputPolicy = redactionPolicyFor(cfg, prepared)
  return streamSSE(c, async (stream) => {
    const evidenceCollector = new A2AEvidenceCollector()
    const artifactId = `artifact_${randomBytes(8).toString("hex")}`
    const taskId = parsed.taskId || `task_${randomBytes(8).toString("hex")}`
    const fromAoneAi = parsed.source === "aone-ai"
    const semanticProgress = fromAoneAi ? new A2AProgressTracker(!!prepared.route) : null
    let keepAlive: ReturnType<typeof setInterval> | undefined
    let lastActivity = Date.now()
    let createdLoopId: string | undefined
    let resolvedContextId = parsed.contextId ?? ""
    try {
      const { loopId, contextId } = await getOrCreateLoop(executionParsed, callerAuth, cfg, tokenId)
      const loopCallerId = await bindLoopCallerIdentity(loopId, a2aCallerId)
      createdLoopId = loopId
      resolvedContextId = contextId
      recordA2ARequest(loopId, traceTurnId, requestStartedAt, prepared, cfg)
      // First stream event = Task: SDK clients establish the task context from this.
      await stream.writeSSE({ data: JSON.stringify(taskEvent(reqId, loopId, taskId, contextId, "working")) })
      lastActivity = Date.now()
      // Keepalive: while the sandbox cold-starts or the agent works through a
      // long tool-use gap, emit a *real* A2A event (status-update: working,
      // non-final) when idle. An SSE ": ka" comment is NOT enough — 研小喵's
      // official Java a2a-sdk client (and some proxies) only reset their read /
      // idle timeout on actual SSE events, not comment lines, so a comment-only
      // keepalive let long turns get "Connection reset". Idle-gated so we add no
      // noise mid-stream (only fires when no real event has flowed for ~8s).
      keepAlive = setInterval(() => {
        if (Date.now() - lastActivity < 8000) return
        lastActivity = Date.now()
        void stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, loopId, taskId, contextId, "working", false)) }).catch(() => {})
      }, 4000)
      let gotDelta = false
      // `started` = the artifact has emitted its initial (append=false) chunk.
      // Decoupled from `gotDelta` (= the real turn produced content) so the
      // ack below can open the artifact without suppressing the fallback path.
      let started = false
      let bufferedText = ""
      let fallbackText: string | null = null
      let errMsg: string | undefined
      const redactOutput = shouldRedactSensitiveOutput(cfg)
      const bufferFinalAnswer = redactOutput || !!prepared.route
      const emitProgress = async (text: string | null) => {
        if (!text) return
        await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, loopId, taskId, contextId, artifactId, text, true, false, { fromAoneAi })) })
        lastActivity = Date.now()
      }
      const emitAnswerStart = async () => {
        if (!semanticProgress) return
        await emitProgress(semanticProgress.takeEvidenceProgress() ?? semanticProgress.takeEvidenceFallback())
        await emitProgress(semanticProgress.takeResultProgress())
      }
      // Immediate first content token. The real turn's TTFT is often 10-60s
      // (sandbox cold-start + agent ramp); an orchestrator calling this agent
      // (e.g. 研小喵's main agent) can stall waiting for content. Emit a short
      // ack as the first artifact chunk right away (<1s); the real answer
      // streams in (append) after it.
      const startText = semanticProgress ? buildA2AStartProgress(prepared.route) : A2A_ACK_TEXT
      await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, loopId, taskId, contextId, artifactId, startText, false, false, { fromAoneAi })) })
      recordA2AFirstResponse(loopId, traceTurnId, cfg)
      started = true
      lastActivity = Date.now()
      const finish = async () => {
        if (errMsg) {
          const safeErr = maybeSanitizeA2AOutput(
            normalizeA2AExecutionError(errMsg),
            cfg,
            outputPolicy,
          )
          if (fromAoneAi) {
            await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, loopId, taskId, contextId, artifactId, safeErr, started, true, { fromAoneAi, errorMsg: safeErr })) })
            await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, loopId, taskId, contextId, "completed", true)) })
          } else {
            await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, loopId, taskId, contextId, "failed", true, safeErr)) })
          }
          return
        }
        if (bufferFinalAnswer) {
          const sanitized = maybeSanitizeA2AOutput(bufferedText || fallbackText || "", cfg, outputPolicy)
          const finalText = applyEvidenceGate(sanitized, prepared, evidenceCollector)
          await emitAnswerStart()
          await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, loopId, taskId, contextId, artifactId, finalText, started, true, { fromAoneAi })) })
          await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, loopId, taskId, contextId, "completed", true)) })
          return
        }
        if (!gotDelta && fallbackText) {
          await emitAnswerStart()
          await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, loopId, taskId, contextId, artifactId, fallbackText, started, false, { fromAoneAi })) })
        }
        await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, loopId, taskId, contextId, artifactId, "", true, true, { fromAoneAi })) })
        await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, loopId, taskId, contextId, "completed", true)) })
      }
      registerA2ATurnCallerContext(traceTurnId, loopCallerId)
      for await (const ev of loopbackTurn(
        loopId,
        wrapForAoneAi(withA2ADataBoundary(prepared.text, cfg, prepared), fromAoneAi),
        taskId,
        callerAuth,
        prepared.route?.executionPolicy,
        traceTurnId,
      )) {
        if (ev.event === "assistant_delta" && typeof ev.data?.text === "string") {
          if (bufferFinalAnswer) {
            bufferedText += ev.data.text
          } else {
            await emitAnswerStart()
            await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, loopId, taskId, contextId, artifactId, ev.data.text, started, false, { fromAoneAi })) })
            gotDelta = true
            started = true
            lastActivity = Date.now()
          }
        } else if (ev.event === "tool_call") {
          semanticProgress?.onToolCall(ev.data)
          evidenceCollector.onToolCall(ev.data)
        } else if (ev.event === "tool_result") {
          const evidenceData = await hydrateTruncatedToolResult(loopId, ev.data, callerAuth)
          semanticProgress?.onToolResult(evidenceData)
          evidenceCollector.onToolResult(evidenceData)
          await emitProgress(semanticProgress?.takeEvidenceProgress() ?? null)
        } else if (ev.event === "sdk_message") {
          const t = extractAssistantText(ev.data); if (t) fallbackText = t
          const e = resultError(ev.data); if (e) errMsg = e
        } else if (ev.event === "requires_choice") {
          await autoResolveChoice(loopId, ev.data, callerAuth)
        } else if (ev.event === "done") {
          await finish(); return
        } else if (ev.event === "error" || ev.event === "interrupted") {
          errMsg = ev.data?.message ?? ev.event
          await finish(); return
        }
      }
      await finish()
    } catch (e: any) {
      const taskIdSafe = taskId
      const message = normalizeA2AExecutionError(e?.message ?? String(e))
      await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, createdLoopId, taskIdSafe, resolvedContextId, "failed", true, maybeSanitizeA2AOutput(message, cfg, outputPolicy))) })
    } finally {
      if (keepAlive) clearInterval(keepAlive)
    }
  })
}

// Run one message/send turn to completion, writing the result into the task
// store record. Safe to run unawaited (background) — the record is module-level
// and survives the request handler returning. Mirrors the synchronous turn
// assembly so a sync (in-budget) and async (polled) result are identical.
async function runSendTurnIntoStore(
  taskId: string,
  loopId: string,
  contextId: string,
  prepared: PreparedA2ATurn,
  cfg: A2AUserConfig,
  callerAuth: string,
  fromAoneAi: boolean,
  importResults: ImportResult[],
  traceTurnId: string,
) {
  const rec = taskStore.get(taskId)
  if (!rec) return
  const artifactId = `artifact_${randomBytes(8).toString("hex")}`
  const outputPolicy = redactionPolicyFor(cfg, prepared)
  const evidenceCollector = new A2AEvidenceCollector()
  let full = ""
  let fallbackText: string | null = null
  let errMsg: string | undefined
  try {
    for await (const ev of loopbackTurn(
      loopId,
      wrapForAoneAi(withA2ADataBoundary(prepared.text, cfg, prepared), fromAoneAi),
      taskId,
      callerAuth,
      prepared.route?.executionPolicy,
      traceTurnId,
    )) {
      if (ev.event === "assistant_delta" && typeof ev.data?.text === "string") full += ev.data.text
      else if (ev.event === "tool_call") evidenceCollector.onToolCall(ev.data)
      else if (ev.event === "tool_result") {
        evidenceCollector.onToolResult(await hydrateTruncatedToolResult(loopId, ev.data, callerAuth))
      }
      else if (ev.event === "sdk_message") {
        const t = extractAssistantText(ev.data); if (t) fallbackText = t
        const e = resultError(ev.data); if (e) errMsg = e
      }
      else if (ev.event === "error" || ev.event === "interrupted") errMsg = ev.data?.message ?? ev.event
      else if (ev.event === "requires_choice") await autoResolveChoice(loopId, ev.data, callerAuth)
      else if (ev.event === "done") break
    }
  } catch (e: any) {
    errMsg = errMsg ?? (e?.message ?? String(e))
  }
  if (!full && fallbackText) full = fallbackText
  if (errMsg && !full) full = errMsg
  if (errMsg) errMsg = normalizeA2AExecutionError(errMsg)
  if (errMsg && full.includes(A2A_POLICY_NO_PROGRESS_CODE)) full = errMsg
  full = maybeSanitizeA2AOutput(full, cfg, outputPolicy)
  if (!errMsg) full = applyEvidenceGate(full, prepared, evidenceCollector)
  if (errMsg) errMsg = maybeSanitizeA2AOutput(errMsg, cfg, outputPolicy)
  const success = !errMsg
  const artifacts: any[] = []
  if (importResults.length > 0) {
    artifacts.push({ artifactId: `artifact_${randomBytes(8).toString("hex")}`, name: "import_result", parts: [{ kind: "data", data: { imports: importResults, loop_id: loopId } }] })
  }
  artifacts.push(fromAoneAi
    ? { artifactId, name: "response", metadata: { success, forward: true, type: "DEFAULT", taskId, ...(errMsg ? { errorMsg: errMsg } : {}) }, parts: [{ kind: "data", data: { message: full } }] }
    : { artifactId, name: "response", parts: [{ kind: "text", text: full }] })
  rec.artifacts = artifacts
  rec.state = success ? "completed" : "failed"
  rec.updatedAt = Date.now()
}

async function handleSend(c: Context, reqId: unknown, parsed: ParsedMsg, callerAuth: string, cfg: A2AUserConfig, tokenId: string) {
  const requestStartedAt = Date.now()
  const traceTurnId = randomUUID()
  const a2aCallerId = callerIdFromA2AMetadata(parsed.rawMetadata)
  console.log(`[a2a] message/send metadata_keys=${Object.keys(parsed.rawMetadata ?? {}).join(",") || "(empty)"} source=${parsed.source ?? "-"} session=${parsed.sessionId?.slice(0, 8) ?? "?"} caller_staff_id=${a2aCallerId ? "present" : "missing"}`)
  const artifactId = `artifact_${randomBytes(8).toString("hex")}`
  const taskId = parsed.taskId || `task_${randomBytes(8).toString("hex")}`
  const fromAoneAi = parsed.source === "aone-ai"
  const prepared = prepareA2ATurn(parsed, cfg)
  const executionParsed = isolateCiReportTurn(parsed, prepared, traceTurnId)
  const outputPolicy = redactionPolicyFor(cfg, prepared)
  try {
    const { loopId, contextId } = await getOrCreateLoop(executionParsed, callerAuth, cfg, tokenId)
    const loopCallerId = await bindLoopCallerIdentity(loopId, a2aCallerId)

    // ── Handle import data parts (before dev_turn) ────────────────────
    let importResults: ImportResult[] = []
    if (parsed.importParts.length > 0) {
      importResults = await handleImportParts(loopId, parsed.importParts)
      // If any import was refused (secret_detected without force), return
      // immediately with the error — don't start a turn.
      const refused = importResults.find((r) => !r.ok && r.code === "secret_detected")
      if (refused) {
        return c.json({
          jsonrpc: "2.0",
          id: reqId,
          result: {
            kind: "task",
            id: taskId,
            contextId,
            status: { state: "failed" },
            metadata: loopMeta(loopId),
            artifacts: [{
              artifactId,
              name: "import_result",
              parts: [{ kind: "data", data: { imports: importResults, loop_id: loopId } }],
            }],
          },
        })
      }
    }

    // ── Import-only message (no text) → return import result directly ──
    if (!parsed.text && importResults.length > 0) {
      return c.json({
        jsonrpc: "2.0",
        id: reqId,
        result: {
          kind: "task",
          id: taskId,
          contextId,
          status: { state: "completed" },
          metadata: loopMeta(loopId),
          artifacts: [{
            artifactId,
            name: "import_result",
            parts: [{ kind: "data", data: { imports: importResults, loop_id: loopId } }],
          }],
        },
      })
    }

    // ── Normal turn (with or without preceding imports) ────────────────
    // Run via the task store so a long turn doesn't block a silent JSON-RPC
    // connection past client read timeouts. Short turns finish within the
    // budget and return a terminal task synchronously (unchanged). Long turns
    // return "working" and keep running in the background; the client retrieves
    // the result via tasks/get(taskId).
    sweepTasks()
    const rec: A2ATaskRecord = { state: "working", contextId, loopId, artifacts: [], updatedAt: Date.now() }
    recordA2ARequest(loopId, traceTurnId, requestStartedAt, prepared, cfg)
    taskStore.set(taskId, rec)
    registerA2ATurnCallerContext(traceTurnId, loopCallerId)
    const exec = runSendTurnIntoStore(
      taskId,
      loopId,
      contextId,
      prepared,
      cfg,
      callerAuth,
      fromAoneAi,
      importResults,
      traceTurnId,
    )
      .catch(() => { rec.state = "failed"; rec.updatedAt = Date.now() })
    const finishedInBudget = await Promise.race([
      exec.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), SEND_SYNC_BUDGET_MS)),
    ])
    const cur = taskStore.get(taskId) ?? rec
    recordA2AFirstResponse(loopId, traceTurnId, cfg)
    return c.json({
      jsonrpc: "2.0",
      id: reqId,
      result: {
        kind: "task",
        id: taskId,
        contextId,
        status: { state: finishedInBudget ? cur.state : "working" },
        artifacts: cur.artifacts,
        metadata: loopMeta(loopId),
      },
    })
  } catch (e: any) {
    return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: maybeSanitizeA2AOutput(e?.message ?? String(e), cfg, outputPolicy) } })
  }
}

export function buildA2A() {
  const a = new Hono()

  const cardHandler = async (c: Context) => {
    const user = c.req.param("user")
    if (!user) return c.json({ error: "not found" }, 404)
    const cfg = await loadA2AConfig(user)
    return c.json(agentCard(user, resolvePublicUrl(c), cfg))
  }
  a.get("/a2a/:user/agent-card.json", cardHandler)
  a.get("/a2a/:user/.well-known/agent-card.json", cardHandler)
  a.get("/a2a/:user/agent.json", cardHandler) // legacy filename alias

  // Per-token agent card: one user can expose multiple A2A agents, one per
  // token, each with its own name/description/skills. tokenId is the non-secret
  // short id (tok_…). The card's call url stays /a2a/:user — the orchestrator
  // presents the matching token there, which also selects its profile/vault.
  const tokenCardHandler = async (c: Context) => {
    const user = c.req.param("user")
    const tokenId = c.req.param("tokenId")
    if (!user || !tokenId) return c.json({ error: "not found" }, 404)
    const override = await getTokenCardById(user, tokenId)
    if (override === null) return c.json({ error: "token not found" }, 404)
    const cfg = await loadA2AConfig(user)
    return c.json(agentCard(user, resolvePublicUrl(c), cfg, override ?? undefined))
  }
  a.get("/a2a/:user/token/:tokenId/agent-card.json", tokenCardHandler)
  a.get("/a2a/:user/token/:tokenId/.well-known/agent-card.json", tokenCardHandler)
  a.get("/a2a/:user/token/:tokenId/agent.json", tokenCardHandler)

  a.post("/a2a/:user", async (c) => {
    const user = c.req.param("user")
    const rpc = await c.req.json().catch(() => null)
    const reqId = rpc?.id ?? null
    if (!rpc || typeof rpc.method !== "string") {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32600, message: "invalid request" } }, 400)
    }
    // Per-user auth: the caller must present THIS user's loopat API token.
    const auth = c.req.header("authorization") ?? null
    const tok = await resolveApiTokenFull(auth)
    if (!tok) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "unauthorized: present a loopat API token" } }, 401)
    }
    if (tok.userId !== user) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "token does not belong to this agent" } }, 403)
    }
    const userCfg = await loadA2AConfig(user)
    // Per-token overrides win over the user-level A2A defaults. profiles/vault
    // come from the SERVER-SIDE token record only — the request body can't set
    // them (ParsedMsg has no profile field), so a caller can't escalate.
    const cfg = {
      ...userCfg,
      profiles: tok.profiles && tok.profiles.length ? tok.profiles : userCfg.profiles,
      vault: tok.vault || userCfg.vault,
      card: tok.card ? { name: tok.card.name, description: tok.card.description, skills: tok.card.skills } : userCfg.card,
    }
    // tasks/get — poll a task started by message/send (A2A async task model).
    // Handled before parseMessage: its params carry a task id, not a message.
    if (rpc.method === "tasks/get") {
      sweepTasks()
      const id = (rpc.params && (rpc.params.id || rpc.params.taskId)) as string | undefined
      const rec = id ? taskStore.get(id) : undefined
      if (!rec) return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32001, message: "task not found" } }, 404)
      return c.json({ jsonrpc: "2.0", id: reqId, result: { kind: "task", id, contextId: rec.contextId, status: { state: rec.state }, artifacts: rec.artifacts, metadata: loopMeta(rec.loopId) } })
    }
    if (rpc.method !== "message/stream" && rpc.method !== "message/send") {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32601, message: `method not found: ${rpc.method}` } }, 404)
    }
    const requiredFields = tok.requiredRequestFields ?? []
    const missingFields = missingRequiredA2ARequestFields(rpc.params, requiredFields)
    if (missingFields.length) {
      return c.json(requiredA2AFieldsError(reqId, requiredFields, missingFields), 400)
    }
    const parsed = parseMessage(rpc.params)
    // Allow import-only messages (no text, only import data parts).
    if (!parsed.text && parsed.importParts.length === 0) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32602, message: "empty message" } }, 400)
    }
    if (rpc.method === "message/stream") return handleStream(c, reqId, parsed, auth!, cfg, tok.tokenId)
    return handleSend(c, reqId, parsed, auth!, cfg, tok.tokenId)
  })

  return a
}
