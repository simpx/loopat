import rootPkg from "../../package.json" with { type: "json" }
import { traceMiddleware, shutdownTracing } from "./tracer"
import { Hono, type Context } from "hono"
import { cors } from "hono/cors"
import { createBunWebSocket } from "hono/bun"
import { existsSync } from "node:fs"
import { execFile, execFileSync, spawn } from "node:child_process"
import { promisify } from "node:util"
import { listLoops, createLoop, getLoop, loopExists, patchLoopMeta, pinUnpinnedLoopDefaults, backfillAllMounts, ensureWorkspaceDirs, provisionUserPersonal, importPersonalFromRepo, setupPersonalViaProvider, listPersonalReposViaProvider, authenticateViaProvider, isPersonalFresh, ensureUiNotesWorktree, syncUiNotes, ffUpdateUiNotes, discardUiNotes, notesBehind, inspectPersonalDirty, syncPersonalToRemote, deletePersonalVault, pullPersonalFromRemote, pushPersonalToRemote, refreshPersonalDiskFromRemote, savePersonalDiskAndPush, ensureContextMounts, effectiveDriver, isDriver, distillLoop, listKnowledgeProposals, knowledgeProposalDiff, mergeKnowledgeProposal, discardKnowledgeProposal, pushKnowledgeProposal, isLocalProposal, inspectRepoSync, pullRepoFromRemote, pushRepoToRemote, ensureUserContext, listVaultPublicKeys, userOnboarding, submitOnboarding, dismissOnboarding, deviceFlowStart, deviceFlowPoll } from "./loops"
import { getEphemeralHostPort, probePodman, stopAllWorkspaceContainers, ensureServeContainer, ensurePortProxyContainer, ensureSandboxImage, buildPodmanExecArgs, ensureContainer, containerName, startCniLeaseGc, startIdleContainerReaper, V_LOOP_WORKDIR } from "./podman"
import { listLoopAgents } from "./compose"
import { startMcpAuth, completeMcpAuth, probeOAuthSupport, evictOAuthProbe, parseBearerEnvName, mcpRequiredEnvs, parseTemplateVars, type OAuthSupport } from "./mcp-oauth"
import { DEFAULT_VAULT, loadVaultEnvs } from "./vaults"
import {
  initChat,
  listChannels,
  createChannel,
  deleteChannel,
  getOrCreateDm,
  getConv,
  userCanAccess,
  listConversationsForUser,
  listMessages,
  listThread,
  postMessage,
  markRead,
  snapshotThreadToJsonl,
} from "./chat"
import { loopContextChatDir } from "./paths"
import { join as pathJoin, dirname } from "node:path"
import { ensurePersonalKeypair, getPublicKey } from "./personal-keys"
// `destroySession` here clashes with auth's session-token destroyer; alias to
// keep both callable without import-order-dependent shadowing.
import { getSession, destroySession as destroyLoopSession, restartSession, getActivitySnapshot, startStaleSessionSweeper, MAX_IMAGES_PER_MESSAGE, BASE64_RE } from "./session"
import { listDir, listDirRecursive, readWorkdirFile, writeWorkdirFile, deleteWorkdirFile, createWorkdirFolder } from "./files"
import { vaultList, vaultFlatList, vaultRead, vaultWrite, vaultCreateFile, vaultCreateFolder, vaultDelete, vaultBacklinks, listTopics, type VaultId } from "./workspace"
// sandboxes module removed — no /api/sandboxes/* routes in the profile model.
// Use /api/profiles + /api/personal/default-profiles instead.
import { attachTerm, detachTerm, writeTerm, resizeTerm, killTerm } from "./term"
import {
  LOOPAT_HOME,
  LOOPAT_DB_HOME,
  LOOPAT_INSTALL_DIR,
  WORKSPACE,
  loopContextKnowledge,
  loopContextNotes,
  loopContextPersonal,
  loopContextRepos,
  loopWorkdir,
  loopHistoryPath,
  loopChatHistoryPath,
  workspaceKnowledgeDir,
  workspaceNotesDir,
  workspaceRepoDir,
  workspaceReposDir,
  personalKnowledgeDir,
  personalNotesDir,
  personalRepoDir,
  personalReposDir,
  personalVaultEnvPath,
  loopsDir,
} from "./paths"
import { loadConfig, loadPersonalConfig, savePersonalConfig, saveWorkspaceConfig, getActiveProvider, parseDefault, readPersonalDiskRaw, savePersonalDisk, describeApiKeyRef, writeVaultEnv, deleteVaultEnv, writeVaultMount, deleteVaultMount, listVaultMounts, loadA2AConfig, saveA2AConfig, clampA2ARouterRolloutPercent, type PersonalConfigDisk, type ProviderConfig, type ModelEntry, type A2ASkill } from "./config"
import type { ResponseRedactionPolicy } from "./a2a-redaction"
import { queryUserTokenUsage, queryWorkspaceTokenUsage, queryDailyTokenUsage, queryLoopTokenUsage } from "./usage"
import {
  A2A_REQUIRED_REQUEST_FIELDS,
  createApiToken,
  listApiTokens,
  revokeApiToken,
  updateApiToken,
  type A2ARequiredRequestField,
} from "./api-tokens"
import { listSchedules, createSchedule, updateSchedule, deleteSchedule, runScheduleNow, startScheduler, type Schedule } from "./scheduler"
import { listBoards, createBoard, renameBoard, listKanbanColumns, addCard, toggleCard, deleteCard, moveCard, updateCardMeta, updateCardBlock, reorderCards, createColumn, deleteColumn, readKanbanConfig, saveColumnOrder, setColumnColor, renameColumn, assignDriverForCard, createLoopFromCard, linkLoopToCard, kanbanUserCtx } from "./kanban"
import { printBootstrapBanner, printReadyLine } from "./bootstrap"
import { assertLoopatDbHomeWritable, assertLoopatHomeWritable } from "./home-preflight"
import { resolveProvider, loadExtensionProviders } from "./providers"
import { ensureSandboxClaudeBinary } from "./claude-binary"
import { serveHostExec, hostExecSocketPath } from "./host-exec"
import {
  createUser,
  findUser,
  setPersonalRepo,
  verifyPassword,
  createSession,
  destroySession,
  setSessionCookie,
  clearSessionCookie,
  getRequestUserId,
  requireAuth,
  requireAdmin,
  COOKIE_NAME,
  isValidUsername,
  listUsers,
  activateUser,
  setUserRole,
  deleteUser,
  resetPassword,
  findUserByOAuth,
  createOAuthUser,
} from "./auth"
import { getExternalAuth } from "./git-host"
import { migrateDeprecatedSpectrumMcpServer } from "./mcp-server-migrations"
import { getCookie } from "hono/cookie"
import { createPerfStats } from "./perf-stats"
import { selectSubscribedStatusUpdates, StatusWatcherRegistry } from "./loop-status-subscriptions"

const execFileP = promisify(execFile)

const { upgradeWebSocket, websocket } = createBunWebSocket()

// ── Kanban real-time hub ──

type KanbanSubscriber = { ws: any; userId: string }
const kanbanSubscribers = new Set<KanbanSubscriber>()

function kanbanBroadcast(msg: object) {
  const payload = JSON.stringify(msg)
  for (const sub of kanbanSubscribers) {
    try { sub.ws.send(payload) } catch {}
  }
}

function kanbanNotify() {
  kanbanBroadcast({ type: "kanban_update" })
}

type Variables = { userId: string }
export const app = new Hono<{ Variables: Variables }>()

app.use("/api/*", cors({ origin: (o) => o ?? "*", credentials: true }))
// API responses are live workspace state, frequently followed by a read after
// write (for example provider settings).  Do not let a browser or an internal
// reverse proxy reuse an authenticated response from before the write.  Keep
// endpoint-specific policies such as SSE's `no-cache` when already present.
app.use("/api/*", async (c, next) => {
  await next()
  if (!c.res.headers.has("cache-control")) {
    c.res.headers.set("cache-control", "no-store")
  }
})
const perfStats = createPerfStats({
  getLoadSnapshot: () => {
    const sessions = getActivitySnapshot()
    return {
      sessions: sessions.length,
      generating: sessions.filter((session) => session.generating).length,
    }
  },
})
app.use("/api/*", perfStats.middleware)
app.use("/api/*", traceMiddleware())

// public routes
app.get("/api/health", (c) => c.json({ ok: true, loopatHome: LOOPAT_HOME, loopatDbHome: LOOPAT_DB_HOME, workspace: WORKSPACE }))

app.get("/api/version", (c) => {
  let branch = "unknown", commit = "unknown"
  // stdio stderr=ignore: under npx the install dir isn't a git repo, so git
  // prints "fatal: not a git repository" to stderr. Without this it inherits
  // the parent stderr and leaks that line to the console on every poll of this
  // endpoint — suppress it (the catch already handles the non-git case).
  const gitStdio: ["ignore", "pipe", "ignore"] = ["ignore", "pipe", "ignore"]
  try { branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: gitStdio }).trim() } catch {}
  try { commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: gitStdio }).trim() } catch {}
  return c.json({ branch, commit })
})

// Loop API v1 — see docs/api-v1.md. Public surface for bot frameworks + the
// web app's chat experience. All other web features stay on internal WS/REST.
import { buildApiV1 } from "./api-v1"
app.route("/api/v1", buildApiV1())

// Internal service contract for answer-quality feedback systems. This is
// deliberately separate from user-scoped v1 tokens: callers read team-wide
// loops and trigger idempotent distill jobs without changing source transcripts.
import { buildAnswerQualityIntegration } from "./answer-quality-integration"
app.route("/api/integrations/answer-quality", buildAnswerQualityIntegration())

// A2A (Agent-to-Agent) adapter — per-user Agent Card + JSON-RPC under /a2a/<user>.
// Mounted before the SPA catch-all so those routes resolve.
import { buildA2A } from "./a2a"
app.route("/", buildA2A())

// Webhook reverse-proxy — bridge the public front-door to the ops deploy
// webhook receiver (loopat-ops/deploy/webhook/webhook-server.ts) running on
// the same box. The receiver exposes POST /__deploy and GET /__health; both
// are proxied here so they're reachable through the public front-door.
//
// In dev mode Vite's proxy forwards these → the webhook port. In prod the
// single bun server IS the front-door (no Vite), so the same request would
// otherwise fall through to the SPA catch-all. These routes restore parity.
//
// The webhook port is per-env (daily=9000, pre=9001) — the SAME mapping as
// webhook-server.ts's DEFAULT_PORT_BY_ENV. The box's app.env injects DEPLOY_ENV
// (or an explicit DEPLOY_WEBHOOK_PORT override) so this resolves to the local
// receiver. Auth is unchanged: the X-Deploy-Token header is passed straight
// through and validated by the webhook server — these routes add no new trust,
// they only forward to an already-protected endpoint (/__health needs none).
const WEBHOOK_PORT_BY_ENV: Record<string, number> = { daily: 9000, pre: 9001 }
const DEPLOY_WEBHOOK_PORT = Number(
  process.env.DEPLOY_WEBHOOK_PORT ??
    WEBHOOK_PORT_BY_ENV[process.env.DEPLOY_ENV ?? ""] ??
    9000,
)
const DEPLOY_WEBHOOK_TARGET_HOST = process.env.DEPLOY_WEBHOOK_PROXY_HOST ?? "127.0.0.1"

const proxyToWebhook = async (c: Context) => {
  const url = new URL(c.req.url)
  const target = `http://${DEPLOY_WEBHOOK_TARGET_HOST}:${DEPLOY_WEBHOOK_PORT}${url.pathname}${url.search}`
  try {
    return await fetch(target, {
      method: c.req.method,
      headers: c.req.raw.headers,
      body: c.req.raw.body,
      redirect: "manual",
      // Bun/undici require `duplex` when streaming a request body through fetch;
      // it isn't in every lib DOM RequestInit, so widen the type rather than
      // risk an unused-@ts-expect-error when it is present.
      duplex: "half",
    } as RequestInit & { duplex: "half" })
  } catch {
    return c.json(
      { ok: false, error: "deploy webhook receiver unreachable", port: DEPLOY_WEBHOOK_PORT },
      502,
    )
  }
}

app.all("/__deploy", proxyToWebhook)
app.all("/__health", proxyToWebhook)

// ── workspace serve config ──

function getLocalIp(): string {
  const nets = networkInterfaces()
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (!net.internal && net.family === "IPv4") return net.address
    }
  }
  return "127.0.0.1"
}

app.get("/api/serve/config", requireAdmin, async (c) => {
  const cfg = await loadConfig()
  const domain = cfg.serveDomain ?? "nip.io"
  const ip = getLocalIp()
  const isNip = domain === "nip.io"
  return c.json({
    // Standard serve
    serveEnabled: cfg.serveEnabled ?? true,
    domain,
    ip,
    baseUrl: isNip ? `.${ip}.${domain}` : `.${domain}`,
    withPort: cfg.serveWithPort ?? false,
    https: cfg.serveHttps ?? false,
    displayPort: cfg.serveDisplayPort ?? 7788,
    // Dynamic port
    serveDynamicEnabled: cfg.serveDynamicEnabled ?? false,
    serveDynamicDomain: cfg.serveDynamicDomain ?? "",
    serveDynamicPortRange: cfg.serveDynamicPortRange ?? "10000-20000",
    serveDynamicUdpEnabled: cfg.serveDynamicUdpEnabled ?? false,
    serveDynamicStaticEnabled: cfg.serveDynamicStaticEnabled ?? false,
    // Ephemeral port: kernel-assigned host port per loop, changes on
    // every loop restart. No port-proxy involved.
    serveEphemeralEnabled: cfg.serveEphemeralEnabled ?? false,
    serveEphemeralDomain: cfg.serveEphemeralDomain ?? "",
  })
})

app.put("/api/serve/config", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const patch: Record<string, unknown> = {}
  if (typeof body.domain === "string" && body.domain.trim()) patch.serveDomain = body.domain.trim()
  if (typeof body.withPort === "boolean") patch.serveWithPort = body.withPort
  if (typeof body.https === "boolean") patch.serveHttps = body.https
  if (typeof body.displayPort === "number") patch.serveDisplayPort = body.displayPort
  if (typeof body.serveEnabled === "boolean") patch.serveEnabled = body.serveEnabled
  if (typeof body.serveDynamicEnabled === "boolean") patch.serveDynamicEnabled = body.serveDynamicEnabled
  if (typeof body.serveDynamicDomain === "string") patch.serveDynamicDomain = body.serveDynamicDomain.trim()
  if (typeof body.serveDynamicPortRange === "string") patch.serveDynamicPortRange = body.serveDynamicPortRange.trim()
  if (typeof body.serveDynamicUdpEnabled === "boolean") patch.serveDynamicUdpEnabled = body.serveDynamicUdpEnabled
  if (typeof body.serveDynamicStaticEnabled === "boolean") patch.serveDynamicStaticEnabled = body.serveDynamicStaticEnabled
  if (typeof body.serveEphemeralEnabled === "boolean") patch.serveEphemeralEnabled = body.serveEphemeralEnabled
  if (typeof body.serveEphemeralDomain === "string") patch.serveEphemeralDomain = body.serveEphemeralDomain.trim()
  if (Object.keys(patch).length === 0) return c.json({ error: "no fields to update" }, 400)
  await saveWorkspaceConfig(patch)
  return c.json({ ok: true })
})

app.get("/api/serve/alias-check", requireAuth, async (c) => {
  const alias = (c.req.query("alias") ?? "").trim().toLowerCase()
  const loopId = (c.req.query("loopId") ?? "").trim()
  if (!alias) return c.json({ available: false, reason: "alias required" })
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(alias)) {
    return c.json({ available: false, reason: "Only lowercase letters, numbers, and hyphens allowed" })
  }
  const allLoops = await listLoops()
  for (const loop of allLoops) {
    if (loop.id === loopId) continue
    if (loop.id.slice(0, 8) === alias || loop.shareAlias === alias) {
      return c.json({ available: false, reason: "Already in use" })
    }
  }
  return c.json({ available: true })
})

// Return a random unused port from the dynamic port range, or null if none available.
app.get("/api/serve/available-port", requireAuth, async (c) => {
  const cfg = await loadConfig()
  const range = cfg.serveDynamicPortRange || "10000-20000"
  const [lo, hi] = range.split("-").map(Number)
  if (!lo || !hi || lo >= hi) return c.json({ port: null, error: "invalid port range" })

  // Port-proxy maps the entire range — binding test would always fail.
  // Just pick a port not already claimed by another ENABLED loop.
  const used = new Set<number>()
  try {
    const all = await listLoops()
    for (const loop of all) {
      if (loop.shareEnabled && loop.shareExternalPort) used.add(loop.shareExternalPort)
    }
  } catch {}

  for (let i = 0; i < 100; i++) {
    const port = lo + Math.floor(Math.random() * (hi - lo + 1))
    if (!used.has(port)) return c.json({ port })
  }
  return c.json({ port: null, error: "no available port in range" })
})

// Check if a specific port is available for use by a loop.
app.get("/api/serve/check-port", requireAuth, async (c) => {
  const port = parseInt(c.req.query("port") ?? "")
  const loopId = (c.req.query("loopId") ?? "").trim()
  if (!port || port < 1 || port > 65535) return c.json({ available: false, reason: "Invalid port" })

  const cfg = await loadConfig()
  const range = cfg.serveDynamicPortRange || "10000-20000"
  const [lo, hi] = range.split("-").map(Number)
  if (port < lo || port > hi) return c.json({ available: false, reason: `Port outside configured range (${range})` })

  // Check if another ENABLED loop already claims this port
  try {
    const all = await listLoops()
    for (const loop of all) {
      if (loop.id === loopId) continue
      if (loop.shareEnabled && loop.shareExternalPort === port) {
        return c.json({ available: false, reason: `Port ${port} is already used by another loop` })
      }
    }
  } catch {}

  return c.json({ available: true })
})

// ── providers (auth required) ──
// Merges personal + workspace configs. Personal providers take precedence
// (they carry per-user apiKeys via secrets/). Source field indicates origin.
app.get("/api/providers", requireAuth, async (c) => {
  const wCfg = await loadConfig()
  const providers: Record<string, { models: ModelEntry[]; baseUrl: string; source: "personal" | "workspace"; enabled: boolean; hasKey: boolean; missingVar?: string }> = {}
  // `providers` is keyed by bare name, so a personal provider hides a
  // same-named workspace one. Kept as-is for existing consumers; `entries`
  // below is the lossless view (both owners survive) that the model picker
  // uses so the two can be told apart and selected individually.
  const entries: { name: string; models: ModelEntry[]; baseUrl: string; source: "personal" | "workspace"; enabled: boolean; hasKey: boolean; missingVar?: string }[] = []
  if (wCfg.providers) {
    for (const [name, p] of Object.entries(wCfg.providers)) {
      const hasKey = typeof p.apiKey === "string" && p.apiKey.length > 0
      providers[name] = { models: p.models, baseUrl: p.baseUrl, source: "workspace", enabled: hasKey ? p.enabled : false, hasKey }
      entries.push({ name, ...providers[name] })
    }
  }
  // Overlay personal providers (they take precedence)
  let active = wCfg.default ?? ""
  const userId = c.get("userId") as string
  try {
    const pCfg = await loadPersonalConfig(userId)
    // Raw disk keeps the unresolved `${VAR}` apiKey refs (loadPersonalConfig
    // substitutes them to "" when the var isn't in the vault). Used to name
    // the missing env var below.
    const rawDisk = await readPersonalDiskRaw(userId).catch(() => null)
    for (const [name, p] of Object.entries(pCfg.providers)) {
      const hasKey = typeof p.apiKey === "string" && p.apiKey.length > 0
      if (hasKey) {
        entries.push({ name, models: p.models, baseUrl: p.baseUrl, source: "personal", enabled: p.enabled !== false, hasKey })
      }
      // Only overlay if the user actually configured this provider (has a key).
      // Template/preset providers without a key should not shadow workspace config.
      if (hasKey) {
        providers[name] = { models: p.models, baseUrl: p.baseUrl, source: "personal", enabled: p.enabled !== false, hasKey }
      } else if (!providers[name]) {
        // Configured personal provider whose `${VAR}` apiKey didn't resolve
        // (var not set in the active vault). Surface it as a disabled,
        // keyless entry — with the missing var name — instead of silently
        // dropping it, so the UI can tell the user which env var to set.
        // Never shadow a keyed workspace provider of the same name (guarded
        // by `!providers[name]`).
        const rawApiKey = (rawDisk?.providers as any)?.[name]?.apiKey
        const ref = describeApiKeyRef(rawApiKey, userId)
        providers[name] = {
          models: p.models, baseUrl: p.baseUrl, source: "personal", enabled: false, hasKey: false,
          ...(ref.kind === "var" && ref.varName && !ref.exists ? { missingVar: ref.varName } : {}),
        }
        // Mirror the row into `entries`. Note this branch only runs when no
        // workspace provider claimed the name, so a keyless personal provider
        // shadowed by a working same-named team one stays hidden here too —
        // the team endpoint is the usable one and the env-var hint would be
        // noise.
        entries.push({ name, ...providers[name] })
      }
    }
    const personalDefault = parseDefault(pCfg.default)
    if (personalDefault.providerName && providers[personalDefault.providerName]) {
      active = pCfg.default
    }
  } catch {}
  return c.json({ providers, entries, default: active })
})

// Test a provider + model connection by making a minimal Messages API call.
// Accepts either a plain apiKey, or a provider name + source to resolve the
// key server-side (so tests work for stored/encrypted keys without re-typing).
app.post("/api/providers/test", requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const { baseUrl, apiKey: rawApiKey, model, provider, source } = body
  if (typeof baseUrl !== "string" || !baseUrl) return c.json({ ok: false, error: "baseUrl required" }, 400)
  if (typeof model !== "string" || !model) return c.json({ ok: false, error: "model required" }, 400)

  let apiKey = typeof rawApiKey === "string" ? rawApiKey.trim() : ""
  // Resolve key server-side when a stored (encrypted) key is being tested
  if (!apiKey && typeof provider === "string" && provider) {
    if (source === "personal") {
      const userId = c.get("userId") as string
      try {
        const pCfg = await loadPersonalConfig(userId)
        apiKey = pCfg.providers[provider]?.apiKey ?? ""
      } catch {}
    } else if (source === "workspace") {
      try {
        const wCfg = await loadConfig()
        apiKey = (wCfg.providers?.[provider] as any)?.apiKey ?? ""
      } catch {}
    }
  }
  if (!apiKey) return c.json({ ok: false, error: "no API key — enter one or store it first" }, 400)

  try {
    // Strip [1m] suffix — it's a local context-window hint, not part of the
    // upstream model name (CC binary's DT() does the same at runtime).
    const apiModel = model.replace(/\[1m\]$/, "")
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: apiModel,
        max_tokens: 1,
        messages: [{ role: "user", content: "." }],
      }),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      return c.json({ ok: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` })
    }
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ ok: false, error: e?.message ?? "connection failed" })
  }
})

// ── auth (public) ──

app.post("/api/auth/register", async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : ""
  const password = typeof body.password === "string" ? body.password : ""
  const personalRepo = typeof body.personalRepo === "string" && body.personalRepo.trim()
    ? body.personalRepo.trim()
    : undefined
  if (!isValidUsername(username)) return c.json({ error: "invalid username" }, 400)
  if (!password) return c.json({ error: "password required" }, 400)
  try {
    const user = await createUser({ id: username, password, personalRepo })
    // Scaffold personal/<user>/ (empty git init + memory stub) and generate a
    // loopat-managed deploy keypair. NO clone here — server has no creds to
    // pull a private repo. The UI shows publicKey + asks user to register it
    // as a deploy key on `personalRepo`, then calls /api/personal/import.
    const { publicKey } = await provisionUserPersonal(user.id)
    // Only auto-login active accounts (the first-ever user). Pending accounts
    // must wait for an admin to activate before they can log in.
    if (user.status === "active") {
      const token = createSession(user.id)
      setSessionCookie(c, token)
    }
    return c.json({
      user: { id: user.id, role: user.role, status: user.status },
      publicKey,
      personalRepo: user.personalRepo ?? null,
      needsImport: user.status === "active" && !!user.personalRepo && !!publicKey,
    })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "register failed" }, 400)
  }
})

app.post("/api/auth/login", async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : ""
  const password = typeof body.password === "string" ? body.password : ""
  if (!username || !password) return c.json({ error: "username + password required" }, 400)
  const user = await findUser(username)
  if (!user) return c.json({ error: "invalid credentials" }, 401)
  const ok = await verifyPassword(password, user.salt, user.hash)
  if (!ok) return c.json({ error: "invalid credentials" }, 401)
  if (user.status !== "active") {
    return c.json({ error: "account pending activation by an admin", status: user.status }, 403)
  }
  const token = createSession(user.id)
  setSessionCookie(c, token)
  return c.json({ user: { id: user.id, role: user.role, status: user.status } })
})

app.post("/api/auth/logout", async (c) => {
  const token = getCookie(c, COOKIE_NAME)
  if (token) destroySession(token)
  clearSessionCookie(c)
  return c.json({ ok: true })
})

app.get("/api/auth/me", async (c) => {
  const userId = getRequestUserId(c)
  if (!userId) return c.json({ error: "unauthorized" }, 401)
  const user = await findUser(userId)
  if (!user) return c.json({ error: "unauthorized" }, 401)
  return c.json({ user: { id: user.id, role: user.role, status: user.status } })
})

app.post("/api/auth/change-password", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const oldPassword = typeof body.oldPassword === "string" ? body.oldPassword : ""
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : ""
  if (!oldPassword || !newPassword) return c.json({ error: "old and new password required" }, 400)
  const user = await findUser(userId)
  if (!user) return c.json({ error: "user not found" }, 404)
  const ok = await verifyPassword(oldPassword, user.salt, user.hash)
  if (!ok) return c.json({ error: "wrong password" }, 403)
  try {
    await resetPassword(userId, newPassword)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "change password failed" }, 400)
  }
})

// ── external auth (SSO delegation) ──
// These routes are zero-knowledge: loopat knows nothing about the provider's
// protocol. All SSO details (label, callbackPath, tokenParam, buildLoginUrl,
// verify) come from the active extension provider's `externalAuth` declaration.

/**
 * GET /api/auth/external/status
 * Returns whether an external auth provider is available and what label to
 * show on the login button. No auth required — called from AuthPage before
 * login.
 */
app.get("/api/auth/external/status", async (_c) => {
  await loadExtensionProviders()
  const ext = getExternalAuth()
  if (!ext) return _c.json({ enabled: false })
  const origin = publicBaseUrl(_c)
  return _c.json({
    enabled: true,
    label: ext.label,
    startUrl: `${origin}/api/auth/external/start`,
  })
})

/**
 * GET /api/auth/external/start
 * Redirects the browser to the external IdP's login page.
 * backUrl = origin + callbackPath so the IdP can redirect back.
 */
app.get("/api/auth/external/start", async (c) => {
  await loadExtensionProviders()
  const ext = getExternalAuth()
  if (!ext) return c.json({ error: "no external auth provider configured" }, 404)
  const origin = publicBaseUrl(c)
  const backUrl = `${origin}${ext.callbackPath}`
  return c.redirect(ext.buildLoginUrl(backUrl))
})

// ── admin (requireAdmin) ──

app.get("/api/admin/users", requireAdmin, async (c) => {
  const users = await listUsers()
  return c.json({ users })
})

app.post("/api/admin/users/:id/activate", requireAdmin, async (c) => {
  const id = c.req.param("id") ?? ""
  const updated = await activateUser(id)
  if (!updated) return c.json({ error: "not found" }, 404)
  return c.json({ user: { id: updated.id, role: updated.role, status: updated.status } })
})

app.post("/api/admin/users/:id/role", requireAdmin, async (c) => {
  const id = c.req.param("id") ?? ""
  const body = await c.req.json().catch(() => ({}))
  const role = body.role
  if (role !== "admin" && role !== "member") return c.json({ error: "role must be admin or member" }, 400)
  try {
    const updated = await setUserRole(id, role)
    if (!updated) return c.json({ error: "not found" }, 404)
    return c.json({ user: { id: updated.id, role: updated.role, status: updated.status } })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "role change failed" }, 400)
  }
})

app.delete("/api/admin/users/:id", requireAdmin, async (c) => {
  const id = c.req.param("id") ?? ""
  const me = c.get("userId") as string
  if (id === me) return c.json({ error: "cannot delete yourself" }, 400)
  try {
    const ok = await deleteUser(id)
    if (!ok) return c.json({ error: "not found" }, 404)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "delete failed" }, 400)
  }
})

app.post("/api/admin/users/:id/reset-password", requireAdmin, async (c) => {
  const id = c.req.param("id") ?? ""
  const body = await c.req.json().catch(() => ({}))
  const password = body.password
  if (!password || typeof password !== "string") return c.json({ error: "password required" }, 400)
  try {
    const updated = await resetPassword(id, password)
    if (!updated) return c.json({ error: "not found" }, 404)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "reset failed" }, 400)
  }
})

// ── profile CRUD (admin) ──

app.get("/api/admin/profiles", requireAdmin, async (c) => {
  const u = c.get("userId") as string
  const { listProfilesRich } = await import("./tiers")
  return c.json({ profiles: await listProfilesRich(u) })
})

// Usage stats: aggregated tool / skill / MCP / CLI usage. Read-only, admin-only.
// Default source = persisted tool-events DB (real-time instrumentation, fast,
// survives loop deletion). `scan=1` falls back to the live messages.jsonl scan
// (the old offline path; also used to seed via backfill). `since`/`until` accept
// ms epoch or ISO.
const parseTsQ = (v: string | undefined): number | null => {
  if (!v) return null
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v)
  return Number.isFinite(n) ? n : null
}
app.get("/api/admin/usage-stats", requireAdmin, async (c) => {
  const since = parseTsQ(c.req.query("since"))
  const until = parseTsQ(c.req.query("until"))
  const user = c.req.query("user") || null
  const userNeq = c.req.query("userNeq") || null
  if (c.req.query("scan") === "1") {
    const { collectUsageStats } = await import("./usage-stats")
    return c.json(await collectUsageStats({ since, until, subagents: c.req.query("subagents") === "1" }))
  }
  const { aggregateUsageFromDb } = await import("./tool-events")
  return c.json(await aggregateUsageFromDb({ since, until, user, userNeq }))
})

// Seed the tool-events DB from historical messages.jsonl (loops created before
// instrumentation). Idempotent: clears prior backfill rows, skips loops with
// live rows. Admin-only.
app.post("/api/admin/usage-stats/backfill", requireAdmin, async (c) => {
  const { backfillToolEvents } = await import("./tool-events")
  return c.json(await backfillToolEvents())
})

// Per-tool duration distribution: all duration_ms values for one tool,
// for the frontend histogram view. Admin-only.
app.get("/api/admin/tool-perf-distribution", requireAdmin, async (c) => {
  const { getToolPerfDistribution } = await import("./tool-events")
  const bucket = c.req.query("bucket") || null
  const evkey = c.req.query("evkey") || null
  const tool = c.req.query("tool") || null
  const since = c.req.query("since") ? Number(c.req.query("since")) : null
  const until = c.req.query("until") ? Number(c.req.query("until")) : null
  const user = c.req.query("user") || null
  const userNeq = c.req.query("userNeq") || null
  return c.json(getToolPerfDistribution({ bucket, evkey, tool, since, until, user, userNeq }))
})

// Turn-level latency: TTFT + TTLT durations for frontend histogram.
// SQL JOIN computes in DB (fast). Try-catch in getTurnLatency — never throws.
app.get("/api/admin/turn-latency", requireAdmin, async (c) => {
  const { getTurnLatency } = await import("./tool-events")
  const since = c.req.query("since") ? Number(c.req.query("since")) : null
  const until = c.req.query("until") ? Number(c.req.query("until")) : null
  const user = c.req.query("user") || null
  const userNeq = c.req.query("userNeq") || null
  return c.json(getTurnLatency({ since, until, user, userNeq }))
})

// LLM-level metrics: request count, avg context length, P50/P95 context,
// cache hit rate. Backed by the per-LLM-request `usage` table. Try-catch in
// queryLlmMetrics — never throws (admin endpoint must not 500 on DB faults).
app.get("/api/admin/llm-metrics", requireAdmin, async (c) => {
  const { queryLlmMetrics } = await import("./usage")
  const since = c.req.query("since") ? Number(c.req.query("since")) : null
  const until = c.req.query("until") ? Number(c.req.query("until")) : null
  const user = c.req.query("user") || null
  const userNeq = c.req.query("userNeq") || null
  return c.json(queryLlmMetrics({ since, until, user, userNeq }))
})

// Agent trace: ordered event chain (turn_start → tool_use… → turn_end) for one
// loop, from the tool-events DB. Read-only.
app.get("/api/loops/:id/trace", requireAuth, async (c) => {
  const { getLoopTrace } = await import("./tool-events")
  return c.json(getLoopTrace(c.req.param("id") ?? ""))
})

app.post("/api/admin/profiles", requireAdmin, async (c) => {
  const u = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const name = typeof body.name === "string" ? body.name.trim() : ""
  if (!name) return c.json({ error: "name required" }, 400)
  const { createProfile } = await import("./tiers")
  const r = await createProfile(name, u)
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json({ ok: true })
})

app.get("/api/admin/profiles/:name", requireAdmin, async (c) => {
  const u = c.get("userId") as string
  const name = c.req.param("name") ?? ""
  const { getProfile } = await import("./tiers")
  const p = await getProfile(name, u)
  if (!p) return c.json({ error: "not found" }, 404)
  return c.json(p)
})

app.put("/api/admin/profiles/:name", requireAdmin, async (c) => {
  const u = c.get("userId") as string
  const name = c.req.param("name") ?? ""
  const body = await c.req.json().catch(() => ({}))
  const { updateProfile } = await import("./tiers")
  const r = await updateProfile(name, { settings: body.settings, claudeMd: body.claudeMd }, u)
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json({ ok: true })
})

app.delete("/api/admin/profiles/:name", requireAdmin, async (c) => {
  const u = c.get("userId") as string
  const name = c.req.param("name") ?? ""
  const { deleteProfile } = await import("./tiers")
  const r = await deleteProfile(name, u)
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json({ ok: true })
})

// ── admin presets ──

import { DEFAULT_PROVIDER_PRESETS, DEFAULT_MISE_TOOL_PRESETS } from "./presets"

app.get("/api/admin/presets", requireAdmin, async (c) => {
  const cfg = await loadConfig()
  const presets = cfg.presets ?? {
    providerPresets: DEFAULT_PROVIDER_PRESETS,
    miseToolPresets: DEFAULT_MISE_TOOL_PRESETS,
  }
  return c.json(presets)
})

// Read-only presets for the personal Settings page. Same static templates as
// the admin GET above, but available to ANY authenticated user so non-admins
// get the one-click "+ preset" provider buttons too. Safe to expose: the
// payload is just provider/tool templates — no keys or per-user secrets. Writes
// stay admin-only via PUT /api/admin/presets below.
app.get("/api/settings/presets", requireAuth, async (c) => {
  const cfg = await loadConfig()
  const presets = cfg.presets ?? {
    providerPresets: DEFAULT_PROVIDER_PRESETS,
    miseToolPresets: DEFAULT_MISE_TOOL_PRESETS,
  }
  return c.json(presets)
})

app.put("/api/admin/presets", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  if (body.providerPresets !== undefined && !Array.isArray(body.providerPresets)) {
    return c.json({ error: "providerPresets must be an array" }, 400)
  }
  if (body.miseToolPresets !== undefined && !Array.isArray(body.miseToolPresets)) {
    return c.json({ error: "miseToolPresets must be an array" }, 400)
  }
  try {
    await saveWorkspaceConfig({ presets: body })
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "save failed" }, 500)
  }
})

// ── admin platform (system info + git pull) ──

/**
 * Snapshot of server state for the admin dashboard at /admin/system. Polled
 * every few seconds while the page is open. Active = WS attached OR SDK
 * streaming a reply OR a user message landed in the last 60s. "Active users"
 * is the unique-driver count across those loops.
 */
app.get("/api/admin/system", requireAdmin, async (c) => {
  // version + how far behind origin we are
  let branch = "unknown", commit = "unknown"
  try { branch = (await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim() } catch {}
  try { commit = (await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "rev-parse", "HEAD"])).stdout.trim() } catch {}
  let behindBy = 0, latestCommit: string | null = null, latestMessage: string | null = null
  try {
    // Don't `fetch` here — too slow for a 5s poll. Use whatever the local
    // origin/main ref already knows; admin clicks "Check" to refresh it.
    const remote = (await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "rev-parse", "@{u}"])).stdout.trim()
    if (commit && remote && commit !== remote) {
      const log = (await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "log", "--oneline", `${commit}..${remote}`])).stdout.trim()
      behindBy = log ? log.split("\n").length : 0
      latestCommit = remote
      latestMessage = (await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "log", "-1", "--pretty=%s", remote])).stdout.trim()
    }
  } catch {}

  const { stat: fsStat } = await import("node:fs/promises")
  const snap = getActivitySnapshot()
  const now = Date.now()
  const activeLoops: Array<{ id: string; title: string; driver: string; wsCount: number; generating: boolean; lastMsgAgeSec: number }> = []
  let totalWs = 0
  let totalGenerating = 0
  for (const s of snap) {
    totalWs += s.wsCount
    if (s.generating) totalGenerating++
    let lastMsgAgeSec = Number.POSITIVE_INFINITY
    try {
      const st = await fsStat(loopHistoryPath(s.id))
      lastMsgAgeSec = Math.floor((now - st.mtimeMs) / 1000)
    } catch {}
    const active = s.wsCount > 0 || s.generating || lastMsgAgeSec < 60
    if (!active) continue
    const meta = await getLoop(s.id)
    if (!meta) continue
    activeLoops.push({
      id: s.id,
      title: meta.title,
      driver: meta.driver ?? meta.createdBy,
      wsCount: s.wsCount,
      generating: s.generating,
      lastMsgAgeSec: Number.isFinite(lastMsgAgeSec) ? lastMsgAgeSec : -1,
    })
  }
  const activeUsers = new Set(activeLoops.map((l) => l.driver)).size
  return c.json({
    version: { branch, commit, behindBy, latestCommit, latestMessage },
    activity: {
      activeLoops: activeLoops.length,
      activeUsers,
      totalWs,
      totalGenerating,
      loops: activeLoops,
    },
  })
})

/** Run git fetch — refreshes origin/main so the dashboard's behindBy is current. */
app.post("/api/admin/system/check", requireAdmin, async (c) => {
  try {
    const r = await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "fetch", "--quiet"])
    return c.json({ ok: true, message: r.stderr.trim() || "ok" })
  } catch (e: any) {
    return c.json({ ok: false, error: e?.stderr?.toString().trim() || e?.message || "fetch failed" }, 500)
  }
})

/**
 * git pull --ff-only. Does NOT restart the server — bun --hot is expected to
 * pick up code changes. Schema/dep changes need a real restart (ssh in, run
 * scripts/stop.sh && scripts/start.sh). Failures surface stderr verbatim so
 * the admin can see exactly what to fix.
 */
app.post("/api/admin/system/pull", requireAdmin, async (c) => {
  let oldHead = "", newHead = "", message = ""
  try {
    oldHead = (await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "rev-parse", "HEAD"])).stdout.trim()
    const r = await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "pull", "--ff-only"])
    newHead = (await execFileP("git", ["-C", LOOPAT_INSTALL_DIR, "rev-parse", "HEAD"])).stdout.trim()
    message = (r.stdout || r.stderr || "").trim() || "ok"
  } catch (e: any) {
    return c.json({
      ok: false,
      error: e?.stderr?.toString().trim() || e?.stdout?.toString().trim() || e?.message || "pull failed",
      oldHead, newHead,
    }, 500)
  }
  return c.json({ ok: true, pulled: oldHead !== newHead, oldHead, newHead, message })
})

// ── settings (auth required) ──

app.get("/api/settings/personal", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const cfg = await loadPersonalConfig(userId)
  const tokenUsage = queryUserTokenUsage(userId)
  const providers: Record<string, { models: ModelEntry[]; baseUrl: string; hasKey: boolean; enabled: boolean }> = {}
  for (const [name, p] of Object.entries(cfg.providers)) {
    providers[name] = {
      models: p.models,
      baseUrl: p.baseUrl,
      hasKey: !!p.apiKey,
      enabled: p.enabled,
    }
  }
  return c.json({
    providers,
    default: cfg.default,
    tokenUsage,
  })
})

app.put("/api/settings/personal", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  try {
    // Backward compatibility for loops created before model snapshots existed:
    // freeze their current selection before changing the user's live default.
    await pinUnpinnedLoopDefaults(userId)
    await savePersonalConfig(userId, {
      default: typeof body.default === "string" ? body.default : undefined,
      providers: body.providers,
    })
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "save failed" }, 500)
  }
})

// ── disk-shape settings (for the rich Settings page) ──
// `/api/settings/personal/disk` returns the raw personal/<user>/.loopat/
// config.json. Provider apiKey strings may contain `${VAR}` references; for
// each provider we report whether the referenced vault env file exists.
// The resolved (secret) values are NEVER included — the UI sees structure
// and existence only.

function personalDiskView(userId: string, disk: PersonalConfigDisk) {
  const refExists: Record<string, { kind: string; exists: boolean; varName?: string }> = {}
  if (disk.providers) {
    for (const [name, val] of Object.entries(disk.providers)) {
      if (name === "default" || !val || typeof val !== "object") continue
      const apiKey = (val as any).apiKey
      if (apiKey !== undefined) {
        const d = describeApiKeyRef(apiKey, userId)
        refExists[`providers.${name}.apiKey`] = {
          kind: d.kind,
          exists: d.exists,
          ...(d.varName ? { varName: d.varName } : {}),
        }
      }
    }
  }
  return { disk, refExists }
}

app.get("/api/settings/personal/disk", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const disk = await readPersonalDiskRaw(userId)
  return c.json(personalDiskView(userId, disk))
})

// Settings opens with a remote refresh. Keep pull + read on the same backend
// process so a load-balanced deployment cannot pull replica A and then return
// replica B's stale checkout from a separate GET.
app.post("/api/settings/personal/disk/refresh", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const refreshed = await refreshPersonalDiskFromRemote(userId)
  return c.json({
    ...personalDiskView(userId, refreshed.disk),
    synced: refreshed.synced,
    ...(refreshed.syncError ? { syncError: refreshed.syncError } : {}),
    ...(refreshed.conflict ? { conflict: true } : {}),
    ...(refreshed.files?.length ? { files: refreshed.files } : {}),
  })
})

app.put("/api/settings/personal/disk", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  // The rich Settings page writes providers/default here. Pull + save + push
  // happen in one request so load balancing cannot split the write and push
  // across two process-local personal checkouts.
  const r = await savePersonalDiskAndPush(userId, body)
  if (!r.ok) {
    const status: Record<string, unknown> = { error: r.error }
    if (r.conflict) { status.conflict = true; status.files = r.files }
    if (r.needsPull) status.needsPull = true
    return c.json(status, (r.conflict || r.needsPull) ? 409 : 400)
  }
  return c.json({
    ok: true,
    ...personalDiskView(userId, r.disk),
    synced: r.synced,
    message: r.message,
  })
})

// A vault edit (api key, mcp secret, …) is committed locally but pushing is a
// SEPARATE step — without it the secret never reaches origin, so re-importing
// the repo (or another machine) won't have it. Push after every vault write so
// secrets persist. Best-effort: the local write already succeeded.
async function persistPersonalAfterVaultWrite(userId: string) {
  try {
    const r = await pushPersonalToRemote(userId)
    if (!r.ok) console.warn(`[loopat] personal push after vault write (${userId}): ${r.error}`)
  } catch (e: any) {
    console.warn(`[loopat] personal push after vault write (${userId}): ${e?.message ?? e}`)
  }
}

// Write a value to a vault env file. Used by the Settings UI when the user
// types a new apiKey / token. Body: `{ name, value, vault? }` — `name` is
// the env var name (i.e. the contents of `${...}` in config.json apiKey ref);
// `vault` defaults to "default".
app.post("/api/settings/personal/value", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const name = typeof body.name === "string" ? body.name : ""
  const value = typeof body.value === "string" ? body.value : ""
  const vault = typeof body.vault === "string" && body.vault ? body.vault : "default"
  if (!VAULT_RE.test(vault)) return c.json({ error: "invalid vault" }, 400)
  if (!name) return c.json({ error: "name required" }, 400)
  const r = await writeVaultEnv(userId, vault, name, value)
  if (!r.ok) return c.json({ error: r.error }, 400)
  await persistPersonalAfterVaultWrite(userId)
  return c.json({ ok: true })
})

// Read a single vault env value (plaintext) for the caller. Used by the
// Settings UI's admin "share provider to team" flow: the personal apiKey
// lives only as a vault env file (config.json holds `${VAR}` refs), so to
// snapshot it into the team config we must resolve the ref server-side.
// The endpoint reads only c.get("userId") — no cross-user access. Missing
// file → { value: "" } so the caller can tell "invalid var" (400) from
// "var not set" (empty) without inspecting HTTP status.
app.get("/api/settings/personal/value", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const name = c.req.query("name") ?? ""
  const vault = c.req.query("vault") || "default"
  if (!VAULT_RE.test(vault)) return c.json({ error: "invalid vault" }, 400)
  if (!ENV_NAME_RE.test(name)) return c.json({ error: "invalid name" }, 400)
  try {
    const raw = await readFile(personalVaultEnvPath(userId, vault, name), "utf8")
    return c.json({ value: raw.replace(/[\r\n]+$/, "") })
  } catch (e: any) {
    if (e?.code === "ENOENT") return c.json({ value: "" })
    return c.json({ error: e?.message ?? "read failed" }, 500)
  }
})

// ── MCP OAuth (auth required) ──
// loopat owns the OAuth dance entirely: discovery + DCR + auth code + PKCE
// + token exchange happen server-side. The resulting access token is written
// to the user's personal default vault as a plain env file named by the
// server's `Authorization: Bearer ${VAR}` header — i.e. the same env every
// CC spawn already substitutes into request headers. MCP tokens are thus
// indistinguishable from any other vault env (git-crypt encrypted on disk,
// auto-injected at sandbox spawn).

const VAULT_RE = /^[a-zA-Z0-9_-]+$/
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/
// Server names can have spaces, dots etc. ("Google Drive", "Solve Intelligence").
// Allow common printable chars; reject path/shell metas.
const SERVER_NAME_RE = /^[A-Za-z0-9 ._-]{1,64}$/

/** Best-effort recovery of the public URL the user's browser is hitting us
 *  on. Order: LOOPAT_PUBLIC_URL env → X-Forwarded-* headers → request Host
 *  header. The OAuth `redirect_uri` is built from this and must match what
 *  we register with DCR. */
function publicBaseUrl(c: any): string {
  if (process.env.LOOPAT_PUBLIC_URL) return process.env.LOOPAT_PUBLIC_URL.replace(/\/+$/, "")
  const xfHost = c.req.header("x-forwarded-host")
  const xfProto = c.req.header("x-forwarded-proto")
  const host = xfHost ?? c.req.header("host")
  const proto = xfProto ?? (c.req.url.startsWith("https") ? "https" : "http")
  return `${proto}://${host}`
}

// List the MCP servers visible to a loop. Single source = the loop's merged
// `.claude/settings.json` (composed by compose.ts from team/profile/personal
// settings + plugin-shipped defaults). Each server reports whether its
// `Authorization: Bearer ${VAR}` env is set in the user's personal default
// vault — that's the `authed` flag. `authed` does NOT validate the token
// (no expiry check, no probe), it only means "the env file exists & non-empty".
app.get("/api/mcp-servers", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const loopId = c.req.query("loopId")

  let mcpServers: Record<string, any> = {}
  if (loopId) {
    const { loopClaudeDir } = await import("./paths")
    const { readFile: rf } = await import("node:fs/promises")
    const settingsPath = pathJoin(loopClaudeDir(loopId), "settings.json")
    if (existsSync(settingsPath)) {
      try {
        const j = JSON.parse(await rf(settingsPath, "utf8"))
        mcpServers = (j?.mcpServers ?? {}) as Record<string, any>
      } catch (e: any) {
        console.warn(`[mcp] loop ${loopId} settings unreadable: ${e?.message ?? e}`)
      }
    }
  }

  mcpServers = migrateDeprecatedSpectrumMcpServer(mcpServers) as Record<string, any>

  const envs = await loadVaultEnvs(userId, DEFAULT_VAULT)

  const servers = await Promise.all(
    Object.entries(mcpServers).map(async ([name, srv]) => {
      const type = (srv?.type ?? "stdio") as string
      const url = (srv as any)?.url as string | undefined
      const authTokenEnv = parseBearerEnvName(srv)
      // Generalized: a server is authed when EVERY ${VAR} it references (in url
      // or headers) is set in the vault — not just a Bearer header token.
      const requiredEnvs = mcpRequiredEnvs(srv)
      const authed = requiredEnvs.length > 0
        ? requiredEnvs.every((e) => !!envs[e])
        : (authTokenEnv ? !!envs[authTokenEnv] : false)
      // Inline loopat metadata (CC never sees it — stripped before the SDK):
      // a setup page where the user gets their credentials, for the auth flow.
      const setupResource = typeof (srv as any)?.["x-loopat-resource"] === "string"
        ? (srv as any)["x-loopat-resource"] as string : undefined
      let oauthSupport: OAuthSupport | undefined
      if (url && (type === "http" || type === "sse")) {
        try {
          oauthSupport = await probeOAuthSupport(url)
        } catch {
          oauthSupport = "unreachable"
        }
      }
      return { name, type, url, authTokenEnv, requiredEnvs, authed, setupResource, oauthSupport }
    }),
  )

  return c.json({ servers })
})

// "I copied my MCP URL from the provider's page" setup flow: reverse the
// server's ${VAR} url template against the pasted concrete URL and store the
// extracted secrets in the vault. The template is read server-side (from the
// loop's merged settings, falling back to team settings) so only the vars the
// server actually declares can be written.
app.post("/api/mcp-setup/parse", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const serverName = typeof body.server === "string" ? body.server : ""
  const pasted = typeof body.pastedUrl === "string" ? body.pastedUrl.trim() : ""
  const loopId = typeof body.loopId === "string" && body.loopId ? body.loopId : undefined
  if (!serverName || !pasted) return c.json({ error: "server and pastedUrl required" }, 400)

  // Locate the server's url TEMPLATE (with ${VAR}s).
  const { readFile: rf } = await import("node:fs/promises")
  const readMcp = async (p: string): Promise<Record<string, any>> => {
    if (!existsSync(p)) return {}
    try { return (JSON.parse(await rf(p, "utf8"))?.mcpServers ?? {}) as Record<string, any> } catch { return {} }
  }
  let mcp: Record<string, any> = {}
  if (loopId) {
    const { loopClaudeDir } = await import("./paths")
    mcp = await readMcp(pathJoin(loopClaudeDir(loopId), "settings.json"))
  }
  if (!mcp[serverName]) {
    const { workspaceTeamSettingsPath } = await import("./paths")
    mcp = { ...(await readMcp(workspaceTeamSettingsPath())), ...mcp }
  }
  const template = typeof mcp[serverName]?.url === "string" ? (mcp[serverName].url as string) : ""
  if (!template) return c.json({ error: `no url template for server "${serverName}"` }, 404)

  const vars = parseTemplateVars(template, pasted)
  if (!vars || Object.keys(vars).length === 0) {
    return c.json({ error: "pasted URL doesn't match this server's URL shape" }, 400)
  }
  for (const [name, value] of Object.entries(vars)) {
    const r = await writeVaultEnv(userId, DEFAULT_VAULT, name, value)
    if (!r.ok) return c.json({ error: `couldn't save ${name}: ${r.error}` }, 400)
  }
  await persistPersonalAfterVaultWrite(userId)
  return c.json({ ok: true, set: Object.keys(vars) })
})

// Force re-probe of OAuth support. POST with no body clears entire cache;
// body {url: ...} evicts just that URL. Useful after admin fixes a server
// URL or adds a previously-unreachable server.
app.post("/api/mcp-servers/reprobe", requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const url = typeof body.url === "string" ? body.url : undefined
  evictOAuthProbe(url)
  return c.json({ ok: true })
})

app.post("/api/mcp-auth/start", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const serverName = typeof body.serverName === "string" ? body.serverName.trim() : ""
  // loopId is now optional: callers in the onboarding stage (no loop yet) may
  // omit it and pass serverConfig directly instead.
  const loopId = typeof body.loopId === "string" ? body.loopId.trim() : undefined
  // Optional caller-supplied server config (onboarding stage, no loop context).
  const serverConfig = body.serverConfig && typeof body.serverConfig === "object" ? body.serverConfig : undefined
  if (!serverName || !SERVER_NAME_RE.test(serverName)) return c.json({ error: "invalid serverName" }, 400)
  // Require at least one resolution source.
  if (!loopId && !serverConfig) return c.json({ error: "loopId or serverConfig required" }, 400)
  const r = await startMcpAuth({
    user: userId,
    serverName,
    loopId,
    serverConfig,
    publicBaseUrl: publicBaseUrl(c),
  })
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json({ authorizationUrl: r.authorizationUrl })
})

// OAuth provider redirects the browser here after the user authorizes. We
// finish the token exchange and bounce back to the Settings UI with the
// outcome in the query string — no JSON, browser-friendly redirect.
app.get("/api/mcp-auth/callback", async (c) => {
  const state = c.req.query("state") ?? ""
  const code = c.req.query("code") ?? ""
  const errParam = c.req.query("error")
  if (errParam) {
    return c.redirect(`/?mcp_auth=error&reason=${encodeURIComponent(errParam)}`)
  }
  if (!state || !code) {
    return c.redirect(`/?mcp_auth=error&reason=missing_state_or_code`)
  }
  const r = await completeMcpAuth({ state, code })
  if (!r.ok) {
    return c.redirect(`/?mcp_auth=error&reason=${encodeURIComponent(r.error)}`)
  }
  return c.redirect(`/?mcp_auth=ok&server=${encodeURIComponent(r.serverName)}`)
})

// Restart the in-memory LoopSession for a loop (interrupt the running
// query(), so the next user message re-spawns CC and re-injects mcpServers
// + vault tokens + provider env). Conversation history is preserved via
// the SDK's --continue. Auth: must be the loop's createdBy.
app.post("/api/loops/:id/restart-session", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const id = c.req.param("id")
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "loop not found" }, 404)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const restarted = restartSession(id)
  return c.json({ ok: true, restarted })
})

// "Forget" an MCP token = delete the env file in the user's personal default
// vault. The UI passes the env name from /api/mcp-servers' `authTokenEnv`.
// This endpoint deliberately accepts any valid env name (not MCP-specific):
// MCP tokens are indistinguishable from other vault envs in the new design.
app.delete("/api/envs/:name", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const name = c.req.param("name")
  if (!ENV_NAME_RE.test(name)) return c.json({ error: "invalid env name" }, 400)
  await deleteVaultEnv(userId, DEFAULT_VAULT, name)
  await persistPersonalAfterVaultWrite(userId)
  return c.json({ ok: true })
})

// ── personal vault mounts (auth required) ──
// A "mount" is a file auto-bound at `$HOME/<path>` inside every loop the user
// spawns, via the `vaults/<vault>/mounts/home/<path>` convention. Used by the
// onboarding / settings "Mount" tab to drop files like `.npmrc`, `.netrc`,
// custom config. Body: `{ path, contentBase64, vault? }` — `path` is the
// $HOME-relative target, `vault` defaults to "default". Files are git-crypt
// encrypted on push (same as envs) and pushed to the personal repo so they
// persist across machines.
app.get("/api/settings/personal/mount", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const vault = c.req.query("vault") || "default"
  if (!VAULT_RE.test(vault)) return c.json({ error: "invalid vault" }, 400)
  const mounts = await listVaultMounts(userId, vault)
  return c.json({ mounts })
})

app.post("/api/settings/personal/mount", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const path = typeof body.path === "string" ? body.path : ""
  const contentBase64 = typeof body.contentBase64 === "string" ? body.contentBase64 : ""
  const vault = typeof body.vault === "string" && body.vault ? body.vault : "default"
  if (!VAULT_RE.test(vault)) return c.json({ error: "invalid vault" }, 400)
  if (!path) return c.json({ error: "path required" }, 400)
  if (!contentBase64) return c.json({ error: "contentBase64 required" }, 400)
  // Node's Buffer.from silently truncates invalid base64 rather than throwing,
  // so there's no error path worth catching here.
  const content: Uint8Array = Buffer.from(contentBase64, "base64")
  const r = await writeVaultMount(userId, vault, path, content)
  if (!r.ok) return c.json({ error: r.error }, 400)
  await persistPersonalAfterVaultWrite(userId)
  return c.json({ ok: true })
})

app.delete("/api/settings/personal/mount", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const path = typeof body.path === "string" ? body.path : c.req.query("path") || ""
  const vault = (typeof body.vault === "string" && body.vault ? body.vault : c.req.query("vault")) || "default"
  if (!VAULT_RE.test(vault)) return c.json({ error: "invalid vault" }, 400)
  if (!path) return c.json({ error: "path required" }, 400)
  const r = await deleteVaultMount(userId, vault, path)
  if (!r.ok) return c.json({ error: r.error }, 400)
  await persistPersonalAfterVaultWrite(userId)
  return c.json({ ok: true })
})

// ── tier settings API (composition model) ──

app.get("/api/tiers", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const me = await findUser(userId)
  const isAdmin = me?.role === "admin"
  const { getTiers } = await import("./tiers")
  return c.json(await getTiers(userId, isAdmin))
})

// Explicit Settings "refresh": pull the per-user knowledge repo from origin so
// the next GET /api/tiers reflects profiles added elsewhere. Same sync mechanism
// as the Knowledge page's /api/sync/knowledge/pull.
app.post("/api/tiers/refresh", requireAuth, async (c) => {
  const u = c.get("userId") as string
  return c.json(await pullRepoFromRemote(personalKnowledgeDir(u), u))
})

app.get("/api/tiers/:tier/settings", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const tierId = c.req.param("tier") ?? ""
  const { getTierSettings } = await import("./tiers")
  return c.json(await getTierSettings(tierId, userId))
})

app.put("/api/tiers/:tier/settings", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const tierId = c.req.param("tier") ?? ""
  const me = await findUser(userId)
  const isAdmin = me?.role === "admin"
  // Only admin can write team/profile tiers
  if ((tierId === "team" || tierId.startsWith("profile:")) && !isAdmin) {
    return c.json({ error: "admin required for team/profile tiers" }, 403)
  }
  const body = await c.req.json().catch(() => ({}))
  const { saveTierSettings } = await import("./tiers")
  const r = await saveTierSettings(tierId, body, userId)
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json({ ok: true })
})

app.get("/api/tiers/:tier/mise-config", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const tierId = c.req.param("tier") ?? ""
  const { getTierMiseConfig } = await import("./tiers")
  return c.json(await getTierMiseConfig(tierId, userId))
})

app.put("/api/tiers/:tier/mise-config", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const tierId = c.req.param("tier") ?? ""
  const me = await findUser(userId)
  const isAdmin = me?.role === "admin"
  if ((tierId === "team" || tierId.startsWith("profile:")) && !isAdmin) {
    return c.json({ error: "admin required for team/profile tiers" }, 403)
  }
  const body = await c.req.json().catch(() => ({}))
  const content = typeof body.content === "string" ? body.content : ""
  const { saveTierMiseConfig } = await import("./tiers")
  const r = await saveTierMiseConfig(tierId, content, userId)
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json({ ok: true })
})

app.get("/api/plugins/available", requireAuth, async (c) => {
  const { listAvailablePlugins } = await import("./tiers")
  return c.json({ plugins: await listAvailablePlugins() })
})

app.get("/api/plugins/browse", requireAuth, async (c) => {
  const { browseMarketplacePlugins } = await import("./tiers")
  return c.json({ plugins: await browseMarketplacePlugins() })
})

app.get("/api/marketplaces", requireAuth, async (c) => {
  const { listMarketplaces } = await import("./tiers")
  return c.json({ marketplaces: await listMarketplaces() })
})

app.post("/api/plugins/refresh", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const { refreshMarketplaces } = await import("./tiers")
  const r = await refreshMarketplaces(userId)
  if (!r.ok) return c.json({ error: r.error }, 500)
  return c.json({ ok: true, added: r.added })
})

app.get("/api/settings/workspace", requireAuth, async (c) => {
  const cfg = await loadConfig()
  const providers: Record<string, { models: ModelEntry[]; baseUrl: string; hasKey: boolean; enabled: boolean; authScheme?: "bearer"; customHeaders?: string }> = {}
  if (cfg.providers) {
    for (const [name, p] of Object.entries(cfg.providers)) {
      // authScheme + customHeaders are non-secret provider metadata (never the
      // apiKey). The shared provider-card editor renders bearer + custom-header
      // fields, so returning these lets the admin panel hydrate them accurately
      // and round-trip on save instead of silently dropping them.
      providers[name] = {
        models: p.models,
        baseUrl: p.baseUrl,
        hasKey: !!(p as any).apiKey,
        enabled: p.enabled,
        ...((p as any).authScheme === "bearer" ? { authScheme: "bearer" as const } : {}),
        ...((p as any).customHeaders ? { customHeaders: (p as any).customHeaders as string } : {}),
      }
    }
  }
  // Provider metadata is visible to every authenticated workspace member so
  // they can inspect admin-managed models and choose one as their personal
  // default. Secrets are never returned. Workspace-wide usage remains admin
  // only even though this read endpoint is shared.
  const userId = c.get("userId") as string
  const user = await findUser(userId)
  const tokenUsage = user?.role === "admin" ? queryWorkspaceTokenUsage() : {}
  return c.json({
    providers,
    default: cfg.default ?? "",
    tokenUsage,
  })
})

app.put("/api/settings/workspace", requireAuth, requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  // Defense-in-depth against a browser password-manager autofilling the login
  // password into an API-key field (the AdminDialog input is type=password):
  // such a value is short and overwrites a real provider key, 403-ing every
  // loop. A newly-supplied apiKey shorter than 20 chars is almost certainly a
  // password, not a key — reject it. (Empty/omitted apiKey is fine: the save
  // preserves the existing one.)
  if (body.providers && typeof body.providers === "object") {
    for (const [name, p] of Object.entries(body.providers as Record<string, any>)) {
      const k = typeof p?.apiKey === "string" ? p.apiKey.trim() : ""
      if (k && k.length < 20) {
        return c.json({ error: `provider "${name}": apiKey looks too short (${k.length} chars) — likely a browser-autofilled password, refusing to overwrite the stored key. Re-enter the real key.` }, 400)
      }
    }
  }
  try {
    await saveWorkspaceConfig({
      providers: body.providers,
      default: typeof body.default === "string" ? body.default : undefined,
    })
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "save failed" }, 500)
  }
})

app.get("/api/settings/token-usage/daily", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  return c.json(queryDailyTokenUsage(userId))
})

app.get("/api/settings/token-usage/loops", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const rows = queryLoopTokenUsage(userId)
  const allLoops = await listLoops()
  const loopMap = new Map(allLoops.map((l) => [l.id, l]))
  const result = rows.map((r) => ({
    ...r,
    title: loopMap.get(r.loopId)?.title || "Untitled",
  }))
  return c.json(result)
})

// Enterprise: per-member aggregated token usage for the admin usage panel.
// Computed by the token-member-aggregate extension; admin-only.
app.get("/api/settings/token-usage/members", requireAdmin, async (c) => {
  const { recomputeMemberAggregate } = await import("./token-member-aggregate")
  const aggregate = await recomputeMemberAggregate()
  return c.json({ members: aggregate.members, computedAt: aggregate.computedAt })
})

import { readFile, writeFile, appendFile, mkdir } from "node:fs/promises"

// ── personal repo bootstrap (deploy-key flow) ──
//
// Two-step:
//   1. POST /api/auth/register  → user created, personal/<id>/ scaffolded with
//      `git init` + ed25519 deploy keypair. Response carries `publicKey`.
//   2. User registers publicKey as a deploy key (write access) on their
//      personalRepo, then calls POST /api/personal/import to clone the repo
//      using the managed private key. Cloned content replaces the empty
//      scaffold; the keypair is preserved.
//
// GET /api/personal/status reports current state so the UI can render
// "needs import" banner + retry button.

app.get("/api/personal/status", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  let user = await findUser(userId)
  if (!user) return c.json({ error: "user missing" }, 500)
  // If the user never went through register-with-personalRepo (or ssh-keygen
  // was unavailable then), the keypair may be missing — try once now so this
  // endpoint can serve as the lazy-init for the deploy-key flow.
  let publicKey = await getPublicKey(userId)
  if (!publicKey) {
    const r = await ensurePersonalKeypair(userId)
    publicKey = r.publicKey
  }
  const imported = !(await isPersonalFresh(userId))
  // Per-vault SSH public keys — what the user registers on the TEAM git host
  // for knowledge/notes/repos. Distinct from the deploy key (publicKey above).
  const vaultKeys = await listVaultPublicKeys(userId)
  // The active provider comes from the extensions dir (no config.json needed),
  // and supplies its own baseUrl / defaultRepo / tokenHelp defaults.
  const provider = await resolveProvider()
  return c.json({
    userId,
    personalRepo: user.personalRepo ?? null,
    publicKey,
    vaultKeys,
    imported,
    gitHost: {
      provider: provider?.id ?? "github",
      baseUrl: provider?.baseUrl ?? null,
      defaultRepo: provider?.defaultRepo ?? "loopat-personal",
      tokenHelp: provider?.tokenHelp ?? null,
    },
  })
})

// Onboarding gate status for the active provider (see userOnboarding). The web
// app blocks the main UI on this until `done`. `gated:false` → no provider gate.
app.get("/api/onboarding", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  return c.json(await userOnboarding(userId))
})

// Submit one onboarding form. loopat runs each field's action (store in vault /
// provision the personal repo) and returns the provider's next view.
app.post("/api/onboarding/submit", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const values = (body && typeof body.values === "object" && body.values) ? body.values as Record<string, string> : {}
  const r = await submitOnboarding(userId, values)
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json(r.next)
})

// Dismiss the onboarding gate. When the user clicks "skip / don't show again",
// write a marker so `userOnboarding` returns `done` without running any provider
// logic. The gate stays cleared until the marker is removed.
app.post("/api/onboarding/done", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  await dismissOnboarding(userId)
  return c.json({ ok: true })
})

// GitHub device-flow login — start: returns the user code + verification URL.
app.post("/api/onboarding/device/start", requireAuth, async (c) => {
  try {
    return c.json(await deviceFlowStart())
  } catch (e: any) {
    return c.json({ error: e?.message ?? "device start failed" }, 502)
  }
})

// Poll: pending until the user approves; on token, hands the token back so the
// repo picker takes over. Frontend re-polls on `pending`/`slow_down`.
app.post("/api/onboarding/device/poll", requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const deviceCode = typeof body?.device_code === "string" ? body.device_code : ""
  if (!deviceCode) return c.json({ error: "device_code required" }, 400)
  return c.json(await deviceFlowPoll(deviceCode))
})

// Export the user's git-crypt key (base64). Behind a fresh password check
// to prevent walk-up attacks on an unattended browser. The key decrypts
// .loopat/vaults/** on any host that holds it, so we don't want a stolen
// session cookie to be enough to lift it.
app.post("/api/personal/crypt-key", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const password = typeof body.password === "string" ? body.password : ""
  if (!password) return c.json({ error: "password required" }, 400)
  const user = await findUser(userId)
  if (!user) return c.json({ error: "user missing" }, 500)
  const ok = await verifyPassword(password, user.salt, user.hash)
  if (!ok) return c.json({ error: "wrong password" }, 403)
  const { gitCryptKeyExists, getGitCryptKey } = await import("./git-crypt-key")
  if (!(await gitCryptKeyExists(userId))) {
    return c.json({ error: "no crypt key on this host" }, 404)
  }
  try {
    const buf = await getGitCryptKey(userId)
    return c.json({ cryptKey: buf.toString("base64") })
  } catch (e: any) {
    return c.json({ error: `failed to read key: ${e?.message ?? e}` }, 500)
  }
})

app.post("/api/personal/import", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const user = await findUser(userId)
  if (!user) return c.json({ error: "user missing" }, 500)
  const body = await c.req.json().catch(() => ({}))
  const provided = typeof body.repoUrl === "string" && body.repoUrl.trim() ? body.repoUrl.trim() : ""
  const repoUrl = provided || user.personalRepo
  if (!repoUrl) return c.json({ error: "no personalRepo on file and none provided" }, 400)
  const cryptKey = typeof body.cryptKey === "string" && body.cryptKey.trim() ? body.cryptKey.trim() : undefined
  // If the user typed a fresh URL (had none on file, or changed it), persist
  // its credential-free form before attempting clone. The original URL remains
  // available only to the import operation for Git authentication.
  if (provided && provided !== user.personalRepo) {
    await setPersonalRepo(userId, provided)
  }
  // Auto-BYOK fallback: when the client didn't supply a cryptKey but we have
  // one on disk for this user (host-secrets/<user>/git-crypt.key), use it.
  // Covers first-import when a key already exists on disk and the remote may
  // already be git-crypt init'd from a prior partial attempt. Without this,
  // the auto-init path
  // would refuse (notClean: remote has .gitattributes) and the user would be
  // forced into the manual Recovery flow even though we know the key.
  let effectiveCryptKey = cryptKey
  const autoByok = !effectiveCryptKey
  if (autoByok) {
    const { gitCryptKeyExists, getGitCryptKey } = await import("./git-crypt-key")
    if (await gitCryptKeyExists(userId)) {
      try {
        effectiveCryptKey = (await getGitCryptKey(userId)).toString("base64")
      } catch (e: any) {
        console.warn(`[personal/import] failed to load host crypt key for ${userId}: ${e?.message ?? e}`)
      }
    }
  }
  let r = await importPersonalFromRepo(userId, repoUrl, effectiveCryptKey)
  if (!r.ok && autoByok && effectiveCryptKey && r.error?.includes("no git-crypt config")) {
    r = await importPersonalFromRepo(userId, repoUrl, undefined)
  }
  if (!r.ok) {
    // 422 = data condition prevents proceeding (secrets leaked — user must
    // fix locally first, no amount of input here helps).
    if (r.secretsExposed) {
      return c.json({ error: r.error, secretsExposed: true, exposedFiles: r.exposedFiles ?? [] }, 422)
    }
    // 422 = repo isn't a clean slate; user must point at a fresh repo or use
    // Recovery (BYOK). UI surfaces the Recovery hint in this case.
    if (r.notClean) {
      return c.json({ error: r.error, notClean: true }, 422)
    }
    if (r.needsCryptKey) return c.json({ error: r.error, needsCryptKey: true }, 409)
    return c.json({ error: r.error }, 400)
  }
  // On auto-init, `cryptKey` is returned exactly once for the user to back
  // up. Subsequent /api/personal/status calls do NOT expose it.
  return c.json({
    ok: true,
    autoInitialized: !!r.autoInitialized,
    cryptKey: r.cryptKey ?? null,
  })
})

// POST /api/personal/github — onboard personal via a GitHub PAT (host-side
// only): create the repo, register the deploy key, clone + git-crypt. The PAT
// never enters a sandbox; runtime git uses the deploy key / vault. See
// docs/identity.md (integration contract).
app.post("/api/personal/github", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const user = await findUser(userId)
  if (!user) return c.json({ error: "user missing" }, 500)
  const body = await c.req.json().catch(() => ({}))
  const token = typeof body.token === "string" ? body.token.trim() : ""
  if (!token) return c.json({ error: "github token required" }, 400)
  // Provider + its baseUrl/defaultRepo come from the extensions dir, not
  // config.json. A request body may still override any of them.
  const p = await resolveProvider(typeof body.provider === "string" && body.provider.trim() ? body.provider.trim() : undefined)
  const repoName = (typeof body.repoName === "string" && body.repoName.trim()) || p?.defaultRepo || "loopat-personal"
  const baseUrl = (typeof body.baseUrl === "string" && body.baseUrl.trim() ? body.baseUrl.trim() : undefined) ?? p?.baseUrl
  const cryptKey = typeof body.cryptKey === "string" && body.cryptKey.trim() ? body.cryptKey.trim() : undefined
  const provider = p?.id ?? "github"
  const r = await setupPersonalViaProvider({ userId, provider, token, baseUrl, repoName, cryptKey })
  if (!r.ok) {
    if (r.needsCryptKey) return c.json({ error: r.error, needsCryptKey: true }, 409)
    return c.json({ error: r.error }, 400)
  }
  await setPersonalRepo(userId, r.repoUrl)
  return c.json({ ok: true, repo: r.repo, created: r.created, autoInitialized: !!r.autoInitialized, cryptKey: r.cryptKey ?? null })
})

// POST /api/personal/repos — list the user's repos for the onboarding picker.
// "personal"-named repos come first. Empty when the provider can't list.
app.post("/api/personal/repos", requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  const token = typeof body.token === "string" ? body.token.trim() : ""
  if (!token) return c.json({ ok: false, repos: [], error: "token required" })
  // Provider + baseUrl from the extensions dir (no config.json), request may override.
  const p = await resolveProvider(typeof body.provider === "string" && body.provider.trim() ? body.provider.trim() : undefined)
  const provider = p?.id ?? "github"
  const baseUrl = (typeof body.baseUrl === "string" && body.baseUrl.trim() ? body.baseUrl.trim() : undefined) ?? p?.baseUrl
  try {
    // Validate the token first so a bad token surfaces as an error in the token
    // step, instead of an empty (misleading "no repos") picker.
    const auth = await authenticateViaProvider({ provider, token, baseUrl })
    if (!auth.ok) return c.json({ ok: false, repos: [], error: auth.error })
    const repos = await listPersonalReposViaProvider({ provider, token, baseUrl })
    return c.json({ ok: true, repos, login: auth.login })
  } catch (e: any) {
    return c.json({ ok: false, repos: [], error: e?.message ?? String(e) })
  }
})

// Destroy personal/<user>/ AND the saved git-crypt key. Two-step from the
// client's POV: first call (no `force`) verifies the password, inspects the
// repo, attempts a sync if dirty, and either deletes (clean / sync ok) or
// returns 409 with a data-loss preview. Second call (force=true, same
// password) skips the sync and just deletes.
app.post("/api/personal/delete", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const password = typeof body.password === "string" ? body.password : ""
  const force = body.force === true
  if (!password) return c.json({ error: "password required" }, 400)
  const user = await findUser(userId)
  if (!user) return c.json({ error: "user missing" }, 500)
  const ok = await verifyPassword(password, user.salt, user.hash)
  if (!ok) return c.json({ error: "wrong password" }, 403)

  const status = await inspectPersonalDirty(userId)
  const dirty = status.uncommitted > 0 || status.unpushed > 0

  if (!force && dirty) {
    // Try to sync first. If it works, we can delete with no data loss.
    const sync = await syncPersonalToRemote(userId)
    if (!sync.ok) {
      return c.json(
        {
          error: "personal/ has unsynced changes and sync failed",
          syncFailed: true,
          syncError: sync.error,
          uncommitted: status.uncommitted,
          unpushed: status.unpushed,
          hasRemote: status.hasRemote,
        },
        409,
      )
    }
  }

  const del = await deletePersonalVault(userId)
  if (!del.ok) return c.json({ error: del.error }, 500)
  return c.json({
    ok: true,
    synced: !force && dirty,
    dataLost: force && dirty,
  })
})

// Pull from remote. Stashes local changes, fetches, merges, then pops stash.
// If `force: true` is passed in the body, discards all local changes instead
// of stashing (for recovering from stash failures).
app.post("/api/personal/pull", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const r = await pullPersonalFromRemote(userId, { force: !!body.force })
  if (!r.ok) {
    const status: Record<string, unknown> = { error: r.error }
    if (r.conflict) { status.conflict = true; status.files = r.files }
    if (r.needsStash) status.needsStash = true
    return c.json(status, r.conflict ? 409 : 400)
  }
  return c.json({ ok: true, message: r.message })
})

// Push to remote. Commits, rebases onto origin (held back on real conflict),
// then ff-pushes.
app.post("/api/personal/push", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const r = await pushPersonalToRemote(userId)
  if (!r.ok) {
    const status: Record<string, unknown> = { error: r.error }
    if (r.conflict) { status.conflict = true; status.files = r.files }
    if (r.needsPull) status.needsPull = true
    return c.json(status, (r.conflict || r.needsPull) ? 409 : 400)
  }
  return c.json({ ok: true, message: r.message })
})

// ── Workspace repo sync (knowledge / notes / repos/<name>) ──
// All ff-only. Any authenticated user may sync. Push to repos/<name> is
// not supported — code flows through PRs upstream, never from primary.

function syncDirFor(user: string, resource: string, name?: string): string | null {
  if (resource === "knowledge") return personalKnowledgeDir(user)
  if (resource === "notes") return personalNotesDir(user)
  if (resource === "repos" && name) {
    const dir = personalRepoDir(user, name)
    return existsSync(dir) ? dir : null
  }
  return null
}

app.get("/api/sync/knowledge/status", requireAuth, async (c) => { const u = c.get("userId") as string; return c.json(await inspectRepoSync(personalKnowledgeDir(u), u)) })
app.post("/api/sync/knowledge/pull", requireAuth, async (c) => {
  const u = c.get("userId") as string
  // ① pull 前重新加载 personal config，触发 URL 对比
  await ensureUserContext(u).catch(() => {})
  const r = await pullRepoFromRemote(personalKnowledgeDir(u), u)
  return r.ok ? c.json(r) : c.json({ error: r.error }, 400)
})
app.post("/api/sync/knowledge/push", requireAuth, async (c) => {
  const u = c.get("userId") as string
  const r = await pushRepoToRemote(personalKnowledgeDir(u), u)
  return r.ok ? c.json(r) : c.json({ error: r.error }, 400)
})

app.get("/api/sync/notes/status", requireAuth, async (c) => { const u = c.get("userId") as string; return c.json(await inspectRepoSync(personalNotesDir(u), u)) })
app.post("/api/sync/notes/pull", requireAuth, async (c) => {
  const u = c.get("userId") as string
  const r = await pullRepoFromRemote(personalNotesDir(u), u)
  return r.ok ? c.json(r) : c.json({ error: r.error }, 400)
})
app.post("/api/sync/notes/push", requireAuth, async (c) => {
  const u = c.get("userId") as string
  const r = await pushRepoToRemote(personalNotesDir(u), u)
  return r.ok ? c.json(r) : c.json({ error: r.error }, 400)
})

app.get("/api/sync/repos", requireAuth, async (c) => {
  // List the user's per-user repos available for sync (subdirs of their repos dir).
  const u = c.get("userId") as string
  try {
    const { readdir } = await import("node:fs/promises")
    const entries = await readdir(personalReposDir(u))
    const repos: string[] = []
    for (const e of entries) {
      if (e.startsWith(".")) continue
      if (existsSync(personalRepoDir(u, e) + "/.git")) repos.push(e)
    }
    return c.json({ repos })
  } catch {
    return c.json({ repos: [] })
  }
})
app.get("/api/sync/repos/:name/status", requireAuth, async (c) => {
  const u = c.get("userId") as string
  const dir = syncDirFor(u, "repos", c.req.param("name"))
  if (!dir) return c.json({ error: "repo not found" }, 404)
  return c.json(await inspectRepoSync(dir, u))
})
app.post("/api/sync/repos/:name/pull", requireAuth, async (c) => {
  const u = c.get("userId") as string
  const dir = syncDirFor(u, "repos", c.req.param("name"))
  if (!dir) return c.json({ error: "repo not found" }, 404)
  const r = await pullRepoFromRemote(dir, u)
  return r.ok ? c.json(r) : c.json({ error: r.error }, 400)
})

// All /api/* routes below require auth, EXCEPT the two endpoints used by the
// public share view (GET /api/loops/:id and WS /ws/loop/:id), which allow
// anonymous read iff meta.public === true. There is no anonymous workspace
// access at all.

app.get("/api/loops", requireAuth, async (c) => {
  // ?archived=true → only archived; ?archived=all → both; default → hide archived
  const filter = c.req.query("archived") ?? ""
  const all = await listLoops()
  let loops = all
  if (filter === "true") loops = all.filter((m) => m.archived === true)
  else if (filter === "all") loops = all
  else loops = all.filter((m) => m.archived !== true)
  return c.json({ loops })
})

// List vaults this user has on disk. Each entry is the name a loop can put
// in `meta.config.vault` to bind that vault's contents into the sandbox.
// When the user hasn't created any vaults yet, the legacy `secrets/` dir
// shows up as the implicit "default" vault.
app.get("/api/vaults", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const { listVaults } = await import("./vaults")
  return c.json({ vaults: listVaults(userId) })
})

// ── A2A settings (per-user agent card + default profiles/vault + key) ──
const A2A_KEY_LABEL = "a2a"
function a2aPublicBase(c: any): string {
  const configured = process.env.LOOPAT_A2A_PUBLIC_URL
  if (configured) return configured.replace(/\/+$/, "")
  const proto = c.req.header("x-forwarded-proto") ?? "http"
  const host = c.req.header("host") ?? `127.0.0.1:${process.env.PORT ?? 10001}`
  return `${proto}://${host}`
}
app.get("/api/a2a", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const cfg = await loadA2AConfig(userId)
  const { listVaults } = await import("./vaults")
  const { listProfiles } = await import("./profiles")
  const { loadPersonalConfig } = await import("./config")
  const tokens = await listApiTokens(userId)
  const base = a2aPublicBase(c)
  // Defensive: a malformed personal config or vault-env load failure shouldn't
  // prevent the user from reading/editing the rest of their A2A settings.
  // Fall back to an empty repo list and surface the cause in server logs.
  let availableRepos: string[] = []
  try {
    const pcfg = await loadPersonalConfig(userId)
    availableRepos = (pcfg.repos ?? []).map((r) => r.name)
  } catch (e: any) {
    console.warn(`[loopat] /api/a2a: loadPersonalConfig(${userId}) failed: ${e?.message ?? e}`)
  }
  const a2aRouterEnabled = (cfg.a2aRouterEnabled ?? cfg.sreRouterEnabled ?? true) === true
  const a2aRouterRolloutPercent = clampA2ARouterRolloutPercent(cfg.a2aRouterRolloutPercent, 100)
  return c.json({
    card: { name: cfg.card?.name ?? "", description: cfg.card?.description ?? "", skills: cfg.card?.skills ?? [] },
    profiles: cfg.profiles ?? [],
    vault: cfg.vault ?? "",
    repo: cfg.repo ?? "",
    answerDataBoundary: cfg.answerDataBoundary ?? "",
    answerRedactionPolicy: cfg.answerRedactionPolicy,
    a2aRouterEnabled,
    a2aRouterRolloutPercent,
    sreRouterEnabled: a2aRouterEnabled,
    cardUrl: `${base}/a2a/${encodeURIComponent(userId)}/agent-card.json`,
    endpoint: `${base}/a2a/${encodeURIComponent(userId)}`,
    hasKey: tokens.some((t) => t.label === A2A_KEY_LABEL),
    tokens: tokens.map((t) => ({
      tokenId: t.tokenId,
      label: t.label,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      profiles: t.profiles ?? [],
      vault: t.vault ?? "",
      card: t.card,
      requiredRequestFields: t.requiredRequestFields ?? [],
    })),
    availableProfiles: await listProfiles(userId),
    availableVaults: listVaults(userId),
    availableRepos,
  })
})
app.put("/api/a2a", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const patch: { card?: { name?: string; description?: string; skills?: A2ASkill[] }; profiles?: string[]; vault?: string; repo?: string; answerDataBoundary?: string; answerRedactionPolicy?: ResponseRedactionPolicy; a2aRouterEnabled?: boolean; a2aRouterRolloutPercent?: number; sreRouterEnabled?: boolean } = {}
  if (body.card && typeof body.card === "object") {
    patch.card = {
      name: typeof body.card.name === "string" ? body.card.name.slice(0, 200) : undefined,
      description: typeof body.card.description === "string" ? body.card.description.slice(0, 2000) : undefined,
    }
    if (Array.isArray(body.card.skills)) {
      patch.card.skills = sanitizeCardSkills(body.card.skills)
    }
  }
  if (Array.isArray(body.profiles)) patch.profiles = body.profiles.filter((p: unknown): p is string => typeof p === "string")
  if (typeof body.vault === "string") patch.vault = body.vault
  if (typeof body.repo === "string") patch.repo = body.repo
  if (typeof body.answerDataBoundary === "string") patch.answerDataBoundary = body.answerDataBoundary.slice(0, 12000)
  if (body.answerRedactionPolicy && typeof body.answerRedactionPolicy === "object") patch.answerRedactionPolicy = body.answerRedactionPolicy as ResponseRedactionPolicy
  if (typeof body.a2aRouterEnabled === "boolean") patch.a2aRouterEnabled = body.a2aRouterEnabled
  if (typeof body.sreRouterEnabled === "boolean") patch.sreRouterEnabled = body.sreRouterEnabled
  if (typeof body.a2aRouterRolloutPercent === "number") {
    patch.a2aRouterRolloutPercent = clampA2ARouterRolloutPercent(body.a2aRouterRolloutPercent, 100)
  }
  await saveA2AConfig(userId, patch)
  return c.json({ ok: true })
})
// Rotate the A2A key: revoke any prior a2a-labelled token, mint a fresh one
// (returned once — store it in the orchestrator).
app.post("/api/a2a/key", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const existing = await listApiTokens(userId)
  for (const t of existing) if (t.label === A2A_KEY_LABEL) await revokeApiToken(userId, t.tokenId)
  const created = await createApiToken(userId, A2A_KEY_LABEL)
  return c.json({ token: created.token })
})

// ── A2A multi-token management: each token can carry its own profiles/vault ──
// (per-token override of the user-level A2A defaults). Validate profiles/vault
// against what the user actually has so a typo can't silently misroute.
// A2A media-type modes we allow on a skill's inputModes/outputModes overrides.
const A2A_MODE_WHITELIST = new Set(["text/plain", "application/json", "text/event-stream"])
function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw)
}

function sanitizeModes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = Array.from(new Set(
    raw.filter((m: unknown): m is string => typeof m === "string" && A2A_MODE_WHITELIST.has(m)),
  ))
  return out.length ? out : undefined
}
// inputJsonSchema: accept a plain JSON object, bounded in size. We don't deeply
// validate the schema (it's advertised verbatim on the card per A2A spec) — we
// only guard the shape and a sane size ceiling.
function sanitizeInputJsonSchema(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined
  try {
    const json = JSON.stringify(raw)
    if (json.length > 8000) return undefined
    return JSON.parse(json) as Record<string, unknown>
  } catch { return undefined }
}
type RawA2ASkill = Record<string, unknown> & { id: string; name: string }
function isRawA2ASkill(raw: unknown): raw is RawA2ASkill {
  return isPlainRecord(raw)
    && typeof raw.id === "string"
    && Boolean(raw.id.trim())
    && typeof raw.name === "string"
}
function sanitizeCardSkills(raw: unknown): A2ASkill[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isRawA2ASkill)
    .slice(0, 20)
    .map((sk): A2ASkill => {
      const out: A2ASkill = {
        id: sk.id.trim().slice(0, 64),
        name: String(sk.name).slice(0, 120),
        description: typeof sk.description === "string" ? sk.description.slice(0, 2000) : "",
        tags: Array.isArray(sk.tags) ? sk.tags.filter((t: unknown): t is string => typeof t === "string").slice(0, 16).map((t: string) => t.slice(0, 40)) : [],
        examples: Array.isArray(sk.examples) ? sk.examples.filter((e: unknown): e is string => typeof e === "string").slice(0, 8).map((e: string) => e.slice(0, 500)) : [],
        streaming: sk.streaming !== false,
      }
      const im = sanitizeModes(sk.inputModes); if (im) out.inputModes = im
      const om = sanitizeModes(sk.outputModes); if (om) out.outputModes = om
      const ijs = sanitizeInputJsonSchema(sk.inputJsonSchema); if (ijs) out.inputJsonSchema = ijs
      return out
    })
}

const A2A_REQUIRED_REQUEST_FIELD_SET = new Set<string>(A2A_REQUIRED_REQUEST_FIELDS)

async function validA2AOverrides(userId: string, body: Record<string, unknown>): Promise<{ profiles?: string[]; vault?: string; card?: { name?: string; description?: string; skills?: A2ASkill[] }; requiredRequestFields?: A2ARequiredRequestField[] }> {
  const out: { profiles?: string[]; vault?: string; card?: { name?: string; description?: string; skills?: A2ASkill[] }; requiredRequestFields?: A2ARequiredRequestField[] } = {}
  if (Array.isArray(body.profiles)) {
    const { listProfiles } = await import("./profiles")
    const known = new Set((await listProfiles(userId)).map((p) => p.name))
    out.profiles = body.profiles.filter((p: unknown): p is string => typeof p === "string" && known.has(p))
  }
  if (typeof body.vault === "string") {
    const { listVaults } = await import("./vaults")
    out.vault = (body.vault === "" || listVaults(userId).includes(body.vault)) ? body.vault : ""
  }
  if (body.card !== undefined) {
    const c = isPlainRecord(body.card) ? body.card : {}
    out.card = {
      name: typeof c.name === "string" ? c.name.slice(0, 200) : undefined,
      description: typeof c.description === "string" ? c.description.slice(0, 2000) : undefined,
      skills: sanitizeCardSkills(c.skills),
    }
  }
  if (Array.isArray(body.requiredRequestFields)) {
    out.requiredRequestFields = Array.from(new Set(
      body.requiredRequestFields.filter(
        (field: unknown): field is A2ARequiredRequestField =>
          typeof field === "string" && A2A_REQUIRED_REQUEST_FIELD_SET.has(field),
      ),
    ))
  }
  return out
}

// Create a named A2A token with optional per-token profiles/vault. Returns the
// plaintext token ONCE.
app.post("/api/a2a/tokens", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 64) : "a2a-token"
  const ov = await validA2AOverrides(userId, body)
  const created = await createApiToken(userId, label, ov)
  return c.json({ tokenId: created.tokenId, token: created.token, label: created.label })
})

// Update a token's label / per-token profiles / vault. profiles:[] or vault:""
// clears the override (falls back to user defaults).
app.put("/api/a2a/tokens/:tokenId", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const tokenId = c.req.param("tokenId") ?? ""
  const body = await c.req.json().catch(() => ({}))
  const patch: { label?: string; profiles?: string[]; vault?: string; card?: { name?: string; description?: string; skills?: A2ASkill[] }; requiredRequestFields?: A2ARequiredRequestField[] } = await validA2AOverrides(userId, body)
  if (typeof body.label === "string" && body.label.trim()) patch.label = body.label.trim().slice(0, 64)
  const ok = await updateApiToken(userId, tokenId, patch)
  if (!ok) return c.json({ error: "token not found" }, 404)
  return c.json({ ok: true })
})

app.delete("/api/a2a/tokens/:tokenId", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const tokenId = c.req.param("tokenId") ?? ""
  const ok = await revokeApiToken(userId, tokenId)
  if (!ok) return c.json({ error: "token not found" }, 404)
  return c.json({ ok: true })
})

// Return the current user's `default_profiles` from
// personal/<u>/.loopat/config.json. Used by NewLoopDialog to pre-check the
// user's typical setup. Returns [] if config absent / field missing.
app.get("/api/personal/default-profiles", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const { existsSync } = await import("node:fs")
  const { readFile } = await import("node:fs/promises")
  const { personalLoopatConfigPath } = await import("./paths")
  const path = personalLoopatConfigPath(userId)
  if (!existsSync(path)) return c.json({ default_profiles: [] })
  try {
    const j = JSON.parse(await readFile(path, "utf8"))
    const arr = Array.isArray(j?.default_profiles)
      ? j.default_profiles.filter((x: unknown): x is string => typeof x === "string")
      : []
    return c.json({ default_profiles: arr })
  } catch {
    return c.json({ default_profiles: [] })
  }
})

app.put("/api/personal/default-profiles", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const { existsSync } = await import("node:fs")
  const { readFile, writeFile, mkdir: mk } = await import("node:fs/promises")
  const { dirname } = await import("node:path")
  const { personalLoopatConfigPath } = await import("./paths")
  const body = await c.req.json().catch(() => ({}))
  if (!Array.isArray(body.default_profiles)) return c.json({ error: "default_profiles must be an array" }, 400)
  const path = personalLoopatConfigPath(userId)
  let cfg: Record<string, any> = {}
  if (existsSync(path)) {
    try { cfg = JSON.parse(await readFile(path, "utf8")) } catch { cfg = {} }
  }
  cfg.default_profiles = body.default_profiles.filter((x: unknown): x is string => typeof x === "string")
  try {
    await mk(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(cfg, null, 2) + "\n")
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "save failed" }, 500)
  }
})

// List available profiles in `<LOOPAT_HOME>/context/profiles/`. Each profile
// is a directory with a profile.json. Returns name + description so the UI
// can render a multi-select. Base profile is included if present — UI may
// choose to render it as "always on" / non-toggleable.
/**
 * Compute totals for a hypothetical loop with the given profile selection.
 * Team layer is always implicit. Used by NewLoopDialog to show "23 plugins ·
 * 7 skills · ..." preview before the user creates the loop.
 *
 * Reads .claude/ dirs of team + selected profiles + each enabled plugin
 * (host-installed cache OR local marketplace source).
 */
app.get("/api/loop-stats", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const { computeLoopStats } = await import("./loop-stats")
  const profilesParam = c.req.query("profiles") ?? ""
  const profiles = profilesParam.split(",").map((s) => s.trim()).filter(Boolean)
  const stats = await computeLoopStats(userId, profiles)
  return c.json(stats)
})

app.get("/api/profiles", requireAuth, async (c) => {
  // Profile = a subdir of `.loopat/profiles/` (workspace tier, shared via the
  // user's knowledge repo) OR `personal/<u>/.loopat/profiles/` (personal tier,
  // private). Each carries a `.claude/` subdir. When the same name exists in
  // both tiers, the personal tier wins (see resolveProfileSource).
  // `description` is pulled from the profile's CLAUDE.md frontmatter
  // `description:` field (preferred) or its first heading (legacy fallback).
  const userId = c.get("userId") as string
  const { listProfiles } = await import("./profiles")
  const { extractProfileDescription } = await import("./tiers")
  const { personalKnowledgeProfileClaudeMdPath, personalProfileClaudeMdPath } = await import("./paths")
  const { existsSync } = await import("node:fs")
  const { readFile } = await import("node:fs/promises")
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

// ── DingTalk binding gateway (Loopat frontend → configured agent gateway) ──
// Browser never holds upstream AK/SK; this server signs + injects X-Loopat-User-Id.
{
  const {
    bindingGatewayConfigured,
    respondBindingGatewayNotConfigured,
    bindingGatewayCall,
    createDingTalkBindingAsUser,
    revokeBindingToken,
    pickBindingFields,
    ProfileError,
  } = await import("./dingtalk-binding-gateway")

  // Returns a 400 for ProfileError, rethrows anything else. pickBindingFields may throw.
  const withProfileGuard = (h: (c: Context) => Promise<Response>) => async (c: Context) => {
    try { return await h(c) }
    catch (e) {
      if (e instanceof ProfileError) {
        return c.json({ error: { code: "invalid_loopat_profiles", message: "loopatProfiles must be a JSON array of profile names" } }, 400)
      }
      throw e
    }
  }

  // Wraps a handler with config-gate. Uses inferred handler type.
  const wrap = (h: (c: Context) => Promise<Response>) => async (c: Context) => {
    if (!bindingGatewayConfigured()) return respondBindingGatewayNotConfigured(c)
    return h(c)
  }

  app.get("/api/dingtalk-bindings", requireAuth, wrap(async (c) => {
    const query: Record<string, string> = {}
    for (const k of ["mine", "externalOwnerId"]) {
      const v = c.req.query(k)
      if (v) query[k] = v
    }
    const r = await bindingGatewayCall(c, { method: "GET", bizpath: "/bindings", query })
    return c.json(r.json, r.status as any)
  }))

  app.get("/api/dingtalk-bindings/:id", requireAuth, wrap(async (c) => {
    const r = await bindingGatewayCall(c, { method: "GET", bizpath: `/bindings/${c.req.param("id")}` })
    return c.json(r.json, r.status as any)
  }))

  app.post("/api/dingtalk-bindings", requireAuth, wrap(withProfileGuard(async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const f = pickBindingFields(body)
    // Required for a DingTalk binding.
    if (!f.name || !f.dingtalkClientId || !f.dingtalkClientSecret) {
      return c.json({ error: { code: "invalid_request_error", message: "name / dingtalkClientId / dingtalkClientSecret are required" } }, 400)
    }
    const r = await createDingTalkBindingAsUser(c, f)
    // Augment the response so the frontend can show the orphan-token hint.
    const augmented =
      r.tokenOrphaned && r.json && typeof r.json === "object"
        ? { ...(r.json as object), tokenOrphaned: true, orphanedTokenLabel: `dingtalk:${f.name}`.slice(0, 64) }
        : r.json
    return c.json(augmented, r.status as any)
  })))

  app.put("/api/dingtalk-bindings/:id", requireAuth, wrap(withProfileGuard(async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const f = pickBindingFields(body)
    // Forward only allowlisted, non-empty fields; the binding gateway skips unchanged ones.
    const forward: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(f)) if (v !== undefined) forward[k] = v
    const r = await bindingGatewayCall(c, { method: "PUT", bizpath: `/bindings/${c.req.param("id")}`, body: forward })
    return c.json(r.json, r.status as any)
  })))

  app.delete("/api/dingtalk-bindings/:id", requireAuth, wrap(async (c) => {
    const query: Record<string, string> = {}
    const hard = c.req.query("hard")
    if (hard) query.hard = hard
    const r = await bindingGatewayCall(c, { method: "DELETE", bizpath: `/bindings/${c.req.param("id")}`, query })
    // On successful delete, best-effort auto-revoke the Loopat token that was
    // auto-generated for this binding (recorded at create time). Append the
    // revoke status at top level so the frontend can warn appropriately:
    //   revoked / no_mapping / revoke_failed
    // IMPORTANT: must check BOTH HTTP status AND business-level success to avoid
    // revoking a token when the upstream returns 200 + { success: false }.
    const businessOk =
      r.status >= 200 && r.status < 300 &&
      !(r.json && typeof r.json === "object" && (r.json as any).success === false)
    let revokeStatus: "revoked" | "no_mapping" | "revoke_failed" | undefined
    let revokedTokenId: string | null = null
    if (businessOk) {
      try {
        const id = Number(c.req.param("id"))
        const { getRequestUserId } = await import("./auth")
        const userId = getRequestUserId(c)
        if (userId && Number.isFinite(id)) {
          const rev = await revokeBindingToken(userId, id)
          revokeStatus = rev.reason
          revokedTokenId = rev.tokenId
          if (rev.reason === "revoke_failed") {
            console.warn(`[binding-gateway] binding ${id} deleted but token ${rev.tokenId} auto-revoke failed for user=${userId}`)
          }
        }
      } catch (e: any) {
        console.warn(`[binding-gateway] auto-revoke on delete failed: ${e?.message ?? e}`)
        revokeStatus = "revoke_failed"
      }
    }
    const base = (r.json && typeof r.json === "object" ? r.json : {}) as object
    return c.json({ ...base, tokenRevoked: revokeStatus === "revoked", revokeStatus, revokedTokenId }, r.status as any)
  }))

  app.post("/api/dingtalk-bindings/:id/test", requireAuth, wrap(async (c) => {
    const r = await bindingGatewayCall(c, { method: "POST", bizpath: `/bindings/${c.req.param("id")}/test` })
    return c.json(r.json, r.status as any)
  }))

  app.post("/api/dingtalk-bindings/:id/enable", requireAuth, wrap(async (c) => {
    const r = await bindingGatewayCall(c, { method: "POST", bizpath: `/bindings/${c.req.param("id")}/enable` })
    return c.json(r.json, r.status as any)
  }))

  app.post("/api/dingtalk-bindings/:id/disable", requireAuth, wrap(async (c) => {
    const r = await bindingGatewayCall(c, { method: "POST", bizpath: `/bindings/${c.req.param("id")}/disable` })
    return c.json(r.json, r.status as any)
  }))
}

app.post("/api/loops", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  // Onboarding gate: when the active provider requires onboarding, block loop
  // creation until it's complete (see userOnboarding / GitHostProvider.isOnboarded).
  const ob = await userOnboarding(userId)
  if (ob.gated && !ob.done) return c.json({ error: "onboarding incomplete", onboarding: ob }, 403)
  const body = await c.req.json().catch(() => ({}))
  const title = typeof body.title === "string" ? body.title : "untitled"
  const repo = typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : undefined
  // Profile model: `profiles` body field is an array of profile names (loaded
  // from `<LOOPAT_HOME>/context/profiles/<name>/`). The old `sandbox` body
  // field is silently ignored — UI's NewLoopDialog still sends it for
  // backward compat but it has no effect on the spawn flow.
  const profiles: string[] | undefined = Array.isArray(body.profiles)
    ? body.profiles.filter((s: unknown): s is string => typeof s === "string" && s.trim().length > 0)
    : undefined
  const vault = typeof body.vault === "string" && body.vault.trim() ? body.vault.trim() : undefined
  const mountAllLoops = body.mount_all_loops === true
  if (mountAllLoops) {
    // Cross-loop view exposes every other loop's chats / workdir / meta.
    // Admin-only — checked server-side so a non-admin can't just POST the
    // flag by hand. (UI never offers the toggle outside the admin menu.)
    const me = await findUser(userId)
    if (!me || me.role !== "admin") {
      return c.json({ error: "mount_all_loops requires admin role" }, 403)
    }
  }
  try {
    const meta = await createLoop({ title, repo, createdBy: userId, profiles, vault, mountAllLoops })
    return c.json(meta)
  } catch (e: any) {
    return c.json({ error: e?.message ?? "create failed" }, 400)
  }
})

// Distill: spawn a child loop seeded with the source's conversation snapshot
// and a distill-kind project-tier CLAUDE.md. Any authenticated user may call;
// the source is read-only here.
//
// Auto-kickoff: clicking "distill" should start the distillation, not drop the
// user into an idle loop waiting for a prompt. We fire one bypassPermissions
// turn so the child reads the source snapshot and produces a review-ready
// proposal per its CLAUDE.md. The user can still steer it afterwards (add a
// lens / refocus) by typing as usual.
const DISTILL_KICKOFF =
  "直接开始蒸馏：通读 workdir/source/ 里的源对话，按本 loop 的 CLAUDE.md 提炼可复用的洞见" +
  "（约定 / 坑 / 决策及其原因 / 引用 / 可复用机制）。对每条给出具体的目标文件与内容草案，" +
  "并在 knowledge 的 loop/<id> 分支上提交 review-ready 的提案。不要等我确认，也不要只产出" +
  "泛泛的对话摘要；确实不值得沉淀的部分，直接说明。"
app.post("/api/loops/:id/distill", requireAuth, async (c) => {
  const sourceId = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  try {
    const child = await distillLoop(sourceId, userId)
    // Fire-and-forget: a kickoff send failure must NOT fail the distill — the
    // child loop already exists and the user can type into it manually.
    getSession(child.id)
      .sendUserText(DISTILL_KICKOFF, "bypassPermissions", undefined, undefined, {
        authenticatedUserId: userId,
      })
      .catch((e: any) =>
        console.warn(`[distill] kickoff failed for ${child.id.slice(0, 8)}: ${e?.message ?? e}`),
      )
    return c.json(child)
  } catch (e: any) {
    const msg = e?.message ?? "distill failed"
    const code = /not found/i.test(msg) ? 404 : 400
    return c.json({ error: msg }, code)
  }
})

// ── knowledge proposals: the review&merge half of the gated promote ──────
app.get("/api/knowledge/proposals", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  return c.json({ proposals: await listKnowledgeProposals(userId) })
})

app.get("/api/knowledge/proposals/diff", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const branch = c.req.query("branch") ?? ""
  try {
    return c.json({ diff: await knowledgeProposalDiff(userId, branch) })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "diff failed" }, 400)
  }
})

app.post("/api/knowledge/proposals/merge", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const branch = typeof body.branch === "string" ? body.branch : ""
  const r = await mergeKnowledgeProposal(userId, branch)
  if (!r.ok) return c.json({ error: r.error, ...(r.conflict ? { conflict: true } : {}), ...(r.needsReview ? { needsReview: true } : {}) }, r.conflict ? 409 : 400)
  return c.json({ ok: true })
})

// Cross-review: publish a proposal for human review — push loop/<id> to origin
// (vault ssh key) then open a PR/MR via the provider. Degrades to a plain push
// ({manual:true}) when the provider can't open reviews; {needsAuth} when the
// user lacks the access to push the branch or open the review.
app.post("/api/knowledge/proposals/review", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const branch = typeof body.branch === "string" ? body.branch : ""
  const r = await pushKnowledgeProposal(userId, branch)
  if (!r.ok) return c.json({ error: r.error, pushed: r.pushed, ...(r.needsAuth ? { needsAuth: true } : {}) }, 400)
  return c.json({ ok: true, url: r.url, ...(r.manual ? { manual: true } : {}) })
})

app.post("/api/knowledge/proposals/discard", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const branch = typeof body.branch === "string" ? body.branch : ""
  // D5: a remote-only (cross-machine) proposal can only be discarded by an admin
  // — from another machine it isn't safely attributable to its author. A local
  // proposal lives in the user's own clone, so its owner may always discard it.
  if (!(await isLocalProposal(userId, branch))) {
    const me = await findUser(userId)
    if (!me || me.role !== "admin") {
      return c.json({ error: "remote proposals can only be discarded by an admin", needsAdmin: true }, 403)
    }
  }
  return c.json({ ok: await discardKnowledgeProposal(userId, branch) })
})

app.post("/api/loops/:id/viewed", requireAuth, async (c) => {
  const id = c.req.param("id")
  markLoopViewed(id)
  // Broadcast immediately so UI updates without refresh
  const entry = getLoopStatus()[id]
  if (entry) {
    const update = { [id]: entry }
    for (const [ws, ids] of statusWatchers) {
      if (ids.has(id)) {
        try { ws.send(JSON.stringify({ type: "update", data: update })) } catch {}
      }
    }
  }
  return c.json({ ok: true })
})

// Public-or-auth: anonymous visitors get meta only when the loop is public.
app.get("/api/loops/:id", async (c) => {
  const id = c.req.param("id") ?? ""
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (!meta.public && !getRequestUserId(c)) {
    return c.json({ error: "unauthorized" }, 401)
  }
  return c.json(meta)
})

// Archive / unarchive. Only the loop owner (createdBy) may flip the flag.
app.patch("/api/loops/:id", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.createdBy !== userId) return c.json({ error: "forbidden" }, 403)
  const body = await c.req.json().catch(() => ({}))
  const patch: Partial<typeof meta> = {}
  if (typeof body.archived === "boolean") {
    patch.archived = body.archived
    patch.archivedAt = body.archived ? new Date().toISOString() : undefined
  }
  if (typeof body.public === "boolean") {
    patch.public = body.public
    patch.publicAt = body.public ? new Date().toISOString() : undefined
  }
  if (typeof body.title === "string") {
    const t = body.title.trim()
    if (!t) return c.json({ error: "title cannot be empty" }, 400)
    if (t.length > 200) return c.json({ error: "title too long (max 200)" }, 400)
    patch.title = t
    // User rename = permanent opt-out of auto-name. maybeAutoName() checks
    // this flag and bails when false.
    patch.titleAuto = false
  }
  // Share config fields
  if (typeof body.shareEnabled === "boolean") patch.shareEnabled = body.shareEnabled
  if (body.shareMode === "static" || body.shareMode === "port" || body.shareMode === "ephemeral") patch.shareMode = body.shareMode
  if (typeof body.shareAlias === "string") patch.shareAlias = body.shareAlias.trim() || undefined
  if (typeof body.sharePort === "number") patch.sharePort = body.sharePort
  if (typeof body.shareExternalPort === "number") patch.shareExternalPort = body.shareExternalPort
  if (body.shareProtocol === "tcp" || body.shareProtocol === "udp" || body.shareProtocol === "static") patch.shareProtocol = body.shareProtocol
  if (Object.keys(patch).length === 0) return c.json({ error: "no allowed fields" }, 400)
  const previous = await getLoop(id) // before patch (for old mode comparison)
  const updated = await patchLoopMeta(id, patch)
  const shareTouched =
    "shareEnabled" in patch || "shareExternalPort" in patch || "sharePort" in patch ||
    "shareProtocol" in patch || "shareMode" in patch
  if (shareTouched) {
    // Touch trigger for port-proxy (direct mode hot-reloads from inotify).
    try {
      const trigger = pathJoin(loopsDir(), ".port-proxy-trigger")
      await writeFile(trigger, String(Date.now())) // write ts to guarantee inotify Modify event
    } catch {}
    // Ephemeral mode: -p flags live on the loop container's create-args,
    // so the container itself must be recreated. Kill attached SDK + PTY;
    // the next attach calls ensureContainer, sees config-hash drift, and
    // recreates with the new `-p :<sharePort>` (kernel picks new host port).
    const wasEphemeral = previous && previous.shareEnabled && previous.shareMode === "ephemeral"
    const isEphemeral = updated && updated.shareEnabled && updated.shareMode === "ephemeral"
    const portChanged = previous && updated && previous.sharePort !== updated.sharePort
    const protoChanged = previous && updated && previous.shareProtocol !== updated.shareProtocol
    if (wasEphemeral || isEphemeral || (isEphemeral && (portChanged || protoChanged))) {
      destroyLoopSession(id)
      killTerm(id)
    }
  }
  // On archive: tear down the Claude SDK process and terminal PTY so no
  // orphaned processes linger. Un-archive is fine — next connect re-spawns.
  if (body.archived === true) {
    destroyLoopSession(id)
    killTerm(id)
  }
  return c.json(updated)
})

// Request For Drive: current driver releases control. Sandbox + terminal are
// torn down (on-disk history kept), and `rfdRequestedAt` is set so any other
// authenticated user can claim the loop via POST /:id/drive.
app.post("/api/loops/:id/request-drive", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (!isDriver(meta, userId)) return c.json({ error: "forbidden" }, 403)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "already requested for drive" }, 409)
  const updated = await patchLoopMeta(id, {
    rfdRequestedAt: new Date().toISOString(),
    rfdRequestedBy: userId,
  })
  // Tear down what's running. .claude/, messages.jsonl, sandbox snapshot all
  // stay — the next driver resumes via --continue when they send a message.
  destroyLoopSession(id)
  killTerm(id)
  return c.json(updated)
})

// Drive: any authenticated user takes over an RFD'd loop. Lazy spawn — the
// sandbox respawns under the new driver's personal config on the next user
// message (ensureStarted picks up effectiveDriver). `pendingDriverNote` lets
// the model know about the handoff on the first message.
app.post("/api/loops/:id/drive", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (!meta.rfdRequestedAt) return c.json({ error: "not up for drive" }, 409)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  const now = new Date().toISOString()
  const previous = effectiveDriver(meta)
  const history = [...(meta.driverHistory ?? []), { driver: userId, since: now }]
  const updated = await patchLoopMeta(id, {
    driver: userId,
    driverHistory: history,
    rfdRequestedAt: undefined,
    rfdRequestedBy: undefined,
    pendingDriverNote: { from: previous, to: userId, at: now },
    // A bound employee identity belongs to the previous single-user owner.
    // Never carry it across an explicit driver handoff.
    callerIdentity: undefined,
  })
  // Repoint the personal mount before the next spawn. Idempotent.
  try { await ensureContextMounts(id, userId) } catch (e: any) {
    console.warn(`[loopat] /drive: ensureContextMounts failed for ${id}: ${e?.message ?? e}`)
  }
  return c.json(updated)
})

// Strip thinking blocks from the SDK jsonl history (used before switching
// to a provider that can't validate the existing thinking signatures).
app.post("/api/loops/:id/strip-thinking", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const session = getSession(id)
  const r = await session.stripThinkingBlocks()
  return c.json(r)
})

// Remove image content blocks (top-level + nested in tool_result) from the
// loop's history. Non-Claude gateways (OpenAI-compat) reject a tool_result
// image with "Unexpected item type in content"; this un-bricks a loop that
// Read an image while on a text-only model. (ensureStarted also strips these
// automatically before spawning a non-Claude model; this is the manual escape
// hatch.) Mirrors /strip-thinking.
app.post("/api/loops/:id/strip-images", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const session = getSession(id)
  const r = await session.stripImageBlocks()
  return c.json(r)
})

// List sub-agents composed into this loop's .claude/agents/ (workspace +
// personal tiers). Returns {name, description, color?} per agent — same shape
// consumed by the @-mention dropdown in Composer. Read-only; auth required.
app.get("/api/loops/:id/agents", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  const agents = await listLoopAgents(id)
  return c.json({ agents })
})

/**
 * Read the live host port for an ephemeral-mode share. Returns null when
 * the container is down, not in ephemeral mode, or the mapping hasn't
 * been observed yet (e.g. container is still starting). The UI polls
 * this endpoint while the dialog is open so a fresh restart's new port
 * appears without the user reloading.
 */
app.get("/api/loops/:id/share/current-port", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (!meta.shareEnabled || meta.shareMode !== "ephemeral" || !meta.sharePort) {
    return c.json({ port: null })
  }
  const proto: "tcp" | "udp" = meta.shareProtocol === "udp" ? "udp" : "tcp"
  const port = await getEphemeralHostPort(id, meta.sharePort, proto)
  return c.json({ port, internalPort: meta.sharePort, protocol: proto })
})

app.get("/api/loops/:id/context", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  const mounts: { name: string; path: string }[] = []
  if (existsSync(loopContextKnowledge(id))) mounts.push({ name: "knowledge", path: "context/knowledge" })
  if (existsSync(loopContextNotes(id))) mounts.push({ name: "notes", path: "context/notes" })
  if (existsSync(loopContextPersonal(id))) mounts.push({ name: "personal", path: "context/personal" })
  if (existsSync(loopContextRepos(id))) mounts.push({ name: "repos", path: "context/repos" })
  return c.json({ mounts })
})

app.get("/api/loops/:id/files", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  const path = c.req.query("path") ?? ""
  return c.json({ entries: await listDir(id, path) })
})

// Recursive file tree — single call returns all files under a path.
// The frontend FilePicker uses this instead of recursively calling /files.
app.get("/api/loops/:id/files/tree", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  const path = c.req.query("path") ?? ""
  return c.json({ entries: await listDirRecursive(id, path) })
})

app.get("/api/loops/:id/file", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ error: "path required" }, 400)
  // Pagination: ?offset=<bytes>&limit=<bytes>. Both optional; defaults
  // preserve old behavior (read first MAX_BYTES). limit is clamped to
  // MAX_BYTES per-call. Used by web UI to page through large imports
  // (CC sessions can be 7+ MiB).
  const offsetRaw = c.req.query("offset")
  const limitRaw = c.req.query("limit")
  const offset = offsetRaw !== undefined ? parseInt(offsetRaw, 10) : undefined
  const limit = limitRaw !== undefined ? parseInt(limitRaw, 10) : undefined
  const opts =
    (offset !== undefined && Number.isFinite(offset)) ||
    (limit !== undefined && Number.isFinite(limit))
      ? { offset, limit }
      : undefined
  const r = await readWorkdirFile(id, path, opts)
  if (!r) return c.json({ error: "not a file or unreadable" }, 404)
  return c.json(r)
})

app.put("/api/loops/:id/file", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ error: "path required" }, 400)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.content !== "string") return c.json({ error: "content required" }, 400)
  const ok = await writeWorkdirFile(id, path, body.content)
  if (!ok) return c.json({ error: "write failed" }, 500)
  return c.json({ ok: true })
})

app.post("/api/loops/:id/upload", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const formData = await c.req.formData()
  const file = formData.get("file")
  if (!(file instanceof File)) return c.json({ error: "file required" }, 400)
  const dir = loopWorkdir(id)
  const filePath = join(dir, file.name)
  try {
    const buf = await file.arrayBuffer()
    await Bun.write(filePath, new Uint8Array(buf))
    return c.json({ ok: true, path: file.name })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "upload failed" }, 500)
  }
})

app.delete("/api/loops/:id/file", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ error: "path required" }, 400)
  const r = await deleteWorkdirFile(id, path)
  if (!r.ok) {
    const status = r.error === "directory_not_empty" ? 409 : r.error === "not_found" ? 404 : 500
    return c.json({ error: r.error ?? "delete failed" }, status)
  }
  return c.json({ ok: true })
})

app.post("/api/loops/:id/folder", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.path !== "string" || !body.path) return c.json({ error: "path required" }, 400)
  const ok = await createWorkdirFolder(id, body.path)
  if (!ok) return c.json({ error: "mkdir failed" }, 500)
  return c.json({ ok: true })
})

// ── chat history ──
app.get("/api/loops/:id/chat-history", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  const path = loopChatHistoryPath(id)
  if (!existsSync(path)) return c.json([])
  const raw = await Bun.file(path).text()
  const lines = raw.split("\n").filter(Boolean)
  const entries = lines.map((l) => {
    try { return JSON.parse(l) } catch { return null }
  }).filter((e): e is NonNullable<typeof e> => e !== null)
  return c.json(entries)
})

app.post("/api/loops/:id/chat-history", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.text !== "string" || !body.text.trim()) return c.json({ error: "text required" }, 400)
  const path = loopChatHistoryPath(id)
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, JSON.stringify({ text: body.text.trim(), ts: Date.now() }) + "\n")
  return c.json({ ok: true })
})

// ── git operations (workdir) ──

type GitFileInfo = {
  path: string
  status: "A" | "M" | "D" | "R" | "?"
  additions: number
  deletions: number
  isBinary: boolean
}

type GitCommit = {
  hash: string
  shortHash: string
  subject: string
  author: string
  date: string
  parentHashes: string[]
  branch: string | null
  branches: string[]
  tags: string[]
}

async function getGitStatus(loopId: string): Promise<{ unstaged: GitFileInfo[]; staged: GitFileInfo[] }> {
  const dir = loopWorkdir(loopId)
  if (!existsSync(join(dir, ".git"))) return { unstaged: [], staged: [] }

  const execOpts = { encoding: "utf8" as const, timeout: 10_000 }
  const unstaged: GitFileInfo[] = []
  const staged: GitFileInfo[] = []

  // Parse git status --porcelain for file statuses
  let porcelain = ""
  try {
    porcelain = (await execFileP("git", ["-C", dir, "status", "--porcelain"], execOpts)).stdout.trim()
  } catch { return { unstaged: [], staged: [] } }

  // Get numstat for unstaged and staged changes
  let unstagedNumstat = ""
  let stagedNumstat = ""
  try { unstagedNumstat = (await execFileP("git", ["-C", dir, "diff", "--numstat"], execOpts)).stdout.trim() } catch {}
  try { stagedNumstat = (await execFileP("git", ["-C", dir, "diff", "--cached", "--numstat"], execOpts)).stdout.trim() } catch {}

  // Parse numstat into map: path -> { additions, deletions, isBinary }
  const numstatMap = new Map<string, { additions: number; deletions: number; isBinary: boolean }>()
  for (const line of [...stagedNumstat.split("\n"), ...unstagedNumstat.split("\n")]) {
    const parts = line.split("\t")
    if (parts.length < 3) continue
    const adds = parseInt(parts[0], 10)
    const dels = parseInt(parts[1], 10)
    const isBinary = isNaN(adds) || isNaN(dels)
    const p = parts[2]
    // Only set if not already present or if the new one has more info
    if (!numstatMap.has(p) || (!isBinary && numstatMap.get(p)!.isBinary)) {
      numstatMap.set(p, { additions: isNaN(adds) ? 0 : adds, deletions: isNaN(dels) ? 0 : dels, isBinary })
    }
  }

  for (const line of porcelain.split("\n")) {
    if (!line || line.length < 4) continue
    const xy = line.slice(0, 2)
    // Robust path extraction: skip 2-char status, then trim leading whitespace
    // Handles both ` M README.md` and `?? hello.html` formats reliably
    let rest = line.slice(2).trimStart()
    if (!rest) continue
    // git quotes paths containing spaces/special chars: ` M "my file.txt"`
    if (rest.startsWith('"') && rest.endsWith('"')) {
      rest = rest.slice(1, -1)
    }
    // Handle renamed files: `R  old.txt -> new.txt` — take the new name after `-> `
    if (xy[0] === 'R' || xy[1] === 'R') {
      const arrowIdx = rest.indexOf(' -> ')
      if (arrowIdx >= 0) rest = rest.slice(arrowIdx + 4)
    }
    const p = rest

    const stat = numstatMap.get(p) ?? { additions: 0, deletions: 0, isBinary: false }

    // Index status (staged)
    if (xy[0] !== " " && xy[0] !== "?") {
      const code = xy[0] as GitFileInfo["status"]
      staged.push({ path: p, status: code, ...stat })
    }
    // Worktree status (unstaged)
    if (xy[1] !== " " && xy[1] !== "!") {
      const code = xy[1] === "?" ? "?" : xy[1] as GitFileInfo["status"]
      unstaged.push({ path: p, status: code, ...stat })
    }
  }

  return { unstaged, staged }
}

app.get("/api/loops/:id/git-status", async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  return c.json(await getGitStatus(id))
})

app.get("/api/loops/:id/git-diff", async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ error: "path required" }, 400)
  const staged = c.req.query("staged") === "1"
  const dir = loopWorkdir(id)
  if (!existsSync(join(dir, ".git"))) return c.json({ error: "not a git repo" }, 400)
  try {
    const args = ["-C", dir, "diff", "--", path]
    if (staged) args.splice(3, 0, "--cached")
    let diff = (await execFileP("git", args, { encoding: "utf8", timeout: 10_000 })).stdout.trim()
    // Untracked files have nothing in the index to diff against — fall back to
    // --no-index /dev/null to show the full file content as additions.
    if (!diff && !staged) {
      diff = (await execFileP("git", ["-C", dir, "diff", "--no-index", "/dev/null", path], { encoding: "utf8", timeout: 10_000 })).stdout.trim()
    }
    return c.json({ diff })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "diff failed" }, 500)
  }
})

app.post("/api/loops/:id/git-stage", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const body = await c.req.json().catch(() => ({}))
  const files: string[] = Array.isArray(body.files) ? body.files : []
  const unstage = body.unstage === true
  if (files.length === 0) return c.json({ error: "files required" }, 400)
  const dir = loopWorkdir(id)
  if (!existsSync(join(dir, ".git"))) return c.json({ error: "not a git repo" }, 400)
  try {
    const args = unstage ? ["-C", dir, "reset", "HEAD", "--", ...files] : ["-C", dir, "add", "--", ...files]
    await execFileP("git", args, { encoding: "utf8", timeout: 10_000 })
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "stage failed" }, 500)
  }
})

app.post("/api/loops/:id/git-commit", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const body = await c.req.json().catch(() => ({}))
  const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : ""
  if (!message) return c.json({ error: "commit message required" }, 400)
  const dir = loopWorkdir(id)
  if (!existsSync(join(dir, ".git"))) return c.json({ error: "not a git repo" }, 400)
  try {
    await execFileP("git", ["-C", dir, "commit", "-m", message], { encoding: "utf8", timeout: 10_000 })
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "commit failed" }, 500)
  }
})

app.get("/api/loops/:id/git-log", async (c) => {
  const id = c.req.param("id") ?? ""
  if (!(await loopExists(id))) return c.json({ error: "not found" }, 404)
  const limit = parseInt(c.req.query("limit") ?? "50", 10)
  const dir = loopWorkdir(id)
  if (!existsSync(join(dir, ".git"))) return c.json({ commits: [] })
  try {
    const format = "%H%n%h%n%s%n%an%n%ai%n%P%n%D"
    const raw = (await execFileP("git", ["-C", dir, "log", `--format=${format}`, "-n", String(Math.min(limit, 200))], { encoding: "utf8", timeout: 10_000 })).stdout.trim()
    const commits: GitCommit[] = []
    const lines = raw.split("\n")
    for (let i = 0; i + 6 < lines.length || i < lines.length; i += 7) {
      if (i + 6 >= lines.length) break
      const refs = lines[i + 6]
      const branchMatch = refs.match(/HEAD -> ([^,\]]+)/)
      const branches = refs.split(",").map(s => s.trim()).filter(s => s && !s.startsWith("HEAD") && !s.startsWith("tag:"))
      const tagMatches = refs.match(/tag: ([^,\)]+)/g)
      const tags = tagMatches ? tagMatches.map(t => t.replace("tag: ", "").trim()) : []
      commits.push({
        hash: lines[i],
        shortHash: lines[i + 1],
        subject: lines[i + 2],
        author: lines[i + 3],
        date: lines[i + 4],
        parentHashes: lines[i + 5].split(" ").filter(Boolean),
        branch: branchMatch?.[1] ?? null,
        branches,
        tags,
      })
    }
    return c.json({ commits })
  } catch {
    return c.json({ commits: [] })
  }
})

app.post("/api/loops/:id/git-discard", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const meta = await getLoop(id)
  if (!meta) return c.json({ error: "not found" }, 404)
  if (meta.archived) return c.json({ error: "loop is archived (read-only)" }, 409)
  if (meta.rfdRequestedAt) return c.json({ error: "loop is in RFD state — click Drive to take over" }, 409)
  if (!isDriver(meta, userId)) return c.json({ error: `only driver (${effectiveDriver(meta)}) can write` }, 403)
  const body = await c.req.json().catch(() => ({}))
  const file: string = typeof body.file === "string" ? body.file : ""
  if (!file) return c.json({ error: "file required" }, 400)
  const dir = loopWorkdir(id)
  if (!existsSync(join(dir, ".git"))) return c.json({ error: "not a git repo" }, 400)
  try {
    // First check if the file is tracked. Untracked files can't be
    // checked out — remove them instead.
    const tracked = (await execFileP("git", ["-C", dir, "ls-files", "--error-unmatch", file], { encoding: "utf8", timeout: 5_000 }).catch(() => null)) !== null
    if (tracked) {
      await execFileP("git", ["-C", dir, "checkout", "--", file], { encoding: "utf8", timeout: 10_000 })
    } else {
      await execFileP("rm", ["-f", join(dir, file)], { encoding: "utf8", timeout: 5_000 })
    }
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "discard failed" }, 500)
  }
})

// Workspace vault APIs (Context tab)
const VAULTS = new Set(["knowledge", "notes", "personal", "repos"])

// notes is edited through a per-user UI-loop worktree (a no-AI UI loop); make
// sure it exists (opened from origin/main) before any read/write resolves it.
async function ensureVaultReady(vault: string, user: string): Promise<void> {
  if (vault === "notes") await ensureUiNotesWorktree(user)
}

app.get("/api/workspace/files", requireAuth, async (c) => {
  const vault = c.req.query("vault") ?? ""
  if (!VAULTS.has(vault)) return c.json({ error: "invalid vault" }, 400)
  const userId = c.get("userId") as string
  const path = c.req.query("path") ?? ""
  await ensureVaultReady(vault, userId)
  // knowledge/notes are per-user git clones (cloned with the user's SSH key from
  // the shared repo). A key without read access to that repo silently yields no
  // files, which the tree renders as a bare "empty" — misleading. On the
  // top-level listing, if the repo never cloned, attempt it once and surface the
  // real clone error so the UI can tell the user to fix their key/access instead
  // of showing "click + to create the first file".
  if ((vault === "knowledge" || vault === "notes") && !path && c.req.query("flat") !== "1") {
    const dir = vault === "knowledge" ? personalKnowledgeDir(userId) : personalNotesDir(userId)
    if (!existsSync(pathJoin(dir, ".git"))) {
      const errs = await ensureUserContext(userId).catch(() => [] as string[])
      const cloneError = errs.find((e) => e.toLowerCase().startsWith(vault + ":"))
      if (cloneError && !existsSync(pathJoin(dir, ".git"))) {
        return c.json({ entries: [], cloneError })
      }
    }
  }
  if (c.req.query("flat") === "1") {
    return c.json({ entries: await vaultFlatList(vault as VaultId, userId) })
  }
  return c.json({ entries: await vaultList(vault as VaultId, path, userId) })
})

app.get("/api/workspace/file", requireAuth, async (c) => {
  const vault = c.req.query("vault") ?? ""
  if (!VAULTS.has(vault)) return c.json({ error: "invalid vault" }, 400)
  const userId = c.get("userId") as string
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ error: "path required" }, 400)
  await ensureVaultReady(vault, userId)
  const r = await vaultRead(vault as VaultId, path, userId)
  if (!r) return c.json({ error: "not a file" }, 404)
  return c.json(r)
})

app.put("/api/workspace/file", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const vault = c.req.query("vault") ?? ""
  if (!VAULTS.has(vault)) return c.json({ error: "invalid vault" }, 400)
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ error: "path required" }, 400)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.content !== "string") return c.json({ error: "content required" }, 400)
  await ensureVaultReady(vault, userId)
  const r = await vaultWrite(vault as VaultId, path, body.content, userId)
  if (!r.ok) return c.json({ error: r.error }, 500)
  return c.json(r)
})

app.post("/api/workspace/file", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const vault = c.req.query("vault") ?? ""
  if (!VAULTS.has(vault)) return c.json({ error: "invalid vault" }, 400)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.path !== "string" || !body.path) return c.json({ error: "path required" }, 400)
  await ensureVaultReady(vault, userId)
  const r = await vaultCreateFile(vault as VaultId, body.path, userId)
  if (!r.ok) return c.json({ error: r.error }, r.error === "exists" ? 409 : 500)
  return c.json({ ok: true })
})

// Save = land this user's notes edits on origin/main (the no-AI UI loop).
// Explicit: the user clicks save. ff-only + rebase; a real conflict is held back.
app.post("/api/notes/save", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const r = await syncUiNotes(userId)
  if (!r.ok) {
    const status: Record<string, unknown> = { error: r.error }
    if (r.conflict) { status.conflict = true; status.files = r.files }
    if (r.needsPull) status.needsPull = true
    return c.json(status, (r.conflict || r.needsPull) ? 409 : 400)
  }
  return c.json({ ok: true, message: r.message })
})

// How many commits the user's notes are behind origin (drives the "remote
// updated" hint). Polled lightly by the client; no push.
app.get("/api/notes/behind", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  return c.json({ behind: await notesBehind(userId) })
})

// Refresh = ff-pull origin/main into the user's notes worktree. Diverged (local
// unsaved edits) is not an error — the client just keeps its draft.
app.post("/api/notes/refresh", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const r = await ffUpdateUiNotes(userId)
  if (!r.ok) return c.json({ ok: false, diverged: r.diverged ?? false, error: r.error }, r.diverged ? 200 : 400)
  return c.json({ ok: true })
})

// Take-remote: drop held-back local notes edits, reset hard to origin. The
// escape hatch when save reports a same-spot conflict it can't rebase past.
app.post("/api/notes/discard", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const r = await discardUiNotes(userId)
  if (!r.ok) return c.json({ error: r.error }, 400)
  return c.json({ ok: true })
})

app.delete("/api/workspace/file", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const vault = c.req.query("vault") ?? ""
  if (!VAULTS.has(vault)) return c.json({ error: "invalid vault" }, 400)
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ error: "path required" }, 400)
  const r = await vaultDelete(vault as VaultId, path, userId)
  if (!r.ok) {
    const status = r.error === "directory_not_empty" ? 409 : r.error === "not_found" ? 404 : 500
    return c.json({ error: r.error }, status)
  }
  return c.json({ ok: true })
})

app.post("/api/workspace/folder", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const vault = c.req.query("vault") ?? ""
  if (!VAULTS.has(vault)) return c.json({ error: "invalid vault" }, 400)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.path !== "string" || !body.path) return c.json({ error: "path required" }, 400)
  const r = await vaultCreateFolder(vault as VaultId, body.path, userId)
  if (!r.ok) return c.json({ error: r.error }, r.error === "exists" ? 409 : 500)
  return c.json({ ok: true })
})

app.get("/api/workspace/backlinks", requireAuth, async (c) => {
  const vault = c.req.query("vault") ?? ""
  if (!VAULTS.has(vault)) return c.json({ error: "invalid vault" }, 400)
  const userId = c.get("userId") as string
  const path = c.req.query("path") ?? ""
  if (!path) return c.json({ backlinks: [] })
  return c.json({ backlinks: await vaultBacklinks(vault as VaultId, path, userId) })
})

// Context repos roster — PERSONAL: lives in the user's own
// personal/<user>/.loopat/config.json. Physical clones stay on-demand at loop
// creation. GET returns the roster; PUT writes it straight to personal config
// (no git promote — personal config syncs through the personal-repo path).
// ── Scheduled tasks (定时任务): run a loop turn on a schedule ──
app.get("/api/schedules", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  return c.json({ schedules: await listSchedules(userId) })
})
app.post("/api/schedules", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.prompt !== "string" || !body.prompt.trim()) return c.json({ error: "prompt required" }, 400)
  if (!body.schedule || typeof body.schedule !== "object") return c.json({ error: "schedule required" }, 400)
  // Mirror POST /loops privacy guard: mountAllLoops exposes every other loop's
  // chats/workdir to the spawned loop — admin-only at create time.
  if (body.newLoop && body.newLoop.mountAllLoops === true) {
    const me = await findUser(userId)
    if (!me || me.role !== "admin") {
      return c.json({ error: "newLoop.mountAllLoops requires admin role" }, 403)
    }
  }
  try {
    const created = await createSchedule(userId, {
      label: typeof body.label === "string" ? body.label.slice(0, 120) : undefined,
      prompt: body.prompt.slice(0, 8000),
      loopId: typeof body.loopId === "string" ? body.loopId : undefined,
      newLoop: (body.newLoop && typeof body.newLoop === "object") ? body.newLoop : undefined,
      schedule: body.schedule as Schedule,
      enabled: body.enabled !== false,
    })
    return c.json(created, 201)
  } catch (e: any) { return c.json({ error: e?.message ?? "create failed" }, 400) }
})
app.put("/api/schedules/:id", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  if (body.newLoop && body.newLoop.mountAllLoops === true) {
    const me = await findUser(userId)
    if (!me || me.role !== "admin") {
      return c.json({ error: "newLoop.mountAllLoops requires admin role" }, 403)
    }
  }
  try {
    const updated = await updateSchedule(userId, c.req.param("id") ?? "", {
      label: typeof body.label === "string" ? body.label.slice(0, 120) : undefined,
      prompt: typeof body.prompt === "string" ? body.prompt.slice(0, 8000) : undefined,
      schedule: (body.schedule && typeof body.schedule === "object") ? body.schedule as Schedule : undefined,
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      loopId: typeof body.loopId === "string" ? body.loopId : undefined,
      newLoop: (body.newLoop && typeof body.newLoop === "object") ? body.newLoop : undefined,
    })
    if (!updated) return c.json({ error: "not found" }, 404)
    return c.json(updated)
  } catch (e: any) { return c.json({ error: e?.message ?? "update failed" }, 400) }
})
app.delete("/api/schedules/:id", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const ok = await deleteSchedule(userId, c.req.param("id") ?? "")
  if (!ok) return c.json({ error: "not found" }, 404)
  return c.json({ ok: true })
})
app.post("/api/schedules/:id/run", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const r = await runScheduleNow(userId, c.req.param("id") ?? "")
  if (!r.ok) return c.json({ error: r.error ?? "run failed" }, r.error === "not found" ? 404 : 400)
  return c.json({ ok: true, loopId: r.loopId })
})

app.get("/api/context/repos", requireAuth, async (c) => {
  const u = c.get("userId") as string
  const pcfg = await loadPersonalConfig(u)
  return c.json({ repos: pcfg.repos ?? [], knowledge: pcfg.knowledge })
})

app.put("/api/context/repos", requireAuth, async (c) => {
  const u = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  const repos = Array.isArray(body.repos)
    ? body.repos.filter((r: any) => r?.name && r?.git).map((r: any) => ({ name: String(r.name).trim(), git: String(r.git).trim() }))
    : []
  // ① 解析 knowledge 字段
  const knowledge = body.knowledge?.git
    ? { git: String(body.knowledge.git).trim() }
    : undefined
  // ② 保存到 personal config
  const sp = await savePersonalDisk(u, { repos, knowledge })
  if (!sp.ok) return c.json({ error: sp.error }, 400)
  // ③ push 到 personal 远程仓——UI 按钮叫 "Save + promote"，本地保存后
  // 必须 push 才算 promote。best-effort：本地写已成功，push 失败仅日志告警，
  // 用户可在 Context/Personal 侧边栏手动 push。
  let pushed = true
  let pushError: string | undefined
  try {
    const pr = await pushPersonalToRemote(u)
    if (!pr.ok) {
      pushed = false
      pushError = pr.error
      console.warn(`[loopat] context/repos push after save (${u}): ${pr.error}`)
    }
  } catch (e: any) {
    pushed = false
    pushError = e?.message ?? String(e)
    console.warn(`[loopat] context/repos push after save (${u}): ${pushError}`)
  }
  // ④ 立即触发 ensureUserContext，对比 URL 并执行 set-url 或 rm+clone
  await ensureUserContext(u).catch(() => {})
  return c.json({ ok: true, repos, knowledge, pushed, pushError })
})

// ── topics ──

// ── kanban: focus boards (one directory per board, one .md file per column) ──
// Kanban edits go through the editing user's notes worktree (a per-user UI
// loop): carry the user via AsyncLocalStorage + ensure the worktree exists.
// Changes reach origin through the explicit notes save (/api/notes/save).
app.use("/api/kanban/*", requireAuth, async (c, next) => {
  const userId = c.get("userId") as string
  await ensureUiNotesWorktree(userId)
  return kanbanUserCtx.run(userId, () => next())
})

// Board management
app.get("/api/kanban/boards", requireAuth, async (c) => {
  const boards = await listBoards()
  return c.json({ boards })
})

app.post("/api/kanban/boards", requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.name !== "string" || !body.name.trim()) {
    return c.json({ error: "name required" }, 400)
  }
  const ok = await createBoard(body.name.trim())
  if (!ok) return c.json({ error: "create failed" }, 500)
  return c.json({ ok: true })
})

app.put("/api/kanban/boards/:name/rename", requireAuth, async (c) => {
  const oldName = decodeURIComponent(c.req.param("name") ?? "")
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.name !== "string" || !body.name.trim()) {
    return c.json({ error: "name required" }, 400)
  }
  const ok = await renameBoard(oldName, body.name.trim())
  if (!ok) return c.json({ error: "rename failed" }, 500)
  return c.json({ ok: true })
})

// Column management
app.post("/api/kanban/columns/:board", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.filename !== "string" || !body.filename.trim()) {
    return c.json({ error: "filename required" }, 400)
  }
  const ok = await createColumn(board, body.filename + (body.filename.endsWith(".md") ? "" : ".md"), body.title)
  if (!ok) return c.json({ error: "create failed" }, 500)
  kanbanNotify()
  return c.json({ ok: true })
})

app.put("/api/kanban/columns/:board/:filename/rename", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const fromFile = decodeURIComponent(c.req.param("filename") ?? "")
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.toFile !== "string" || !body.toFile.trim()) {
    return c.json({ error: "toFile required" }, 400)
  }
  const ok = await renameColumn(board, fromFile, body.toFile + (body.toFile.endsWith(".md") ? "" : ".md"))
  if (!ok) return c.json({ error: "rename failed" }, 500)
  kanbanNotify()
  return c.json({ ok: true })
})

app.delete("/api/kanban/columns/:board/:filename", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const ok = await deleteColumn(board, filename)
  if (!ok) return c.json({ error: "delete failed" }, 500)
  kanbanNotify()
  return c.json({ ok: true })
})

app.put("/api/kanban/columns/:board/:filename/color", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.color !== "string") return c.json({ error: "color required" }, 400)
  await setColumnColor(board, filename, body.color)
  kanbanNotify()
  return c.json({ ok: true })
})

app.put("/api/kanban/columns/:board/:filename/reorder", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const body = await c.req.json().catch(() => ({}))
  if (!Array.isArray(body.cids)) return c.json({ error: "cids array required" }, 400)
  const ok = await reorderCards(board, filename, body.cids)
  if (!ok) return c.json({ error: "reorder failed" }, 500)
  kanbanNotify()
  return c.json({ ok: true })
})

// Card mutations
app.post("/api/kanban/columns/:board/:filename/cards", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.text !== "string" || !body.text.trim()) {
    return c.json({ error: "text required" }, 400)
  }
  const r = await addCard(board, filename, body)
  if (!r.ok) return c.json({ error: "add failed" }, 500)
  kanbanNotify()
  return c.json({ cid: r.cid })
})

app.patch("/api/kanban/columns/:board/:filename/cards/:cid/toggle", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const ok = await toggleCard(board, filename, cid)
  if (!ok) return c.json({ error: "not found" }, 404)
  kanbanNotify()
  return c.json({ ok: true })
})

app.patch("/api/kanban/columns/:board/:filename/cards/:cid", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const patch = await c.req.json().catch(() => ({}))
  const ok = await updateCardMeta(board, filename, cid, patch)
  if (!ok) return c.json({ error: "not found or patch failed" }, 404)
  kanbanNotify()
  return c.json({ ok: true })
})

app.put("/api/kanban/columns/:board/:filename/cards/:cid/block", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.block !== "string") return c.json({ error: "block required" }, 400)
  const ok = await updateCardBlock(board, filename, cid, body.block)
  if (!ok) return c.json({ error: "not found" }, 404)
  kanbanNotify()
  return c.json({ ok: true })
})

app.delete("/api/kanban/columns/:board/:filename/cards/:cid", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const ok = await deleteCard(board, filename, cid)
  if (!ok) return c.json({ error: "not found" }, 404)
  kanbanNotify()
  return c.json({ ok: true })
})

app.post("/api/kanban/columns/:board/:filename/cards/:cid/move", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.toFile !== "string") return c.json({ error: "toFile required" }, 400)
  const ok = await moveCard(board, filename, cid, body.toFile, body.toIndex)
  if (!ok) return c.json({ error: "move failed" }, 500)
  kanbanNotify()
  return c.json({ ok: true })
})

app.post("/api/kanban/columns/:board/:filename/cards/:cid/assign-driver", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const userId = c.get("userId") as string
  const r = await assignDriverForCard(board, filename, cid, userId)
  if (!r.ok) return c.json({ error: "no associated loop" }, 400)
  return c.json(r)
})

app.post("/api/kanban/columns/:board/:filename/cards/:cid/create-loop", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const userId = c.get("userId") as string
  const r = await createLoopFromCard(board, filename, cid, userId)
  if (!r.ok) return c.json({ error: "create failed" }, 500)
  return c.json(r)
})

app.post("/api/kanban/columns/:board/:filename/cards/:cid/link-loop", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const filename = decodeURIComponent(c.req.param("filename") ?? "")
  const cid = c.req.param("cid") ?? ""
  const userId = c.get("userId") as string
  const { loopId } = (await c.req.json().catch(() => ({}))) as { loopId?: string }
  if (!loopId) return c.json({ error: "loopId required" }, 400)
  const ok = await linkLoopToCard(board, filename, cid, loopId, userId)
  if (!ok) return c.json({ error: "link failed" }, 500)
  return c.json({ ok: true })
})

// Board data (list columns + config)
app.get("/api/kanban/:board", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const columns = await listKanbanColumns(board)
  return c.json({ columns })
})

app.get("/api/kanban/config/:board", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const cfg = await readKanbanConfig(board)
  return c.json(cfg ?? { columns: [] })
})

app.put("/api/kanban/config/:board", requireAuth, async (c) => {
  const board = decodeURIComponent(c.req.param("board") ?? "default")
  const body = await c.req.json().catch(() => ({}))
  if (Array.isArray(body.columns)) {
    await saveColumnOrder(board, body.columns)
    kanbanNotify()
  }
  return c.json({ ok: true })
})

app.get("/api/topics", requireAuth, async (c) => {
  const loops = await listLoops()
  const titles = loops
    .filter((l) => !l.archived)
    .map((l) => ({ id: l.id, title: l.title }))
  return c.json({ topics: await listTopics(titles) })
})

// ── Chat ──────────────────────────────────────────────────────────────────
//
// SQLite-backed channels + 1:1 DMs. Real-time fanout via /ws/chat with
// per-conversation subscriber sets. When a loop is spawned from a chat
// conversation, the last 1024 messages are snapshotted to a per-loop jsonl
// at loops/<id>/context/chat/<convId>.jsonl so the AI inside the sandbox
// can read it from /loopat/context/chat/.

type ChatSubscriber = { ws: any; userId: string; convs: Set<string> }
const chatSubscribers = new Set<ChatSubscriber>()

function chatBroadcastToConv(convId: string, msg: object, isDm: boolean, dmParties: [string, string] | null) {
  const payload = JSON.stringify(msg)
  for (const sub of chatSubscribers) {
    if (!sub.convs.has(convId)) continue
    // DM: only the two parties receive even if a third party somehow subscribed.
    if (isDm && dmParties && sub.userId !== dmParties[0] && sub.userId !== dmParties[1]) continue
    try { sub.ws.send(payload) } catch {}
  }
}

function chatBroadcastConvCreated(convCreatedPayload: any, isDm: boolean, dmParties: [string, string] | null) {
  // For channel creation: broadcast to every connected client so rails refresh.
  // For DM creation: only the two parties learn about it.
  const payload = JSON.stringify(convCreatedPayload)
  for (const sub of chatSubscribers) {
    if (isDm && dmParties && sub.userId !== dmParties[0] && sub.userId !== dmParties[1]) continue
    try { sub.ws.send(payload) } catch {}
  }
}

app.get("/api/chat/users", requireAuth, async (c) => {
  // Workspace member directory for the DM picker. Filter to active accounts —
  // pending users can't log in so DMing them is pointless.
  const users = await listUsers()
  const me = c.get("userId") as string
  return c.json({
    users: users
      .filter((u) => u.status === "active")
      .map((u) => ({ id: u.id, role: u.role, isMe: u.id === me })),
  })
})

app.get("/api/chat/conversations", requireAuth, (c) => {
  const userId = c.get("userId") as string
  const convs = listConversationsForUser(userId)
  return c.json({ conversations: convs })
})

app.post("/api/chat/channels", requireAuth, async (c) => {
  const userId = c.get("userId") as string
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.name !== "string") return c.json({ error: "name required" }, 400)
  const topic = typeof body.topic === "string" ? body.topic : undefined
  const r = createChannel({ name: body.name, topic, createdBy: userId })
  if (!r.ok) return c.json({ error: r.error }, 400)
  chatBroadcastConvCreated({ type: "conv_created", conv: r.conv }, false, null)
  return c.json({ conv: r.conv })
})

app.delete("/api/chat/channels/:id", requireAdmin, (c) => {
  const id = c.req.param("id") ?? ""
  const conv = getConv(id)
  if (!conv || conv.kind !== "channel") return c.json({ error: "not found" }, 404)
  const ok = deleteChannel(id)
  if (!ok) return c.json({ error: "delete failed" }, 500)
  chatBroadcastConvCreated({ type: "conv_deleted", convId: id }, false, null)
  return c.json({ ok: true })
})

app.post("/api/chat/dm/:username", requireAuth, async (c) => {
  const me = c.get("userId") as string
  const peer = c.req.param("username") ?? ""
  if (!peer) return c.json({ error: "username required" }, 400)
  if (peer === me) return c.json({ error: "cannot DM yourself" }, 400)
  const peerUser = await findUser(peer)
  if (!peerUser || peerUser.status !== "active") return c.json({ error: "user not found" }, 404)
  const conv = getOrCreateDm(me, peer, me)
  // Broadcast so both parties' rails see the new DM (idempotent — no-op if already known).
  chatBroadcastConvCreated(
    { type: "conv_created", conv },
    true,
    [conv.dmUserA as string, conv.dmUserB as string],
  )
  return c.json({ conv })
})

app.get("/api/chat/conversations/:id/messages", requireAuth, (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const conv = getConv(id)
  if (!conv) return c.json({ error: "not found" }, 404)
  if (!userCanAccess(conv, userId)) return c.json({ error: "forbidden" }, 403)
  const before = parseInt(c.req.query("before") ?? "0", 10) || 0
  const limit = parseInt(c.req.query("limit") ?? "50", 10) || 50
  return c.json({ messages: listMessages(id, { before, limit }) })
})

app.post("/api/chat/conversations/:id/messages", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const conv = getConv(id)
  if (!conv) return c.json({ error: "not found" }, 404)
  if (!userCanAccess(conv, userId)) return c.json({ error: "forbidden" }, 403)
  const body = await c.req.json().catch(() => ({}))
  if (typeof body.text !== "string" || !body.text.trim()) return c.json({ error: "text required" }, 400)
  const parentId = Number.isInteger(body.parentId) && body.parentId > 0 ? body.parentId : null
  let m
  try {
    m = postMessage(id, userId, body.text, parentId)
  } catch (e: any) {
    return c.json({ error: e?.message ?? "post failed" }, 400)
  }
  const dmParties: [string, string] | null =
    conv.kind === "dm" ? [conv.dmUserA as string, conv.dmUserB as string] : null
  // Broadcast carries parent_id implicitly via Message.parentId — clients
  // route it to the main feed (null) or the open ThreadPanel (matching root).
  chatBroadcastToConv(id, { type: "message", message: m }, conv.kind === "dm", dmParties)
  return c.json({ message: m })
})

// Thread fetch: root message + all replies. Auth via the conversation the
// root belongs to. Used by ThreadPanel on open.
app.get("/api/chat/threads/:msgId", requireAuth, (c) => {
  const userId = c.get("userId") as string
  const rootId = parseInt(c.req.param("msgId") ?? "0", 10)
  if (!rootId) return c.json({ error: "invalid msgId" }, 400)
  const t = listThread(rootId)
  if (!t) return c.json({ error: "not found" }, 404)
  const conv = getConv(t.root.convId)
  if (!conv || !userCanAccess(conv, userId)) return c.json({ error: "forbidden" }, 403)
  return c.json({ root: t.root, replies: t.replies })
})

app.post("/api/chat/conversations/:id/read", requireAuth, async (c) => {
  const id = c.req.param("id") ?? ""
  const userId = c.get("userId") as string
  const conv = getConv(id)
  if (!conv) return c.json({ error: "not found" }, 404)
  if (!userCanAccess(conv, userId)) return c.json({ error: "forbidden" }, 403)
  const body = await c.req.json().catch(() => ({}))
  const lastReadId = parseInt(body.lastReadId ?? 0, 10) || 0
  if (lastReadId <= 0) return c.json({ error: "lastReadId required" }, 400)
  markRead(userId, id, lastReadId)
  return c.json({ ok: true })
})

// Spawn a loop seeded from a thread. The thread (= root message + replies,
// length ≥ 1) is the natural semantic unit — even a brand-new top-level
// message with no replies works (snapshot of 1 line). Snapshot lives at
// loops/<id>/context/chat/<rootId>.jsonl, mounted ro at /loopat/context/chat/
// inside the sandbox.
app.post("/api/chat/threads/:msgId/spawn-loop", requireAuth, async (c) => {
  const rootId = parseInt(c.req.param("msgId") ?? "0", 10)
  if (!rootId) return c.json({ error: "invalid msgId" }, 400)
  const userId = c.get("userId") as string
  const t = listThread(rootId)
  if (!t) return c.json({ error: "not found" }, 404)
  const conv = getConv(t.root.convId)
  if (!conv || !userCanAccess(conv, userId)) return c.json({ error: "forbidden" }, 403)
  const body = await c.req.json().catch(() => ({}))
  const dmPeer = conv.kind === "dm"
    ? (conv.dmUserA === userId ? conv.dmUserB : conv.dmUserA)
    : null
  // Title default: first ~40 chars of the thread root (the topic). Cleaner
  // than "from #channel" — at thread granularity the root IS the topic.
  const defaultTitle = t.root.text.replace(/\s+/g, " ").slice(0, 40).trim() || "from chat"
  const title = typeof body.title === "string" && body.title.trim()
    ? body.title.trim()
    : defaultTitle
  // Onboarding gate (same as POST /api/loops).
  const ob = await userOnboarding(userId)
  if (ob.gated && !ob.done) return c.json({ error: "onboarding incomplete", onboarding: ob }, 403)
  let meta
  try {
    meta = await createLoop({ title, createdBy: userId })
  } catch (e: any) {
    return c.json({ error: e?.message ?? "loop create failed" }, 400)
  }
  const destPath = pathJoin(loopContextChatDir(meta.id), `${rootId}.jsonl`)
  let snapshot
  try {
    snapshot = await snapshotThreadToJsonl(rootId, destPath)
  } catch (e: any) {
    return c.json({ error: `snapshot failed: ${e?.message ?? e}` }, 500)
  }
  if (!snapshot) return c.json({ error: "thread vanished" }, 404)
  await patchLoopMeta(meta.id, {
    seededFrom: {
      kind: "chat",
      convId: t.root.convId,
      threadRootId: rootId,
      messageCount: snapshot.messageCount,
      snapshotAt: new Date().toISOString(),
    },
  } as any)
  const convLabel = conv.kind === "channel" ? `#${conv.name}` : `@${dmPeer}`
  const seedPrompt =
    `Spawned from a ${convLabel} thread (${snapshot.messageCount} message${snapshot.messageCount === 1 ? "" : "s"}). ` +
    `Snapshot at \`/loopat/context/chat/${rootId}.jsonl\` — read it with the Read tool, then propose next steps.`
  return c.json({ loopId: meta.id, seedPrompt, messageCount: snapshot.messageCount })
})

// ── Chat WebSocket ────────────────────────────────────────────────────────

app.get(
  "/ws/chat",
  upgradeWebSocket(async (c) => {
    const userId = getRequestUserId(c)
    if (!userId) {
      return {
        onOpen(_e, ws) {
          ws.send(JSON.stringify({ type: "error", message: "unauthorized" }))
          ws.close()
        },
      }
    }
    let sub: ChatSubscriber | null = null
    return {
      onOpen(_e, ws) {
        sub = { ws, userId, convs: new Set() }
        chatSubscribers.add(sub)
        ws.send(JSON.stringify({ type: "chat_connected" }))
      },
      onMessage(event, ws) {
        try {
          const data = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)
          const msg = JSON.parse(data)
          if (msg?.type === "subscribe" && typeof msg.convId === "string" && sub) {
            const conv = getConv(msg.convId)
            if (!conv) return
            if (!userCanAccess(conv, userId)) return
            sub.convs.add(msg.convId)
          } else if (msg?.type === "unsubscribe" && typeof msg.convId === "string" && sub) {
            sub.convs.delete(msg.convId)
          }
        } catch (e) {
          try { ws.send(JSON.stringify({ type: "error", message: "bad message" })) } catch {}
        }
      },
      onClose() {
        if (sub) chatSubscribers.delete(sub)
        sub = null
      },
    }
  })
)

// ── Kanban WebSocket (real-time updates) ──

app.get(
  "/ws/kanban",
  upgradeWebSocket(async (c) => {
    const userId = getRequestUserId(c)
    if (!userId) {
      return {
        onOpen(_e, ws) {
          ws.send(JSON.stringify({ type: "error", message: "unauthorized" }))
          ws.close()
        },
      }
    }
    return {
      onOpen(_e, ws) {
        const sub: KanbanSubscriber = { ws, userId }
        kanbanSubscribers.add(sub)
        ws.send(JSON.stringify({ type: "kanban_connected" }))
      },
      onMessage(_event, _ws) {
        // No client-to-server messages needed for Kanban — it's broadcast-only
      },
      onClose(_e, ws) {
        for (const sub of kanbanSubscribers) {
          if (sub.ws === ws) { kanbanSubscribers.delete(sub); break }
        }
      },
    }
  })
)

app.get(
  "/ws/loop/:id/term",
  upgradeWebSocket(async (c) => {
    const id = c.req.param("id") ?? ""
    const userId = getRequestUserId(c)
    if (!userId) {
      return {
        onOpen(_e, ws) {
          ws.send(JSON.stringify({ type: "error", message: "unauthorized" }))
          ws.close()
        },
      }
    }
    const canWrite = true
    const exists = await loopExists(id)
    if (!exists) {
      return {
        onOpen(_e, ws) {
          ws.send(JSON.stringify({ type: "error", message: `loop ${id} not found` }))
          ws.close()
        },
      }
    }
    // Read client dimensions from query params so we can resize the PTY
    // before replaying scrollback — avoids displaying 80×24 content on a
    // larger terminal, which misplaces the cursor.
    const qCols = parseInt(c.req.query("cols") || "0")
    const qRows = parseInt(c.req.query("rows") || "0")
    let attachedTerm: any = null
    return {
      async onOpen(_e, ws) {
        attachedTerm = ws
        try {
          if (qCols > 0 && qRows > 0) {
            await attachTerm(id, ws, qCols, qRows)
          } else {
            await attachTerm(id, ws)
          }
        } catch (e: any) {
          attachedTerm = null
          const msg = e?.message ?? String(e)
          console.error(`[term:${id.slice(0, 8)}] attach failed: ${msg}`)
          try {
            ws.send(JSON.stringify({ type: "error", message: msg }))
            ws.send(JSON.stringify({ type: "exit", code: -1 }))
          } catch {}
          try { ws.close() } catch {}
        }
      },
      async onMessage(event, ws) {
        try {
          const data = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)
          const msg = JSON.parse(data)
          // resize is harmless; allow anonymous so viewers don't trigger auth errors on connect
          if (msg?.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") {
            resizeTerm(id, msg.cols, msg.rows)
            return
          }
          if (!canWrite) {
            try { ws.send(JSON.stringify({ type: "error", message: "login required to send" })) } catch {}
            return
          }
          // Block writes on archived loops (re-read each msg to honor unarchive).
          const meta = await getLoop(id)
          if (meta?.archived) {
            try { ws.send(JSON.stringify({ type: "error", message: "loop is archived (read-only)" })) } catch {}
            return
          }
          if (meta?.rfdRequestedAt) {
            try { ws.send(JSON.stringify({ type: "error", message: "loop is in RFD state — click Drive to take over" })) } catch {}
            return
          }
          if (meta && userId && !isDriver(meta, userId)) {
            try { ws.send(JSON.stringify({ type: "error", message: `only driver (${effectiveDriver(meta)}) can write` })) } catch {}
            return
          }
          if (msg?.type === "data" && typeof msg.data === "string") writeTerm(id, msg.data)
        } catch (e) {
          console.error("term ws parse", e)
        }
      },
      onClose() {
        if (attachedTerm) detachTerm(id, attachedTerm)
      },
    }
  })
)

app.get(
  "/ws/loop/:id",
  upgradeWebSocket(async (c) => {
    const id = c.req.param("id") ?? ""
    const userId = getRequestUserId(c)
    const canWrite = !!userId
    const exists = await loopExists(id)
    if (!exists) {
      return {
        onOpen(_e, ws) {
          ws.send(JSON.stringify({ type: "error", message: `loop ${id} not found` }))
          ws.close()
        },
      }
    }
    // Anonymous attach is only allowed for loops that have been explicitly
    // shared (meta.public). Logged-in users can attach to any loop they can
    // see. Writes (sendUserText/clear/etc) for anon are blocked below.
    if (!userId) {
      const meta = await getLoop(id)
      if (!meta?.public) {
        return {
          onOpen(_e, ws) {
            ws.send(JSON.stringify({ type: "error", message: "unauthorized" }))
            ws.close()
          },
        }
      }
    }
    const session = getSession(id)
    let attached: any = null
    return {
      async onOpen(_e, ws) {
        attached = ws
        await session.attach(ws)
      },
      async onMessage(event, ws) {
        if (!canWrite) {
          try { ws.send(JSON.stringify({ type: "error", message: "login required to send" })) } catch {}
          return
        }
        // Block all writes on archived loops. Re-read meta per message so
        // unarchive takes effect without reconnect.
        const meta = await getLoop(id)
        if (meta?.archived) {
          try { ws.send(JSON.stringify({ type: "error", message: "loop is archived (read-only)" })) } catch {}
          return
        }
        if (meta?.rfdRequestedAt) {
          try { ws.send(JSON.stringify({ type: "error", message: "loop is in RFD state — click Drive to take over" })) } catch {}
          return
        }
        if (meta && userId && !isDriver(meta, userId)) {
          try { ws.send(JSON.stringify({ type: "error", message: `only driver (${effectiveDriver(meta)}) can write` })) } catch {}
          return
        }
        try {
          const data = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)
          const msg = JSON.parse(data)
          if (msg?.type === "user" && typeof msg.text === "string") {
            // Validate against SDK PermissionMode values
            const validModes = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"]
            const pm = msg.permissionMode
            const permissionMode = typeof pm === "string" && validModes.includes(pm)
              ? pm as "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto"
              : undefined
            // Validate optional images: base64-encoded image blocks pasted
            // from the composer. Drop anything that doesn't look right rather
            // than letting bad input reach the SDK.
            const allowedMedia = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
            // Use shared constant from session.ts
            const MAX_IMAGE_BYTES = 10 * 1024 * 1024 // matches FE cap
            const images: { mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string; filename?: string }[] = []
            if (Array.isArray(msg.images)) {
              for (const raw of msg.images.slice(0, MAX_IMAGES_PER_MESSAGE)) {
                if (!raw || typeof raw !== "object") continue
                const mediaType = (raw as any).mediaType
                const data = (raw as any).data
                if (typeof mediaType !== "string" || !allowedMedia.has(mediaType)) continue
                if (typeof data !== "string" || data.length === 0) continue
                // base64 data length is ~4/3 the byte length; cheap upper-bound check
                if (data.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3)) continue
                if (!BASE64_RE.test(data)) continue
                const filename = typeof (raw as any).filename === "string" ? (raw as any).filename : undefined
                images.push({ mediaType: mediaType as any, data, ...(filename ? { filename } : {}) })
              }
            }
            // /goal: extract goal, persist to meta, set on session.
            // Rewrite the text so CC sees a natural-language message instead
            // of an unrecognized slash command.
            const goalMatch = msg.text.match(/^\/goal\s+(.+)/)
            if (goalMatch) {
              const goal = goalMatch[1].trim()
              const setAt = new Date().toISOString()
              session.setGoal(goal, setAt)
              patchLoopMeta(id, { config: { ...(meta?.config ?? {}), goal, goalSetAt: setAt, goalStatus: "active" } }).catch(() => {})
              msg.text = `My goal is: ${goal}`
            }
            session.sendUserText(
              msg.text,
              permissionMode,
              images.length > 0 ? images : undefined,
              undefined,
              { authenticatedUserId: userId ?? undefined },
            )
          } else if (msg?.type === "clear") {
            session.clear(userId ?? "anon")
          } else if (msg?.type === "interrupt") {
            session.interrupt()
          } else if (msg?.type === "background_tasks") {
            session.backgroundTasks().catch(() => {})
          } else if (msg?.type === "queue_clear") {
            session.clearQueue()
          } else if (msg?.type === "queue_remove") {
            if (typeof msg?.index === "number") session.removeQueueItem(msg.index)
          } else if (msg?.type === "queue_status") {
            try { ws.send(JSON.stringify({ type: "queue_update", queueLength: session.getQueueLength() })) } catch {}
          } else if (msg?.type === "answers") {
            session.answerQuestions(msg.tool_use_id, msg.answers)
          } else if (msg?.type === "permission_answer") {
            session.answerPermission(msg.tool_use_id, !!msg.allow)
          } else if (msg?.type === "set_max_thinking_tokens") {
            session.setMaxThinkingTokens(
              typeof msg.tokens === "number" || msg.tokens === null ? msg.tokens : null,
            )
          } else if (msg?.type === "get_context_usage") {
            session.getContextUsage().then((usage) => {
              if (usage) {
                try { ws.send(JSON.stringify({ type: "context_usage", ...usage })) } catch {}
              }
            }).catch(() => {})
          } else if (msg?.type === "set_goal") {
            const goal = typeof msg.goal === "string" && msg.goal.trim() ? msg.goal.trim() : null
            const setAt = goal ? new Date().toISOString() : undefined
            session.setGoal(goal, setAt)
            patchLoopMeta(id, { config: { ...(meta?.config ?? {}), goal: goal ?? undefined, goalSetAt: setAt ?? undefined, goalStatus: goal ? "active" : undefined } }).catch(() => {})
          } else if (msg?.type === "complete_goal") {
            session.completeGoal()
            patchLoopMeta(id, { config: { ...(meta?.config ?? {}), goalStatus: "completed" } }).catch(() => {})
          } else if (msg?.type === "provider_select" && typeof msg.provider === "string") {
            const source = msg.source === "personal" || msg.source === "workspace" ? msg.source : undefined
            // Hand the owner to the session too: without it the next spawn
            // re-resolves by name and a same-named personal provider steals a
            // workspace pick (and vice versa).
            const ok = session.setProvider(msg.provider, source)
            if (ok) {
              const selectedModel = typeof msg.model === "string" ? msg.model : undefined
              // Persist to loop meta so it survives reloads. This is
              // loop-scoped ONLY: switching the model inside a loop changes just
              // that loop and never touches the personal default. The ⭐ in the
              // Settings page is the single source of truth for what new loops
              // start with (see resolveDefaultModelSnapshot in loops.ts).
              patchLoopMeta(id, {
                config: {
                  default_model: msg.provider,
                  default_model_source: source,
                  default_model_id: selectedModel,
                },
              }).catch(() => {})
              try {
                // Resolve provider info on the picked side. Each lookup is
                // skipped when the user explicitly picked the other one, so a
                // same-named pair reports the baseUrl/models actually in use;
                // with no source (older client) this degrades to the previous
                // personal-first-then-workspace behavior.
                let p: ProviderConfig | undefined
                if (userId && source !== "workspace") {
                  try {
                    const loopMeta = await getLoop(id)
                    const pCfg = await loadPersonalConfig(userId, loopMeta?.config?.vault)
                    p = pCfg.providers[msg.provider]
                  } catch {}
                }
                if (!p && source !== "personal") {
                  const wCfg = await loadConfig()
                  p = wCfg.providers?.[msg.provider]
                }
                if (p) {
                  const activeModel = selectedModel ?? p.models[0]?.id ?? ""
                  const activeModelEntry = p.models.find(m => m.id === activeModel)
                  const ctxWindow = activeModelEntry?.maxContextTokens && activeModelEntry.maxContextTokens > 0
                    ? activeModelEntry.maxContextTokens
                    : p.maxContextTokens && p.maxContextTokens > 0
                      ? p.maxContextTokens
                      : 200_000
                  ws.send(JSON.stringify({
                    type: "provider",
                    name: msg.provider,
                    source,
                    model: activeModel,
                    models: p.models,
                    contextWindow: ctxWindow,
                  }))
                }
              } catch {}
            }
          } else if (msg?.type === "shell" && typeof msg.command === "string" && typeof msg.id === "string") {
            // One-shot shell command in the sandbox (CC "!" bang mode).
            // Runs via podman exec with a 30s timeout; sends back stdout/stderr.
            const cmd = msg.command.trim()
            if (cmd.length > 4096) {
              try { ws.send(JSON.stringify({ type: "shell_result", id: msg.id, error: "command too long" })) } catch {}
              return
            }
            if (!meta || (userId && !isDriver(meta, userId))) {
              try { ws.send(JSON.stringify({ type: "shell_result", id: msg.id, error: "only the driver can run shell commands" })) } catch {}
              return
            }
            if (meta.archived) {
              try { ws.send(JSON.stringify({ type: "shell_result", id: msg.id, error: "loop is archived" })) } catch {}
              return
            }
            ;(async () => {
              try {
                await ensureContainer({ loopId: id, createdBy: meta.createdBy })
                const execArgs = ["exec", "--workdir", V_LOOP_WORKDIR(id), containerName(id), "bash", "-c", cmd]
                const child = spawn("podman", execArgs, { stdio: ["ignore", "pipe", "pipe"] })
                const chunks: Buffer[] = []
                const errChunks: Buffer[] = []
                child.stdout.on("data", (d: Buffer) => chunks.push(d))
                child.stderr.on("data", (d: Buffer) => errChunks.push(d))
                const timedOut = await new Promise<boolean>((resolve) => {
                  const t = setTimeout(() => { child.kill(); resolve(true) }, 30_000)
                  child.on("close", () => { clearTimeout(t); resolve(false) })
                })
                const out = Buffer.concat(chunks).toString("utf8").replace(/\r\n/g, "\n")
                const err = Buffer.concat(errChunks).toString("utf8").replace(/\r\n/g, "\n")
                const now = Date.now()
                if (timedOut) {
                  try { ws.send(JSON.stringify({ type: "shell_result", id: msg.id, _cmd: cmd, stdout: out, stderr: err, exitCode: null, error: "timed out (30s)" })) } catch {}
                } else {
                  const exitCode = child.exitCode ?? 1
                  try { ws.send(JSON.stringify({ type: "shell_result", id: msg.id, _cmd: cmd, stdout: out, stderr: err, exitCode })) } catch {}
                  // Inject into session history so shell output survives refresh
                  // and replays for new subscribers. Use same shape as WS messages.
                  const outText = [out, err].filter(Boolean).join("\n").trim() || "bash completed with no output"
                  const suffix = exitCode !== 0 ? "\n[exit " + exitCode + "]" : ""
                  session.injectHistory({
                    type: "user",
                    message: { role: "user", content: [{ type: "text", text: "$ " + cmd }] },
                    uuid: msg.id,
                  })
                  session.injectHistory({
                    type: "assistant",
                    message: { role: "assistant", content: [{ type: "text", text: "```bash\n" + outText + suffix + "\n```" }] },
                    uuid: "sh_" + msg.id,
                  })
                }
              } catch (e: any) {
                try { ws.send(JSON.stringify({ type: "shell_result", id: msg.id, stdout: "", stderr: "", exitCode: 1, error: e?.message ?? String(e) })) } catch {}
              }
            })()
          }
        } catch (e) {
          console.error("ws message parse error", e)
        }
      },
      onClose() {
        if (attached) session.detach(attached)
      },
    }
  })
)

// ── static assets (production) ──
import { getLoopStatus, watchStatusFile, markLoopViewed, type LoopStatusMap } from "./loop-status"

// ── Loop status real-time hub ──

let lastSnapshot: LoopStatusMap = getLoopStatus()
const statusWatchers = new StatusWatcherRegistry()

watchStatusFile((curr, changedIds) => {
  lastSnapshot = curr
  for (const [ws, ids] of statusWatchers) {
    const updates = selectSubscribedStatusUpdates(curr, changedIds, ids)
    if (updates) {
      try { ws.send(JSON.stringify({ type: "update", data: updates })) } catch {}
    }
  }
})

app.get("/ws/loop-status", upgradeWebSocket((c) => {
  return {
    onOpen: (_ev, ws) => {
      statusWatchers.open(ws)
    },
    onMessage: (ev, ws) => {
      try {
        const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer)
        const msg = JSON.parse(text)
        if (msg.type === "subscribe") {
          const ids = new Set(msg.ids as string[])
          statusWatchers.subscribe(ws, ids)
          const init: LoopStatusMap = {}
          for (const id of ids) {
            if (lastSnapshot[id]) init[id] = lastSnapshot[id]
          }
          ws.send(JSON.stringify({ type: "init", data: init }))
        }
      } catch (e) {
        console.error("[ws/loop-status] error:", e)
      }
    },
    onClose: (_ev, ws) => {
      statusWatchers.close(ws)
    }
  }
}))

import { join } from "node:path"
import { networkInterfaces } from "node:os"
const webDist = join(import.meta.dir, "..", "..", "web", "dist")
const indexHtml = join(webDist, "index.html")

/**
 * External-auth callback interceptor — MUST sit before the SPA catch-all.
 *
 * Matches requests whose path equals the active provider's callbackPath (e.g.
 * "/fixture-sso-callback"). /api/* and /ws/* are never intercepted here.
 *
 * Flow:
 *   1. Read the token from query[tokenParam].
 *   2. Call ext.verify(token) — throws on invalid/expired.
 *   3. findUserByOAuth → existing user, or createOAuthUser (auto-active).
 *   4. Issue a session cookie and 302 → "/".
 */
app.get("*", async (c, next) => {
  const path = c.req.path
  // Always pass through API and WebSocket routes.
  if (path.startsWith("/api/") || path.startsWith("/ws/")) return next()

  // Check whether the active provider has registered a callbackPath.
  await loadExtensionProviders()
  const ext = getExternalAuth()
  if (ext && path === ext.callbackPath) {
    const token = c.req.query(ext.tokenParam) ?? ""
    if (!token) return c.redirect(`/?sso_error=missing_token`)
    let identity: { oauthId: string; username: string; email?: string }
    try {
      identity = await ext.verify(token)
    } catch (e: any) {
      console.warn(`[ext-auth] verify failed: ${e?.message ?? e}`)
      return c.redirect(`/?sso_error=verify_failed`)
    }
    // Find or create the OAuth user.
    let user = await findUserByOAuth(ext.id, identity.oauthId)
    if (!user) {
      // Derive a username from the identity. Collisions: append a short suffix.
      let candidateId = (identity.username ?? identity.oauthId)
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_")
        .slice(0, 28)
      if (!/^[a-z0-9]/.test(candidateId)) candidateId = "u_" + candidateId
      // Ensure uniqueness — try up to 10 numeric suffixes.
      let finalId = candidateId
      for (let i = 1; ; i++) {
        try {
          user = await createOAuthUser({ id: finalId, oauthProvider: ext.id, oauthId: identity.oauthId, email: identity.email })
          break
        } catch (e: any) {
          if (e?.message === "username taken" && i < 10) {
            finalId = `${candidateId}${i}`
          } else {
            console.warn(`[ext-auth] createOAuthUser failed: ${e?.message ?? e}`)
            return c.redirect(`/?sso_error=create_user_failed`)
          }
        }
      }
    }
    const sessionToken = createSession(user.id)
    setSessionCookie(c, sessionToken)
    return c.redirect("/")
  }

  return next()
})

app.get("*", async (c, next) => {
  const path = c.req.path
  // Don't interfere with API / WS routes
  if (path.startsWith("/api/") || path.startsWith("/ws/")) return next()
  // Try to serve the exact file
  const file = Bun.file(join(webDist, path === "/" ? "index.html" : path))
  if (await file.exists()) {
    // Hashed build assets are content-addressed → cache hard. HTML must always
    // revalidate so a version swap (new chunk names) is picked up immediately.
    const isAsset = path.startsWith("/assets/")
    return new Response(file, {
      headers: {
        "content-type": file.type,
        "cache-control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
      },
    })
  }
  // A missing build asset (a stale chunk after a deploy, e.g. when a browser
  // still holds an old index.html) must 404 — NOT fall through to index.html,
  // or the browser loads HTML as a JS module and throws "Failed to fetch
  // dynamically imported module". Only extensionless paths are real SPA routes.
  if (path.startsWith("/assets/") || /\.[a-zA-Z0-9]+$/.test(path)) {
    return c.notFound()
  }
  // SPA fallback (real client-side routes) — always revalidate.
  return new Response(Bun.file(indexHtml), {
    headers: { "content-type": "text/html", "cache-control": "no-cache" },
  })
})

const port = Number(process.env.PORT ?? 10001)
const hostname = process.env.HOST ?? "127.0.0.1"

// Fast, serve-critical init (must precede everything else).
await assertLoopatHomeWritable()
await assertLoopatDbHomeWritable()
await ensureWorkspaceDirs()
const cfg = await loadConfig()
// Initialise chat DB. bootstrap user = first admin (if one exists) — only used
// to seed the default #general channel on a fresh DB.
let chatSeed = ""
try {
  const users = await listUsers()
  const firstAdmin = users.find((u) => u.role === "admin")
  chatSeed = firstAdmin?.id ?? users[0]?.id ?? ""
} catch {}
initChat(chatSeed)

// === Prepare the runtime BEFORE opening the port =========================
// The end-user experience we want: loopat checks its dependencies and builds
// the sandbox base image up front — with visible progress — and only starts
// listening once everything is ready. That way creating the first loop is
// instant, instead of silently triggering a multi-minute image build when the
// user least expects it. When the image is already built (steady state, and
// `bun --hot` dev), these steps return immediately.

// Probe podman and fetch the sandbox claude binary before the bootstrap
// banner so the claude binary check reflects reality instead of showing a
// false-negative on first boot.
const podmanProbe = await probePodman()
if (podmanProbe.ok) {
  console.log(`[loopat] sandbox runtime: ${podmanProbe.version}`)
  // On a non-linux host the sandbox needs a linux claude that npm/npx didn't
  // install (npx skips postinstall scripts) — fetch it now (skipped once
  // present / on a linux host).
  try {
    await ensureSandboxClaudeBinary((m) => console.log(`[loopat] ${m}`))
  } catch (e: any) {
    console.warn(`[loopat] sandbox claude fetch failed: ${e?.message ?? e}; sandbox AI won't run until fixed`)
  }
} else {
  console.warn(`[loopat] sandbox runtime: NOT AVAILABLE — ${podmanProbe.hint}`)
  console.warn(`[loopat] podman is required — install it, then restart loopat (chat / terminal need it).`)
}

const bootReady = await printBootstrapBanner(cfg)
console.log(`[loopat] v${rootPkg.version}`)

if (podmanProbe.ok && !process.env.LOOPAT_SKIP_SANDBOX_IMAGE) {
  // Build the sandbox base image now so the first loop opens instantly. Skips
  // immediately when the image for this Containerfile already exists.
  try {
    console.log(`[loopat] preparing sandbox base image…`)
    await ensureSandboxImage({ onProgress: (m) => console.log(`[loopat] ${m}`) })
    console.log(`[loopat] sandbox base image ready`)
  } catch (e: any) {
    console.warn(`[loopat] sandbox image build failed: ${e?.message ?? e}; loopat will retry when you open a loop`)
  }
} else if (process.env.LOOPAT_SKIP_SANDBOX_IMAGE) {
  console.warn(`[loopat] sandbox image prepare SKIPPED (LOOPAT_SKIP_SANDBOX_IMAGE set)`)
}

// === Everything ready — open the port ====================================
const server = Bun.serve({
  port,
  hostname,
  // Bun's default idleTimeout is 10s — it closes a connection with no socket
  // activity for that long. A2A SSE streams go silent during cold-start sandbox
  // spawn and long tool runs, so Bun would kill the stream before the idle-gated
  // heartbeat (status-update: working) could keep it warm. Raise to Bun's max
  // (255s) so the heartbeat — not Bun — governs liveness. See a2a.ts handleStream.
  // INNER-ONLY: not in upstream — re-apply after every soft-sync.
  idleTimeout: 255,
  fetch: app.fetch,
  websocket,
})
perfStats.start()
console.log(`[loopat] server listening on http://${hostname}:${port}`)
// The serve container (share / external-port proxy) needs the serve-rs Rust
// binary, which the npm package doesn't ship — so it's unavailable under npx.
// Only claim it's starting when the binary is actually present; otherwise say
// so plainly instead of printing a port nothing is listening on.
{
  const serveBinary = pathJoin(LOOPAT_INSTALL_DIR, "server", "src", "serve-rs", "target", "release", "loopat-serve")
  if (existsSync(serveBinary)) {
    console.log(`[loopat] workspace serve starting via podman container (port ${process.env.LOOPAT_SERVE_PORT ?? "7788"})`)
  } else {
    console.log(`[loopat] workspace serve unavailable — serve binary not built (share / external-port off; the workspace runs fine without it)`)
  }
}

// Now the port is open AND the sandbox image is prepared — only now is it
// honestly "ready". (Skipped when the banner reported blockers to fix.)
if (bootReady) printReadyLine()

const backfilled = await backfillAllMounts()
if (backfilled > 0) console.log(`[loopat] backfilled context mounts on ${backfilled} loop(s)`)

// host-cli proxy: a unix socket the loop sandboxes mount + forward to, so
// host-only clis (macOS / machine-bound) run on the host on behalf of a loop.
try {
  const sock = hostExecSocketPath()
  serveHostExec(sock, { loopExists })
  console.log(`[loopat] host-exec socket: ${sock}`)
} catch (e: any) {
  console.warn(`[loopat] host-exec socket failed: ${e?.message ?? e}`)
}

// Pull every imported personal repo from its remote on boot (best-effort).
// personal is a per-user repo synced directly (not via loops), so a host that
// was offline catches up here; settings edits then write-through on save.
void (async () => {
  try {
    for (const u of await listUsers()) {
      if (await isPersonalFresh(u.id)) continue // not imported yet — nothing to pull
      const r = await pullPersonalFromRemote(u.id).catch(() => null)
      if (r && !r.ok) console.warn(`[loopat] boot pull personal (${u.id}): ${r.error}`)
    }
  } catch (e: any) {
    console.warn(`[loopat] boot personal pull-all failed: ${e?.message ?? e}`)
  }
})()

// Start workspace serve + port-proxy containers on the shared bridge network.
// podman was already probed (and the base image built) before we opened the
// port — see the preparation phase above.
if (podmanProbe.ok) {
  ensureServeContainer().catch((e) => {
    console.warn(`[loopat] serve container failed: ${e?.message ?? e}`)
  })
  ensurePortProxyContainer().catch((e) => {
    console.warn(`[loopat] port-proxy container failed: ${e?.message ?? e}`)
  })
  // Periodically reclaim orphaned CNI IP leases (rootless podman 4 / host-local
  // IPAM on the frozen CentOS7 stack). No-op on netavark. Prevents the /24 from
  // filling with leases of dead containers, which would otherwise make new
  // `podman start` fail with "duplicate allocation" → ConnectionRefused.
  startCniLeaseGc()
  // Backstop the per-source idle-stop: periodically reconcile running sandbox
  // containers against the activity registry, releasing stale sources and
  // idle-stopping orphans so no leaked source can pin a container's RSS until
  // the next restart (the deploy-host memory leak).
  startIdleContainerReaper()
  // Last line of defense against pinned sessions: force-destroy sessions with
  // no observable activity for LOOPAT_SESSION_MAX_STALE_MS, so no unknown pin
  // path (dead WS, missed teardown) can hold a container + CNI IP forever.
  startStaleSessionSweeper()
}

// On graceful shutdown, stop every loopat-managed container so the host
// isn't left with orphaned sandbox processes after the server dies.
const stopAllOnExit = async () => {
  perfStats.stop()
  try {
    const { flushToolEvents } = await import("./tool-events")
    flushToolEvents()
    await Promise.all([
      stopAllWorkspaceContainers(),
      shutdownTracing(),
    ])
  } catch (e: any) {
    console.warn(`[loopat] stop-all on exit failed: ${e?.message ?? e}`)
  }
}
process.on("SIGINT", () => { void stopAllOnExit().finally(() => process.exit(0)) })
process.on("SIGTERM", () => { void stopAllOnExit().finally(() => process.exit(0)) })

// Plugin caching is delegated to CC itself — admin uses `claude plugin
// install` inside each sandbox's .claude/ dir. No loopat-side prewarm.

// Start the scheduled-tasks loop (定时任务): fires due tasks every ~30s.
startScheduler()

export { server }
