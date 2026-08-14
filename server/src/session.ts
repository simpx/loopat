import { query, type Query, type SDKMessage, type SDKUserMessage, type PermissionMode as SdkPermissionMode, type PostToolUseFailureHookInput, type PostToolUseHookInput, type PreToolUseHookInput, type StopHookInput } from "@anthropic-ai/claude-agent-sdk"
import type { WSContext } from "hono/ws"
import { appendFile, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises"
import { createWriteStream, mkdirSync, existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { loopClaudeDir, loopContextKnowledge, loopDir, loopHistoryPath, personalSkillsDir, workspaceTeamSkillsDir } from "./paths"
import { appendLoopUsage, appendLoopUsageClear, insertUsageDb, type UsageEntry } from "./usage"
import { resolveSandboxClaudeBinary } from "./claude-binary"
import { loadConfig, loadPersonalConfig, parseDefault, getModelByTier, pickProvider, pickProviderBySource, type ProviderConfig, type ProviderSource } from "./config"
import { buildLoopatAppend } from "./system-prompt"
import { composeLoopClaudeConfig, writeLoopSettings } from "./compose"
import { ensureLoopPluginsInstalled, lookupPluginInstallPath, BUILTIN_LOOPAT_PLUGIN_PATH } from "./plugin-installer"
import { effectiveDriver, getLoop, loopEphemeralPorts, patchLoopMeta } from "./loops"
import { spawn as nodeSpawn } from "node:child_process"
import { ensureContainer, buildPodmanExecArgs, buildSdkClaudeCommand, killSdkClaudeInContainer, killStaleSdkClaude, sdkClaudePidfile, sdkClaudePidfilePrefix, buildLoopEnv, markActive, markInactive, registerActivityLivenessCheck, registerBusyChecker, touchActivity, clearLastActivity, V_LOOP_WORKDIR, V_LOOP_CLAUDE } from "./podman"
import { startLoopGateway, type LoopGateway } from "./egress-gateway"
import { updateLoopStatus, queueLoopStatusDelta, setLoopPhase, getLoopPhase } from "./loop-status"
import { tracer, withSpan } from "./tracer"
import { recordEvent, classifyToolUse, updateToolResult } from "./tool-events"
import { SpanStatusCode, type Span } from "@opentelemetry/api"
import { maybeAutoName } from "./auto-name"
import {
  A2A_POLICY_NO_PROGRESS_CODE,
  executionPolicyDenial,
  isDocumentationLookupMiss,
  isKnowledgeReader,
  isToolResultReader,
  requiresRemediationKnowledgeLookup,
  shouldBreakAfterPolicyDenial,
  toolCapability,
  type TurnExecutionPolicy,
} from "./turn-execution-policy"
import {
  findCuratedKnowledgeEvidence,
  prependCuratedKnowledgeEvidence,
} from "./a2a-knowledge-evidence"
import {
  buildPtuTraceTriageContext,
  ensurePtuApiRequestTimeBounds,
  extractPtuTraceEventEpoch,
  isCanonicalPtuApiRequestQueryInput,
  PTU_TRACE_TRIAGE_INSTRUCTIONS,
} from "./a2a-ptu-triage"
import {
  A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE,
  requiredCapabilityPreflightFailure,
} from "./mcp-capability-preflight"
import {
  a2aUniTraceCallerDenial,
  callerIdFromLoopBinding,
  isValidEmployeeId,
  LOOP_CALLER_ID_MISMATCH_CODE,
  LOOPAT_CALLER_ID_HEADER,
  prepareMcpServersForCaller,
  resolveLoopCallerBinding,
  resolveAuthenticatedCallerId,
} from "./caller-identity"
import { migrateDeprecatedSpectrumMcpServer } from "./mcp-server-migrations"
import { A2A_CI_TOOLCHAIN_UNAVAILABLE_CODE, isManagedModelctlWorkspaceId } from "./managed-modelctl"

// Tests override LOOPAT_CLAUDE_BIN to point at a mock binary (a script that
// reads stream-json from stdin and writes canned messages back) so we can
// exercise the full chat pipeline without burning real API credits.
// Resolved lazily — each spawn re-reads the env var so the full-suite test
// run, where module load order isn't guaranteed, sees the test's override
// even if session.ts was imported earlier with the env var unset.
// The AI runs inside the linux sandbox, so it needs the linux claude binary
// (resolveSandboxClaudeBinary) — on a linux host that's the host claude; on a
// darwin/win host it's the linux binary postinstall fetched into sandbox-claude.
function getClaudeBinary(): string {
  return process.env.LOOPAT_CLAUDE_BIN || resolveSandboxClaudeBinary()
}
const DEBUG = !!process.env.LOOPAT_DEBUG || !!process.env.LOOPAT_DEBUG_SPAWN

async function ptuTraceEpochFromToolResponse(value: unknown, loopId: string): Promise<number | undefined> {
  const direct = extractPtuTraceEventEpoch(value)
  if (direct !== undefined) return direct

  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  const virtualPrefix = `/loopat/loop/${loopId}/`
  const start = text.indexOf(virtualPrefix)
  if (start < 0) return undefined
  const rawVirtualPath = text.slice(start).split(/\s/, 1)[0] ?? ""
  const virtualPath = rawVirtualPath.replace(/[.,;:'"\])}]+$/g, "")
  const relativePath = virtualPath.slice(virtualPrefix.length)
  const pathParts = relativePath.split("/")
  if (
    !relativePath.startsWith(".claude/projects/")
    || !relativePath.includes("/tool-results/")
    || !/trace_request/i.test(pathParts.at(-1) ?? "")
    || pathParts.some((part) => !part || part === "." || part === "..")
  ) return undefined

  try {
    const content = await readFile(join(loopDir(loopId), relativePath), "utf8")
    if (Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024) return undefined
    return extractPtuTraceEventEpoch(content)
  } catch {
    return undefined
  }
}

export function isExpectedSdkCleanupError(
  resultReceived: boolean,
  endTurnReceived: boolean,
  message: string,
): boolean {
  if (resultReceived) return true
  if (!endTurnReceived) return false
  return (
    /exited with code (?:137|143)\b/.test(message) ||
    /terminated by signal (?:SIGTERM|SIGKILL)\b/.test(message) ||
    /aborted by user/.test(message)
  )
}

export interface LoopSessionBusyState {
  consuming: boolean
  generating: boolean
  queueDepth: number
  queueProcessing: boolean
}

export function isLoopSessionBusyState(state: LoopSessionBusyState): boolean {
  return state.consuming || state.generating || state.queueDepth > 0 || state.queueProcessing
}

const MCP_ENV_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g

export function expandMcpServerEnvRefs(value: unknown, env: Record<string, string | undefined>): unknown {
  if (typeof value === "string") {
    if (!value.includes("${")) return value
    return value.replace(MCP_ENV_REF_RE, (_match, name: string, fallback?: string) => env[name] ?? fallback ?? "")
  }
  if (Array.isArray(value)) return value.map((item) => expandMcpServerEnvRefs(item, env))
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, expandMcpServerEnvRefs(v, env)]),
    )
  }
  return value
}

function parseSkillDescription(content: string): string | undefined {
  const fm = content.match(/^---\s*\n([\s\S]*?)\n---/)
  if (!fm) return undefined
  const desc = fm[1].match(/^description:\s*(.+)$/m)
  return desc ? desc[1].trim() : undefined
}

async function readSkillDescription(skillsDir: string, skillName: string): Promise<string> {
  try {
    const content = await readFile(join(skillsDir, skillName, "SKILL.md"), "utf-8")
    return parseSkillDescription(content) ?? ""
  } catch {
    return ""
  }
}

// pickProvider moved to config.ts to avoid circular deps (podman.ts also needs it).
// Re-exported here for backward compat with tests that import from session.
export { pickProvider } from "./config"

function resolveContextWindow(p: ProviderConfig, modelId?: string): number {
  const model = modelId ? p.models.find(m => m.id === modelId) : undefined
  // [1m] suffix is the primary mechanism (CC binary NCi path).
  if ((model?.id ?? modelId)?.endsWith("[1m]")) return 1_000_000
  // Fallback: legacy maxContextTokens field (backward-compat).
  if (model?.maxContextTokens && model.maxContextTokens > 0) return model.maxContextTokens
  if (p.maxContextTokens && p.maxContextTokens > 0) return p.maxContextTokens
  return 200_000
}

export function handleEnsureContainerProgress(
  loopId: string,
  building: { value: boolean },
  msg: string,
): void {
  if (!building.value && getLoopPhase(loopId) !== "waiting") {
    building.value = true
    setLoopPhase(loopId, "preparing")
  }
  updateLoopStatus(loopId, msg)
}

/** Subset of SDK PermissionMode that the frontend sends. */
export const VALID_MODES = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"] as const
export type FrontendPermissionMode = (typeof VALID_MODES)[number]

export function isValidMode(m: unknown): m is FrontendPermissionMode {
  return typeof m === "string" && (VALID_MODES as readonly string[]).includes(m)
}

function maskEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    if (/key|token|secret|password/i.test(k)) {
      out[k] = v ? `<set len=${v.length}>` : "<empty>"
    } else {
      out[k] = v
    }
  }
  return out
}

function pushIterable<T>() {
  const queue: T[] = []
  let resolver: ((v: IteratorResult<T>) => void) | null = null
  let done = false

  const iter: AsyncIterableIterator<T> = {
    [Symbol.asyncIterator]() {
      return this
    },
    next(): Promise<IteratorResult<T>> {
      if (queue.length > 0) {
        return Promise.resolve({ value: queue.shift()!, done: false })
      }
      if (done) {
        return Promise.resolve({ value: undefined as any, done: true })
      }
      return new Promise((r) => {
        resolver = r
      })
    },
    return(value?: any): Promise<IteratorResult<T>> {
      done = true
      return Promise.resolve({ value, done: true })
    },
  }

  return {
    push(v: T) {
      if (done) return
      if (resolver) {
        const r = resolver
        resolver = null
        r({ value: v, done: false })
      } else {
        queue.push(v)
      }
    },
    end() {
      done = true
      if (resolver) {
        const r = resolver
        resolver = null
        r({ value: undefined as any, done: true })
      }
    },
    iter,
  }
}

async function hasPriorSdkSession(loopId: string): Promise<boolean> {
  const projectsDir = join(loopClaudeDir(loopId), "projects")
  try {
    const projects = await readdir(projectsDir)
    for (const p of projects) {
      const files = await readdir(join(projectsDir, p))
      if (files.some((f) => f.endsWith(".jsonl"))) return true
    }
  } catch {}
  return false
}

type SubscriberState = { pending: any[] | null }

interface AskQuestionPending {
  toolUseID: string
  questions: Array<{
    question: string
    header: string
    options: Array<{ label: string; description: string }>
    multiSelect: boolean
  }>
  resolve: (result: { behavior: 'allow'; updatedInput: Record<string, unknown> }) => void
  reject: (err: Error) => void
}

interface PermissionPending {
  toolUseID: string
  toolName: string
  promptMsg: Record<string, unknown>
  resolve: (result: PermissionResult) => void
  reject: (err: Error) => void
}

type PermissionResult = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }

/** Tools that are always safe (read-only) — auto-allowed in every mode. */
const SAFE_TOOLS = new Set([
  "Read", "Grep", "Glob", "WebSearch", "WebFetch",
  "TaskOutput", "CronList", "TodoWrite",
  "EnterPlanMode", "ExitPlanMode",
])

/** Tools that edit files — auto-allowed in acceptEdits mode. */
const EDIT_TOOLS = new Set(["Write", "Edit", "NotebookEdit"])

export function isA2ARestrictedSlsTool(toolName: string): boolean {
  const t = toolName.toLowerCase()
  return t.startsWith("mcp__spectrum-mcp__") && t.includes("sls")
}

const IDLE_TIMEOUT_MS = Number(process.env.LOOPAT_SESSION_IDLE_MS) || 5 * 60 * 1000

/** Hard ceiling on a single turn. A turn whose upstream hangs (gateway /
 *  model API stall with no timeout) leaves `consuming` true forever — the
 *  session then never idle-destroys, its "sdk" activity source never
 *  releases, the container never idle-stops, and its CNI IP is never returned.
 *  Genuine long agentic turns stream messages continuously and finish well
 *  under this. */
const TURN_TIMEOUT_MS = Number(process.env.LOOPAT_TURN_TIMEOUT_MS) || 4 * 60 * 60 * 1000
/** After a watchdog interrupt, how long to wait for the turn to unwind on
 *  its own before force-destroying the session. */
const TURN_TIMEOUT_KILL_GRACE_MS = 60 * 1000

/** Image attached to a queued/incoming user message. Mirrors Anthropic's
 *  Base64ImageSource so we can pass it straight to the SDK. */
export type ImageInput = {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"
  data: string
  filename?: string
}

/** Maximum number of images per user message — shared across v1 API, WS
 *  handler, and (as a number literal) the frontend Composer. Keep in sync
 *  with the OpenAPI spec (api-v1-openapi.ts). */
export const MAX_IMAGES_PER_MESSAGE = 5

/** Regex for validating base64-encoded strings (RFC 4648 alphabet + padding). */
export const BASE64_RE = /^[A-Za-z0-9+\/]*={0,2}$/

type QueuedMessage = {
  text: string
  permissionMode?: SdkPermissionMode
  images?: ImageInput[]
  executionPolicy?: TurnExecutionPolicy
  traceTurnId?: string
  authenticatedUserId?: string
  authenticatedCallerId?: string
  a2aRequest?: boolean
}

export type SendUserTextOptions = {
  ipWaitMs?: number
  traceTurnId?: string
  authenticatedUserId?: string
  authenticatedCallerId?: string
  a2aRequest?: boolean
}

export type LoopSessionMessageListener = (msg: any) => void

/** Claude (Anthropic-native) vs everything else. Non-Claude providers in this
 *  deploy are reached through an OpenAI-compatible gateway (e.g. bailian),
 *  whose Anthropic→OpenAI conversion is what makes thinking blocks fail
 *  signature checks and tool_result images become invalid (see below). Mirror
 *  the same heuristic the frontend ModelSelector uses. */
export function isClaudeModelId(id: string | undefined | null): boolean {
  return !!id && id.toLowerCase().startsWith("claude")
}

/** Drop thinking / redacted_thinking items from a message content array.
 *  Returns the filtered content + how many items were removed. */
export function stripThinkingFromContent(content: any[]): { content: any[]; removed: number } {
  const filtered = content.filter((c: any) => c?.type !== "thinking" && c?.type !== "redacted_thinking")
  return { content: filtered, removed: content.length - filtered.length }
}

/** Drop image items from a message content array — both top-level (user-
 *  attached images) and images nested inside a tool_result block (e.g. Read
 *  reading a PNG). Non-Claude gateways route through OpenAI-compat, where an
 *  image inside a role:tool message is rejected ("Unexpected item type in
 *  content" / InvalidParameter), and text-only models can't use vision anyway.
 *  An emptied tool_result keeps a text placeholder so the turn stays valid. */
export function stripImagesFromContent(content: any[]): { content: any[]; removed: number } {
  let removed = 0
  const mapped = content.map((c: any) => {
    if (c?.type === "tool_result" && Array.isArray(c.content)) {
      const inner = c.content.filter((x: any) => x?.type !== "image")
      if (inner.length !== c.content.length) {
        removed += c.content.length - inner.length
        return { ...c, content: inner.length ? inner : [{ type: "text", text: "[image omitted — model has no vision]" }] }
      }
    }
    return c
  })
  const filtered = mapped.filter((c: any) => {
    if (c?.type === "image") { removed++; return false }
    return true
  })
  return { content: filtered, removed }
}

/**
 * Whether the per-loop egress gateway must be (re)built for `upstream`.
 *
 * Pure decision so it can be unit-tested without booting a real gateway. Returns
 * true only when there is no live gateway yet, or the resolved upstream actually
 * changed (genuine provider/model switch). A same-upstream next turn returns
 * false so the live gateway is reused — rebuilding unconditionally would churn
 * the OS-ephemeral port and stop the running gateway, severing any in-flight
 * CC→gateway stream (undici "socket connection was closed unexpectedly"). The
 * respawn-misroute case is handled separately by restartOnNextMessage() nulling
 * the gateway, after which this returns true on the next ensureStarted.
 */
export function gatewayNeedsRebuild(
  gateway: unknown,
  gatewayUpstream: string | null,
  upstream: string,
  gatewayAllowKey?: string | null,
  allowKey?: string,
): boolean {
  return !gateway
    || gatewayUpstream !== upstream
    || (allowKey !== undefined && gatewayAllowKey !== allowKey)
}

class LoopSession {
  id: string
  private q: Query | null = null
  private input = pushIterable<SDKUserMessage>()
  private subscribers = new Map<WSContext, SubscriberState>()
  private history: SDKMessage[] = []
  private historyLoaded: Promise<void>
  private pendingQuestions = new Map<string, AskQuestionPending>()
  private pendingPermissions = new Map<string, PermissionPending>()
  private messageListeners = new Set<LoopSessionMessageListener>()
  private providerOverride: string | null = null
  /** Owner of `providerOverride`, as picked in the composer. Null when the
   *  client didn't say (older UI) — resolution then falls back to name-only,
   *  preserving the historical personal-first behavior. */
  private providerOverrideSource: ProviderSource | null = null
  private currentPermissionMode: SdkPermissionMode = "bypassPermissions"
  private currentExecutionPolicy: TurnExecutionPolicy | undefined
  private currentToolCalls = 0
  private currentConsecutivePolicyDenials = 0
  private currentPolicyBreakerError: string | null = null
  private currentRequiredInitialToolFailure: string | null = null
  private currentToolResultReadCalls = 0
  private currentKnowledgeReadCalls = 0
  private currentDocumentationLookupMisses = 0
  private currentRemediationKnowledgeRequired = false
  private currentInjectedKnowledgeEvidence = false
  private currentInjectedPostInitialToolContext = false
  private currentPtuTraceEpoch: number | undefined
  private readonly currentInjectedKnowledgeByToolUseId = new Map<string, string>()
  private readonly currentAcceptedToolCapabilities = new Set<string>()
  private readonly currentToolNames = new Map<string, string>()
  /** Per-request IP-wait override (ms). Set by sendUserText when the caller
   *  is A2A (short timeout — their client gives up fast); cleared by
   *  ensureStarted after one use so subsequent turns use the default. PTY/SDK
   *  callers never set this and get LOOPAT_IP_WAIT_MS (default 30min). */
  private _ipWaitMsOverride: number | undefined
  private currentGoal: string | null = null
  private goalSetAt: string | null = null
  private goalStatus: "active" | "completed" | null = null
  /** Set of CC task_ids spawned while this goal was active. Used to gauge progress. */
  private goalTaskIds = new Set<string>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  // Set once by destroy(). Guards consume()'s finally and scheduleIdleCleanup
  // against resurrecting a torn-down session: after destroy() the dying
  // iterator still reaches finally, and without this flag it would arm an
  // idle timer on the zombie object whose later destroy() evicts a freshly
  // re-created session for the same loop id.
  private destroyed = false
  // Pidfile of the current SDK spawn. Result-time kills go through this so
  // they target exactly the spawn that produced the result, never a
  // successor spawn that has since rewritten a shared path.
  private sdkPidfile: string | null = null
  // Installed by the current spawn's executable; invoked before a deliberate
  // result-time kill so that spawn's exit handler can tell an expected
  // teardown exit (137/143) from a genuine crash. Each spawn installs its
  // own closure, so a late exit from a previous spawn can't be mislabeled.
  private markSdkExitExpected: (() => void) | null = null
  private consuming = false
  private generating = false
  private messageQueue: QueuedMessage[] = []
  private queueProcessing = false
  private turnSpan: Span | null = null
  private ttfbSpan: Span | null = null
  // tool-events / agent-trace: per-turn id + monotonic seq + driver/profiles.
  private traceTurnId = ""
  private lastTraceTurnId = ""
  private traceSeq = 0
  private traceUser = ""
  private traceProfiles: string[] = []
  private usageSession = 0
  /** Dedup set for persistUsage — SDK emits one assistant message per content
   *  block (thinking + text + tool_use) all sharing the same message.id and
   *  usage from message_start. We persist only the first one per message.id. */
  private persistedUsageMsgIds: Set<string> = new Set()
  private currentDriver: string | null = null
  private currentMcpCallerId: string | null = null
  private currentA2ACallerId: string | null = null
  private sdkMcpCallerId: string | null = null
  private gateway: LoopGateway | null = null
  private gatewayUpstream: string | null = null
  /** Comma-joined custom header NAMES the live gateway was built to allowlist.
   *  Rebuild the gateway when this changes so provider custom-header edits take
   *  effect (same-upstream case that the upstream diff alone wouldn't catch). */
  private gatewayAllowKey: string | null = null
  private childPid: number | null = null
  /** Configured context window from provider/model maxContextTokens (set during ensureStarted). */
  private configuredContextWindow: number | null = null
  /** Last non-null context usage from the SDK. The SDK's query is torn down
   *  after each turn (this.q = null), so getContextUsage would otherwise return
   *  null whenever the loop is idle — leaving the UI to fall back to a rougher
   *  estimate. Cache the last good value and serve it between turns. */
  private lastContextUsage: Awaited<ReturnType<NonNullable<typeof this.q>["getContextUsage"]>> | null = null
  /** Model id resolved during ensureStarted — labels synthesized context_usage pushes. */
  private activeModelId: string | null = null
  /** Latest per-call context size from this turn's message_delta stream events
   *  (input + cache read/creation of the most recent API call). This is the
   *  real context size. result.usage must NOT be used for multi-call turns:
   *  it is the turn's cumulative billing ledger — each call's input tokens
   *  summed across num_turns calls — so a 7-call turn reports ~350k against
   *  a 200k window and the pie pins at 100%. Reset after each result. */
  private lastDeltaContextTokens: number | null = null
  /** Last time this session did observable work (message persisted / client
   *  attached). Read by the stale-session sweeper — see startStaleSessionSweeper. */
  private lastActivityAt = Date.now()

  constructor(id: string) {
    this.id = id
    this.historyLoaded = this.loadHistoryFromDisk()
  }

  private cancelIdleCleanup() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleCleanup() {
    if (this.destroyed) return // never arm a timer on a torn-down session
    if (this.idleTimer) return
    if (this.subscribers.size > 0) return
    if (this.consuming) return // never interrupt an active generation
    // Queued handoff boot window: consume()'s finally clears `consuming`
    // before processNextInQueue(), and the successor turn only sets it back
    // once ensureStarted (container boot + IP wait, possibly 60s+) finishes.
    // `queueProcessing` is the only busy signal during that window.
    if (this.queueProcessing) return
    if (this.pendingQuestions.size > 0) return // SDK waiting for user input (AskUserQuestion)
    const tag = this.id.slice(0, 8)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      // Re-check at FIRE time, not just at schedule time: a turn may have begun
      // (consuming or the queued-handoff window, queueProcessing) or a question
      // opened (pendingQuestions) after we scheduled.
      // Destroying then kills the live egress gateway under an active loop — its
      // ephemeral port is freed and can be recycled by another loop's gateway,
      // making this loop's in-flight requests misroute (ConnectionRefused /
      // wrong-upstream 403/400). Only destroy when genuinely idle.
      if (this.subscribers.size === 0 && !this.consuming && !this.queueProcessing && this.pendingQuestions.size === 0) {
        console.log(`[loop:${tag}] idle timeout — destroying session`)
        this.destroy()
      }
    }, IDLE_TIMEOUT_MS)
  }

  private async resolveProvider(meta: { createdBy: string; driver?: string; config?: { vault?: string } }, candidateNames: (string | null | undefined)[], requireKey: boolean, source?: ProviderSource | null): Promise<{ name: string; provider: ProviderConfig; source?: ProviderSource } | null> {
    const pCfg = await loadPersonalConfig(effectiveDriver(meta), meta.config?.vault)
    const wCfg = await loadConfig()
    // `source` names the config file the loop's default was snapshotted from.
    // Resolve there first; pickProvider below matches on name only and would
    // hand a same-named personal provider the win regardless of the snapshot.
    const owned = pickProviderBySource(pCfg, wCfg, candidateNames.find(Boolean), source, requireKey)
    if (owned) return { ...owned, source: source ?? undefined }
    const fallback = pickProvider(pCfg, wCfg, candidateNames, requireKey)
    if (!fallback) return null
    // Name-only match: report the file it actually came from (identity, not
    // name) so callers don't have to re-guess personal-vs-workspace.
    return { ...fallback, source: pCfg.providers[fallback.name] === fallback.provider ? "personal" : "workspace" }
  }

  /**
   * Set the active provider. Takes effect on the next user message — each
   * turn spawns a fresh claude binary via `ensureStarted`, which calls
   * `buildLoopEnv` with the current `providerOverride`. No need to
   * interrupt the running turn; the new provider applies naturally when
   * the current response finishes and the next message triggers a new spawn.
   */
  setProvider(name: string | null, source?: ProviderSource | null) {
    this.providerOverride = name
    this.providerOverrideSource = name ? source ?? null : null
    this.restartOnNextMessage()
    return true
  }

  /** Set the active goal. Broadcasts to all subscribers and restarts the
   *  query so the next system prompt includes the goal. Pass null to clear. */
  setGoal(goal: string | null, setAt?: string, status?: "active" | "completed") {
    this.currentGoal = goal
    this.goalSetAt = setAt ?? (goal ? new Date().toISOString() : null)
    this.goalStatus = goal ? (status ?? "active") : null
    if (goal) {
      this.goalTaskIds = new Set()
    }
    this.broadcast({
      type: "goal",
      goal,
      setAt: this.goalSetAt,
      status: this.goalStatus,
    })
    if (this.q) {
      // Re-compose: the next ensureStarted picks up the goal via buildLoopatAppend.
      this.restartOnNextMessage()
    }
  }

  /** Mark the current goal as completed. Called by the user or by detecting
   *  an AI self-report. */
  completeGoal() {
    if (!this.currentGoal || this.goalStatus !== "active") return
    this.goalStatus = "completed"
    this.broadcast({
      type: "goal",
      goal: this.currentGoal,
      setAt: this.goalSetAt,
      status: "completed",
    })
  }

  getGoal(): string | null {
    return this.currentGoal
  }

  /**
   * Interrupt the current `query()` and clear `this.q`, so the next user
   * message triggers a fresh `ensureStarted()` — picking up changes to env
   * vars, provider config, **mcpServers**, etc. Conversation history is
   * preserved because the SDK reads its session JSONL from disk on respawn
   * (`continue: true` when `hasPriorSdkSession` is true).
   *
   * Idempotent: calling on a session that doesn't currently hold a query is
   * a no-op for the SDK side. Fire-and-forget; the interrupt runs in the
   * background.
   *
   * Also tears down the egress gateway. The gateway pins its upstream at
   * construction; `ensureStarted`'s upstream-diff guard rebuilds it when the
   * resolved upstream string changes, but that guard alone can leave a live
   * gateway (and its OS-ephemeral port) bound across a respawn triggered by a
   * provider switch / goal change / driver handoff. Dropping it here forces
   * the next `ensureStarted` to rebuild it fresh with the current provider's
   * upstream, so a dying turn's stale port can never be reused to misroute a
   * later turn (e.g. a bailian request forwarded to idealab → "无效的api key").
   */
  restartOnNextMessage() {
    if (this.q) {
      const dying = this.q
      this.q = null
      this.input = pushIterable<SDKUserMessage>()
      dying.interrupt().catch(() => {})
    }
    this.sdkMcpCallerId = null
    if (this.gateway) {
      try { this.gateway.stop() } catch {}
      this.gateway = null
      this.gatewayUpstream = null
    }
    // The cached context snapshot belongs to the dying spawn: after a
    // provider/model/window switch its maxTokens (and totalTokens) would be
    // stale — e.g. keep reporting a 1M window after the config dropped to
    // 190k. Drop it so the next settled measurement re-seeds from the new
    // spawn's real window.
    this.lastContextUsage = null
    this.lastDeltaContextTokens = null
  }

  private async loadHistoryFromDisk() {
    try {
      const raw = await readFile(loopHistoryPath(this.id), "utf8")
      for (const line of raw.split("\n")) {
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          this.history.push(msg)
          if (msg.type === "clear-boundary") this.usageSession++
        } catch {}
      }
    } catch {}
  }

  private async ensureStarted() {
    if (this.q) return
    return withSpan("ensureStarted", async (rootSpan) => {
    rootSpan.setAttribute("loop.id", this.id.slice(0, 8))
    const shouldContinue = await hasPriorSdkSession(this.id)
    const meta = await getLoop(this.id)
    if (!meta) {
      throw new Error(`loop ${this.id} meta missing`)
    }
    // Effective driver — credentials, plugins, vault, env, personal mount
    // all follow this user, not the immutable createdBy. Updated by the
    // /api/loops/:id/drive handoff endpoint; next spawn picks it up here.
    const driver = effectiveDriver(meta)
    this.currentDriver = driver

    const resolved = await withSpan("resolveProvider", async () => {
      return await this.resolveProvider(meta, [
        this.providerOverride,
        meta.config?.default_model,
      ], true, this.providerOverride ? this.providerOverrideSource : meta.config?.default_model_source)
    })
    if (!resolved) {
      throw new Error(`no provider with a valid apiKey for vault "${meta.config?.vault ?? "default"}" — set one in personal/${driver}/.loopat/vaults/${meta.config?.vault ?? "default"}/envs/`)
    }
    const providerName = resolved.name
    const provider = resolved.provider

    const loopatAppend = await buildLoopatAppend(meta)
    const loopId = this.id
    const a2aRestricted = meta.metadata?.a2a_restricted === true
    const ciReportToolchain = meta.metadata?.a2a_scenario_id === "ci_report"
    const ciReportWorkspaceId = isManagedModelctlWorkspaceId(meta.metadata?.a2a_ci_workspace_id)
      ? meta.metadata.a2a_ci_workspace_id
      : undefined
    if (ciReportToolchain && !ciReportWorkspaceId) {
      throw new Error(`${A2A_CI_TOOLCHAIN_UNAVAILABLE_CODE}:reason=workspace_missing`)
    }

    // Compose runs ONCE at loop creation (loops.ts:createLoop). At spawn we
    // only re-compose if the snapshot is missing — this happens for loops
    // created before the snapshot model landed, and self-heals on first spawn.
    const composedSettingsPath = join(loopClaudeDir(loopId), "settings.json")
    if (!existsSync(composedSettingsPath)) {
      await composeLoopClaudeConfig(loopId, driver, meta.config?.profiles)
    }

    await ensureLoopPluginsInstalled(loopId)

    // Nuke CC's MCP-related cache files that linger across spawns.
    // Tokens flow through vault envs now; stale cache would shortcircuit that.
    for (const f of [".credentials.json", "mcp-needs-auth-cache.json"]) {
      try {
        await rm(join(loopClaudeDir(loopId), f), { force: true })
      } catch {}
    }

    const mergedSettingsPath = join(loopClaudeDir(loopId), "settings.json")
    let mcpServers: Record<string, any> = {}
    if (existsSync(mergedSettingsPath)) {
      try {
        const merged = JSON.parse(await readFile(mergedSettingsPath, "utf8"))
        mcpServers = migrateDeprecatedSpectrumMcpServer(
          (merged.mcpServers ?? {}) as Record<string, unknown>,
        ) as Record<string, any>
      } catch (e: any) {
        console.warn(`[session ${loopId.slice(0,8)}] could not read merged mcpServers: ${e?.message ?? e}`)
      }
    }

    const runtimeEnv = meta.config?.runtime_env ?? {}
    const baseLoopEnv = await buildLoopEnv({
      loopId,
      driver,
      vault: meta.config?.vault,
      providerOverride: this.providerOverride ?? meta.config?.default_model,
      providerSource: this.providerOverride ? this.providerOverrideSource : meta.config?.default_model_source,
      modelIdOverride: meta.config?.default_model_id,
    })
    const extraEnv = { ...baseLoopEnv, ...runtimeEnv }
    // Legacy internal vaults used the lowercase name before modelctl's public
    // SPECTRUM_KEY contract stabilized. Adapt it only at the CI A2A boundary;
    // ordinary loops neither receive the alias nor the managed binary.
    if (ciReportToolchain && !extraEnv.SPECTRUM_KEY && extraEnv.spectrum_online_key) {
      extraEnv.SPECTRUM_KEY = extraEnv.spectrum_online_key
    }
    if (ciReportToolchain && !extraEnv.SPECTRUM_KEY) {
      throw new Error(`${A2A_CI_TOOLCHAIN_UNAVAILABLE_CODE}:reason=spectrum_credential_missing`)
    }
    // The knowledge runbook's read-only curl fallback uses this spelling while
    // modelctl uses SPECTRUM_KEY. Keep both aliases scoped to routed CI turns.
    if (ciReportToolchain && !extraEnv.SPECTRUM_API_KEY) {
      extraEnv.SPECTRUM_API_KEY = extraEnv.SPECTRUM_KEY
    }
    const sdkEnv = Object.fromEntries(
      Object.entries({ ...process.env, ...extraEnv }).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    )
    mcpServers = expandMcpServerEnvRefs(mcpServers, sdkEnv) as Record<string, any>
    mcpServers = prepareMcpServersForCaller(mcpServers, this.currentMcpCallerId) as Record<string, any>
    const callerForwardedTo = Object.entries(mcpServers)
      .filter(([, server]) => (
        !!server && typeof server === "object" && !Array.isArray(server)
        && !!server.headers && typeof server.headers === "object" && !Array.isArray(server.headers)
        && server.headers[LOOPAT_CALLER_ID_HEADER] !== undefined
      ))
      .map(([name]) => name)
    console.info(
      `[mcp-caller] loop=${loopId.slice(0, 8)} identity=${this.currentMcpCallerId ? "present" : "absent"} forwarded_to=${callerForwardedTo.join(",") || "none"}`,
    )
    this.sdkMcpCallerId = this.currentMcpCallerId

    // Per-loop egress gateway: claude → gateway (plaintext over bridge) →
    // provider (https). Records full req/resp to trace.jsonl. Lives with the
    // session; reachable from the sandbox at host.containers.internal:<port>.
    // Always route through the gateway (future remap/usage/audit home); trace
    // to disk only when LOOPAT_EGRESS_TRACE — otherwise pure transparent hop.
    // The gateway pins its upstream at construction (egress-gateway forwards to a
    // fixed base). Switching model/provider mid-session re-resolves provider.baseUrl
    // above, so rebuild the gateway whenever the resolved upstream changes —
    // otherwise requests for the new provider keep hitting the first provider's
    // endpoint (e.g. a deepseek model forwarded to idealab → "模型不存在").
    const runtimeOverridesAnthropicBaseUrl = Object.prototype.hasOwnProperty.call(runtimeEnv, "ANTHROPIC_BASE_URL")
    const gatewayUpstream = extraEnv.ANTHROPIC_BASE_URL ?? provider.baseUrl
    const tag = loopId.slice(0, 8)
    // A referenced gateway can be silently DEAD: `bun run --hot` reloads the
    // egress-gateway module and kills its Bun.serve, but this LoopSession object
    // survives, so `this.gateway` still points at a dead instance whose `.port`
    // getter returns the now-unlistened (or OS-recycled) port. Reusing it sends
    // the sandbox's ANTHROPIC_BASE_URL to a dead port (ConnectionRefused) or to
    // a port another loop's gateway grabbed (wrong upstream → 400 无效api key).
    // Probe liveness first and drop a dead gateway so the rebuild below recreates
    // it. Covers --hot, crashes, OOM — any cause of gateway death.
    if (this.gateway && !(await this.gateway.isAlive())) {
      try { this.gateway.stop() } catch {}
      this.gateway = null
      this.gatewayUpstream = null
      console.log(`[gw:${tag}] dead gateway detected (port unlistened/recycled) — rebuilding`)
    }
    // Rebuild ONLY when the resolved upstream actually changes (or there is no
    // gateway yet). Rebuilding unconditionally on every ensureStarted churns the
    // OS-ephemeral port and stops the live gateway — which severs any in-flight
    // CC→gateway stream and surfaces as undici "socket connection was closed
    // unexpectedly", interrupting the running turn. The respawn-misroute case is
    // already covered by restartOnNextMessage() nulling this.gateway /
    // this.gatewayUpstream, so a genuine provider switch still rebuilds here via
    // the upstream diff; a same-provider next turn reuses the live gateway.
    //
    // Custom header NAMES to allowlist through the gateway. Parsed from the
    // ANTHROPIC_CUSTOM_HEADERS block buildLoopEnv already produced (single
    // source of truth), same "split on first colon" rule the SDK uses. Without
    // this the gateway strips provider-configured headers before forwarding.
    const customHeaderNames = (extraEnv.ANTHROPIC_CUSTOM_HEADERS ?? "")
      .split("\n")
      .map(l => { const i = l.indexOf(":"); return i >= 0 ? l.slice(0, i).trim() : "" })
      .filter(Boolean)
    const allowKey = customHeaderNames.join(",")
    if (runtimeOverridesAnthropicBaseUrl) {
      // Caller-supplied runtime env is intentionally allowed to override any
      // key for this loop. Respect ANTHROPIC_BASE_URL literally instead of
      // rewriting it to the per-loop egress gateway.
      if (this.gateway) { try { this.gateway.stop() } catch {} }
      this.gateway = null
      this.gatewayUpstream = null
    } else if (gatewayNeedsRebuild(this.gateway, this.gatewayUpstream, gatewayUpstream, this.gatewayAllowKey, allowKey)) {
      if (this.gateway) { try { this.gateway.stop() } catch {} }
      // Pass the loop's resolved provider key so the gateway can reject requests
      // bearing a different key (a tell-tale of OS-port recycling — another
      // loop's claude hitting this port) instead of misrouting them upstream.
      const expectedKey = extraEnv.ANTHROPIC_API_KEY ?? extraEnv.ANTHROPIC_AUTH_TOKEN
      this.gateway = startLoopGateway(loopId, gatewayUpstream, !!process.env.LOOPAT_EGRESS_TRACE, expectedKey, customHeaderNames)
      this.gatewayUpstream = gatewayUpstream
      this.gatewayAllowKey = allowKey
      console.log(`[gw:${tag}] gateway port=${this.gateway.port} upstream=${gatewayUpstream.slice(0, 40)}`)
    }
    if (this.gateway) {
      extraEnv.ANTHROPIC_BASE_URL = `http://host.containers.internal:${this.gateway.port}`
    }

    let modelId: string | undefined = meta.config?.default_model_id
    if (!modelId) {
      const pCfg = await loadPersonalConfig(driver, meta.config?.vault)
      const defaultParsed = parseDefault(pCfg.default)
      if (defaultParsed.modelId && defaultParsed.providerName === providerName) {
        modelId = defaultParsed.modelId
      }
    }
    const activeModel = (modelId ? provider.models.find(m => m.id === modelId) : undefined)
      ?? provider.models[0]
    const autoCompactWindow = activeModel?.maxContextTokens && activeModel.maxContextTokens > 0
      ? activeModel.maxContextTokens
      : (provider.maxContextTokens && provider.maxContextTokens > 0 ? provider.maxContextTokens : undefined)
    this.configuredContextWindow = autoCompactWindow ?? null
    this.activeModelId = activeModel?.id ?? null
    // Context-window is now controlled entirely by the [1m] suffix in model ID.
    // CC binary's NCi path recognizes it for ALL models (Claude and non-Claude
    // alike), sets 1M window + auto-compact. DT() strips the suffix before API
    // calls. No env var injection needed.
    // Non-Claude models are reached via an OpenAI-compatible gateway whose
    // Anthropic→OpenAI conversion rejects images carried in a tool_result
    // (image_url is only valid on a role:user message → "Unexpected item type
    // in content" / InvalidParameter), and such models are usually text-only
    // anyway. If a previous turn (or another model) left images in history,
    // strip them from the replayed jsonl before spawning so the turn doesn't
    // 400. Cheap no-op when there are none; only touches non-Claude spawns.
    // Done here (not via stripImageBlocks) to avoid resetting this.input, which
    // holds the just-queued user message.
    if (!isClaudeModelId(activeModel?.id)) {
      try {
        const r = await this.sanitizeSessionJsonl(stripImagesFromContent)
        if (r.stripped > 0) console.warn(`[sdk:${loopId.slice(0, 8)}] stripped ${r.stripped} image block(s) from history for non-vision model ${activeModel?.id}`)
      } catch {}
    }
    // Ensure the per-loop podman container exists and is running. Idempotent:
    // if the container is already up with the same config-hash, no-op.
    const building = { value: false }
    // Pick up the per-request IP-wait override (set by A2A sendUserText) and
    // clear it so subsequent turns use the default. A2A callers want a short
    // timeout (60s); PTY/SDK callers never set it.
    const ipWaitMs = this._ipWaitMsOverride
    this._ipWaitMsOverride = undefined
    recordEvent({ loopId, user: driver, turnId: this.traceTurnId || "", seq: 0, type: "sandbox_start" })
    await ensureContainer({
      loopId,
      createdBy: driver,
      vaultName: meta.config?.vault,
      mountAllLoops: meta.config?.mount_all_loops,
      repo: meta.repo,
      extraEnv: baseLoopEnv,
      managedModelctl: ciReportToolchain,
      managedModelctlWorkspaceId: ciReportToolchain ? ciReportWorkspaceId : undefined,
      ephemeralPorts: loopEphemeralPorts(meta),
      ipWaitMs,
    }, {
      onProgress: (msg) => {
        handleEnsureContainerProgress(loopId, building, msg)
      },
    })
    recordEvent({ loopId, user: driver, turnId: this.traceTurnId || "", seq: 0, type: "sandbox_done" })
    if (building.value) setLoopPhase(loopId, "ready")
    updateLoopStatus(loopId, "Ready")
    // Tell the container lifecycle scheduler that this loop has an active
    // SDK source. Released in destroy() via markInactive(loopId, "sdk").
    markActive(loopId, "sdk")
    const claudeBinary = getClaudeBinary()
    if (DEBUG) {
      const tag = loopId.slice(0, 8)
      console.error(`[sdk:${tag}] config: provider=${providerName} model=${resolved?.provider.models[0]?.id ?? "?"} baseUrl=${provider.baseUrl} apiKey=${provider.apiKey ? `<set len=${provider.apiKey.length}>` : "<empty>"}`)
      console.error(`[sdk:${tag}] config: continue=${shouldContinue} cwd=${V_LOOP_WORKDIR(loopId)} CLAUDE_CONFIG_DIR=${V_LOOP_CLAUDE(loopId)}`)
      console.error(`[sdk:${tag}] config: binary=${claudeBinary}`)
    }

    // Sweep stale SDK claude processes left inside the container before
    // spawning a fresh one. At this point this.q is null, so nothing matching
    // is legitimately alive: it's a prior turn's child that outlived the
    // host-side teardown (podman exec forwards no signals), a respawn via
    // restartOnNextMessage(), or an orphan from a server crash/restart.
    // Best-effort — a failed sweep never blocks the turn.
    const swept = await killStaleSdkClaude(loopId)
    if (swept > 0) {
      console.warn(`[sdk:${loopId.slice(0, 8)}] swept ${swept} stale claude proc(s) in container`)
    }

    this.q = query({
      prompt: this.input.iter,
      options: {
        cwd: V_LOOP_WORKDIR(loopId),
        env: sdkEnv,
        model: activeModel?.id ?? "",
        thinking: { type: "adaptive" },
        ...(this.currentExecutionPolicy?.effort
          ? { effort: this.currentExecutionPolicy.effort }
          : {}),
        // Context-window override is delivered via CLAUDE_CODE_MAX_CONTEXT_TOKENS
        // (+ DISABLE_COMPACT for Claude IDs) in extraEnv above — the officially
        // documented env-var path. `settings.autoCompactWindow` was a private SDK
        // key with unclear semantics and no doc entry; removed to prevent silent
        // divergence when the SDK renames or repurposes it.
        permissionMode: this.currentPermissionMode,
        // A2A diagnostic routes have a deliberately narrow execution surface.
        // Remove denied built-ins from the model context so it cannot waste
        // model turns repeatedly proposing tools that PreToolUse would reject.
        ...(this.currentExecutionPolicy?.deniedTools?.length
          ? { disallowedTools: [...new Set(this.currentExecutionPolicy.deniedTools)] }
          : {}),
        // A routed execution policy also defines the complete built-in tool
        // surface. Passing an empty list leaves MCP tools available while
        // preventing the model from inventing Bash/file detours before the
        // required diagnostic capability runs.
        ...(this.currentExecutionPolicy?.allowedTools
          ? { tools: [...new Set(this.currentExecutionPolicy.allowedTools)] }
          : {}),
        // Required by SDK when using permissionMode: "bypassPermissions"
        ...(this.currentPermissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
        systemPrompt: { type: "preset", preset: "claude_code", append: loopatAppend },
        // Stream full subagent conversations (text + thinking) and AI-generated
        // progress summaries so the inline AgentRenderer card shows real-time
        // activity instead of just a spinner. AgentRenderer + childMessagesByAgentId
        // on the FE side are already wired to consume these.
        forwardSubagentText: true,
        agentProgressSummaries: true,
        mcpServers,
        // External marketplace plugins (enabledPlugins in settings.json) are
        // resolved natively by the inner SDK now — ~/.claude/plugins/ is
        // ro-bound wholesale (bodies present under the sandbox $HOME), and the
        // loop's installed_plugins.json has each installPath prefix re-anchored
        // host→sandbox at compose time (see compose.ts rewriteInstallPathToSandbox),
        // so every pinned installPath is reachable inside the sandbox. The only
        // thing we still pass via `plugins:` is the loopat-shipped builtin, which
        // lives under LOOPAT_INSTALL_DIR (not in CC's plugin cache).
        plugins: [{ type: "local" as const, path: BUILTIN_LOOPAT_PLUGIN_PATH }],
        stderr: (s) => console.error(`[sdk:${loopId.slice(0, 8)}] ${s.trimEnd()}`),
        pathToClaudeCodeExecutable: claudeBinary,
        canUseTool: async (toolName, input, { toolUseID, signal, title, displayName }) => {
          // ── AskUserQuestion: always broadcast to frontend ──
          if (toolName === "AskUserQuestion") {
            const questions = (input as any)?.questions
            if (!Array.isArray(questions) || questions.length === 0) {
              return { behavior: "allow" as const, updatedInput: {} }
            }
            const questionMsg = {
              type: "question",
              tool_use_id: toolUseID,
              questions,
            }
            this.broadcast(questionMsg)
            return new Promise((resolve, reject) => {
              const timeout = setTimeout(() => {
                this.pendingQuestions.delete(toolUseID)
                reject(new Error("question timed out"))
              }, 300_000)
              this.pendingQuestions.set(toolUseID, {
                toolUseID,
                questions,
                resolve: (result) => {
                  clearTimeout(timeout)
                  resolve(result)
                },
                reject: (err) => {
                  clearTimeout(timeout)
                  reject(err)
                },
              })
              signal.addEventListener("abort", () => {
                clearTimeout(timeout)
                this.pendingQuestions.delete(toolUseID)
                reject(new Error("question cancelled"))
              }, { once: true })
            })
          }

          // ── Safe (read-only) tools: always allow ──
          if (SAFE_TOOLS.has(toolName)) {
            return { behavior: "allow" as const, updatedInput: {} }
          }

          const mode = this.currentPermissionMode

          // ── Full-auto modes: allow everything ──
          if (mode === "bypassPermissions" || mode === "auto" || mode === "dontAsk") {
            return { behavior: "allow" as const, updatedInput: {} }
          }

          // ── acceptEdits: auto-allow file-editing tools; prompt for the rest ──
          if (mode === "acceptEdits" && EDIT_TOOLS.has(toolName)) {
            return { behavior: "allow" as const, updatedInput: {} }
          }

          // ── default / plan / acceptEdits(non-edit): prompt the user ──
          const promptMsg = {
            type: "permission_prompt",
            tool_use_id: toolUseID,
            tool_name: toolName,
            title: title || `Claude wants to use ${toolName}`,
            displayName: displayName || toolName,
          }
          this.broadcast(promptMsg)

          return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
              this.pendingPermissions.delete(toolUseID)
              resolve({ behavior: "deny" as const, message: "Permission timed out" })
            }, 120_000) // 2 min timeout
            this.pendingPermissions.set(toolUseID, {
              toolUseID,
              toolName,
              promptMsg,
              resolve: (result) => {
                clearTimeout(timeout)
                resolve(result)
              },
              reject: (err) => {
                clearTimeout(timeout)
                reject(err)
              },
            })
            signal.addEventListener("abort", () => {
              clearTimeout(timeout)
              this.pendingPermissions.delete(toolUseID)
              reject(new Error("permission cancelled"))
            }, { once: true })
          })
        },
        // user-tier: read autoMemoryDirectory (/loopat/context/personal/memory)
        // from CLAUDE_CONFIG_DIR/settings.json (SDK auto-memory uses that path).
        // project-tier: auto-load <workdir>/CLAUDE.md so per-repo conventions
        // (e.g. the project's own CLAUDE.md) layer on top of platform doctrine.
        // local-tier: pick up <workdir>/.claude/settings.local.json + .local.md
        // agents/skills so users can drop per-checkout overrides without
        // committing them.
        settingSources: ["user", "project", "local"],
        // Stop hook: when an active goal exists, prevent the session from
        // ending if there is unfinished background work. Mirrors CC's /goal
        // behavior — the hook fires on session-end and blocks the stop while
        // goal-related tasks are still running.
        hooks: {
          PreToolUse: [{
            hooks: [async (input) => {
              const pi = input as PreToolUseHookInput
              const policy = this.currentExecutionPolicy
              this.currentToolCalls += 1
              const knowledgeRead = !!policy?.knowledgeReadOnly && isKnowledgeReader(pi.tool_name, pi.tool_input)
              const toolResultRead = !knowledgeRead && !!policy?.toolResultReadOnly && isToolResultReader(pi.tool_name)
              const nextKnowledgeReadCalls = this.currentKnowledgeReadCalls + (knowledgeRead ? 1 : 0)
              const nextToolResultReadCalls = this.currentToolResultReadCalls + (toolResultRead ? 1 : 0)
              const callerDenial = a2aUniTraceCallerDenial(
                pi.tool_name,
                pi.tool_input,
                this.currentMcpCallerId,
              )
              const denial = callerDenial ?? executionPolicyDenial(policy, pi.tool_name, pi.tool_input, this.currentToolCalls, {
                loopId,
                toolResultReadCallNumber: nextToolResultReadCalls,
                knowledgeReadCallNumber: nextKnowledgeReadCalls,
                documentationLookupMisses: this.currentDocumentationLookupMisses,
                acceptedToolCapabilities: [...this.currentAcceptedToolCapabilities],
                failedRequiredInitialToolCapability: this.currentRequiredInitialToolFailure ?? undefined,
              })
              if (denial) {
                this.currentConsecutivePolicyDenials += 1
                const requiredEvidenceCapability = policy?.requiredInitialToolCapability
                const beforeEvidence = requiredEvidenceCapability
                  ? !this.currentAcceptedToolCapabilities.has(requiredEvidenceCapability)
                  : this.currentAcceptedToolCapabilities.size === 0
                const breakerTriggered = shouldBreakAfterPolicyDenial(
                  policy,
                  this.currentConsecutivePolicyDenials,
                )
                if (this.traceTurnId) {
                  const detail = JSON.stringify({
                    consecutive: this.currentConsecutivePolicyDenials,
                    reason: denial.slice(0, 300),
                    stage: beforeEvidence ? "before_evidence" : "after_evidence",
                  })
                  recordEvent({
                    loopId: this.id,
                    user: this.traceUser,
                    profiles: this.traceProfiles,
                    turnId: this.traceTurnId,
                    seq: this.traceSeq++,
                    type: "policy_denial",
                    tool: pi.tool_name,
                    detail,
                  })
                  if (breakerTriggered) {
                    recordEvent({
                      loopId: this.id,
                      user: this.traceUser,
                      profiles: this.traceProfiles,
                      turnId: this.traceTurnId,
                      seq: this.traceSeq++,
                      type: "policy_breaker",
                      tool: pi.tool_name,
                      detail,
                    })
                  }
                }
                if (breakerTriggered) {
                  const stage = beforeEvidence ? "before_evidence" : "after_evidence"
                  this.currentPolicyBreakerError = `${A2A_POLICY_NO_PROGRESS_CODE}:${stage}`
                  console.warn(
                    `[a2a-policy] no progress loop=${loopId.slice(0, 8)} stage=${stage} denials=${this.currentConsecutivePolicyDenials}`,
                  )
                  return {
                    continue: false,
                    stopReason: `${A2A_POLICY_NO_PROGRESS_CODE}:${stage}`,
                  }
                }
                return {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse" as const,
                    permissionDecision: "deny" as const,
                    permissionDecisionReason: denial,
                  },
                }
              }
              this.currentConsecutivePolicyDenials = 0
              this.currentKnowledgeReadCalls = nextKnowledgeReadCalls
              this.currentToolResultReadCalls = nextToolResultReadCalls
              if (!policy && a2aRestricted && isA2ARestrictedSlsTool(pi.tool_name)) {
                return {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse" as const,
                    permissionDecision: "deny" as const,
                    permissionDecisionReason: "Raw SLS query tools are disabled for customer-facing A2A sessions. Use customer-safe inputs and return only sanitized diagnosis.",
                  },
                }
              }
              const boundedPtuSlsInput = policy?.scenarioId === "ptu_overflow"
                && toolCapability(pi.tool_name) === "sls_query"
                ? ensurePtuApiRequestTimeBounds(pi.tool_input, undefined, this.currentPtuTraceEpoch)
                : undefined
              if (boundedPtuSlsInput) {
                return {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse" as const,
                    updatedInput: boundedPtuSlsInput,
                  },
                }
              }
              return { continue: true }
            }],
          }],
          PostToolUse: [{
            hooks: [async (input) => {
              const pi = input as PostToolUseHookInput
              const policy = this.currentExecutionPolicy
              const capability = toolCapability(pi.tool_name)
              this.currentAcceptedToolCapabilities.add(capability)
              if (capability === policy?.requiredInitialToolCapability) {
                this.currentRequiredInitialToolFailure = null
              }
              const needsRemediationKnowledge = requiresRemediationKnowledgeLookup(pi.tool_name, pi.tool_response)
              if (policy?.scenarioId) {
                const responseLength = typeof pi.tool_response === "string"
                  ? pi.tool_response.length
                  : JSON.stringify(pi.tool_response ?? "").length
                console.log(
                  `[a2a-evidence] post-tool loop=${loopId.slice(0, 8)} capability=${capability} response_bytes=${responseLength} remediation=${needsRemediationKnowledge}`,
                )
              }

              const additionalContext: string[] = []
              if (
                policy?.scenarioId === "ptu_overflow"
                && (capability === "trace_request" || isToolResultReader(pi.tool_name))
              ) {
                this.currentPtuTraceEpoch = await ptuTraceEpochFromToolResponse(pi.tool_response, loopId)
                  ?? this.currentPtuTraceEpoch
              }
              if (
                policy?.scenarioId === "ptu_overflow"
                && !this.currentInjectedPostInitialToolContext
                && capability === "trace_request"
                && capability === policy.requiredInitialToolCapability
              ) {
                this.currentInjectedPostInitialToolContext = true
                additionalContext.push(PTU_TRACE_TRIAGE_INSTRUCTIONS)
                additionalContext.push(buildPtuTraceTriageContext(pi.tool_response))
              }
              if (
                policy?.scenarioId === "ptu_overflow"
                && isToolResultReader(pi.tool_name)
              ) {
                additionalContext.push(buildPtuTraceTriageContext(pi.tool_response))
              }
              if (
                policy?.scenarioId === "ptu_overflow"
                && capability === "sls_query"
              ) {
                additionalContext.push(isCanonicalPtuApiRequestQueryInput(pi.tool_input)
                  ? buildPtuTraceTriageContext(pi.tool_response, "api_request_log")
                  : `[Loopat server-side PTU request-log scan]
This sls_query did not use the canonical exact ds-api-req request_id query, so its fallback fields are not accepted as PTU overflow evidence. If budget remains, correct the project/region/logstore/exact request_id and replicated filters once; otherwise return cannot confirm.`)
              }

              let updatedToolResponse: unknown
              if (
                policy?.knowledgeReadOnly
                && !this.currentInjectedKnowledgeEvidence
                && ["trace_request", "trace_query", "uni_trace"].includes(capability)
                && needsRemediationKnowledge
              ) {
                const evidence = await findCuratedKnowledgeEvidence(
                  loopContextKnowledge(loopId),
                  pi.tool_response,
                )
                if (evidence) {
                  this.currentInjectedKnowledgeEvidence = true
                  this.currentRemediationKnowledgeRequired = false
                  this.currentInjectedKnowledgeByToolUseId.set(pi.tool_use_id, evidence.context)
                  additionalContext.push(evidence.context)
                  updatedToolResponse = prependCuratedKnowledgeEvidence(pi.tool_response, evidence.context)
                  console.log(
                    `[a2a-evidence] injected loop=${loopId.slice(0, 8)} source=${evidence.source} matches=${evidence.matchedIdentifiers.join(",")}`,
                  )
                }
              }

              if (additionalContext.length === 0) return { continue: true }
              return {
                hookSpecificOutput: {
                  hookEventName: "PostToolUse" as const,
                  additionalContext: additionalContext.join("\n\n"),
                  ...(updatedToolResponse === undefined
                    ? {}
                    : {
                        updatedToolOutput: updatedToolResponse,
                        updatedMCPToolOutput: updatedToolResponse,
                      }),
                },
              }
            }],
          }],
          PostToolUseFailure: [{
            hooks: [async (input) => {
              const pi = input as PostToolUseFailureHookInput
              const policy = this.currentExecutionPolicy
              const capability = toolCapability(pi.tool_name)
              if (
                policy?.stopAfterRequiredInitialToolFailure
                && capability === policy.requiredInitialToolCapability
                && !this.currentAcceptedToolCapabilities.has(capability)
              ) {
                this.currentRequiredInitialToolFailure = capability
                console.warn(
                  `[a2a-policy] required initial tool failed loop=${loopId.slice(0, 8)} capability=${capability}`,
                )
                return {
                  hookSpecificOutput: {
                    hookEventName: "PostToolUseFailure" as const,
                    additionalContext: `[Loopat fail-closed execution boundary]\n${capability} failed for the current turn. Do not call another tool or use fallback evidence. Report this exact capability blocker and stop.`,
                  },
                }
              }
              return { continue: true }
            }],
          }],
          Stop: [{
            hooks: [async (input) => {
              const si = input as StopHookInput
              const requiredCapability = this.currentExecutionPolicy?.requiredInitialToolCapability
              if (
                requiredCapability
                && !this.currentAcceptedToolCapabilities.has(requiredCapability)
                && !(
                  this.currentExecutionPolicy?.stopAfterRequiredInitialToolFailure
                  && this.currentRequiredInitialToolFailure === requiredCapability
                )
              ) {
                if (!si.stop_hook_active) {
                  return {
                    decision: "block" as const,
                    reason: `The current turn must call ${requiredCapability} before finishing. Do not reuse evidence or errors from an earlier turn. Call the current turn's ${requiredCapability} tool directly now.`,
                  }
                }
                this.currentPolicyBreakerError = `${A2A_POLICY_NO_PROGRESS_CODE}:before_evidence`
                return { continue: true }
              }
              const hasGoal = !!this.currentGoal && this.goalStatus === "active"
              if (!hasGoal) return { continue: true }
              const busy = (si.background_tasks?.length ?? 0) > 0
              if (busy) {
                return {
                  continue: false,
                  stopReason: `goal "${this.currentGoal}" still in progress — background work is running`,
                }
              }
              // No background work and model is stopping naturally (first
              // invocation). Auto-complete the goal — matches CC's /goal
              // behavior where finishing the task marks the goal done.
              if (!si.stop_hook_active) {
                this.completeGoal()
              }
              return { continue: true }
            }],
          }],
        },
        // Inner SDK sandbox disabled — outer podman container wraps everything;
        // bash subprocesses from the Bash tool inherit the same namespace via
        // exec-in-container. No nested sandbox needed.
        sandbox: { enabled: false },
        // Spawn CLI inside the per-loop podman container via `podman exec`.
        spawnClaudeCodeProcess: ({ command, args, signal }) => {
          // SDK has already injected the resolved plugins via its `plugins`
          // option → `--plugin-dir <path>` flags in `args`. We just wrap +
          // spawn here.
          //
          // `interactive: true` is CRITICAL — without `-i` on `podman exec`,
          // stdin from the host (which the SDK uses to push user messages
          // as stream-json) is NOT forwarded to the claude binary inside
          // the container, so claude reads EOF and exits immediately with
          // code 0 producing no output ("chat sends but never responds").
          // NO `tty: true` though — SDK speaks line-delimited stream-json
          // over pipes, not via PTY.
          const spawnBinary = process.env.LOOPAT_PODMAN_BIN || "podman"
          // Wrap claude in the pidfile shim so the in-container PID is
          // recorded — host-side signals never cross the podman-exec
          // boundary, so teardown must kill by that PID (see below).
          // The pidfile is suffixed per spawn: a kill queued for THIS spawn
          // (result-time or teardown mirror) that lands late must read this
          // spawn's PID, not a successor's that rewrote a shared path.
          const nonce = randomUUID().slice(0, 8)
          const pidfilePrefix = sdkClaudePidfilePrefix(loopId)
          const pidfile = sdkClaudePidfile(loopId, nonce)
          this.sdkPidfile = pidfile
          const wrapped = buildSdkClaudeCommand(command, args, pidfile, pidfilePrefix)
          const fullArgs = buildPodmanExecArgs({
            loopId,
            command: wrapped.command,
            args: wrapped.args,
            env: extraEnv,
            workdir: V_LOOP_WORKDIR(loopId),
            interactive: true,
          })
          const tag = loopId.slice(0, 8)
          // Always tee stderr to a per-loop file so it survives terminal
          // truncation (bun --filter, tools that elide). Path also printed
          // on non-zero exit.
          mkdirSync(loopDir(loopId), { recursive: true })
          const stderrLogPath = join(loopDir(loopId), "stderr.log")
          const stderrFile = createWriteStream(stderrLogPath, { flags: "a" })
          stderrFile.write(`\n=== ${new Date().toISOString()} spawn ===\n`)
          stderrFile.write(`binary: ${command}\n`)
          stderrFile.write(`${spawnBinary} argc: ${fullArgs.length}\n`)
          if (DEBUG) {
            const argvLine = `${spawnBinary} ${fullArgs.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}`
            console.error(`[sdk:${tag}] binary: ${command}`)
            console.error(`[sdk:${tag}] spawn cmd: ${argvLine}`)
            stderrFile.write(`argv: ${argvLine}\n`)
          }

          const proc = nodeSpawn(spawnBinary, fullArgs, {
            stdio: ["pipe", "pipe", "pipe"],
            signal,
          })
          this.childPid = proc.pid ?? null
          // Every kill below is a teardown we issue ourselves; the wrapper
          // then exits 137/143 by design. Track that per spawn so the exit
          // handler can log expected teardown exits at DEBUG instead of the
          // crash-signature error line.
          let expectedExit = false
          this.markSdkExitExpected = () => { expectedExit = true }
          // The SDK tears the child down via proc.kill (SIGTERM → 5s grace →
          // SIGKILL), but those signals stop at the host-side podman-exec
          // wrapper — the claude inside the container survives and leaks.
          // Mirror every kill to the in-container PID so teardown actually
          // reclaims the process.
          const hostKill = proc.kill.bind(proc)
          proc.kill = (sig?: NodeJS.Signals | number) => {
            expectedExit = true
            killSdkClaudeInContainer(loopId, sig, pidfile).catch(() => {})
            return hostKill(sig)
          }
          // Abort via the spawn signal also only kills the host wrapper —
          // mirror it to an in-container SIGKILL as well.
          signal?.addEventListener("abort", () => {
            expectedExit = true
            killSdkClaudeInContainer(loopId, "SIGKILL", pidfile).catch(() => {})
          }, { once: true })

          if (DEBUG) {
            console.error(`[sdk:${tag}] spawned pid=${proc.pid}`)
          }
          proc.on("error", (e) => {
            console.error(`[sdk:${tag}] spawn error:`, e?.message ?? e)
            stderrFile.write(`spawn error: ${e?.message ?? e}\n`)
          })

          // pipe stderr to file (always) and to console (always, lossy if
          // terminal eats it, lossless via the file).
          proc.stderr?.on("data", (chunk: Buffer) => {
            stderrFile.write(chunk)
            const text = chunk.toString("utf8")
            for (const line of text.split("\n")) {
              if (line.trim()) console.error(`[sdk:${tag}:stderr] ${line}`)
            }
          })

          if (DEBUG) {
            // mirror stdout too — useful for seeing the SDK protocol if the
            // SDK itself isn't surfacing what came back. Capped to avoid
            // flooding when chat is healthy.
            proc.stdout?.on("data", (chunk: Buffer) => {
              const s = chunk.toString("utf8")
              const head = s.length > 400 ? s.slice(0, 400) + `…+${s.length - 400}b` : s
              for (const line of head.split("\n")) {
                if (line.trim()) console.error(`[sdk:${tag}:stdout] ${line}`)
              }
            })
          }

          proc.on("exit", (code, sig) => {
            stderrFile.end(`=== exit code=${code} sig=${sig ?? ""} ===\n`)
            // 137/143 after a kill we issued ourselves (result-time SIGKILL,
            // SDK teardown mirror, abort) is the wrapper's expected exit,
            // not a crash — keep it out of the error-level crash signature.
            const expectedTeardown = expectedExit && (code === 137 || code === 143)
            if (code !== 0 && code !== null && !expectedTeardown) {
              console.error(`[sdk:${tag}] child exited code=${code}${sig ? ` sig=${sig}` : ""}; full stderr at ${stderrLogPath}`)
            } else if (DEBUG) {
              console.error(`[sdk:${tag}] child exited code=${code}${sig ? ` sig=${sig}` : ""}`)
            }
          })
          return proc as any
        },
        // Stream text deltas + tool progress to the UI for live visibility.
        includePartialMessages: true,
        ...(shouldContinue ? { continue: true } : {}),
      },
    })
    this.consume(this.q)
    }) // end withSpan("ensureStarted")
  }

  private async consume(q: Query) {
    this.consuming = true
    const tag = this.id.slice(0, 8)
    // Set after we receive a `result` message — at that point the turn is
    // semantically complete. If the SDK subsequently throws (e.g. the SIGKILL
    // dance against an idle claude binary that podman exec can't forward
    // SIGTERM into), the error is cleanup noise, not a real failure — we
    // suppress it from the user-visible history / broadcast.
    let resultReceived = false
    let endTurnReceived = false
    // Turn watchdog: a hung upstream leaves this generator pending forever,
    // pinning the session (and its container + CNI IP).
    // The grace timer must be cleared in finally alongside the watchdog:
    // if it outlived this consume, its `q === null` arm would match a
    // successor turn's healthy post-result drain window and destroy a
    // live session.
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    const watchdog = setTimeout(() => {
      console.warn(`[loop:${tag}] turn exceeded ${Math.round(TURN_TIMEOUT_MS / 60_000)}min — interrupting hung turn`)
      void q.interrupt().catch(() => {})
      graceTimer = setTimeout(() => {
        if (this.consuming && (this.q === q || this.q === null)) {
          console.warn(`[loop:${tag}] hung turn survived interrupt — destroying session`)
          void this.destroy()
        }
      }, TURN_TIMEOUT_KILL_GRACE_MS)
    }, TURN_TIMEOUT_MS)
    try {
      for await (const msg of q) {
        // Capture before result handling clears traceTurnId. Persisting this
        // stable turn key lets downstream quality systems evaluate one A2A
        // question at a time even when the caller reuses the same Loop.
        const persistedTurnId = this.traceTurnId
        if (DEBUG) {
          const subtype = (msg as any).subtype ? `/${(msg as any).subtype}` : ""
          const event = (msg as any).event?.type ? ` event=${(msg as any).event.type}` : ""
          console.error(`[sdk:${tag}] msg ${msg.type}${subtype}${event}`)
        }
        if (
          msg.type === "stream_event" &&
          (msg as any).event?.type === "message_delta" &&
          (msg as any).event?.delta?.stop_reason === "end_turn"
        ) {
          endTurnReceived = true
        }
        // Per-call settled context, for free: when an API call finishes
        // generating, the gateway reports that call's real usage on the
        // message_delta stream event (input = uncached delta, cache_read =
        // cached prefix). This is the ONLY trustworthy live measurement —
        // assistant messages carry zeroed usage on some gateways (bailian
        // glm), and result.usage is a cumulative billing ledger across all
        // calls of the turn. Capturing it here refreshes the UI between tool
        // rounds and makes the climb toward the auto-compact threshold (and
        // the post-compaction drop) visible. Main conversation only:
        // subagent stream events carry parent_tool_use_id.
        if (
          msg.type === "stream_event" &&
          !(msg as any).parent_tool_use_id &&
          (msg as any).event?.type === "message_delta"
        ) {
          const du = (msg as any).event?.usage
          const settled = du
            ? (du.input_tokens ?? 0) + (du.cache_read_input_tokens ?? 0) + (du.cache_creation_input_tokens ?? 0)
            : 0
          if (settled > 0) {
            this.lastDeltaContextTokens = settled
            this.pushContextUsage(settled)
          }
        }
        // Track generating state: init → true, result → false.
        // End TTFB span on first assistant content.
        if (msg.type === "assistant" && this.ttfbSpan) {
          this.ttfbSpan.end()
          this.ttfbSpan = null
          // Trace: first_token event for TTFT computation (first_token.ts - turn_start.ts).
          if (this.traceTurnId) {
            recordEvent({ loopId: this.id, user: this.traceUser, profiles: this.traceProfiles, turnId: this.traceTurnId, seq: this.traceSeq++, type: "first_token" })
          }
        }
        // Trace/usage: emit one tool_use event per tool call (non-blocking).
        if (msg.type === "assistant" && this.traceTurnId) {
          const content = (msg as any).message?.content
          if (Array.isArray(content)) {
            // SDK stream-json msg carries `timestamp` (ISO), NOT `_ts`. The
            // `_ts` field on messages.jsonl lines is SDK-internal (added when
            // it writes the transcript); it isn't on the stream-json msg.
            // Using _ts here means safeTs=undefined → recordEvent falls back
            // to Date.now() at consume time. On batched emit (tool_use +
            // tool_result delivered in the same stream chunk) Date.now() is
            // already at tool_result time, so duration_ms = 0 for every tool.
            // Fix: read `timestamp` (per sdk.d.ts), fall back to Date.now().
            const _msgTs = (msg as any).timestamp ? Date.parse((msg as any).timestamp) : NaN
            const safeTs = Number.isFinite(_msgTs) ? _msgTs : undefined
            if (DEBUG) console.error(`[sdk:${tag}] assistant msg timestamp="${(msg as any).timestamp}" _ts="${(msg as any)._ts}" parsed=${_msgTs} safeTs=${safeTs} now=${Date.now()}`)
            for (const b of content) {
              if (b && b.type === "tool_use" && typeof b.name === "string") {
                if (typeof b.id === "string") this.currentToolNames.set(b.id, b.name)
                const { bucket, evkey } = classifyToolUse(b.name, b.input)
                recordEvent({ loopId: this.id, user: this.traceUser, profiles: this.traceProfiles, turnId: this.traceTurnId, seq: this.traceSeq++, type: "tool_use", tool: b.name, bucket, evkey, toolUseId: b.id, ts: safeTs })
              }
            }
          }
        }
        // tool_result 到达时,UPDATE 对应 tool_use 行的 ok + duration_ms。
        // tool_result 在 user message 的 content 里,按 tool_use_id 关联回 tool_use 行。
        if (msg.type === "user" && this.traceTurnId) {
          const content = (msg as any).message?.content
          if (Array.isArray(content)) {
            const _msgTs = (msg as any).timestamp ? Date.parse((msg as any).timestamp) : NaN
            const safeTs = Number.isFinite(_msgTs) ? _msgTs : undefined
            if (DEBUG) console.error(`[sdk:${tag}] user msg timestamp="${(msg as any).timestamp}" parsed=${_msgTs} safeTs=${safeTs} now=${Date.now()}`)
            for (const b of content) {
              if (b && b.type === "tool_result" && typeof b.tool_use_id === "string") {
                const injectedKnowledge = this.currentInjectedKnowledgeByToolUseId.get(b.tool_use_id)
                if (injectedKnowledge) {
                  b.content = prependCuratedKnowledgeEvidence(b.content, injectedKnowledge)
                  this.currentInjectedKnowledgeByToolUseId.delete(b.tool_use_id)
                }
                const rc = typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "")
                const resultToolName = this.currentToolNames.get(b.tool_use_id) ?? ""
                if (isDocumentationLookupMiss(resultToolName, rc)) {
                  this.currentDocumentationLookupMisses += 1
                }
                if (requiresRemediationKnowledgeLookup(resultToolName, rc)) {
                  this.currentRemediationKnowledgeRequired = true
                }
                this.currentToolNames.delete(b.tool_use_id)
                updateToolResult(b.tool_use_id, b.is_error === true, rc.slice(0, 8192), safeTs)
              }
            }
          }
        }
        if (msg.type === "result" && this.currentPolicyBreakerError) {
          const result = msg as any
          result.is_error = true
          result.subtype = "error_during_execution"
          result.result = this.currentPolicyBreakerError
          this.currentPolicyBreakerError = null
        }
        if (msg.type === "system" && (msg as any).subtype === "init") {
          this.generating = true
        } else if (msg.type === "result") {
          this.generating = false
          this.queueProcessing = false
          this.q = null
          // Deliberate teardown of this turn's claude: mark the expected
          // exit first so the wrapper's 137 isn't logged as a crash, and
          // kill via this spawn's own pidfile so a delayed exec can't hit
          // a successor spawn's process.
          this.markSdkExitExpected?.()
          killSdkClaudeInContainer(this.id, "SIGKILL", this.sdkPidfile ?? undefined).catch(() => {})
          resultReceived = true
          // Final settled context for the turn: use only the last per-call
          // measurement captured from message_delta above. result.usage is
          // the turn's cumulative billing ledger (per-call inputs summed
          // across the turn's calls), never a window snapshot — on a
          // multi-tool turn it double-counts the shared prefix and would pin
          // the pie at 100%, so it is not consulted here at all. If no delta
          // usage was captured this turn (e.g. a local-command turn like
          // /context that makes no API call), we push nothing and keep the
          // last real value on screen.
          {
            const settled = this.lastDeltaContextTokens ?? 0
            if (settled > 0) this.pushContextUsage(settled)
            this.lastDeltaContextTokens = null
          }
          this.turnSpan?.end()
          this.turnSpan = null
          // Trace: close the turn (turn_end) with duration + ok.
          if (this.traceTurnId) {
            recordEvent({ loopId: this.id, user: this.traceUser, profiles: this.traceProfiles, turnId: this.traceTurnId, seq: this.traceSeq++, type: "turn_end", durationMs: (msg as any).duration_ms ?? null, ok: (msg as any).is_error ? 0 : 1, detail: (msg as any).subtype ?? null })
            this.lastTraceTurnId = this.traceTurnId
            this.traceTurnId = ""
          }
          // Fire-and-forget: try to auto-name the loop if title is still
          // "untitled". maybeAutoName() is fully idempotent + best-effort
          // (no-ops if title is already set or user has opted out).
          maybeAutoName(this.id).then(async (didName) => {
            if (!didName) return
            const fresh = await getLoop(this.id)
            if (fresh) this.broadcast({ type: "meta_updated", meta: fresh })
          }).catch(() => {})
        } else if (
          // Inject queued messages at tool-result boundaries — matching
          // real Claude Code's per-step queue consumption.
          this.messageQueue.length > 0 &&
          msg.type === "user" &&
          Array.isArray((msg as any).message?.content) &&
          (msg as any).message.content.some((b: any) => b?.type === "tool_result")
        ) {
          this.generating = false
          this.queueProcessing = false
          await q.interrupt().catch(() => {})
          this.q = null
          this.processNextInQueue()
          return
        }

        // ephemeral live-feed events: don't persist or replay; just broadcast
        // so already-attached clients see the streaming.
        const ephemeral = msg.type === "stream_event" || msg.type === "tool_progress"
        if (!ephemeral) {
          const persistedMsg = persistedTurnId
            ? { ...(msg as any), turn_id: persistedTurnId }
            : msg
          this.history.push(persistedMsg as SDKMessage)
          this.persist(persistedMsg as SDKMessage)
        }
        if (msg.type === "assistant" && (msg as any).message?.usage && (msg as any).message?.id) {
          this.persistUsage(msg as any)
        }
        // Refresh LRU timestamp ONLY on turn-end (result), not every chunk.
        // Reason: a long assistant turn emits dozens of chunks/sec (text,
        // tool_use, tool_result, thinking) — calling touchActivity on each
        // is a hot-path map.set with no semantic gain, since isBusy() already
        // protects the generating window. The "just-finished, user still
        // around" window is exactly msg.type === "result" — one touch per
        // turn is enough.
        if (msg.type === "result") touchActivity(this.id)
        this.broadcast(msg)
        this.updateStatus(msg)
      }
    } catch (e: any) {
      const msg = e?.message ?? String(e)
      // Post-result cleanup noise: once a result arrived the turn is
      // semantically complete, and the stream can only end by the child
      // dying — our own result-time SIGKILL, or the SDK's teardown
      // (SIGTERM → 5s grace → SIGKILL against the podman-exec wrapper).
      // Any throw after that point is teardown noise by construction, so
      // gate on resultReceived alone. A background-tool turn can finish the
      // model stream (`stop_reason=end_turn`) before the SDK emits `result`;
      // in that narrow window suppress only process-teardown errors.
      if (isExpectedSdkCleanupError(resultReceived, endTurnReceived, msg)) {
        console.warn(`[sdk:${tag}] post-result cleanup noise (suppressed): ${msg}`)
      } else {
        console.error(`[sdk:${tag}] consume error:`, msg)
        if (DEBUG && e?.stack) console.error(e.stack)
        const err = { type: "error", message: msg, turn_id: this.traceTurnId || undefined }
        this.history.push(err as any)
        this.persist(err)
        this.broadcast(err)
        if (this.turnSpan) {
          this.turnSpan.recordException(e as Error)
          this.turnSpan.setStatus({ code: SpanStatusCode.ERROR, message: msg })
          this.turnSpan.end()
          this.turnSpan = null
        }
      }
    } finally {
      clearTimeout(watchdog)
      if (graceTimer) clearTimeout(graceTimer)
      // destroy() already tore everything down (and the session may have
      // been re-created under the same loop id) — don't resurrect state or
      // arm timers on this zombie object.
      if (this.destroyed) return
      // Skip cleanup when a successor turn owns the lifecycle from here on:
      // either the tool-result injection above handed off to
      // processNextInQueue() but ensureStarted hasn't assigned this.q yet
      // (queueProcessing set, q still null), or a new Query is already
      // running (this.q reassigned to a different object).
      if (this.queueProcessing && this.q === null) return
      if (this.q !== null && this.q !== q) return
      const shouldProcessQueuedMessage = resultReceived && this.messageQueue.length > 0
      this.consuming = false
      this.generating = false
      this.queueProcessing = false
      this.q = null
      this.input = pushIterable<SDKUserMessage>()
      // Emit a result marker so the frontend knows the run is done,
      // even if the generator ended without one (e.g. after interrupt).
      if (!resultReceived) {
        const result = { type: "result" as const, turn_id: this.traceTurnId || undefined }
        this.history.push(result as any)
        this.broadcast(result)
      }
      if (shouldProcessQueuedMessage) {
        this.processNextInQueue()
      } else if (this.subscribers.size === 0) {
        this.scheduleIdleCleanup()
      }
      // Clean up any dangling trace spans
      if (this.ttfbSpan) { this.ttfbSpan.end(); this.ttfbSpan = null }
      if (this.turnSpan) { this.turnSpan.end(); this.turnSpan = null }
    }
  }

  private persist(msg: any) {
    this.lastActivityAt = Date.now()
    const stamped = { ...msg, _ts: new Date().toISOString() }
    appendFile(loopHistoryPath(this.id), JSON.stringify(stamped) + "\n").catch((e) => {
      console.error("[loopat] persist failed", e)
    })
  }

  /** Persist one LLM API call's usage to usage.jsonl (L1) + usage.db (L2).
   *
   *  Source: `assistant` message's `message.usage` (BetaUsage, snake_case).
   *  NOT `result` message's `usage` — that's the turn-level total (a turn
   *  typically makes 10-15 internal API calls; result.usage sums them all,
   *  so ctx balloons to several M, exceeding the model's context window).
   *  assistant.message.usage is per-API-call: one row per real LLM request.
   *
   *  Dedup by `message.id`: SDK emits one assistant message per content block
   *  (thinking, text, tool_use) but they share the same message.id and usage
   *  (from the Anthropic message_start event). Without dedup the same API
   *  call would be written 2-3 times, over-counting input tokens.
   *
   *  ctx = input_tokens (total input including cache portion — message_start's
   *  input_tokens is the full request size, NOT the non-cached input). Do NOT
   *  add cache_read + cache_create: they're subsets of input_tokens, adding
   *  them double-counts. cache_read/cache_create are still written as fields
   *  for cacheHitRate = cache_read / input_tokens.
   *
   *  Model name: from `message.model` (BetaMessage has a top-level model).
   *
   *  Historical note: this is the second fix. The first (commit 7b615f0)
   *  switched from `modelUsage` (session-cumulative) to `result.usage`
   *  (turn-cumulative) — removed cross-turn accumulation but kept in-turn
   *  accumulation. This fix goes one level deeper: per-API-call. */
  private persistUsage(msg: { message?: { usage?: any; id?: string; model?: string } }) {
    const m = msg.message
    if (!m?.usage || !m.id) return
    // Dedup by message.id — SDK emits one assistant msg per content block,
    // all sharing the same message.id and usage from message_start.
    if (this.persistedUsageMsgIds.has(m.id)) return
    this.persistedUsageMsgIds.add(m.id)
    // Cap the set to avoid unbounded growth on long-running loops (10k turns
    // × 15 API calls = 150k ids; trim oldest when over the cap).
    if (this.persistedUsageMsgIds.size > 10000) {
      const first = this.persistedUsageMsgIds.values().next().value
      if (first) this.persistedUsageMsgIds.delete(first)
    }
    const u = m.usage
    const input = u.input_tokens ?? 0
    const output = u.output_tokens ?? 0
    if (input === 0 && output === 0) return
    const entry: UsageEntry = {
      ts: new Date().toISOString(),
      loopId: this.id,
      user: this.currentDriver ?? "unknown",
      model: m.model ?? "unknown",
      input,
      output,
      // BetaUsage cache fields are optional; absent when the model/provider
      // doesn't return them (e.g. deepseek-v4-flash locally). Written for
      // cacheHitRate; NOT added to ctx (input_tokens already includes them).
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheCreate: u.cache_creation_input_tokens ?? 0,
      session: this.usageSession,
      turnId: this.lastTraceTurnId || undefined,
    }
    appendLoopUsage(this.id, [entry]).catch((e) => {
      console.error("[loopat] usage.jsonl write failed", e)
    })
    try { insertUsageDb([entry]) } catch (e) {
      console.error("[loopat] usage.db insert failed", e)
    }
  }

  private broadcast(msg: any) {
    for (const listener of this.messageListeners) {
      try { listener(msg) } catch {}
    }
    const data = JSON.stringify(msg)
    for (const [ws, state] of this.subscribers) {
      if (state.pending !== null) {
        state.pending.push(msg)
        continue
      }
      try {
        ws.send(data)
      } catch {}
    }
  }

  private broadcastViewers() {
    const msg = { type: "viewers", count: this.subscribers.size }
    const data = JSON.stringify(msg)
    for (const [ws, state] of this.subscribers) {
      if (state.pending !== null) continue
      try {
        ws.send(data)
      } catch {}
    }
  }

  private updateStatus(msg: any) {
    // 1. 用户输入状态
    if (msg.type === "user") {
      const text = typeof msg.content === "string" ? msg.content : msg.content?.[0]?.text || ""
      if (text) {
        updateLoopStatus(this.id, `User: ${text.slice(0, 50)}${text.length > 50 ? "..." : ""}`)
      }
      return
    }

    // 2. AI 响应状态 (assistant 消息)
    if (msg.type === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : []
      // 优先捕获 tool_use 或 thinking
      for (const block of content) {
        if (block.type === "tool_use") {
          updateLoopStatus(this.id, `Using ${block.name || "tool"}...`)
          return
        }
        if (block.type === "thinking" || block.type === "reasoning") {
          updateLoopStatus(this.id, "Thinking...")
          return
        }
      }
      // 其次捕获文本输出
      const textBlock = content.find((b: any) => b.type === "text")
      if (textBlock?.text) {
        const text = textBlock.text
        const preview = text.trim().slice(-60).replace(/\n/g, " ")
        updateLoopStatus(this.id, preview || "Generating...")
      }
      return
    }

    // 3. Stream events (Real-time updates)
    if (msg.type === "stream_event") {
      const evt = msg.event || msg.data
      if (evt?.type === "content_block_start") {
        const block = evt.content_block || evt.data
        if (block?.type === "tool_use") {
          updateLoopStatus(this.id, `Using ${block.name || "tool"}...`)
          return
        }
        if (block?.type === "thinking") {
          updateLoopStatus(this.id, "Thinking...")
          return
        }
      }
      if (evt?.type === "content_block_delta") {
        const delta = evt.delta || evt.data
        if ((delta?.type === "text_delta" || delta?.type === "text") && typeof delta.text === "string" && delta.text) {
          queueLoopStatusDelta(this.id, delta.text)
          return
        }
      }
      return
    }

    // 4. 兼容独立事件类型
    if (msg.type === "tool_use" || msg.type === "tool_call") {
      updateLoopStatus(this.id, `Using ${msg.name || msg.tool_name || "tool"}...`)
      return
    }
    if (msg.type === "thinking" || msg.type === "reasoning") {
      updateLoopStatus(this.id, "Thinking...")
      return
    }
    if (msg.type === "content_block_start" || msg.type === "content_block_delta") {
      const delta = msg.delta || msg.content_block
      if (delta?.type === "tool_use") {
        updateLoopStatus(this.id, `Using ${delta.name || "tool"}...`)
      } else if (delta?.type === "thinking" || delta?.type === "reasoning") {
        updateLoopStatus(this.id, "Thinking...")
      } else if ((delta?.type === "text_delta" || delta?.type === "text") && typeof delta.text === "string" && delta.text) {
        queueLoopStatusDelta(this.id, delta.text)
      }
      return
    }

    // 5. 结束状态
    if (msg.type === "result" || msg.stop_reason || msg.type === "message_stop") {
      updateLoopStatus(this.id, "Done")
    }
  }

  /**
   * Read subdirectory names from a path — silently returns [] if missing.
   * Includes symlinks (composeTier creates symlinks-to-dirs under
   * .claude/plugins/cache/, which isDirectory() reports as false).
   */
  private async listDirNames(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      return entries
        .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith("."))
        .map((e) => e.name)
    } catch {
      return []
    }
  }

  /**
   * Build a best-effort list of slash commands from the loop's workspace /
   * personal config. Used to seed the frontend before CC's real init arrives.
   * Includes well-known CC builtins, loose skills from knowledge/personal,
   * AND plugin sub-commands (<plugin>:<skill>) read from the same paths the
   * SDK is about to load — so the menu is complete on first open, not after
   * the first message has triggered a spawn.
   */
  private async buildInitialSlashCommands(user: string): Promise<{ name: string; description: string }[]> {
    const map = new Map<string, string>()
    // CC built-in commands (descriptions handled by frontend's local COMMANDS)
    for (const c of ["help", "model", "clear", "compress", "review", "init", "foxtrot"]) {
      if (!map.has(c)) map.set(c, "")
    }
    // Workspace skills
    for (const name of await this.listDirNames(workspaceTeamSkillsDir())) {
      if (!map.has(name)) {
        map.set(name, await readSkillDescription(workspaceTeamSkillsDir(), name))
      }
    }
    // Personal skills (higher precedence)
    for (const name of await this.listDirNames(personalSkillsDir(user))) {
      map.set(name, await readSkillDescription(personalSkillsDir(user), name))
    }
    // Plugin sub-commands: scan each enabled plugin's skills/ dir on the host
    // and surface as `<plugin>:<skill>`. Best-effort pre-spawn seed so the
    // chip shows useful numbers before CC's init payload arrives; CC's init
    // is the authoritative list.
    try {
      const settingsPath = join(loopClaudeDir(this.id), "settings.json")
      if (existsSync(settingsPath)) {
        const settings = JSON.parse(await readFile(settingsPath, "utf8")) as {
          enabledPlugins?: Record<string, boolean>
        }
        const enabled = Object.entries(settings.enabledPlugins ?? {})
          .filter(([_, v]) => v)
          .map(([k]) => k)
        for (const spec of enabled) {
          const pluginPath = await lookupPluginInstallPath(spec, this.id)
          if (!pluginPath) continue
          const pluginName = spec.split("@")[0]
          const skillsDir = join(pluginPath, "skills")
          for (const skill of await this.listDirNames(skillsDir)) {
            map.set(`${pluginName}:${skill}`, await readSkillDescription(skillsDir, skill))
          }
        }
      }
    } catch (e: any) {
      console.warn(`[session ${this.id.slice(0,8)}] seed plugin scan failed: ${e?.message ?? e}`)
    }
    return [...map.entries()]
      .map(([name, description]) => ({ name, description }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  async attach(ws: WSContext) {
    return withSpan("session.attach", async (span) => {
    span.setAttribute("loop.id", this.id.slice(0, 8))
    // Trace: session_resume event (distinguishes cold-start vs warm-resume).
    // attach = a client (Web WS / A2A) opened the loop; if sandbox already
    // exists this is a warm resume, else cold start (sandbox_start/done will fire).
    recordEvent({ loopId: this.id, user: this.currentDriver ?? "unknown", turnId: this.traceTurnId || "", seq: 0, type: "session_resume" })
    await this.historyLoaded
    this.lastActivityAt = Date.now()
    const state: SubscriberState = { pending: [] }
    this.subscribers.set(ws, state)
    // Send active provider info up-front so UI can render badge + true context window.
    try {
      const meta = await getLoop(this.id)
      if (meta) {
        const resolved = await this.resolveProvider(meta, [
          this.providerOverride,
          meta.config?.default_model,
        ], false, this.providerOverride ? this.providerOverrideSource : meta.config?.default_model_source)
        if (resolved) {
          let attachModelId: string | undefined = meta.config?.default_model_id
          if (!attachModelId) {
            try {
              const driver = effectiveDriver(meta)
              const pCfg = await loadPersonalConfig(driver, meta.config?.vault)
              const defaultParsed = parseDefault(pCfg.default)
              // Owners must agree — a same-named provider on the other side
              // would otherwise donate a modelId this one does not expose.
              const ownerAgrees = !defaultParsed.source
                || !meta.config?.default_model_source
                || defaultParsed.source === meta.config.default_model_source
              if (defaultParsed.modelId && defaultParsed.providerName === resolved.name && ownerAgrees) {
                attachModelId = defaultParsed.modelId
              }
            } catch {}
          }
          const activeModel = (attachModelId ? resolved.provider.models.find(m => m.id === attachModelId) : undefined)
            ?? resolved.provider.models[0]
          const activeModelId = activeModel?.id ?? ""
          ws.send(JSON.stringify({
            type: "provider",
            name: resolved.name,
            source: resolved.source,
            model: activeModelId,
            models: resolved.provider.models,
            contextWindow: resolveContextWindow(resolved.provider, activeModelId),
          }))
        } else {
          console.warn(`[loop:${this.id.slice(0, 8)}] no provider found in personal or workspace config`)
        }
        // Restore persisted permission mode
        const pm = meta.config?.permission_mode
        if (isValidMode(pm) && pm !== this.currentPermissionMode) {
          this.currentPermissionMode = pm
          if (this.q) {
            try { await this.q.setPermissionMode(pm) } catch {}
          }
        }
        // Tell frontend the current mode so it can sync its selector
        ws.send(JSON.stringify({
          type: "permission_mode",
          mode: this.currentPermissionMode,
        }))
        // Send current goal so reconnecting clients see it
        if (this.currentGoal) {
          try {
            ws.send(JSON.stringify({ type: "goal", goal: this.currentGoal, setAt: this.goalSetAt }))
          } catch {}
        }
      }
    } catch (e: any) {
      console.error(`[loop:${this.id.slice(0, 8)}] attach provider error:`, e?.message ?? e)
    }
    const snapshot = this.history.slice()
    for (const m of snapshot) {
      try {
        ws.send(JSON.stringify(m))
      } catch {}
    }
    if (state.pending) {
      for (const m of state.pending) {
        try {
          ws.send(JSON.stringify(m))
        } catch {}
      }
      state.pending = null
    }
    // history_end — signals the frontend that replay is done.
    // When not generating, also embed a best-effort slash-command list
    // so the / menu works immediately (before CC starts). CC's real
    // system/init replaces this with the accurate list later.
    const meta = await getLoop(this.id)
    if (this.generating) {
      try {
        ws.send(JSON.stringify({ type: "history_end" }))
      } catch {}
      // The frontend also needs a synthetic init to show running status
      // (the history-replayed init was ignored during loadingHistory).
      try {
        ws.send(JSON.stringify({ type: "system", subtype: "init" }))
      } catch {}
    } else {
      const user = meta?.createdBy
      const slashCommands = user ? await this.buildInitialSlashCommands(user) : undefined
      try {
        ws.send(JSON.stringify({ type: "history_end", slash_commands: slashCommands }))
      } catch {}
    }
    // Re-broadcast active permission prompts that survived history replay
    for (const [_, pending] of this.pendingPermissions) {
      try {
        ws.send(JSON.stringify(pending.promptMsg))
      } catch {}
    }
    // Re-broadcast active AskUserQuestion prompts
    for (const [_id, pending] of this.pendingQuestions) {
      try {
        ws.send(JSON.stringify({
          type: "question",
          tool_use_id: pending.toolUseID,
          questions: pending.questions,
        }))
      } catch {}
    }
    // Send current queue status to reconnected clients
    if (this.messageQueue.length > 0) {
      try { ws.send(JSON.stringify({ type: "queue_update", queue: this.messageQueue.map(m => m.text) })) } catch {}
    }
    this.cancelIdleCleanup()
    this.broadcastViewers()
    span.setAttribute("session.viewers", this.subscribers.size)
    span.setAttribute("session.history_size", this.history.length)
    console.log(`[loop:${this.id.slice(0, 8)}] attach → viewers=${this.subscribers.size}`)
    }) // end withSpan("session.attach")
  }

  detach(ws: WSContext) {
    this.subscribers.delete(ws)
    this.broadcastViewers()
    if (this.subscribers.size === 0) this.scheduleIdleCleanup()
    console.log(`[loop:${this.id.slice(0, 8)}] detach → viewers=${this.subscribers.size}`)
  }

  /** Push an arbitrary message into history + persist (no broadcast — caller
   *  sends the result via another channel). Used by shell (!) commands. */
  injectHistory(msg: any) {
    this.history.push(msg)
    this.persist(msg)
  }

  async sendUserText(
    text: string,
    permissionMode?: SdkPermissionMode,
    images?: ImageInput[],
    executionPolicy?: TurnExecutionPolicy,
    optionsOrIpWaitMs: SendUserTextOptions | number = {},
    legacyTraceTurnId?: string,
  ) {
    const options: SendUserTextOptions =
      typeof optionsOrIpWaitMs === "number"
        ? { ipWaitMs: optionsOrIpWaitMs, traceTurnId: legacyTraceTurnId }
        : optionsOrIpWaitMs
    // A2A callers pass ipWaitMs (e.g. 60_000) so the sandbox-start IP-wait
    // doesn't outlive their client's timeout. PTY/SDK callers omit it.
    // Picked up by ensureStarted on the next spawn, then cleared.
    if (options.ipWaitMs !== undefined) this._ipWaitMsOverride = options.ipWaitMs
    // User-initiated chat = activity. Refreshes the LRU timestamp even if
    // the message lands in the queue (queued means user is actively using
    // the loop, just hitting it faster than it can drain).
    touchActivity(this.id)
    updateLoopStatus(this.id, `User: ${text.slice(0, 50)}${text.length > 50 ? "..." : ""}`)
    if (this.isBusy()) {
      this.messageQueue.push({
        text,
        permissionMode,
        images,
        executionPolicy,
        traceTurnId: options.traceTurnId,
        authenticatedUserId: options.authenticatedUserId,
        authenticatedCallerId: options.authenticatedCallerId,
        a2aRequest: options.a2aRequest,
      })
      this.broadcast({ type: "queue_update", queue: this.messageQueue.map(m => m.text) })
      return
    }
    // Start a turn-level span that covers ensureStarted + SDK handoff.
    // The TTFB child span (started here, ended in consume on first assistant msg)
    // measures how long until the user sees the first AI output.
    const turnSpan = tracer.startSpan("session.turn", {
      attributes: { "loop.id": this.id.slice(0, 8), "turn.input_len": text.length },
    })
    this.turnSpan = turnSpan
    this.ttfbSpan = tracer.startSpan("session.ttfb", {
      attributes: { "loop.id": this.id.slice(0, 8) },
    })
    try {
      await this._pushUserMessage(
        text,
        permissionMode,
        images,
        executionPolicy,
        options.traceTurnId,
        options.authenticatedUserId,
        options.authenticatedCallerId,
        options.a2aRequest,
      )
    } catch (e: any) {
      this.generating = false
      const message = e?.message ?? String(e)
      console.error(`[loopat] sendUserText failed for ${this.id}: ${message}`)
      this.broadcast({ type: "error", message })
      turnSpan.recordException(e as Error)
      turnSpan.setStatus({ code: SpanStatusCode.ERROR, message })
      turnSpan.end()
      this.turnSpan = null
      this.ttfbSpan?.end()
      this.ttfbSpan = null
      // _pushUserMessage cancelled the idle timer at turn entry; the turn is
      // dead, so re-arm it or an unwatched session never gets collected.
      if (this.subscribers.size === 0) this.scheduleIdleCleanup()
    }
  }

  isBusy(): boolean {
    return isLoopSessionBusyState({
      consuming: this.consuming,
      generating: this.generating,
      queueDepth: this.messageQueue.length,
      queueProcessing: this.queueProcessing,
    })
  }

  onMessage(listener: LoopSessionMessageListener): () => void {
    this.messageListeners.add(listener)
    return () => {
      this.messageListeners.delete(listener)
    }
  }

  /** Return the full persisted message history for this session. Awaits the
   *  initial disk load so a freshly-attached session returns its replayed
   *  history rather than an empty list. Used by the v1 read-only endpoint
   *  (GET /loops/:id/messages) as a recovery path after a socket drops
   *  mid-turn — the client fetches the consolidated message list instead of
   *  relying on the in-memory snapshot. */
  async getHistory(): Promise<SDKMessage[]> {
    await this.historyLoaded
    return [...this.history]
  }

  /** Push a synthetic message through the broadcast pipeline. Used by the
   *  v1 API to dispatch control events (choice_resolved / interrupted) to
   *  all active SSE listeners without polluting persisted history. */
  notifyListeners(msg: any): void {
    for (const listener of this.messageListeners) {
      try { listener(msg) } catch {}
    }
  }

  hasPendingPermission(toolUseId: string): boolean {
    return this.pendingPermissions.has(toolUseId)
  }

  hasPendingQuestion(toolUseId: string): boolean {
    return this.pendingQuestions.has(toolUseId)
  }

  private async _pushUserMessage(
    text: string,
    permissionMode?: SdkPermissionMode,
    images?: ImageInput[],
    executionPolicy?: TurnExecutionPolicy,
    traceTurnId?: string,
    authenticatedUserId?: string,
    authenticatedCallerId?: string,
    a2aRequest = false,
  ) {
    // A timer armed while the session sat idle would otherwise survive into
    // this turn's boot (nothing else cancels it before consume() runs) and
    // could destroy the session mid-ensureStarted. Failure paths that abort
    // the turn re-arm it themselves.
    this.cancelIdleCleanup()
    this.currentExecutionPolicy = executionPolicy
    this.currentToolCalls = 0
    this.currentConsecutivePolicyDenials = 0
    this.currentPolicyBreakerError = null
    this.currentRequiredInitialToolFailure = null
    this.currentToolResultReadCalls = 0
    this.currentKnowledgeReadCalls = 0
    this.currentDocumentationLookupMisses = 0
    this.currentRemediationKnowledgeRequired = false
    this.currentInjectedKnowledgeEvidence = false
    this.currentInjectedPostInitialToolContext = false
    this.currentPtuTraceEpoch = undefined
    this.currentInjectedKnowledgeByToolUseId.clear()
    this.currentAcceptedToolCapabilities.clear()
    this.currentToolNames.clear()
    const meta = await getLoop(this.id)
    const a2aCallerAssertion = isValidEmployeeId(authenticatedCallerId)
    this.currentA2ACallerId = a2aRequest && a2aCallerAssertion ? authenticatedCallerId : null
    let loopCallerId = callerIdFromLoopBinding(meta?.callerIdentity)
    if (
      loopCallerId
      && this.currentA2ACallerId
      && loopCallerId !== this.currentA2ACallerId
    ) {
      throw new Error(`${LOOP_CALLER_ID_MISMATCH_CODE}: current A2A caller differs from the loop binding`)
    }
    const authenticatedCaller = (a2aRequest || loopCallerId || this.currentA2ACallerId)
      ? null
      : await resolveAuthenticatedCallerId(authenticatedUserId)
    if (!loopCallerId && authenticatedCaller) {
      const resolution = resolveLoopCallerBinding(
        null,
        authenticatedCaller,
        "authenticated-user",
      )
      if (resolution.binding) {
        await patchLoopMeta(this.id, { callerIdentity: resolution.binding })
      }
      loopCallerId = resolution.callerId
    }
    const callerId = loopCallerId ?? this.currentA2ACallerId ?? authenticatedCaller
    const callerSource = loopCallerId
      ? "loop-binding"
      : this.currentA2ACallerId
        ? "a2a-metadata"
        : a2aRequest
          ? "a2a-metadata-missing"
          : callerId
            ? "authenticated-user"
            : "none"
    console.info(
      `[mcp-caller] loop=${this.id.slice(0, 8)} source=${callerSource}`,
    )
    if (this.q && this.sdkMcpCallerId !== callerId) {
      this.restartOnNextMessage()
    }
    this.currentMcpCallerId = callerId
    if (permissionMode && permissionMode !== this.currentPermissionMode) {
      this.currentPermissionMode = permissionMode
      patchLoopMeta(this.id, { config: { permission_mode: permissionMode } }).catch(() => {})
      if (this.q) {
        try { await this.q.setPermissionMode(permissionMode) } catch {}
      }
    }
    // Driver-handoff preamble: if POST /api/loops/:id/drive set a one-shot
    // pendingDriverNote, prepend a system-style line to this user message so
    // the model knows the human it's talking to has just changed. Cleared
    // atomically before ensureStarted so a transient crash doesn't leak it
    // into a second message.
    if (meta?.pendingDriverNote) {
      const { from, to, at } = meta.pendingDriverNote
      text = `[loopat] Driver handoff: this loop was previously driven by ${from}; from now on the active driver is ${to} (handoff at ${at}). The user you're now talking to may differ from the one who started the conversation.\n\n${text}`
      await patchLoopMeta(this.id, { pendingDriverNote: undefined }).catch(() => {})
    }
    await this.ensureStarted()
    const requiredCapability = executionPolicy?.requiredInitialToolCapability
    if (requiredCapability && this.q) {
      let preflightFailure: string | null
      try {
        const statuses = await this.q.mcpServerStatus()
        preflightFailure = requiredCapabilityPreflightFailure(requiredCapability, statuses)
      } catch {
        preflightFailure = `${A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE}:capability=${requiredCapability};reason=status_check_failed;servers=unknown`
      }
      if (preflightFailure) {
        console.warn(
          `[a2a-policy] capability preflight failed loop=${this.id.slice(0, 8)} capability=${requiredCapability}`,
        )
        this.restartOnNextMessage()
        throw new Error(preflightFailure)
      }
    }
    // Trace: open a new turn. id + reset seq + capture driver/profiles for the
    // tool_use/turn_end events emitted from consume(). recordEvent is non-blocking.
    this.traceTurnId = traceTurnId ?? randomUUID()
    this.turnSpan?.setAttribute("turn.id", this.traceTurnId)
    this.traceSeq = 0
    this.traceUser = (meta?.createdBy as string) ?? "unknown"
    this.traceProfiles = Array.isArray(meta?.config?.profiles) ? (meta!.config!.profiles as string[]) : []
    recordEvent({ loopId: this.id, user: this.traceUser, profiles: this.traceProfiles, turnId: this.traceTurnId, seq: this.traceSeq++, type: "turn_start", detail: typeof text === "string" ? text.slice(0, 200) : null })
    // No images → preserve the historical string-content shape so jsonl
    // replay stays byte-identical with pre-image sessions.
    let content: SDKUserMessage["message"]["content"]
    if (images && images.length > 0) {
      const blocks: any[] = []
      if (text) blocks.push({ type: "text", text })
      for (const img of images) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mediaType, data: img.data },
        })
      }
      content = blocks
    } else {
      content = text
    }
    const userMsg: SDKUserMessage = {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      uuid: randomUUID(),
    }
    ;(userMsg as SDKUserMessage & { turn_id: string }).turn_id = this.traceTurnId
    this.history.push(userMsg)
    this.persist(userMsg)
    this.broadcast(userMsg)
    this.input.push(userMsg)
  }

  /** Process the next queued message. Called from consume()'s finally block
   *  after each generation completes. Only starts the next message; subsequent
   *  messages are handled recursively by consume()'s finally. */
  private processNextInQueue() {
    if (this.queueProcessing) return // already processing
    if (this.messageQueue.length === 0) {
      this.broadcast({ type: "queue_update", queue: [] })
      return
    }
    this.queueProcessing = true
    const next = this.messageQueue.shift()!
    this.broadcast({ type: "queue_update", queue: this.messageQueue.map(m => m.text) })
    this._pushUserMessage(
      next.text,
      next.permissionMode,
      next.images,
      next.executionPolicy,
      next.traceTurnId,
      next.authenticatedUserId,
      next.authenticatedCallerId,
      next.a2aRequest,
    ).catch((e) => {
      console.error("[loopat] queued message failed:", e)
      this.queueProcessing = false
      if (!this.q) {
        this.consuming = false
        this.generating = false
      }
      // Try next message on failure
      if (this.messageQueue.length > 0) this.processNextInQueue()
      else {
        this.broadcast({ type: "queue_update", queue: [] })
        if (this.subscribers.size === 0) this.scheduleIdleCleanup()
      }
    })
  }

  async answerQuestions(toolUseID: string, answers: Record<string, string>) {
    const pending = this.pendingQuestions.get(toolUseID)
    if (!pending) return
    this.pendingQuestions.delete(toolUseID)
    // Include original questions alongside answers so the CLI tool receives both
    pending.resolve({ behavior: "allow", updatedInput: { questions: pending.questions, answers } })
  }

  async answerPermission(toolUseID: string, allow: boolean) {
    const pending = this.pendingPermissions.get(toolUseID)
    if (!pending) return
    this.pendingPermissions.delete(toolUseID)
    if (allow) {
      pending.resolve({ behavior: "allow", updatedInput: {} })
    } else {
      pending.resolve({ behavior: "deny", message: "User denied permission" })
    }
  }

  async setMaxThinkingTokens(tokens: number | null) {
    if (this.q) {
      try { await this.q.setMaxThinkingTokens(tokens) } catch {}
    }
  }

  async getContextUsage() {
    // The SDK query is torn down after each turn (this.q = null). Serve the
    // last cached usage while idle so the UI keeps the authoritative number
    // between turns instead of falling back to a rougher estimate.
    if (!this.q) return this.lastContextUsage
    try {
      const usage = await this.q.getContextUsage()
      // Guard: right after a query starts, before the conversation loads,
      // totalTokens can be nonsensically small (a bare system prompt is already
      // thousands of tokens). Treat anything under 100 as transitional noise and
      // keep serving the last good value.
      if (!usage || usage.totalTokens < 100) return this.lastContextUsage
      // Guard: reject bailian's inflated stream-start estimate. Mid-stream, the
      // gateway's message_start reports the whole context as uncached input
      // (input ≈ 170k, output_tokens === 0, cache_read === 0) and keeps doing so
      // for the entire streaming call. A real settled measurement always has
      // output_tokens > 0 (the model has produced tokens), with input as the
      // small uncached delta and cache_read as the cached prefix (~124k). Any
      // reading with output_tokens === 0 is a pre-generation snapshot, never a
      // valid context measurement — keep the last settled value instead so the
      // cache is never poisoned by the estimate. The formula itself is correct;
      // we only refuse to trust a record captured before generation began.
      if (usage.apiUsage && usage.apiUsage.output_tokens === 0) return this.lastContextUsage
      // Mirror the SDK's native usage — this is exactly what /context reports.
      // We intentionally do NOT override maxTokens with the configured window:
      // the CLI ignores it for glm-family models (rawMaxTokens stays 200k) and
      // auto-compact runs against the SDK window, so overriding only desyncs the
      // pie from what actually governs compaction.
      this.lastContextUsage = usage
      return usage
    } catch {
      return this.lastContextUsage
    }
  }

  /** Update the cached context usage with a settled per-call measurement and
   *  broadcast it. `settled` = input + cache_read + cache_creation of ONE API
   *  call — the model's own report of its current context. Called from the
   *  consume loop on every main-conversation message_delta (so the UI refreshes
   *  between tool rounds and the climb toward the auto-compact threshold is
   *  visible) and at result time as the turn's final value. Costs nothing
   *  upstream: the numbers already ride the stream. */
  private pushContextUsage(settled: number) {
    const maxTokens = this.lastContextUsage?.maxTokens
      ?? (this.configuredContextWindow && this.configuredContextWindow > 0 ? this.configuredContextWindow : 200000)
    const percentage = maxTokens > 0 ? Math.round((settled / maxTokens) * 100) : 0
    const model = this.lastContextUsage?.model ?? this.activeModelId ?? ""
    if (this.lastContextUsage) {
      this.lastContextUsage = { ...this.lastContextUsage, totalTokens: settled, percentage }
    } else {
      // Fresh session (e.g. after server restart): seed the cache with a
      // minimal record so reconnect-time get_context_usage serves the settled
      // totals instead of null. Categories stay empty — the UI only consumes
      // totalTokens/maxTokens/percentage/model.
      this.lastContextUsage = {
        categories: [], totalTokens: settled, maxTokens, rawMaxTokens: maxTokens,
        percentage, gridRows: [], model, memoryFiles: [], mcpTools: [], agents: [],
        isAutoCompactEnabled: true,
        apiUsage: null,
      }
    }
    this.broadcast({ type: "context_usage", totalTokens: settled, maxTokens, percentage, model } as any)
  }

  async interrupt() {
    this.generating = false
    if (this.q) await this.q.interrupt().catch(() => {})
  }

  /** Background in-flight foreground tasks (Bash commands + subagents) so the
   *  turn finalizes and the queue can drain. Returns false if there was
   *  nothing to background — useful for telling the caller whether the next
   *  user message will actually go through immediately. */
  async backgroundTasks(): Promise<boolean> {
    if (!this.q) return false
    return this.q.backgroundTasks().catch((e: any) => {
      console.warn(`[sdk:${this.id.slice(0, 8)}] backgroundTasks failed: ${e?.message ?? e}`)
      return false
    })
  }

  getQueueLength(): number {
    return this.messageQueue.length
  }

  removeQueueItem(index: number) {
    if (index >= 0 && index < this.messageQueue.length) {
      this.messageQueue.splice(index, 1)
      this.broadcast({ type: "queue_update", queue: this.messageQueue.map(m => m.text) })
    }
  }

  clearQueue() {
    this.messageQueue = []
    this.queueProcessing = false
    this.broadcast({ type: "queue_update", queue: [] })
  }

  /** Tear down the SDK process and disconnect all subscribers. Used when a
   *  loop is archived so no orphaned processes remain. */
  async destroy() {
    this.destroyed = true
    this.cancelIdleCleanup()
    this.generating = false
    this.queueProcessing = false
    this.messageQueue = []
    sessions.delete(this.id)
    // Release the SDK side of the container activity registry; the container
    // will be `podman stop`'d after CONTAINER_IDLE_MS unless something else
    // (e.g. PTY subscribers) keeps it active.
    markInactive(this.id, "sdk")
    // Interrupt the SDK child BEFORE stopping the gateway. The exec process
    // holds the gateway port in its env; stopping the gateway first frees the
    // port while the child is still alive, and another session can grab it —
    // the dying child's next API call then hits the wrong upstream.
    if (this.q) {
      try { await this.q.interrupt() } catch {}
      this.q = null
    }
    // SIGKILL the podman exec child — q.interrupt() only sends SIGTERM and
    // the SDK's SIGTERM→SIGKILL grace (~5s) leaves a window where the child
    // is still alive and can make API calls through a gateway that may have
    // already been reused by another session on the same port.
    if (this.childPid) {
      try { process.kill(this.childPid, "SIGKILL") } catch {}
      this.childPid = null
    }
    // The SIGKILL above only reaches the host-side podman-exec wrapper; the
    // in-container claude needs its own kill. Use the cmdline-verified sweep
    // rather than the pidfile: destroy() can run long after the last turn,
    // when the recorded PID is dead and may have been recycled by an
    // unrelated in-container process.
    await killStaleSdkClaude(this.id)
    for (const [, pending] of this.pendingQuestions) {
      pending.reject(new Error("loop archived"))
    }
    this.pendingQuestions.clear()
    if (this.gateway) { try { this.gateway.stop() } catch {}; this.gateway = null; this.gatewayUpstream = null }
    const closeMsg = JSON.stringify({ type: "error", message: "loop archived" })
    for (const [ws] of this.subscribers) {
      try { ws.send(closeMsg) } catch {}
      try { ws.close() } catch {}
    }
    this.subscribers.clear()
  }

  /**
   * Equivalent to CC TUI's `/clear`: ends the in-flight SDK conversation
   * and makes the next message start with zero AI context — while keeping
   * old session jsonls intact (still resumable via `claude --resume`).
   *
   * Mechanism: touch a fresh empty `<new-uuid>.jsonl` in the same
   * `projects/<encoded-cwd>/` dir(s) the SDK uses. `claude --continue`
   * picks "the most recent" jsonl by mtime, so on the next query it finds
   * this empty file and resumes with 0 prior turns. Older jsonls stay in
   * place — `claude --resume` still lists them, matching CC behavior. No
   * persistent session-id state is needed.
   *
   * messages.jsonl (our chat record) is NOT modified beyond appending a
   * `clear-boundary` marker. Marker broadcasts to clients (UI divider),
   * persists to disk (segments the log into per-session ranges), and is
   * visible to future readers (humans + AI) so they can tell which
   * messages belong to which SDK session window.
   */
  /**
   * Strip all `thinking` / `redacted_thinking` content blocks from every
   * SDK jsonl in this loop. Used before swapping to a provider that won't
   * recognize the existing thinking signatures (different baseUrl / account
   * / gateway). The plain user/assistant text stays — the AI's context is
   * preserved minus the cryptographically-signed reasoning chains, which
   * are useless to the new provider anyway.
   *
   * Originals backed up to `.claude/projects-archive/<ts>/<sub>/<file>`.
   * Returns the number of blocks stripped across all sessions.
   *
   * Side effects: interrupts current query and resets the pushIterable so
   * the next sendUserText spawns fresh against the rewritten jsonl.
   */
  /** Rewrite every CC session jsonl, applying `transform` to each message's
   *  content array (archiving originals before writing). Pure jsonl I/O — does
   *  NOT touch this.q / this.input, so it's safe to call mid-spawn (the
   *  auto-strip path) without dropping a queued user message. */
  private async sanitizeSessionJsonl(
    transform: (content: any[]) => { content: any[]; removed: number },
  ): Promise<{ stripped: number; sessionsTouched: number }> {
    const projectsDir = join(loopClaudeDir(this.id), "projects")
    let stripped = 0
    let sessionsTouched = 0
    const ts = new Date().toISOString().replace(/[:.]/g, "-")
    const archiveDir = join(loopClaudeDir(this.id), "projects-archive", ts)
    try {
      const subdirs = await readdir(projectsDir)
      for (const sub of subdirs) {
        const subPath = join(projectsDir, sub)
        const files = await readdir(subPath).catch(() => [])
        for (const f of files) {
          if (!f.endsWith(".jsonl")) continue
          const filePath = join(subPath, f)
          const raw = await readFile(filePath, "utf8")
          const lines = raw.split("\n")
          const out: string[] = []
          let changed = false
          for (const line of lines) {
            if (!line) { out.push(line); continue }
            try {
              const obj = JSON.parse(line)
              const content = obj?.message?.content
              if (Array.isArray(content)) {
                const r = transform(content)
                if (r.removed > 0) {
                  stripped += r.removed
                  obj.message.content = r.content
                  changed = true
                  out.push(JSON.stringify(obj))
                  continue
                }
              }
              out.push(line)
            } catch {
              out.push(line)
            }
          }
          if (changed) {
            sessionsTouched++
            await mkdir(join(archiveDir, sub), { recursive: true })
            await writeFile(join(archiveDir, sub, f), raw)
            await writeFile(filePath, out.join("\n"))
          }
        }
      }
    } catch {}
    return { stripped, sessionsTouched }
  }

  /** Interrupt the current query + reset the input stream, so the next message
   *  respawns and replays the just-rewritten history. Shared by the manual
   *  strip endpoints. */
  private async resetForHistoryRewrite() {
    if (this.q) {
      try { await this.q.interrupt() } catch {}
      this.q = null
      this.input = pushIterable<SDKUserMessage>()
    }
  }

  async stripThinkingBlocks(): Promise<{ stripped: number; sessionsTouched: number }> {
    await this.resetForHistoryRewrite()
    return this.sanitizeSessionJsonl(stripThinkingFromContent)
  }

  async stripImageBlocks(): Promise<{ stripped: number; sessionsTouched: number }> {
    await this.resetForHistoryRewrite()
    return this.sanitizeSessionJsonl(stripImagesFromContent)
  }

  async clear(by: string) {
    // 1. Stop in-flight generation if any.
    if (this.q) {
      try { await this.q.interrupt() } catch {}
      this.q = null
    }
    // 2. Drop SDK context without deleting history. Touch an empty new
    //    jsonl in each existing encoded-cwd subdir so --continue picks it.
    //    If no subdir exists yet (no SDK has spawned in this loop), the
    //    first post-clear message creates one naturally and starts fresh.
    const projectsDir = join(loopClaudeDir(this.id), "projects")
    try {
      const subdirs = await readdir(projectsDir)
      for (const sub of subdirs) {
        const newPath = join(projectsDir, sub, randomUUID() + ".jsonl")
        try { await writeFile(newPath, "") } catch {}
      }
    } catch {
      // projects/ doesn't exist yet — nothing to do; SDK state is already empty
    }
    // 3. Increment usage session counter and record in usage.jsonl.
    this.usageSession++
    const ts = new Date().toISOString()
    appendLoopUsageClear(this.id, this.usageSession, ts).catch(() => {})
    // 4. Append boundary marker (in-memory + jsonl + broadcast).
    const marker = { type: "clear-boundary" as const, ts, by }
    this.history.push(marker as any)
    this.persist(marker)
    this.broadcast(marker)
  }
}

const sessions = new Map<string, LoopSession>()

// Backstop for the reaper: the "sdk" activity source is held for a session's
// whole lifetime (markActive on start, markInactive in destroy()). It's
// genuinely live iff the session object still exists in the map. If the
// registry lists "sdk" but the session is gone, the source is stale.
registerActivityLivenessCheck("sdk", (loopId) => sessions.has(loopId))

// Tell podman's gcIdleContainers when a loop's SDK is mid-generation so it
// can skip the loop — killing a running query loses user work (chat has no
// result, tool dies mid-flight). Symmetric with the liveness check above:
// both are "is this loop genuinely in use" predicates, used by different
// consumers (reaper vs GC).
registerBusyChecker((loopId) => {
  const s = sessions.get(loopId)
  return s?.isBusy() ?? false
})

// ── stale-session sweeper (backstop) ────────────────────────────────────────
// Idle cleanup destroys a session 5 min after its last subscriber leaves —
// but only if nothing pins it. A pin that never releases (a dead WebSocket
// that never fired onClose, a hung turn the watchdog somehow missed) keeps
// the session in the map forever, which keeps the container running and its
// CNI IP allocated forever. The sweeper is the last line of defense: any
// session with no observable activity (persisted message / client attach)
// for SESSION_MAX_STALE_MS is force-destroyed. A genuinely working session
// persists messages continuously and is never stale.

const SESSION_MAX_STALE_MS = Number(process.env.LOOPAT_SESSION_MAX_STALE_MS) || 24 * 60 * 60 * 1000
const SESSION_SWEEP_INTERVAL_MS = Number(process.env.LOOPAT_SESSION_SWEEP_INTERVAL_MS) || 10 * 60_000

/** One sweep pass — exported for tests. Returns the ids destroyed. */
export function sweepStaleSessionsOnce(maxStaleMs = SESSION_MAX_STALE_MS): string[] {
  const now = Date.now()
  const destroyed: string[] = []
  for (const [id, s] of sessions) {
    const last = (s as any).lastActivityAt as number
    if (now - last <= maxStaleMs) continue
    console.warn(`[loop:${id.slice(0, 8)}] session stale for ${Math.round((now - last) / 3_600_000)}h — force-destroying`)
    destroyed.push(id)
    void s.destroy()
  }
  return destroyed
}

let _staleSweepTimer: ReturnType<typeof setInterval> | null = null
/** Start the periodic stale-session sweep. Idempotent. */
export function startStaleSessionSweeper(): void {
  if (_staleSweepTimer) return
  _staleSweepTimer = setInterval(() => {
    try { sweepStaleSessionsOnce() } catch (e: any) {
      console.warn(`[loopat] stale-session sweep failed: ${e?.message ?? e}`)
    }
  }, SESSION_SWEEP_INTERVAL_MS)
  if (typeof (_staleSweepTimer as any).unref === "function") (_staleSweepTimer as any).unref()
}

/**
 * Snapshot of in-memory session activity for the admin dashboard.
 * Only includes loops whose `LoopSession` has been instantiated (i.e. someone
 * touched them via attach / sendUserText / etc.). Idle loops aren't here.
 */
export function getActivitySnapshot(): Array<{
  id: string
  wsCount: number
  generating: boolean
}> {
  return [...sessions.entries()].map(([id, s]) => ({
    id,
    wsCount: (s as any).subscribers.size as number,
    generating: (s as any).generating as boolean,
  }))
}

export function getSession(id: string): LoopSession {
  let s = sessions.get(id)
  if (!s) {
    s = new LoopSession(id)
    sessions.set(id, s)
  }
  return s
}

/** Return the in-memory session if one exists; never create. Used by read-only
 *  paths (e.g. GET /loops/:id/messages) that must not allocate a session for
 *  a cold loop — `getSession` would create one and the new instance would
 *  leak (idle cleanup is only scheduled on attach/detach + consume-finally,
 *  neither of which read-only requests trigger). */
export function peekSession(id: string): LoopSession | undefined {
  return sessions.get(id)
}

/** Read persisted history straight off disk, with no LoopSession side effects.
 *  Use for read-only access when there is no live session. May lag the
 *  in-memory copy by one message since `persist` is fire-and-forget. */
export async function readHistoryFromDisk(id: string): Promise<SDKMessage[]> {
  try {
    const raw = await readFile(loopHistoryPath(id), "utf8")
    const out: SDKMessage[] = []
    for (const line of raw.split("\n")) {
      if (!line) continue
      try { out.push(JSON.parse(line) as SDKMessage) } catch {}
    }
    return out
  } catch {
    return []
  }
}

/** Destroy a loop's session if one exists. No-op if there is no active session. */
export function destroySession(id: string): boolean {
  const s = sessions.get(id)
  if (!s) return false
  s.destroy()
  return true
}

/**
 * Restart the in-memory LoopSession for one loop, if it exists.
 *
 * "Restart" means: interrupt the current `query()` so the next user message
 * re-runs `ensureStarted` — which re-reads vault tokens, `mcpServers`,
 * provider env, etc. The SDK reads its session JSONL on respawn
 * (`continue: true`), so conversation history is preserved.
 *
 * Returns true if a session was restarted, false if the loop had no active
 * session (no-op).
 */
export function restartSession(id: string): boolean {
  const s = sessions.get(id)
  if (!s) return false
  s.restartOnNextMessage()
  return true
}
