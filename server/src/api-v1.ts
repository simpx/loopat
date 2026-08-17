/**
 * Loop API v1 — see docs/api-v1.md.
 *
 * Public surface: just "chat with a loop". CRUD on loops + send message (SSE)
 * + watch events (SSE) + answer choices + interrupt.
 *
 * All other web features (loop-list status, kanban, terminal, token usage
 * meter, DM/channels) continue to use their existing WS or internal REST.
 */
import { Hono, type Context, type MiddlewareHandler } from "hono"
import { streamSSE } from "hono/streaming"
import { Scalar } from "@scalar/hono-api-reference"
import { randomBytes } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { getRequestUserId } from "./auth"
import { resolveApiToken, createApiToken, listApiTokens, revokeApiToken } from "./api-tokens"
import { v1OpenApiSpec } from "./api-v1-openapi"
import {
  createLoop as internalCreateLoop,
  effectiveDriver,
  getLoop,
  listLoops,
  loopExists,
  patchLoopMeta,
  inspectPersonalDirty,
  pullPersonalFromRemote,
  pushPersonalToRemote,
  userOnboarding,
  withPersonalRepoLock,
  type LoopMeta,
} from "./loops"
import {
  getSession,
  peekSession,
  readHistoryFromDisk,
  isValidMode,
  type LoopSessionMessageListener,
  type ImageInput,
  type FrontendPermissionMode,
  MAX_IMAGES_PER_MESSAGE,
  BASE64_RE,
} from "./session"
import type { TurnExecutionPolicy } from "./turn-execution-policy"
import { isA2AScenarioId } from "./a2a-scenarios"
import { consumeA2ATurnCallerContext } from "./caller-identity"
import { loadConfig, loadPersonalConfig, parseDefault, type ModelEntry, type ProviderConfig } from "./config"
import { listProfiles } from "./profiles"
import { extractProfileDescription } from "./tiers"
import { personalDir, personalKnowledgeProfileClaudeMdPath, personalProfileClaudeMdPath, loopWorkdir } from "./paths"
import { touchActivity } from "./podman"
import { existsSync } from "node:fs"
import { readFile, readdir, stat, lstat, realpath, mkdir, writeFile, rm, rmdir } from "node:fs/promises"
import { join, relative, resolve, normalize, dirname } from "node:path"

const execFileP = promisify(execFile)

// ── Tool detail size limits ──────────────────────────────────────────────

const TOOL_SSE_TRUNCATE_BYTES = 2048       // SSE event: truncate input/output to 2 KB
const TOOL_QUERY_MAX_BYTES = 64 * 1024     // GET /tools/:id: max 64 KB per field
const WORKDIR_MAX_DEPTH = 5
const WORKDIR_MAX_ENTRIES = 500
const WORKDIR_READ_MAX_BYTES = 256 * 1024   // 256 KB
const WORKDIR_WRITE_MAX_BYTES = 10 * 1024 * 1024  // 10 MB
const PERSONAL_CONTEXT_MAX_DEPTH = 8
const PERSONAL_CONTEXT_MAX_ENTRIES = 1000
const PERSONAL_CONTEXT_READ_MAX_BYTES = 256 * 1024
const PERSONAL_CONTEXT_WRITE_MAX_BYTES = 10 * 1024 * 1024
const EXECUTION_POLICY_SKILLS_MAX = 20
const EXECUTION_POLICY_MCP_PREFIXES_MAX = 20
const EXECUTION_POLICY_CAPABILITIES_MAX = 50
const EXECUTION_POLICY_TOOLS_MAX = 50
const EXECUTION_POLICY_TOOL_CALLS_MIN = 1
const EXECUTION_POLICY_TOOL_CALLS_MAX = 100
const EXECUTION_POLICY_CONSECUTIVE_DENIALS_MIN = 1
const EXECUTION_POLICY_CONSECUTIVE_DENIALS_MAX = 10
const EXECUTION_POLICY_TOOL_RESULT_READ_CALLS_MIN = 0
const EXECUTION_POLICY_TOOL_RESULT_READ_CALLS_MAX = 10
const EXECUTION_POLICY_KNOWLEDGE_READ_CALLS_MIN = 0
const EXECUTION_POLICY_KNOWLEDGE_READ_CALLS_MAX = 10
const EXECUTION_POLICY_LABEL_MAX_BYTES = 100

// ── ID prefixing ─────────────────────────────────────────────────────────

const LOOP_PREFIX = "loop_"
const TURN_PREFIX = "turn_"
const CHOICE_PREFIX = "choice_"

function loopIdToApi(rawId: string): string {
  return rawId.startsWith(LOOP_PREFIX) ? rawId : `${LOOP_PREFIX}${rawId}`
}
function loopIdFromApi(apiId: string): string {
  return apiId.startsWith(LOOP_PREFIX) ? apiId.slice(LOOP_PREFIX.length) : apiId
}
function genTurnId(): string {
  return `${TURN_PREFIX}${randomBytes(10).toString("hex")}`
}
function choiceIdToApi(toolUseId: string): string {
  return toolUseId.startsWith(CHOICE_PREFIX) ? toolUseId : `${CHOICE_PREFIX}${toolUseId}`
}
function choiceIdFromApi(apiId: string): string {
  return apiId.startsWith(CHOICE_PREFIX) ? apiId.slice(CHOICE_PREFIX.length) : apiId
}

function boundedStringArray(value: unknown, limit: number): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((v: unknown): v is string => typeof v === "string").slice(0, limit)
    : undefined
}

export function parseExecutionPolicy(value: unknown): TurnExecutionPolicy | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const requiredInitialToolCapability = typeof raw.requiredInitialToolCapability === "string"
    && /^[A-Za-z0-9_.-]{1,64}$/.test(raw.requiredInitialToolCapability)
    ? raw.requiredInitialToolCapability
    : undefined
  const requiredInitialToolInput = raw.requiredInitialToolInput
    && typeof raw.requiredInitialToolInput === "object"
    && !Array.isArray(raw.requiredInitialToolInput)
    ? Object.fromEntries(
      Object.entries(raw.requiredInitialToolInput as Record<string, unknown>)
        .filter(([key, item]) => /^[A-Za-z0-9_.-]{1,64}$/.test(key)
          && (typeof item === "string" || typeof item === "number" || typeof item === "boolean"))
        .slice(0, 10),
    )
    : undefined
  return {
    allowedSkills: boundedStringArray(raw.allowedSkills, EXECUTION_POLICY_SKILLS_MAX),
    allowedTools: boundedStringArray(raw.allowedTools, EXECUTION_POLICY_TOOLS_MAX),
    deniedTools: boundedStringArray(raw.deniedTools, EXECUTION_POLICY_TOOLS_MAX),
    allowedToolCapabilities: boundedStringArray(raw.allowedToolCapabilities, EXECUTION_POLICY_CAPABILITIES_MAX),
    deniedToolCapabilities: boundedStringArray(raw.deniedToolCapabilities, EXECUTION_POLICY_CAPABILITIES_MAX),
    allowedMcpPrefixes: boundedStringArray(raw.allowedMcpPrefixes, EXECUTION_POLICY_MCP_PREFIXES_MAX),
    toolResultReadOnly: raw.toolResultReadOnly === true,
    knowledgeReadOnly: raw.knowledgeReadOnly === true,
    stopDocumentationLookupAfterMiss: raw.stopDocumentationLookupAfterMiss === true,
    protectBashSecrets: raw.protectBashSecrets === true,
    protectCiArtifacts: raw.protectCiArtifacts === true,
    protectBatchQuery: raw.protectBatchQuery === true,
    maxToolResultReadCalls: Number.isInteger(raw.maxToolResultReadCalls)
      ? Math.max(
        EXECUTION_POLICY_TOOL_RESULT_READ_CALLS_MIN,
        Math.min(EXECUTION_POLICY_TOOL_RESULT_READ_CALLS_MAX, raw.maxToolResultReadCalls as number),
      )
      : undefined,
    maxKnowledgeReadCalls: Number.isInteger(raw.maxKnowledgeReadCalls)
      ? Math.max(
        EXECUTION_POLICY_KNOWLEDGE_READ_CALLS_MIN,
        Math.min(EXECUTION_POLICY_KNOWLEDGE_READ_CALLS_MAX, raw.maxKnowledgeReadCalls as number),
      )
      : undefined,
    requiredInitialToolCapability,
    requiredInitialToolInput,
    stopAfterRequiredInitialToolFailure: raw.stopAfterRequiredInitialToolFailure === true,
    maxToolCalls: Number.isInteger(raw.maxToolCalls)
      ? Math.max(EXECUTION_POLICY_TOOL_CALLS_MIN, Math.min(EXECUTION_POLICY_TOOL_CALLS_MAX, raw.maxToolCalls as number))
      : undefined,
    maxConsecutivePolicyDenials: Number.isInteger(raw.maxConsecutivePolicyDenials)
      ? Math.max(
        EXECUTION_POLICY_CONSECUTIVE_DENIALS_MIN,
        Math.min(EXECUTION_POLICY_CONSECUTIVE_DENIALS_MAX, raw.maxConsecutivePolicyDenials as number),
      )
      : undefined,
    effort: raw.effort === "low" || raw.effort === "medium" || raw.effort === "high"
      ? raw.effort
      : undefined,
    scenarioId: isA2AScenarioId(raw.scenarioId) ? raw.scenarioId : undefined,
    label: typeof raw.label === "string" ? raw.label.slice(0, EXECUTION_POLICY_LABEL_MAX_BYTES) : undefined,
  }
}

// ── Auth: cookie OR Bearer ───────────────────────────────────────────────

async function resolveCaller(c: Context): Promise<{ userId: string; via: "session" | "token" } | null> {
  // Try cookie session first (web same-origin), then Bearer token.
  const sessionUser = getRequestUserId(c)
  if (sessionUser) return { userId: sessionUser, via: "session" }
  const auth = c.req.header("authorization") ?? null
  const tokenUser = await resolveApiToken(auth)
  if (tokenUser) return { userId: tokenUser, via: "token" }
  return null
}

const requireApiAuth: MiddlewareHandler = async (c, next) => {
  const caller = await resolveCaller(c)
  if (!caller) {
    return c.json({
      error: { type: "authentication_error", code: "missing_credentials", message: "missing or invalid credentials" },
    }, 401)
  }
  c.set("userId", caller.userId)
  c.set("apiAuthVia", caller.via)
  await next()
}

// ── Error helper ─────────────────────────────────────────────────────────

function apiError(c: Context, status: number, type: string, code: string, message: string) {
  return c.json({ error: { type, code, message } }, status as any)
}

class RuntimeEnvValidationError extends Error {
  constructor(public code: string, message: string) {
    super(message)
  }
}

const RUNTIME_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const RUNTIME_ENV_MAX_KEY_CHARS = 128
const RUNTIME_ENV_MAX_VALUE_BYTES = 32 * 1024
const RUNTIME_ENV_MAX_COUNT = 200
const RUNTIME_ENV_MAX_TOTAL_BYTES = 256 * 1024

function validateRuntimeEnv(raw: unknown): Record<string, string> | undefined {
  if (raw == null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new RuntimeEnvValidationError("invalid_env_value", "env must be an object with string values")
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > RUNTIME_ENV_MAX_COUNT) {
    throw new RuntimeEnvValidationError("too_many_env_vars", `env may contain at most ${RUNTIME_ENV_MAX_COUNT} variables`)
  }

  const env: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (key.length > RUNTIME_ENV_MAX_KEY_CHARS || !RUNTIME_ENV_KEY_RE.test(key)) {
      throw new RuntimeEnvValidationError("invalid_env_key", `invalid env key: ${key}`)
    }
    if (typeof value !== "string") {
      throw new RuntimeEnvValidationError("invalid_env_value", `env value for ${key} must be a string`)
    }
    if (Buffer.byteLength(value, "utf8") > RUNTIME_ENV_MAX_VALUE_BYTES) {
      throw new RuntimeEnvValidationError("env_too_large", `env value for ${key} exceeds 32 KB`)
    }
    env[key] = value
  }

  const totalBytes = Buffer.byteLength(JSON.stringify(env), "utf8")
  if (totalBytes > RUNTIME_ENV_MAX_TOTAL_BYTES) {
    throw new RuntimeEnvValidationError("env_too_large", "env exceeds 256 KB")
  }
  return Object.keys(env).length > 0 ? env : undefined
}

// ── Loop resource shape ──────────────────────────────────────────────────

function metaToApi(meta: LoopMeta, opts: { withRuntime?: boolean; withRuntimeEnvKeys?: boolean } = {}) {
  const base: Record<string, unknown> = {
    id: loopIdToApi(meta.id),
    title: meta.title,
    created_at: meta.createdAt,
    created_by: meta.createdBy,
    archived: !!meta.archived,
    archived_at: meta.archivedAt ?? null,
    metadata: (meta as any).metadata ?? {},
    profiles: meta.config?.profiles ?? [],
    vault: meta.config?.vault ?? "default",
    repo: meta.repo ?? null,
    versions: meta.versions ?? null,
    public: !!meta.public,
    public_at: meta.publicAt ?? null,
  }
  if (opts.withRuntimeEnvKeys) {
    base.runtime_env_keys = Object.keys(meta.config?.runtime_env ?? {})
  }
  if (opts.withRuntime) {
    const session = getSession(meta.id)
    const busy = session.isBusy()
    base.busy = busy
    base.queue_depth = session.getQueueLength()
    const currentChoice = pendingChoiceFor(meta.id)
    base.current_turn = busy
      ? {
          turn_id: currentTurnIdFor(meta.id) ?? null,
          started_at: currentTurnStartedAtFor(meta.id) ?? null,
          pending_choice_id: currentChoice ?? null,
        }
      : null
  }
  return base
}

/** Loop ownership is immutable, while Drive handoff changes the active writer.
 * Owners keep read/lifecycle access after handoff; the active driver can read
 * and operate the loop with their own credentials. */
function canReadLoop(meta: LoopMeta, userId: string): boolean {
  return meta.createdBy === userId || effectiveDriver(meta) === userId
}

function canDriveLoop(meta: LoopMeta, userId: string): boolean {
  return effectiveDriver(meta) === userId
}

type ApiModelProvider = {
  name: string
  source: "personal" | "workspace"
  models: ModelEntry[]
  has_api_key: boolean
  active_model: string | null
  context_window: number
}

function modelContextWindow(provider: ProviderConfig, modelId?: string): number {
  const entry = modelId ? provider.models.find((m) => m.id === modelId) : undefined
  if (entry?.maxContextTokens && entry.maxContextTokens > 0) return entry.maxContextTokens
  if (provider.maxContextTokens && provider.maxContextTokens > 0) return provider.maxContextTokens
  return 200_000
}

async function resolveLoopModelState(meta: LoopMeta): Promise<{
  provider: string | null
  model: string | null
  source: "personal" | "workspace" | null
  context_window: number | null
  providers: ApiModelProvider[]
}> {
  const driver = effectiveDriver(meta)
  const pCfg = await loadPersonalConfig(driver, meta.config?.vault)
  const wCfg = await loadConfig()
  const providers: ApiModelProvider[] = []
  const seen = new Set<string>()

  const addProvider = (name: string, provider: ProviderConfig | undefined, source: "personal" | "workspace") => {
    if (!name || !provider || seen.has(name)) return
    if (provider.enabled === false || provider.models.length === 0) return
    seen.add(name)
    const firstModel = provider.models[0]?.id ?? null
    providers.push({
      name,
      source,
      models: provider.models,
      has_api_key: !!provider.apiKey,
      active_model: firstModel,
      context_window: modelContextWindow(provider, firstModel ?? undefined),
    })
  }

  for (const [name, provider] of Object.entries(pCfg.providers)) addProvider(name, provider, "personal")
  for (const [name, provider] of Object.entries(wCfg.providers ?? {})) addProvider(name, provider, "workspace")

  const explicitProvider = meta.config?.default_model
  const explicitModel = meta.config?.default_model_id
  let activeProviderName = explicitProvider ?? ""
  let activeModelId = explicitModel ?? ""

  if (!activeProviderName) {
    const parsedPersonal = parseDefault(pCfg.default)
    if (parsedPersonal.providerName) {
      activeProviderName = parsedPersonal.providerName
      activeModelId = parsedPersonal.modelId ?? ""
    } else {
      const parsedWorkspace = parseDefault(wCfg.default ?? "")
      activeProviderName = parsedWorkspace.providerName
      activeModelId = parsedWorkspace.modelId ?? ""
    }
  }

  const active = providers.find((p) => p.name === activeProviderName) ?? providers[0]
  if (!active) return { provider: null, model: null, source: null, context_window: null, providers }

  const activeModel = activeModelId && active.models.some((m) => m.id === activeModelId)
    ? activeModelId
    : active.models[0]?.id ?? null
  for (const p of providers) {
    p.active_model = p.name === active.name ? activeModel : (p.models[0]?.id ?? null)
  }

  const providerConfig = active.source === "personal" ? pCfg.providers[active.name] : wCfg.providers?.[active.name]
  return {
    provider: active.name,
    model: activeModel,
    source: active.source,
    context_window: providerConfig ? modelContextWindow(providerConfig, activeModel ?? undefined) : null,
    providers,
  }
}

// ── Per-loop runtime trackers (in-memory) ────────────────────────────────
//
// MVP: track the current turn id + start time and the latest pending choice
// for each loop in memory. Used only to surface `current_turn` / snapshot
// state via the API; not authoritative — if the server restarts, the loop
// continues but these trackers reset.

type LoopRuntime = {
  currentTurnId?: string
  currentTurnStartedAt?: string
  currentAssistantText: string
  pendingChoiceId?: string
}
const loopRuntime = new Map<string, LoopRuntime>()
function rt(loopId: string): LoopRuntime {
  let r = loopRuntime.get(loopId)
  if (!r) {
    r = { currentAssistantText: "" }
    loopRuntime.set(loopId, r)
  }
  return r
}
function currentTurnIdFor(id: string): string | undefined { return loopRuntime.get(id)?.currentTurnId }
function currentTurnStartedAtFor(id: string): string | undefined { return loopRuntime.get(id)?.currentTurnStartedAt }
function pendingChoiceFor(id: string): string | undefined { return loopRuntime.get(id)?.pendingChoiceId }

// ── SDK message → v1 SSE event mapping ───────────────────────────────────

type V1Event = { event: string; data: Record<string, unknown> }

/**
 * Pass-through event that emits the raw SDK / session-broadcast message
 * verbatim. Loopat's own web UI consumes this to drive its rich chat view
 * without forcing the team to rewrite its SDK-shaped dispatch pipeline.
 *
 * API clients should NOT depend on the shape — it's the underlying
 * Anthropic SDK message format, which can change. The stable client-facing
 * events (assistant_delta, tool_call, etc.) are what's contractual.
 */
function sdkPassthrough(msg: any): V1Event | null {
  if (!msg || typeof msg !== "object") return null
  if (typeof msg.type !== "string") return null
  // Skip our own synthetic control events — they don't represent a real
  // session-broadcast message worth replaying.
  if (msg.type === "choice_resolved" || msg.type === "interrupted") return null
  return { event: "sdk_message", data: msg as Record<string, unknown> }
}

function mapSdkMessageToV1(msg: any, runtime: LoopRuntime): V1Event[] {
  const out: V1Event[] = []
  const type = msg?.type

  // Fine-grained streaming deltas via stream_event.
  if (type === "stream_event") {
    const ev = msg.event
    if (ev?.type === "content_block_delta") {
      const delta = ev.delta
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        runtime.currentAssistantText += delta.text
        out.push({ event: "assistant_delta", data: { text: delta.text } })
      } else if (delta?.type === "thinking_delta" && typeof delta.text === "string") {
        out.push({ event: "thinking_delta", data: { text: delta.text } })
      }
    }
    return out
  }

  // tool_call from assistant content blocks; tool_result from synthetic user content blocks.
  if (type === "assistant" && Array.isArray(msg.message?.content)) {
    for (const block of msg.message.content) {
      if (block?.type === "tool_use" && typeof block.id === "string") {
        const trunc = truncateForSse(block.input, TOOL_SSE_TRUNCATE_BYTES)
        out.push({
          event: "tool_call",
          data: {
            tool_use_id: block.id,
            tool: block.name ?? "unknown",
            input_summary: summarizeToolInput(block.input),
            input: trunc.value,
            truncated: trunc.truncated,
          },
        })
      }
    }
    return out
  }
  if (type === "user" && Array.isArray(msg.message?.content)) {
    for (const block of msg.message.content) {
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        const output = extractToolResultContent(block)
        const trunc = truncateForSse(output, TOOL_SSE_TRUNCATE_BYTES)
        out.push({
          event: "tool_result",
          data: {
            tool_use_id: block.tool_use_id,
            ok: !block.is_error,
            output: trunc.value,
            truncated: trunc.truncated,
          },
        })
      }
    }
    return out
  }

  // Choices.
  if (type === "permission_prompt" && typeof msg.tool_use_id === "string") {
    const choiceId = choiceIdToApi(msg.tool_use_id)
    runtime.pendingChoiceId = choiceId
    out.push({
      event: "requires_choice",
      data: {
        choice_id: choiceId,
        kind: "permission",
        payload: {
          tool: msg.tool_name,
          title: msg.title,
          display_name: msg.displayName,
        },
      },
    })
    return out
  }
  if (type === "question" && typeof msg.tool_use_id === "string") {
    const choiceId = choiceIdToApi(msg.tool_use_id)
    runtime.pendingChoiceId = choiceId
    out.push({
      event: "requires_choice",
      data: {
        choice_id: choiceId,
        kind: "question",
        payload: { questions: msg.questions },
      },
    })
    return out
  }

  if (type === "result") {
    const turnId = runtime.currentTurnId ?? genTurnId()
    if (msg.is_error === true) {
      out.push({
        event: "error",
        data: {
          code: "agent_error",
          message: typeof msg.result === "string" && msg.result ? msg.result : "agent error",
        },
      })
    } else {
      out.push({ event: "done", data: { turn_id: turnId } })
    }
    runtime.currentTurnId = undefined
    runtime.currentTurnStartedAt = undefined
    runtime.currentAssistantText = ""
    return out
  }

  if (type === "error") {
    out.push({ event: "error", data: { code: "agent_error", message: msg.message ?? "agent error" } })
    return out
  }

  // Synthetic control events (emitted by api-v1 itself via session.notifyListeners).
  if (type === "choice_resolved") {
    return [{ event: "choice_resolved", data: { choice_id: msg.choice_id, source: msg.source ?? "api" } }]
  }
  if (type === "interrupted") {
    return [{ event: "interrupted", data: { turn_id: msg.turn_id ?? runtime.currentTurnId ?? "" } }]
  }

  // Everything else (queue_update / provider / goal / viewers / context_usage / etc)
  // is web-UI noise — drop.
  return out
}

function summarizeToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  // Best-effort one-line summary for observability. Don't dump full input.
  try {
    const obj = input as Record<string, unknown>
    if (typeof obj.command === "string") return obj.command
    if (typeof obj.file_path === "string") return obj.file_path
    if (typeof obj.path === "string") return obj.path
    if (typeof obj.query === "string") return obj.query
    if (typeof obj.url === "string") return obj.url
    return undefined
  } catch {
    return undefined
  }
}

/** Stringify + truncate a value to `maxBytes` (UTF-8 byte length). Returns { value, truncated }. */
function truncateForSse(val: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  if (val === undefined || val === null) return { value: val, truncated: false }
  let str: string
  try {
    str = typeof val === "string" ? val : JSON.stringify(val)
  } catch {
    return { value: "[unserializable]", truncated: false }
  }
  const byteLen = Buffer.byteLength(str, "utf8")
  if (byteLen <= maxBytes) {
    return { value: val, truncated: false }
  }
  // Truncate by UTF-8 bytes, not JS chars — slice the buffer then decode.
  const buf = Buffer.from(str, "utf8")
  const truncated = buf.subarray(0, maxBytes).toString("utf8") + "…"
  return { value: truncated, truncated: true }
}

/** Extract tool_result output — returns the raw content field for full fidelity.
 *  Can be a string, array of content blocks, or undefined. */
function extractToolResultContent(block: any): unknown {
  if (!block || block.type !== "tool_result") return undefined
  return block.content  // preserve raw: string | content_block[] | undefined
}

// ── Scoped filesystem path safety ────────────────────────────────────────
//
// Resolves a user-supplied relative path within a scoped root, then
// walks every existing path component from root downward. Any existing
// component that is a symlink → reject (even if realpath would still land
// inside root — defence in depth). After the first non-existing component
// the remaining segments are pure creates, so we only need the deepest
// existing ancestor's realpath to be within realRoot.

async function safeScopedPath(root: string, rawPath: string): Promise<string | null> {
  const target = resolve(root, normalize(rawPath))
  // Static check: normalized path must be under root.
  if (target !== root && !target.startsWith(root + "/")) return null

  const realRoot = await realpath(root).catch(() => root)

  // If target itself exists, realpath must be under realRoot AND no
  // component on the way may be a symlink.
  if (existsSync(target)) {
    const real = await realpath(target).catch(() => null)
    if (!real) return null
    if (real !== realRoot && !real.startsWith(realRoot + "/")) return null
    // Walk every component to catch intermediate symlinks that realpath
    // would silently resolve (e.g. safe -> /tmp where /tmp is still under
    // a whitelisted root on some setups).
    const segments = relative(root, target).split("/")
    let cursor = root
    for (const seg of segments) {
      cursor = join(cursor, seg)
      if (existsSync(cursor)) {
        const ls = await lstat(cursor).catch(() => null)
        if (ls?.isSymbolicLink()) return null
      }
    }
    return target
  }

  // Target doesn't exist — walk from root downward through existing
  // ancestors. If any existing ancestor is a symlink → reject. After the
  // first missing component, the rest are pure creates and safe.
  const segments = relative(root, target).split("/")
  let cursor = root
  for (const seg of segments) {
    cursor = join(cursor, seg)
    if (existsSync(cursor)) {
      const ls = await lstat(cursor).catch(() => null)
      if (ls?.isSymbolicLink()) return null
    } else {
      // First non-existing segment — verify the deepest existing ancestor
      // (the parent so far) resolves within realRoot.
      const ancestor = dirname(cursor)
      if (existsSync(ancestor)) {
        const realAncestor = await realpath(ancestor).catch(() => null)
        if (!realAncestor) return null
        if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + "/")) return null
      }
      break
    }
  }
  return target
}

async function removeFileOrEmptyDir(target: string, isDirectory: boolean): Promise<void> {
  if (isDirectory) {
    await rmdir(target)
  } else {
    await rm(target, { recursive: false, force: false })
  }
}

function rawWildcardPath(c: Context, marker: string): string {
  const param = c.req.param("*")
  if (param) return param
  const pathname = decodeURIComponent(new URL(c.req.url).pathname)
  const idx = pathname.indexOf(marker)
  return idx >= 0 ? pathname.slice(idx + marker.length) : ""
}

function normalizeApiPath(rawPath: string): string {
  const slashPath = rawPath.replace(/\\/g, "/").replace(/^\/+/, "")
  const n = normalize(slashPath).replace(/\\/g, "/")
  if (n === ".") return ""
  return n.replace(/^\/+/, "")
}

function isAllowedPersonalContextPath(rawPath: string, opts: { directory?: boolean } = {}): boolean {
  const p = normalizeApiPath(rawPath)
  if (!p) return !!opts.directory
  if (p === "memory" || p.startsWith("memory/")) return true
  if (p === ".loopat/.claude") return !!opts.directory
  if (p === ".loopat/.claude/CLAUDE.md") return true
  if (p === ".loopat/.claude/settings.json") return true
  if (p === ".loopat/.claude/skills" || p.startsWith(".loopat/.claude/skills/")) return true
  if (p === ".loopat/.claude/agents" || p.startsWith(".loopat/.claude/agents/")) return true
  return false
}

function isProtectedPersonalContextRoot(rawPath: string): boolean {
  const p = normalizeApiPath(rawPath)
  return p === "memory" ||
    p === ".loopat" ||
    p === ".loopat/.claude" ||
    p === ".loopat/.claude/skills" ||
    p === ".loopat/.claude/agents"
}

// ── personal-full: blocklist (vs allowlist for personal context) ──────────
//
// personal-full exposes the entire personal directory except security-critical
// paths. The blocklist MUST be checked after normalizeApiPath() to prevent
// bypasses like foo/../.git/config.

function isBlockedPersonalFullPath(rawPath: string): boolean {
  const p = normalizeApiPath(rawPath)
  if (!p) return false  // root itself is allowed for listing
  if (p === ".git" || p.startsWith(".git/")) return true
  if (p === ".loopat/vault" || p.startsWith(".loopat/vault/")) return true
  if (p === ".loopat/vaults" || p.startsWith(".loopat/vaults/")) return true
  return false
}

function actorSuffix(c: Context): string {
  const id = c.req.header("x-loopat-actor-id")?.trim()
  const name = c.req.header("x-loopat-actor-name")?.trim()
  const source = c.req.header("x-loopat-actor-source")?.trim()
  const parts = [
    source ? `source=${source}` : null,
    id ? `id=${id}` : null,
    name ? `name=${name}` : null,
  ].filter(Boolean)
  return parts.length ? ` (${parts.join(", ")})` : ""
}

function sanitizeGitText(s: string): string {
  return s
    .replace(/la_[A-Za-z0-9]+/g, "la_***")
    .replace(/(Bearer\s+)[A-Za-z0-9_.-]+/gi, "$1***")
    .replace(/https:\/\/([^/\s:@]+):([^@\s]+)@/g, "https://***@")
}

async function commitPersonalContextPath(
  userId: string,
  relPath: string,
  message: string,
): Promise<{ commit?: string; error?: string }> {
  const root = personalDir(userId)
  if (!existsSync(join(root, ".git"))) return {}
  try {
    try { await execFileP("git", ["-C", root, "config", "user.email"]) }
    catch { await execFileP("git", ["-C", root, "config", "user.email", "loopat@local"]) }
    try { await execFileP("git", ["-C", root, "config", "user.name"]) }
    catch { await execFileP("git", ["-C", root, "config", "user.name", "loopat"]) }
    await execFileP("git", ["-C", root, "add", "--", relPath])
    let staged = false
    try { await execFileP("git", ["-C", root, "diff", "--cached", "--quiet", "--", relPath]) } catch { staged = true }
    if (!staged) return {}
    const { stdout } = await execFileP("git", ["-C", root, "commit", "-m", message])
    const m = stdout.match(/\b([0-9a-f]{7,})\b/)
    return { commit: m?.[1] }
  } catch (e: any) {
    return { error: sanitizeGitText((e?.stderr ?? e?.message ?? "commit failed").toString()) }
  }
}

async function personalContextStatus(userId: string) {
  const root = personalDir(userId)
  const dirty = await inspectPersonalDirty(userId)
  let branch: string | null = null
  let ahead = 0
  let behind = 0
  if (dirty.isGitRepo) {
    try {
      const { stdout } = await execFileP("git", ["-C", root, "symbolic-ref", "--short", "HEAD"])
      branch = stdout.trim() || null
    } catch {}
    try {
      const { stdout } = await execFileP("git", ["-C", root, "rev-list", "--left-right", "--count", "@{upstream}...HEAD"])
      const [behindRaw, aheadRaw] = stdout.trim().split(/\s+/)
      behind = Number.parseInt(behindRaw ?? "0", 10) || 0
      ahead = Number.parseInt(aheadRaw ?? "0", 10) || 0
    } catch {}
  }
  return {
    ...dirty,
    branch,
    ahead,
    behind,
    dirty: dirty.uncommitted > 0 || dirty.unpushed > 0,
  }
}

// ── Idempotency store ────────────────────────────────────────────────────
//
// In-memory MVP. Single-process loopat means this is fine; restart drops
// records, which is acceptable for a 24h replay window.

type IdempotencyRecord = {
  userId: string
  requestHash: string
  events: V1Event[]
  done: boolean
  createdAt: number
}
const idempotencyStore = new Map<string, IdempotencyRecord>()
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000

function idempotencyKey(userId: string, key: string): string {
  return `${userId}|${key}`
}

function sweepIdempotency(): void {
  const now = Date.now()
  for (const [k, v] of idempotencyStore) {
    if (now - v.createdAt > IDEMPOTENCY_TTL_MS) idempotencyStore.delete(k)
  }
}

function hashRequest(content: string): string {
  // Cheap content-based hash; collisions on the same userId+key are vanishingly
  // unlikely for the dedup use case (caller usually retries with the same body).
  let h = 0
  for (let i = 0; i < content.length; i++) h = (h * 31 + content.charCodeAt(i)) | 0
  return h.toString(16)
}

// ── App ──────────────────────────────────────────────────────────────────

type Variables = { userId: string; apiAuthVia: "session" | "token" }

export function buildApiV1(): Hono<{ Variables: Variables }> {
  const v1 = new Hono<{ Variables: Variables }>()

  // ── Docs ─────────────────────────────────────────────────────────────
  // Machine-readable spec + interactive reference. No auth needed.
  v1.get("/openapi.json", (c) => c.json(v1OpenApiSpec as any))
  v1.get(
    "/docs",
    Scalar({
      url: "/api/v1/openapi.json",
      pageTitle: "Loopat Loop API v1",
      theme: "default",
    }),
  )

  // ── Token management (cookie-only — API tokens cannot self-issue) ─

  v1.post("/me/tokens", async (c) => {
    const userId = getRequestUserId(c)
    if (!userId) return apiError(c, 401, "authentication_error", "missing_credentials", "session required")
    const body = await c.req.json().catch(() => ({}))
    const label = typeof body.label === "string" ? body.label : ""
    const t = await createApiToken(userId, label)
    return c.json({ tokenId: t.tokenId, token: t.token, label: t.label, createdAt: t.createdAt }, 201)
  })

  v1.get("/me/tokens", async (c) => {
    const userId = getRequestUserId(c)
    if (!userId) return apiError(c, 401, "authentication_error", "missing_credentials", "session required")
    const tokens = await listApiTokens(userId)
    return c.json({ tokens })
  })

  v1.delete("/me/tokens/:tokenId", async (c) => {
    const userId = getRequestUserId(c)
    if (!userId) return apiError(c, 401, "authentication_error", "missing_credentials", "session required")
    const ok = await revokeApiToken(userId, c.req.param("tokenId") ?? "")
    if (!ok) return apiError(c, 404, "not_found_error", "token_not_found", "no such token")
    return c.body(null, 204)
  })

  // ── Loop CRUD ───────────────────────────────────────────────────────

  v1.post("/loops", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    // Onboarding gate applies only to INTERACTIVE (cookie-session) new users —
    // the UI's v1 create path would otherwise bypass the same gate as the legacy
    // POST /api/loops. Programmatic API-token clients are exempt (D1): a token
    // implies an already-set-up account, and headless callers have no onboarding
    // UI to satisfy. Already-onboarded session users pass naturally (!ob.done).
    const authVia = c.get("apiAuthVia") as "session" | "token" | undefined
    if (authVia === "session") {
      const ob = await userOnboarding(userId)
      if (ob.gated && !ob.done) {
        return apiError(c, 403, "permission_error", "onboarding_incomplete", "onboarding incomplete")
      }
    }
    const body = await c.req.json().catch(() => ({}))
    const title = typeof body.title === "string" ? body.title.trim() : ""
    if (title.length > 200) return apiError(c, 400, "invalid_request_error", "title_too_long", "title exceeds 200 chars")

    const profiles = Array.isArray(body.profiles)
      ? body.profiles.filter((p: unknown): p is string => typeof p === "string")
      : undefined
    const vault = typeof body.vault === "string" ? body.vault : undefined
    const repo = typeof body.repo === "string" && body.repo ? body.repo : undefined
    const metadata = (body.metadata && typeof body.metadata === "object") ? body.metadata as Record<string, unknown> : undefined
    if (metadata && JSON.stringify(metadata).length > 16 * 1024) {
      return apiError(c, 400, "invalid_request_error", "metadata_too_large", "metadata exceeds 16 KB")
    }
    let runtimeEnv: Record<string, string> | undefined
    try {
      runtimeEnv = validateRuntimeEnv((body as any).env)
    } catch (e: any) {
      if (e instanceof RuntimeEnvValidationError) {
        return apiError(c, 400, "invalid_request_error", e.code, e.message)
      }
      throw e
    }

    // context: freshness as pure git refs. string → applies to all; object →
    // per-component { personal, knowledge, notes }. Omit → "HEAD" (cached, fast).
    const ctxRaw = (body as any).context
    const context = typeof ctxRaw === "string"
      ? { personal: ctxRaw, knowledge: ctxRaw, notes: ctxRaw }
      : (ctxRaw && typeof ctxRaw === "object")
        ? { personal: ctxRaw.personal, knowledge: ctxRaw.knowledge, notes: ctxRaw.notes }
        : undefined

    // createLoop throws on bad inputs the caller can fix — most commonly a repo
    // that isn't in the user's roster or can't be cloned (no access / wrong url
    // / host-key). Return a structured 4xx instead of letting it bubble to a
    // bare 500 Internal Server Error.
    let meta
    try {
      meta = await internalCreateLoop({
        title: title || "untitled",
        createdBy: userId,
        profiles,
        vault,
        repo,
        runtimeEnv,
        context,
      })
    } catch (e: any) {
      const msg = e?.message ?? "loop create failed"
      const notFound = /not found/i.test(msg)
      return apiError(
        c,
        notFound ? 404 : 400,
        notFound ? "not_found_error" : "invalid_request_error",
        "loop_create_failed",
        msg,
      )
    }
    if (metadata) {
      const patched = await patchLoopMeta(meta.id, { metadata })
      if (patched) return c.json(metaToApi(patched, { withRuntimeEnvKeys: true }), 201)
    }
    return c.json(metaToApi(meta, { withRuntimeEnvKeys: true }), 201)
  })

  v1.get("/loops", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "20", 10) || 20, 1), 100)
    const after = c.req.query("after")
    const before = c.req.query("before")
    const includeArchived = c.req.query("archived") === "true"

    const all = (await listLoops()).filter((m) => canReadLoop(m, userId) && (includeArchived || !m.archived))

    let filtered = all
    if (after) {
      const rawAfter = loopIdFromApi(after)
      const idx = all.findIndex((m) => m.id === rawAfter)
      filtered = idx >= 0 ? all.slice(idx + 1) : []
    } else if (before) {
      const rawBefore = loopIdFromApi(before)
      const idx = all.findIndex((m) => m.id === rawBefore)
      filtered = idx >= 0 ? all.slice(0, idx) : []
    }

    const page = filtered.slice(0, limit)
    const hasMore = filtered.length > limit
    return c.json({
      data: page.map((m) => metaToApi(m)),
      first_id: page[0] ? loopIdToApi(page[0].id) : null,
      last_id: page[page.length - 1] ? loopIdToApi(page[page.length - 1].id) : null,
      has_more: hasMore,
    })
  })

  v1.get("/loops/:id", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canReadLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")
    return c.json(metaToApi(meta, { withRuntime: true, withRuntimeEnvKeys: true }))
  })

  v1.get("/loops/:id/model", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canReadLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")
    return c.json(await resolveLoopModelState(meta))
  })

  v1.put("/loops/:id/model", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    if (meta.archived) return apiError(c, 400, "invalid_request_error", "loop_archived", "loop is archived")

    const body = await c.req.json().catch(() => ({}))
    const providerName = typeof body.provider === "string" ? body.provider.trim() : ""
    const requestedModel = typeof body.model === "string" ? body.model.trim() : ""
    if (!providerName) return apiError(c, 400, "invalid_request_error", "provider_required", "provider required")

    const state = await resolveLoopModelState(meta)
    const providerView = state.providers.find((p) => p.name === providerName)
    if (!providerView) return apiError(c, 404, "not_found_error", "provider_not_found", "provider not found")
    if (!providerView.has_api_key) {
      return apiError(c, 400, "invalid_request_error", "provider_missing_api_key", "provider has no api key configured")
    }
    const modelId = requestedModel || providerView.models[0]?.id || ""
    if (!modelId) return apiError(c, 400, "invalid_request_error", "provider_has_no_models", "provider has no models")
    if (!providerView.models.some((m) => m.id === modelId)) {
      return apiError(c, 400, "invalid_request_error", "model_not_found", "model not found for provider")
    }

    const updated = await patchLoopMeta(id, {
      config: {
        default_model: providerName,
        default_model_source: providerView.source,
        default_model_id: modelId,
      },
    } as any)
    if (!updated) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")

    // The new selection applies to the next user message. An active turn keeps
    // running on the provider/model it started with.
    getSession(id).setProvider(providerName)
    return c.json(await resolveLoopModelState(updated))
  })

  v1.patch("/loops/:id", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (meta.createdBy !== userId) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")
    const body = await c.req.json().catch(() => ({}))
    const patch: Record<string, unknown> = {}
    if (typeof body.title === "string") {
      patch.title = body.title.trim().slice(0, 200)
      patch.titleAuto = false
    }
    if (body.metadata && typeof body.metadata === "object") patch.metadata = body.metadata
    if (typeof body.public === "boolean") {
      patch.public = body.public
      patch.publicAt = body.public ? new Date().toISOString() : undefined
    }
    if (Object.keys(patch).length === 0) {
      return apiError(c, 400, "invalid_request_error", "empty_patch", "nothing to update (supported: title, metadata, public)")
    }
    const patched = await patchLoopMeta(id, patch as any)
    return c.json(metaToApi(patched!))
  })

  v1.delete("/loops/:id", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (meta.createdBy !== userId) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")
    if (!meta.archived) {
      await patchLoopMeta(id, { archived: true, archivedAt: new Date().toISOString() } as any)
    }
    return c.body(null, 204)
  })

  // ── Read message history ────────────────────────────────────────────
  //
  // Recovery path for SSE clients: when the streaming POST /messages or
  // GET /events connection drops mid-turn, the in-memory snapshot exposed
  // by GET /events only carries `assistant_text_so_far` and resets to ""
  // on each `result` — so a client reconnecting *after* a turn ended sees
  // empty text even though the SDK already produced the full assistant
  // message. This endpoint returns the persisted SDK history (which the
  // SDK consolidates into one `assistant` message per turn with full text
  // + tool_use blocks), giving callers a stable post-turn read-back.
  //
  // Excludes stream_event / tool_progress (those are ephemeral and never
  // persisted). For a live stream of fine-grained deltas, use GET /events.
  v1.get("/loops/:id/messages", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canReadLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")
    // Cold-path read: don't allocate a LoopSession for a loop that doesn't
    // already have one — read-only requests never trigger idle cleanup, so
    // the new instance + its full in-memory history would leak. Hot-path
    // (live session exists) reads in-memory to catch the un-flushed tail
    // since `persist` is fire-and-forget. `loopRuntime.get(...)` instead of
    // `rt(...)` for the same reason: avoid creating an empty entry.
    const sess = peekSession(id)
    const messages = sess ? await sess.getHistory() : await readHistoryFromDisk(id)
    return c.json({
      messages,
      current_turn_id: loopRuntime.get(id)?.currentTurnId ?? null,
      busy: sess?.isBusy() ?? false,
    })
  })

  // ── Send message (SSE) ──────────────────────────────────────────────

  v1.post("/loops/:id/messages", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    if (!(await loopExists(id))) {
      return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    }
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    if (meta.archived) return apiError(c, 400, "invalid_request_error", "loop_archived", "loop is archived")
    // A2A request = external agent driving this loop. Count as user activity
    // so gcIdleContainers won't reclaim it mid-request (the A2A caller is
    // still waiting on the SSE stream). Touch AFTER loopExists + ownership
    // checks — a stale/deleted loop id shouldn't pollute the lastActivityAt
    // map, and a forbidden caller must not keep another user's loop fresh.
    touchActivity(id)

    const body = await c.req.json().catch(() => ({}))
    const content = typeof body.content === "string" ? body.content : ""
    if (content.length > 1024 * 1024) return apiError(c, 400, "invalid_request_error", "content_too_large", "content exceeds 1 MB")

    // ── Image attachments (optional) ──
    const ALLOWED_MEDIA = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
    const MAX_IMAGE_BASE64_LEN = Math.ceil(10 * 1024 * 1024 * 4 / 3) // 10 MB raw → ~13.3 MB base64
    let images: ImageInput[] | undefined
    if (Array.isArray(body.images) && body.images.length > 0) {
      if (body.images.length > MAX_IMAGES_PER_MESSAGE) {
        return apiError(c, 400, "invalid_request_error", "too_many_images", `images exceeds ${MAX_IMAGES_PER_MESSAGE} per message`)
      }
      const parsed: ImageInput[] = []
      for (let i = 0; i < body.images.length; i++) {
        const raw = body.images[i]
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return apiError(c, 400, "invalid_request_error", "image_data_invalid", `images[${i}] must be an object`)
        }
        const mt = (raw as any).mediaType
        if (typeof mt !== "string" || !ALLOWED_MEDIA.has(mt)) {
          return apiError(c, 400, "invalid_request_error", "unsupported_media_type",
            `images[${i}].mediaType must be one of: ${[...ALLOWED_MEDIA].join(", ")}`)
        }
        const data = (raw as any).data
        if (typeof data !== "string" || data.length === 0) {
          return apiError(c, 400, "invalid_request_error", "image_data_invalid", `images[${i}].data required`)
        }
        if (data.length > MAX_IMAGE_BASE64_LEN) {
          return apiError(c, 400, "invalid_request_error", "image_too_large", `images[${i}] exceeds 10 MB`)
        }
        if (!BASE64_RE.test(data)) {
          return apiError(c, 400, "invalid_request_error", "image_data_invalid", `images[${i}].data is not valid base64`)
        }
        const filename = typeof (raw as any).filename === "string" ? (raw as any).filename : undefined
        parsed.push({ mediaType: mt as ImageInput["mediaType"], data, ...(filename ? { filename } : {}) })
      }
      images = parsed
    }

    if (!content && (!images || images.length === 0)) {
      return apiError(c, 400, "invalid_request_error", "missing_content", "content or images required")
    }
    const permissionMode: FrontendPermissionMode | undefined = isValidMode(body.permission_mode)
      ? body.permission_mode
      : undefined
    const executionPolicy = parseExecutionPolicy(body.execution_policy)
    const traceTurnId = typeof body.trace_turn_id === "string"
      && /^[A-Za-z0-9._:-]{1,160}$/.test(body.trace_turn_id)
      ? body.trace_turn_id
      : undefined
    if (body.trace_turn_id !== undefined && !traceTurnId) {
      return apiError(c, 400, "invalid_request_error", "trace_turn_id_invalid",
        "trace_turn_id must be 1 to 160 safe identifier characters")
    }

    // Idempotency check.
    sweepIdempotency()
    const idemKeyHeader = c.req.header("idempotency-key")
    const imagesSuffix = images ? "::" + images.map(i => i.mediaType + ":" + i.data.length).join("|") : ""
    const reqHash = hashRequest(content + imagesSuffix)
    let idemRecord: IdempotencyRecord | undefined
    if (idemKeyHeader) {
      if (idemKeyHeader.length > 256) {
        return apiError(c, 400, "invalid_request_error", "idempotency_key_too_long", "Idempotency-Key exceeds 256 chars")
      }
      const fullKey = idempotencyKey(userId, idemKeyHeader)
      idemRecord = idempotencyStore.get(fullKey)
      if (idemRecord && idemRecord.requestHash !== reqHash) {
        return apiError(c, 409, "conflict_error", "idempotency_key_reused",
          "Idempotency-Key was previously used with a different request body")
      }
      if (!idemRecord) {
        idemRecord = { userId, requestHash: reqHash, events: [], done: false, createdAt: Date.now() }
        idempotencyStore.set(fullKey, idemRecord)
      }
    }

    return streamSSE(c, async (stream) => {
      const session = getSession(id)
      const runtime = rt(id)
      const wasBusy = session.isBusy()

      // Emit (and replay-record) one event.
      const emit = async (ev: V1Event) => {
        idemRecord?.events.push(ev)
        await stream.writeSSE({ event: ev.event, data: JSON.stringify(ev.data) })
      }

      const isReplay = !!idemRecord && idemRecord.events.length > 0

      if (isReplay) {
        for (const ev of idemRecord!.events) {
          await stream.writeSSE({ event: ev.event, data: JSON.stringify(ev.data) })
        }
        if (idemRecord!.done) return
        // Still in progress — attach to live stream below; do NOT re-send content.
      } else {
        if (wasBusy) {
          await emit({ event: "queued", data: { position: session.getQueueLength() + 1 } })
        }
        const turnId = traceTurnId ?? genTurnId()
        runtime.currentTurnId = turnId
        runtime.currentTurnStartedAt = new Date().toISOString()
        runtime.currentAssistantText = ""
        await emit({ event: "started", data: { turn_id: turnId, cold_start: false } })
      }

      let closeFn: () => void = () => {}
      const closedPromise = new Promise<void>((resolve) => { closeFn = resolve })
      let closed = false
      const finishStream = () => {
        if (closed) return
        closed = true
        if (idemRecord) idemRecord.done = true
        closeFn()
      }

      const unsubscribe = session.onMessage((msg) => {
        if (closed) return
        // Gather every emit() promise for this message — when a terminal
        // event (done/interrupted/error) arrives, we MUST wait for all
        // SSE writes from the SAME batch to flush before calling
        // finishStream(). Otherwise streamSSE's finally{stream.close()}
        // races the pending writeSSE, and the client never sees `done`.
        const pending: Promise<void>[] = []
        const raw = sdkPassthrough(msg)
        if (raw) pending.push(emit(raw).catch(() => {}))
        let terminal = false
        for (const ev of mapSdkMessageToV1(msg, runtime)) {
          pending.push(emit(ev).catch(() => {}))
          if (ev.event === "done" || ev.event === "interrupted" || ev.event === "error") {
            terminal = true
          }
        }
        if (terminal) {
          Promise.all(pending).finally(() => finishStream())
        }
      })

      const heartbeat = setInterval(() => {
        if (!closed) stream.writeSSE({ event: "ping", data: "{}" }).catch(() => {})
      }, 15_000)

      if (!isReplay) {
        // A2A callers get a 60s IP-wait cap: their HTTP client typically
        // times out around then, and we'd waste the remaining 29min of the
        // 30min default waiting on a slot the client will never read. PTY/SDK
        // callers (front-end chat) go through session.ts's own sendUserText
        // without this arg and keep the 30min default.
        const a2aCallerContext = consumeA2ATurnCallerContext(traceTurnId)
        if (a2aCallerContext) {
          console.info(`[a2a] consumed caller context turn=${traceTurnId?.slice(0, 8) ?? "?"} staff_id=${a2aCallerContext.callerId ? "present" : "missing"}`)
        }
        session.sendUserText(content, permissionMode, images, executionPolicy, {
          ipWaitMs: 60_000,
          traceTurnId,
          authenticatedUserId: userId,
          authenticatedCallerId: a2aCallerContext?.callerId ?? undefined,
          a2aRequest: !!a2aCallerContext,
        }).catch(async (e: any) => {
          await emit({ event: "error", data: { code: "send_failed", message: e?.message ?? String(e) } })
          finishStream()
        })
      }

      stream.onAbort(() => { finishStream() })

      await closedPromise
      unsubscribe()
      clearInterval(heartbeat)
    })
  })

  // ── Watch events (read-only SSE) ────────────────────────────────────

  v1.get("/loops/:id/events", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canReadLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")

    return streamSSE(c, async (stream) => {
      const session = getSession(id)
      const runtime = rt(id)

      // Snapshot if a turn is currently running.
      if (session.isBusy() && runtime.currentTurnId) {
        await stream.writeSSE({
          event: "snapshot",
          data: JSON.stringify({
            turn_id: runtime.currentTurnId,
            assistant_text_so_far: runtime.currentAssistantText,
            pending_choice_id: runtime.pendingChoiceId ?? null,
          }),
        })
      }

      let closed = false
      const unsubscribe = session.onMessage((msg) => {
        if (closed) return
        const raw = sdkPassthrough(msg)
        if (raw) stream.writeSSE({ event: raw.event, data: JSON.stringify(raw.data) }).catch(() => {})
        for (const ev of mapSdkMessageToV1(msg, runtime)) {
          stream.writeSSE({ event: ev.event, data: JSON.stringify(ev.data) }).catch(() => {})
        }
      })

      const heartbeat = setInterval(() => {
        if (!closed) stream.writeSSE({ event: "ping", data: "{}" }).catch(() => {})
      }, 15_000)

      stream.onAbort(() => {
        closed = true
        unsubscribe()
        clearInterval(heartbeat)
      })

      // Block until client disconnects.
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (closed) {
            clearInterval(check)
            clearInterval(heartbeat)
            resolve()
          }
        }, 1000)
      })
    })
  })

  // ── Answer choice (permission / question) ───────────────────────────

  v1.post("/loops/:id/choices/:choiceId", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const choiceId = c.req.param("choiceId") ?? ""
    const toolUseId = choiceIdFromApi(choiceId)
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    // A2A answering a permission/question = active engagement. Refresh LRU.
    // Touch AFTER loopExists + ownership — see /messages endpoint for why.
    touchActivity(id)

    const body = await c.req.json().catch(() => ({}))
    const session = getSession(id)
    const runtime = rt(id)

    // Permission path
    if (typeof body.allow === "boolean") {
      const pending = session.hasPendingPermission(toolUseId)
      if (!pending) return apiError(c, 404, "not_found_error", "choice_not_found", "choice not pending")
      await session.answerPermission(toolUseId, body.allow)
      runtime.pendingChoiceId = undefined
      session.notifyListeners({ type: "choice_resolved", choice_id: choiceIdToApi(toolUseId), source: "api" })
      return c.body(null, 202)
    }

    // Question path
    if (body.answers && typeof body.answers === "object") {
      const pending = session.hasPendingQuestion(toolUseId)
      if (!pending) return apiError(c, 404, "not_found_error", "choice_not_found", "choice not pending")
      await session.answerQuestions(toolUseId, body.answers as Record<string, string>)
      runtime.pendingChoiceId = undefined
      session.notifyListeners({ type: "choice_resolved", choice_id: choiceIdToApi(toolUseId), source: "api" })
      return c.body(null, 202)
    }

    return apiError(c, 400, "invalid_request_error", "invalid_choice_payload",
      "expected { allow: bool } for permission or { answers: {...} } for question")
  })

  // ── Interrupt ───────────────────────────────────────────────────────

  v1.post("/loops/:id/interrupt", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    touchActivity(id) // user-initiated interrupt = active engagement (after existence + ownership checks)
    const session = getSession(id)
    const runtime = rt(id)
    const turnId = runtime.currentTurnId
    await session.interrupt()
    if (turnId) {
      session.notifyListeners({ type: "interrupted", turn_id: turnId })
    }
    return c.body(null, 202)
  })

  // ── Restore archived loop ───────────────────────────────────────────

  v1.post("/loops/:id/restore", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (meta.createdBy !== userId) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")
    if (!meta.archived) {
      return apiError(c, 400, "invalid_request_error", "not_archived", "loop is not archived")
    }
    const patched = await patchLoopMeta(id, { archived: false, archivedAt: null } as any)
    return c.json(metaToApi(patched!))
  })

  // ── Tool call detail (full input/output on demand) ──────────────────

  v1.get("/loops/:id/tools/:toolUseId", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")
    const toolUseId = c.req.param("toolUseId") ?? ""

    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canReadLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")

    // Search history for the matching tool_use (assistant) and tool_result (user) blocks.
    const sess = peekSession(id)
    const messages = sess ? await sess.getHistory() : await readHistoryFromDisk(id)

    let toolName: string | undefined
    let toolInput: unknown
    let toolOutput: unknown
    let toolOk: boolean | undefined
    let found = false

    for (const msg of messages) {
      const m = msg as any
      if (!m?.message?.content || !Array.isArray(m.message.content)) continue
      for (const block of m.message.content) {
        if (block?.type === "tool_use" && block.id === toolUseId) {
          toolName = block.name
          toolInput = block.input
          found = true
        }
        if (block?.type === "tool_result" && block.tool_use_id === toolUseId) {
          toolOutput = extractToolResultContent(block)
          toolOk = !block.is_error
          found = true
        }
      }
    }

    if (!found) {
      return apiError(c, 404, "not_found_error", "tool_not_found", "tool_use_id not found in history")
    }

    // Apply per-field byte limit for the query response.
    const inputStr = toolInput !== undefined ? (typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput)) : undefined
    const outputStr = toolOutput !== undefined ? (typeof toolOutput === "string" ? toolOutput : JSON.stringify(toolOutput)) : undefined
    const inputByteLen = inputStr ? Buffer.byteLength(inputStr, "utf8") : 0
    const outputByteLen = outputStr ? Buffer.byteLength(outputStr, "utf8") : 0
    const inputTrunc = inputByteLen > TOOL_QUERY_MAX_BYTES
    const outputTrunc = outputByteLen > TOOL_QUERY_MAX_BYTES

    return c.json({
      tool_use_id: toolUseId,
      tool: toolName ?? "unknown",
      input: inputTrunc ? Buffer.from(inputStr!, "utf8").subarray(0, TOOL_QUERY_MAX_BYTES).toString("utf8") + "…" : toolInput,
      output: outputTrunc ? Buffer.from(outputStr!, "utf8").subarray(0, TOOL_QUERY_MAX_BYTES).toString("utf8") + "…" : toolOutput,
      ok: toolOk,
      truncated: !!(inputTrunc || outputTrunc),
    })
  })

  // ── Profiles list ───────────────────────────────────────────────────

  v1.get("/profiles", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const entries = await listProfiles(userId)
    const profiles = await Promise.all(entries.map(async ({ name, tier }) => {
      const mdPath = tier === "personal"
        ? personalProfileClaudeMdPath(userId, name)
        : personalKnowledgeProfileClaudeMdPath(userId, name)
      const md = existsSync(mdPath) ? await readFile(mdPath, "utf8").catch(() => null) : null
      return { name, tier, description: extractProfileDescription(md) ?? undefined }
    }))
    return c.json({ profiles })
  })

  // ── Personal context: scoped files ──────────────────────────────────

  v1.get("/context/personal/files", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const root = personalDir(userId)
    const rawPath = normalizeApiPath(c.req.query("path") ?? "")
    if (rawPath && !isAllowedPersonalContextPath(rawPath, { directory: true })) {
      return apiError(c, 403, "permission_error", "path_not_allowed", "path is outside editable personal context")
    }
    const target = rawPath ? await safeScopedPath(root, rawPath) : root
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal context or symlink escape")

    type FileEntry = { path: string; name: string; type: "file" | "directory"; size: number; mtime: string }
    const files: FileEntry[] = []
    let count = 0

    async function pushEntry(fullPath: string, relPath: string): Promise<void> {
      if (count >= PERSONAL_CONTEXT_MAX_ENTRIES) return
      if (!isAllowedPersonalContextPath(relPath, { directory: true })) return
      const ls = await lstat(fullPath).catch(() => null)
      if (!ls || ls.isSymbolicLink()) return
      const type = ls.isDirectory() ? "directory" : "file"
      files.push({
        path: relPath,
        name: relPath.split("/").pop() || relPath,
        type,
        size: ls.size,
        mtime: ls.mtime.toISOString(),
      })
      count++
    }

    if (!rawPath) {
      for (const relPath of ["memory", ".loopat/.claude"]) {
        const fullPath = join(root, relPath)
        if (existsSync(fullPath)) await pushEntry(fullPath, relPath)
      }
      return c.json({ files, truncated: false })
    }

    const dirLs = await lstat(target).catch(() => null)
    if (!dirLs) return c.json({ files: [], truncated: false })
    if (dirLs.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be listed via API")
    if (!dirLs.isDirectory()) return apiError(c, 400, "invalid_request_error", "not_a_directory", "path is not a directory")

    async function walk(dir: string, depth: number): Promise<void> {
      if (depth > PERSONAL_CONTEXT_MAX_DEPTH || count >= PERSONAL_CONTEXT_MAX_ENTRIES) return
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (count >= PERSONAL_CONTEXT_MAX_ENTRIES) break
        if (entry.name === ".git" || entry.name === ".DS_Store" || entry.name === "node_modules") continue
        const fullPath = join(dir, entry.name)
        const relPath = relative(root, fullPath)
        await pushEntry(fullPath, relPath)
        if (entry.isDirectory()) await walk(fullPath, depth + 1)
      }
    }

    await walk(target, 0)
    return c.json({ files, truncated: count >= PERSONAL_CONTEXT_MAX_ENTRIES })
  })

  v1.get("/context/personal/files/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const rawPath = normalizeApiPath(rawWildcardPath(c, "/api/v1/context/personal/files/"))
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "file path required")
    if (!isAllowedPersonalContextPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_not_allowed", "path is outside editable personal context")
    }
    const root = personalDir(userId)
    const target = await safeScopedPath(root, rawPath)
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal context or symlink escape")
    const ls = await lstat(target).catch(() => null)
    if (!ls) return apiError(c, 404, "not_found_error", "file_not_found", "file not found")
    if (ls.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be read via API")
    if (!ls.isFile()) return apiError(c, 400, "invalid_request_error", "not_a_file", "path is not a file")
    if (ls.size > PERSONAL_CONTEXT_READ_MAX_BYTES) {
      return c.json({
        error: { type: "payload_error", code: "file_too_large", message: `file exceeds ${PERSONAL_CONTEXT_READ_MAX_BYTES} bytes` },
        size: ls.size,
      }, 413)
    }
    const buf = await readFile(target)
    if (buf.some((b, i) => i < 8192 && b === 0)) {
      return apiError(c, 400, "invalid_request_error", "binary_not_supported", "binary files are not readable via this endpoint")
    }
    return c.json({ path: rawPath, content: buf.toString("utf8"), encoding: "utf8", size: ls.size, truncated: false })
  })

  v1.put("/context/personal/files/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const rawPath = normalizeApiPath(rawWildcardPath(c, "/api/v1/context/personal/files/"))
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "file path required")
    if (!isAllowedPersonalContextPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_not_allowed", "path is outside editable personal context")
    }
    const body = await c.req.json().catch(() => ({}))
    const content = typeof body.content === "string" ? body.content : undefined
    if (content === undefined) return apiError(c, 400, "invalid_request_error", "missing_content", "JSON body must have 'content' string")
    if (Buffer.byteLength(content, "utf8") > PERSONAL_CONTEXT_WRITE_MAX_BYTES) {
      return apiError(c, 413, "payload_error", "content_too_large", `content exceeds ${PERSONAL_CONTEXT_WRITE_MAX_BYTES} bytes`)
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal context or symlink escape")
      const ls = existsSync(target) ? await lstat(target).catch(() => null) : null
      if (ls?.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "cannot write to symlink")
      if (ls?.isDirectory()) return apiError(c, 400, "invalid_request_error", "not_a_file", "path is a directory")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, "utf8")
      const message = typeof body.message === "string" && body.message.trim()
        ? body.message.trim()
        : `loopat: update personal context ${rawPath}${actorSuffix(c)}`
      const commit = await commitPersonalContextPath(userId, rawPath, message)
      const s = await stat(target).catch(() => null)
      return c.json({ ok: true, path: rawPath, size: s?.size ?? Buffer.byteLength(content, "utf8"), ...commit })
    })
  })

  v1.delete("/context/personal/files/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const rawPath = normalizeApiPath(rawWildcardPath(c, "/api/v1/context/personal/files/"))
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "file path required")
    if (!isAllowedPersonalContextPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_not_allowed", "path is outside editable personal context")
    }
    if (isProtectedPersonalContextRoot(rawPath)) {
      return apiError(c, 403, "permission_error", "path_not_allowed", "protected personal context root cannot be deleted")
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal context or symlink escape")
      const ls = await lstat(target).catch(() => null)
      if (!ls) return apiError(c, 404, "not_found_error", "file_not_found", "file not found")
      if (ls.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be deleted via API")
      if (ls.isDirectory()) {
        const entries = await readdir(target).catch(() => [])
        if (entries.length > 0) return apiError(c, 400, "invalid_request_error", "directory_not_empty", "directory is not empty")
      }
      await removeFileOrEmptyDir(target, ls.isDirectory())
      const message = `loopat: delete personal context ${rawPath}${actorSuffix(c)}`
      const commit = await commitPersonalContextPath(userId, rawPath, message)
      return c.json({ ok: true, path: rawPath, ...commit })
    })
  })

  v1.post("/context/personal/files/upload", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const formData = await c.req.formData()
    const file = formData.get("file")
    if (!(file instanceof File)) return apiError(c, 400, "invalid_request_error", "file_required", "multipart field 'file' required")
    const rawDir = normalizeApiPath(((formData.get("path") as string) ?? "memory") || "memory")
    const safeName = file.name.replace(/[/\\]/g, "_").replace(/^\.+/, "_")
    const rawPath = normalizeApiPath(rawDir ? `${rawDir}/${safeName}` : safeName)
    if (!isAllowedPersonalContextPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_not_allowed", "path is outside editable personal context")
    }
    const buf = await file.arrayBuffer()
    if (buf.byteLength > PERSONAL_CONTEXT_WRITE_MAX_BYTES) {
      return apiError(c, 413, "payload_error", "file_too_large", `file exceeds ${PERSONAL_CONTEXT_WRITE_MAX_BYTES} bytes`)
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal context or symlink escape")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, new Uint8Array(buf))
      const message = `loopat: upload personal context ${rawPath}${actorSuffix(c)}`
      const commit = await commitPersonalContextPath(userId, rawPath, message)
      return c.json({ ok: true, path: rawPath, size: buf.byteLength, ...commit }, 201)
    })
  })

  v1.post("/context/personal/folders", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const body = await c.req.json().catch(() => ({}))
    const rawPath = normalizeApiPath(typeof body.path === "string" ? body.path : "")
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "folder path required")
    if (!isAllowedPersonalContextPath(rawPath, { directory: true })) {
      return apiError(c, 403, "permission_error", "path_not_allowed", "path is outside editable personal context")
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal context or symlink escape")
      await mkdir(target, { recursive: true })
      return c.json({ ok: true, path: rawPath }, 201)
    })
  })

  v1.get("/context/personal/sync/status", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    return c.json(await personalContextStatus(userId))
  })

  v1.post("/context/personal/sync/pull", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const body = await c.req.json().catch(() => ({}))
    const r = await pullPersonalFromRemote(userId, { force: !!body.force })
    if (!r.ok) {
      const status: Record<string, unknown> = { ok: false, message: sanitizeGitText(r.error) }
      if (r.conflict) { status.conflict = true; status.files = r.files }
      if (r.needsStash) status.needsStash = true
      return c.json(status, (r.conflict || r.needsStash) ? 409 : 400)
    }
    return c.json({ ok: true, message: r.message })
  })

  v1.post("/context/personal/sync/push", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const r = await pushPersonalToRemote(userId)
    if (!r.ok) {
      const status: Record<string, unknown> = { ok: false, message: sanitizeGitText(r.error) }
      if (r.conflict) { status.conflict = true; status.files = r.files }
      if (r.needsPull) status.needsPull = true
      return c.json(status, (r.conflict || r.needsPull) ? 409 : 400)
    }
    return c.json({ ok: true, message: r.message })
  })

  // ── Workdir: list files ─────────────────────────────────────────────

  v1.get("/loops/:id/workdir", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")

    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canReadLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")

    const root = loopWorkdir(id)
    if (!existsSync(root)) return c.json({ files: [] })

    type FileEntry = { path: string; type: "file" | "directory" | "symlink"; size: number; mtime: string }
    const files: FileEntry[] = []
    let count = 0

    async function walk(dir: string, depth: number): Promise<void> {
      if (depth > WORKDIR_MAX_DEPTH || count >= WORKDIR_MAX_ENTRIES) return
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (count >= WORKDIR_MAX_ENTRIES) break
        if (entry.name.startsWith(".")) continue  // skip hidden
        const fullPath = join(dir, entry.name)
        const relPath = relative(root, fullPath)
        let entryType: "file" | "directory" | "symlink" = "file"
        let size = 0
        let mtime = ""
        try {
          const s = await lstat(fullPath)
          if (s.isSymbolicLink()) entryType = "symlink"
          else if (s.isDirectory()) entryType = "directory"
          size = s.size
          mtime = s.mtime.toISOString()
        } catch {
          continue
        }
        files.push({ path: relPath, type: entryType, size, mtime })
        count++
        if (entryType === "directory") {
          await walk(fullPath, depth + 1)
        }
      }
    }

    await walk(root, 0)
    return c.json({ files, truncated: count >= WORKDIR_MAX_ENTRIES })
  })

  // ── Workdir: read file ──────────────────────────────────────────────

  v1.get("/loops/:id/workdir/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")

    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canReadLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_owner", "not your loop")

    // Wildcard param: everything after /workdir/
    const rawPath = rawWildcardPath(c, `/api/v1/loops/${c.req.param("id")}/workdir/`)
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "missing_path", "file path required")

    const root = loopWorkdir(id)
    const target = await safeScopedPath(root, rawPath)
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside workdir or symlink escape")
    if (!existsSync(target)) {
      return apiError(c, 404, "not_found_error", "file_not_found", "file not found")
    }

    // lstat doesn't follow symlinks — final check for the target itself.
    const ls = await lstat(target).catch(() => null)
    if (!ls) return apiError(c, 404, "not_found_error", "file_not_found", "file not found")
    if (ls.isSymbolicLink()) {
      return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be read via API")
    }
    if (ls.isDirectory()) {
      return apiError(c, 400, "invalid_request_error", "not_a_file", "path is a directory, use the list endpoint")
    }
    if (ls.size > WORKDIR_READ_MAX_BYTES) {
      return c.json({
        error: { type: "payload_error", code: "file_too_large", message: `file exceeds ${WORKDIR_READ_MAX_BYTES} bytes` },
        size: ls.size,
      }, 413)
    }

    // Try text first; fall back to base64 for binary.
    const buf = await readFile(target)
    const isText = !buf.some((b, i) => i < 8192 && b === 0)
    if (isText) {
      return c.json({ content: buf.toString("utf8"), encoding: "utf8", size: ls.size })
    }
    return c.json({ content: buf.toString("base64"), encoding: "base64", size: ls.size })
  })

  // ── Workdir: upload file (multipart) ────────────────────────────────

  v1.post("/loops/:id/workdir/upload", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")

    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    if (meta.archived) return apiError(c, 400, "invalid_request_error", "loop_archived", "loop is archived")

    const formData = await c.req.formData()
    const file = formData.get("file")
    if (!(file instanceof File)) {
      return apiError(c, 400, "invalid_request_error", "file_required", "multipart field 'file' required")
    }

    // Optional target directory (relative to workdir root).
    const rawDir = (formData.get("path") as string) ?? ""
    const root = loopWorkdir(id)
    // Use safeScopedPath for the target directory (write case — dir may or may not exist).
    const targetDir = rawDir
      ? await safeScopedPath(root, rawDir)
      : root
    if (!targetDir) return apiError(c, 403, "permission_error", "path_escape", "path outside workdir or symlink escape")

    // Sanitize filename: strip path separators and dangerous prefixes.
    const safeName = file.name.replace(/[/\\]/g, "_").replace(/^\.+/, "_")
    const filePath = join(targetDir, safeName)
    // Final check: the full file path must be inside root.
    if (!filePath.startsWith(root + "/")) {
      return apiError(c, 403, "permission_error", "path_escape", "filename escapes workdir")
    }

    const buf = await file.arrayBuffer()
    if (buf.byteLength > WORKDIR_WRITE_MAX_BYTES) {
      return apiError(c, 413, "payload_error", "file_too_large", `file exceeds ${WORKDIR_WRITE_MAX_BYTES} bytes`)
    }

    await mkdir(targetDir, { recursive: true })
    await writeFile(filePath, new Uint8Array(buf))

    return c.json({ ok: true, path: relative(root, filePath), size: buf.byteLength }, 201)
  })

  // ── Workdir: write text file ────────────────────────────────────────

  v1.put("/loops/:id/workdir/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")

    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    if (meta.archived) return apiError(c, 400, "invalid_request_error", "loop_archived", "loop is archived")

    const rawPath = rawWildcardPath(c, `/api/v1/loops/${c.req.param("id")}/workdir/`)
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "missing_path", "file path required")

    const root = loopWorkdir(id)
    const target = await safeScopedPath(root, rawPath)
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside workdir or symlink escape")

    // Block symlinks at the target itself.
    if (existsSync(target)) {
      const ls = await lstat(target).catch(() => null)
      if (ls?.isSymbolicLink()) {
        return apiError(c, 403, "permission_error", "symlink_blocked", "cannot write to symlink")
      }
    }

    const body = await c.req.json().catch(() => ({}))
    const content = typeof body.content === "string" ? body.content : undefined
    if (content === undefined) {
      return apiError(c, 400, "invalid_request_error", "missing_content", "JSON body must have 'content' string")
    }
    if (Buffer.byteLength(content, "utf8") > WORKDIR_WRITE_MAX_BYTES) {
      return apiError(c, 413, "payload_error", "content_too_large", `content exceeds ${WORKDIR_WRITE_MAX_BYTES} bytes`)
    }

    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, "utf8")

    const s = await stat(target).catch(() => null)
    return c.json({ ok: true, path: relative(root, target), size: s?.size ?? content.length })
  })

  // ── Workdir: delete file ──────────────────────────────────────────────

  v1.delete("/loops/:id/workdir/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")

    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    if (meta.archived) return apiError(c, 400, "invalid_request_error", "loop_archived", "loop is archived")

    const rawPath = rawWildcardPath(c, `/api/v1/loops/${c.req.param("id")}/workdir/`)
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "missing_path", "file path required")

    const root = loopWorkdir(id)
    const target = await safeScopedPath(root, rawPath)
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside workdir or symlink escape")

    const ls = await lstat(target).catch(() => null)
    if (!ls) return apiError(c, 404, "not_found_error", "file_not_found", "file not found")
    if (ls.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be deleted via API")

    if (ls.isDirectory()) {
      const entries = await readdir(target).catch(() => [])
      if (entries.length > 0) return apiError(c, 400, "invalid_request_error", "directory_not_empty", "directory is not empty")
    }
    await removeFileOrEmptyDir(target, ls.isDirectory())
    return c.json({ ok: true, path: relative(root, target) })
  })

  // ── Workdir: create folder ────────────────────────────────────────────

  v1.post("/loops/:id/workdir/folder", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const id = loopIdFromApi(c.req.param("id") ?? "")

    const meta = await getLoop(id)
    if (!meta) return apiError(c, 404, "not_found_error", "loop_not_found", "loop not found")
    if (!canDriveLoop(meta, userId)) return apiError(c, 403, "permission_error", "not_loop_driver", `only driver (${effectiveDriver(meta)}) can write`)
    if (meta.archived) return apiError(c, 400, "invalid_request_error", "loop_archived", "loop is archived")

    const body = await c.req.json().catch(() => ({}))
    const rawPath = normalizeApiPath(typeof body.path === "string" ? body.path : "")
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "missing_path", "folder path required")

    const root = loopWorkdir(id)
    const target = await safeScopedPath(root, rawPath)
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside workdir or symlink escape")

    await mkdir(target, { recursive: true })
    return c.json({ ok: true, path: relative(root, target) }, 201)
  })

  // ── Personal-full: list files ─────────────────────────────────────────
  //
  // Unlike /context/personal (allowlist), personal-full exposes all personal
  // files except .git/**, .loopat/vault/**, .loopat/vaults/**.

  v1.get("/context/personal-full/files", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const root = personalDir(userId)
    const rawPath = normalizeApiPath(c.req.query("path") ?? "")
    if (rawPath && isBlockedPersonalFullPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_blocked", "path is blocked")
    }
    const target = rawPath ? await safeScopedPath(root, rawPath) : root
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal directory or symlink escape")

    type FileEntry = { path: string; name: string; type: "file" | "directory"; size: number; mtime: string }
    const files: FileEntry[] = []
    let count = 0

    const dirLs = await lstat(target).catch(() => null)
    if (!dirLs) return c.json({ files: [], truncated: false })
    if (dirLs.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be listed via API")
    if (!dirLs.isDirectory()) return apiError(c, 400, "invalid_request_error", "not_a_directory", "path is not a directory")

    async function walk(dir: string, depth: number): Promise<void> {
      if (depth > PERSONAL_CONTEXT_MAX_DEPTH || count >= PERSONAL_CONTEXT_MAX_ENTRIES) return
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (count >= PERSONAL_CONTEXT_MAX_ENTRIES) break
        const fullPath = join(dir, entry.name)
        const relPath = relative(root, fullPath)
        // Skip blocked paths — entire subtree
        if (isBlockedPersonalFullPath(relPath)) continue
        const ls = await lstat(fullPath).catch(() => null)
        if (!ls || ls.isSymbolicLink()) continue
        const type = ls.isDirectory() ? "directory" : "file"
        files.push({
          path: relPath,
          name: entry.name,
          type,
          size: ls.size,
          mtime: ls.mtime.toISOString(),
        })
        count++
        if (type === "directory") await walk(fullPath, depth + 1)
      }
    }

    await walk(target, 0)
    return c.json({ files, truncated: count >= PERSONAL_CONTEXT_MAX_ENTRIES })
  })

  // ── Personal-full: read file ──────────────────────────────────────────

  v1.get("/context/personal-full/files/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const rawPath = normalizeApiPath(rawWildcardPath(c, "/api/v1/context/personal-full/files/"))
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "file path required")
    if (isBlockedPersonalFullPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_blocked", "path is blocked")
    }
    const root = personalDir(userId)
    const target = await safeScopedPath(root, rawPath)
    if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal directory or symlink escape")
    const ls = await lstat(target).catch(() => null)
    if (!ls) return apiError(c, 404, "not_found_error", "file_not_found", "file not found")
    if (ls.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be read via API")
    if (!ls.isFile()) return apiError(c, 400, "invalid_request_error", "not_a_file", "path is not a file")
    if (ls.size > PERSONAL_CONTEXT_READ_MAX_BYTES) {
      return c.json({
        error: { type: "payload_error", code: "file_too_large", message: `file exceeds ${PERSONAL_CONTEXT_READ_MAX_BYTES} bytes` },
        size: ls.size,
      }, 413)
    }
    const buf = await readFile(target)
    const isText = !buf.some((b, i) => i < 8192 && b === 0)
    if (isText) {
      return c.json({ path: rawPath, content: buf.toString("utf8"), encoding: "utf8", size: ls.size, truncated: false })
    }
    return c.json({ path: rawPath, content: buf.toString("base64"), encoding: "base64", size: ls.size, truncated: false })
  })

  // ── Personal-full: write file ─────────────────────────────────────────

  v1.put("/context/personal-full/files/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const rawPath = normalizeApiPath(rawWildcardPath(c, "/api/v1/context/personal-full/files/"))
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "file path required")
    if (isBlockedPersonalFullPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_blocked", "path is blocked")
    }
    const body = await c.req.json().catch(() => ({}))
    const content = typeof body.content === "string" ? body.content : undefined
    if (content === undefined) return apiError(c, 400, "invalid_request_error", "missing_content", "JSON body must have 'content' string")
    if (Buffer.byteLength(content, "utf8") > PERSONAL_CONTEXT_WRITE_MAX_BYTES) {
      return apiError(c, 413, "payload_error", "content_too_large", `content exceeds ${PERSONAL_CONTEXT_WRITE_MAX_BYTES} bytes`)
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal directory or symlink escape")
      const ls = existsSync(target) ? await lstat(target).catch(() => null) : null
      if (ls?.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "cannot write to symlink")
      if (ls?.isDirectory()) return apiError(c, 400, "invalid_request_error", "not_a_file", "path is a directory")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, "utf8")
      const message = typeof body.message === "string" && body.message.trim()
        ? body.message.trim()
        : `loopat: update personal ${rawPath}${actorSuffix(c)}`
      const commit = await commitPersonalContextPath(userId, rawPath, message)
      const s = await stat(target).catch(() => null)
      return c.json({ ok: true, path: rawPath, size: s?.size ?? Buffer.byteLength(content, "utf8"), ...commit })
    })
  })

  // ── Personal-full: delete file ────────────────────────────────────────

  v1.delete("/context/personal-full/files/*", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const rawPath = normalizeApiPath(rawWildcardPath(c, "/api/v1/context/personal-full/files/"))
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "file path required")
    if (isBlockedPersonalFullPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_blocked", "path is blocked")
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal directory or symlink escape")
      const ls = await lstat(target).catch(() => null)
      if (!ls) return apiError(c, 404, "not_found_error", "file_not_found", "file not found")
      if (ls.isSymbolicLink()) return apiError(c, 403, "permission_error", "symlink_blocked", "symlinks cannot be deleted via API")
      if (ls.isDirectory()) {
        const entries = await readdir(target).catch(() => [])
        if (entries.length > 0) return apiError(c, 400, "invalid_request_error", "directory_not_empty", "directory is not empty")
      }
      await removeFileOrEmptyDir(target, ls.isDirectory())
      const message = `loopat: delete personal ${rawPath}${actorSuffix(c)}`
      const commit = await commitPersonalContextPath(userId, rawPath, message)
      return c.json({ ok: true, path: rawPath, ...commit })
    })
  })

  // ── Personal-full: upload file ────────────────────────────────────────

  v1.post("/context/personal-full/files/upload", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const formData = await c.req.formData()
    const file = formData.get("file")
    if (!(file instanceof File)) return apiError(c, 400, "invalid_request_error", "file_required", "multipart field 'file' required")
    const rawDir = normalizeApiPath(((formData.get("path") as string) ?? "") || "")
    const safeName = file.name.replace(/[/\\]/g, "_").replace(/^\.+/, "_")
    const rawPath = normalizeApiPath(rawDir ? `${rawDir}/${safeName}` : safeName)
    if (isBlockedPersonalFullPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_blocked", "path is blocked")
    }
    if (rawDir && isBlockedPersonalFullPath(rawDir)) {
      return apiError(c, 403, "permission_error", "path_blocked", "target directory is blocked")
    }
    const buf = await file.arrayBuffer()
    if (buf.byteLength > PERSONAL_CONTEXT_WRITE_MAX_BYTES) {
      return apiError(c, 413, "payload_error", "file_too_large", `file exceeds ${PERSONAL_CONTEXT_WRITE_MAX_BYTES} bytes`)
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal directory or symlink escape")
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, new Uint8Array(buf))
      const message = `loopat: upload personal ${rawPath}${actorSuffix(c)}`
      const commit = await commitPersonalContextPath(userId, rawPath, message)
      return c.json({ ok: true, path: rawPath, size: buf.byteLength, ...commit }, 201)
    })
  })

  // ── Personal-full: create folder ──────────────────────────────────────

  v1.post("/context/personal-full/folders", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const body = await c.req.json().catch(() => ({}))
    const rawPath = normalizeApiPath(typeof body.path === "string" ? body.path : "")
    if (!rawPath) return apiError(c, 400, "invalid_request_error", "path_required", "folder path required")
    if (isBlockedPersonalFullPath(rawPath)) {
      return apiError(c, 403, "permission_error", "path_blocked", "path is blocked")
    }
    return withPersonalRepoLock(userId, async () => {
      const root = personalDir(userId)
      const target = await safeScopedPath(root, rawPath)
      if (!target) return apiError(c, 403, "permission_error", "path_escape", "path outside personal directory or symlink escape")
      await mkdir(target, { recursive: true })
      return c.json({ ok: true, path: rawPath }, 201)
    })
  })

  // ── Personal-full: sync (shares logic with personal context) ──────────

  v1.get("/context/personal-full/sync/status", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    return c.json(await personalContextStatus(userId))
  })

  v1.post("/context/personal-full/sync/pull", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const body = await c.req.json().catch(() => ({}))
    const r = await pullPersonalFromRemote(userId, { force: !!body.force })
    if (!r.ok) {
      const status: Record<string, unknown> = { ok: false, message: sanitizeGitText(r.error) }
      if (r.conflict) { status.conflict = true; status.files = r.files }
      if (r.needsStash) status.needsStash = true
      return c.json(status, (r.conflict || r.needsStash) ? 409 : 400)
    }
    return c.json({ ok: true, message: r.message })
  })

  v1.post("/context/personal-full/sync/push", requireApiAuth, async (c) => {
    const userId = c.get("userId") as string
    const r = await pushPersonalToRemote(userId)
    if (!r.ok) {
      const status: Record<string, unknown> = { ok: false, message: sanitizeGitText(r.error) }
      if (r.conflict) { status.conflict = true; status.files = r.files }
      if (r.needsPull) status.needsPull = true
      return c.json(status, (r.conflict || r.needsPull) ? 409 : 400)
    }
    return c.json({ ok: true, message: r.message })
  })

  return v1
}
