/**
<<<<<<< HEAD
 * A2A (Agent-to-Agent) adapter — in-process, standard-compliant.
 *
 * Implements the A2A protocol (JSON-RPC transport, spec v0.3.0) so loopat can
 * be driven by any standard A2A client:
 *   - GET  /.well-known/agent.json   → AgentCard
 *   - POST /a2a                      → JSON-RPC: message/send | message/stream
 *
 * Wire shapes follow the canonical A2A types (kind discriminators, top-level
 * taskId/contextId/append/lastChunk, TextPart, Task/TaskStatusUpdateEvent/
 * TaskArtifactUpdateEvent). See specification/a2a.proto and the v0.3.0 JSON
 * schema at github.com/a2aproject/A2A.
 *
 * The adapter does NOT touch loopat's session internals: it drives a turn by
 * calling loopat's own public /api/v1 over loopback with a service `la_`
 * token, then translates the /api/v1 SSE vocabulary into A2A events. A bug
 * here cannot break web or /api/v1 — see docs/api-v1.md.
=======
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
>>>>>>> upstream/main
 */
import { Hono, type Context } from "hono"
import { streamSSE } from "hono/streaming"
import { randomBytes } from "node:crypto"
<<<<<<< HEAD
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { LOOPAT_HOME } from "./paths"
import { createApiToken, revokeApiToken } from "./api-tokens"

const PROTOCOL_VERSION = "0.3.0"

// ── Config (service token + public url) ───────────────────────────────────

type A2AConfig = { token: string; publicUrl?: string; consumerKey?: string }

function loadConfig(): A2AConfig | null {
  const envToken = process.env.LOOPAT_A2A_TOKEN
  const envUrl = process.env.LOOPAT_A2A_PUBLIC_URL
  const envKey = process.env.LOOPAT_A2A_CONSUMER_KEY
  if (envToken) return { token: envToken, publicUrl: envUrl, consumerKey: envKey }
  const path = join(LOOPAT_HOME, "a2a.json")
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"))
      if (parsed && typeof parsed.token === "string" && parsed.token) {
        return { token: parsed.token, publicUrl: parsed.publicUrl || envUrl, consumerKey: parsed.consumerKey || envKey }
      }
    } catch { /* fall through */ }
  }
  return null
}

const SELF_BASE = `http://127.0.0.1:${process.env.PORT ?? 7787}`

// A2A contextId → loopat loopId. In-memory for v1 (lost on restart → a new
// context opens a fresh loop).
const ctxToLoop = new Map<string, string>()

const newId = (p: string) => `${p}_${randomBytes(8).toString("hex")}`

// ── AgentCard ──────────────────────────────────────────────────────────---

function agentCard(publicUrl: string) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    name: "Loopat Agent",
    description:
      "Loopat 是自托管的 AI 工作区（基于 Claude Agent SDK）。本 Agent 可在隔离沙箱中执行编码、查资料、改文件、跑命令等开发型任务。适合需要『动手做事』而非单纯问答的场景。",
    url: `${publicUrl}/a2a`,
    preferredTransport: "JSONRPC",
    version: "1.0.0",
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: false },
    securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "A2A consumer key issued by loopat (see Settings → A2A)." } },
    security: [{ bearer: [] }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "dev_turn",
        name: "通用开发任务对话",
        description:
          "在 loopat 沙箱里执行一轮开发型任务：写/改代码、读仓库、跑命令、查资料并给出结果。支持多轮（同一 contextId 内上下文延续）。",
        tags: ["coding", "agent", "dev", "sandbox"],
        examples: ["帮我在 repo 里加一个健康检查接口并跑通测试"],
        inputModes: ["text/plain"],
=======
import { resolveApiToken } from "./api-tokens"
import { loadA2AConfig, type A2AUserConfig } from "./config"

const A2A_PROTOCOL_VERSION = "0.3.0"
const SELF_BASE = `http://127.0.0.1:${process.env.PORT ?? 10001}`

// contextId (A2A conversation) → loopat loopId. In-memory: a restart starts a
// fresh conversation (acceptable for v1).
const ctxToLoop = new Map<string, string>()

function resolvePublicUrl(c: Context): string {
  const configured = process.env.LOOPAT_A2A_PUBLIC_URL
  if (configured) return configured.replace(/\/+$/, "")
  const proto = c.req.header("x-forwarded-proto") ?? "http"
  const host = c.req.header("host") ?? `127.0.0.1:${process.env.PORT ?? 10001}`
  return `${proto}://${host}`
}

function agentCard(user: string, publicUrl: string, cfg: A2AUserConfig) {
  const name = cfg.card?.name?.trim() || `Loopat Agent (${user})`
  const description = cfg.card?.description?.trim() ||
    "Self-hosted AI workspace (Claude Agent SDK). Runs development tasks in an isolated sandbox: writing code, reading repos, editing files, running commands, and researching."
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name,
    description,
    url: `${publicUrl}/a2a/${encodeURIComponent(user)}`,
    version: "1.0.0",
    preferredTransport: "JSONRPC",
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain"],
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer", description: "A loopat API token belonging to this user." },
    },
    security: [{ bearer: [] }],
    skills: [
      {
        id: "loopat_dev_turn",
        name: "General development task",
        description:
          "Run one development task in a loopat sandbox: write/edit code, read the repo, run commands, research, and return the result. Multi-turn within a conversation (reuse contextId to continue).",
        tags: ["coding", "agent", "dev", "sandbox"],
        examples: ["Add a health-check endpoint to the repo and make the tests pass."],
        inputModes: ["text/plain", "application/json"],
>>>>>>> upstream/main
        outputModes: ["text/plain"],
      },
    ],
  }
}

<<<<<<< HEAD
function resolvePublicUrl(c: Context, cfg: A2AConfig | null): string {
  if (cfg?.publicUrl) return cfg.publicUrl.replace(/\/+$/, "")
  const proto = c.req.header("x-forwarded-proto") ?? "http"
  const host = c.req.header("host") ?? `127.0.0.1:${process.env.PORT ?? 7787}`
  return `${proto}://${host}`
}

// ── A2A event builders (canonical JSON-RPC shapes) ─────────────────────────

const rpcResult = (reqId: unknown, result: unknown) => ({ jsonrpc: "2.0", id: reqId, result })

function taskEvent(taskId: string, contextId: string, state: string) {
  return { kind: "task", id: taskId, contextId, status: { state }, artifacts: [], history: [] }
}

function artifactUpdate(taskId: string, contextId: string, artifactId: string, text: string, append: boolean, lastChunk: boolean) {
  return {
    kind: "artifact-update",
    taskId,
    contextId,
    artifact: { artifactId, name: "response", parts: [{ kind: "text", text }] },
    append,
    lastChunk,
  }
}

function statusUpdate(taskId: string, contextId: string, state: string, errorText?: string) {
  const status: any = { state }
  if (errorText) {
    status.message = { kind: "message", role: "agent", messageId: newId("msg"), parts: [{ kind: "text", text: errorText }] }
  }
  return { kind: "status-update", taskId, contextId, status, final: true }
}

// ── Inbound message parsing ────────────────────────────────────────────────

type ParsedMsg = { text: string; contextId: string; _meta?: any }

function extractText(parts: any[]): string {
  if (!Array.isArray(parts)) return ""
  const out: string[] = []
  for (const p of parts) {
    if (p?.kind === "text" && typeof p.text === "string") out.push(p.text)
    else if (p?.kind === "data" && p.data) {
      if (typeof p.data.message === "string") out.push(p.data.message)
      else if (typeof p.data.text === "string") out.push(p.data.text)
    }
  }
  return out.join("")
}

function parseMessage(params: any): ParsedMsg {
  const message = params?.message ?? {}
  const meta = message.metadata ?? params?.metadata ?? {}
  const text = extractText(message.parts)
  const contextId = (typeof message.contextId === "string" && message.contextId) ? message.contextId : newId("ctx")
  return { text, contextId, _meta: meta }
}

// ── Loopback to /api/v1 ────────────────────────────────────────────────────

async function getOrCreateLoop(parsed: ParsedMsg, cfg: A2AConfig): Promise<string> {
  if (ctxToLoop.has(parsed.contextId)) return ctxToLoop.get(parsed.contextId)!
  const title = parsed.text.slice(0, 60) || "a2a"
  const res = await fetch(`${SELF_BASE}/api/v1/loops`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      title,
      metadata: { a2a_context_id: parsed.contextId, staff_id: String(parsed._meta?.user?.staffId ?? "") },
    }),
  })
  if (!res.ok) throw new Error(`loop create failed: ${res.status} ${await res.text().catch(() => "")}`)
  const loop = await res.json()
  ctxToLoop.set(parsed.contextId, loop.id as string)
  return loop.id as string
=======
type ParsedMsg = { text: string; contextId?: string; taskId?: string }

function parseMessage(params: any): ParsedMsg {
  const message = params?.message ?? {}
  let text = ""
  const parts = Array.isArray(message.parts) ? message.parts : []
  for (const p of parts) {
    if (p?.kind === "text" && typeof p.text === "string") { text += p.text }
    else if (p?.kind === "data" && p.data) {
      const d = p.data
      text += typeof d.message === "string" ? d.message
        : typeof d.text === "string" ? d.text
        : typeof d === "string" ? d : ""
    }
  }
  return {
    text: text.trim(),
    contextId: typeof message.contextId === "string" && message.contextId ? message.contextId : undefined,
    taskId: typeof message.taskId === "string" && message.taskId ? message.taskId : undefined,
  }
}

async function getOrCreateLoop(parsed: ParsedMsg, callerAuth: string, cfg: A2AUserConfig): Promise<{ loopId: string; contextId: string }> {
  let contextId = parsed.contextId
  if (contextId && ctxToLoop.has(contextId)) return { loopId: ctxToLoop.get(contextId)!, contextId }
  if (!contextId) contextId = `ctx_${randomBytes(8).toString("hex")}`

  const title = parsed.text.slice(0, 60) || "a2a"
  const res = await fetch(`${SELF_BASE}/api/v1/loops`, {
    method: "POST",
    headers: { authorization: callerAuth, "content-type": "application/json" },
    body: JSON.stringify({
      title,
      profiles: cfg.profiles && cfg.profiles.length ? cfg.profiles : undefined,
      vault: cfg.vault || undefined,
      metadata: { a2a_context_id: contextId },
    }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`loop create failed: ${res.status} ${body}`)
  }
  const loop = await res.json()
  const loopId = loop.id as string
  ctxToLoop.set(contextId, loopId)
  return { loopId, contextId }
>>>>>>> upstream/main
}

type LoopatEvent = { event: string; data: any }

<<<<<<< HEAD
async function* loopbackTurn(loopId: string, content: string, idemKey: string, cfg: A2AConfig): AsyncGenerator<LoopatEvent> {
  const res = await fetch(`${SELF_BASE}/api/v1/loops/${loopId}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
      accept: "text/event-stream",
      "idempotency-key": idemKey,
=======
async function* loopbackTurn(loopId: string, content: string, taskId: string, callerAuth: string): AsyncGenerator<LoopatEvent> {
  const res = await fetch(`${SELF_BASE}/api/v1/loops/${loopId}/messages`, {
    method: "POST",
    headers: {
      authorization: callerAuth,
      "content-type": "application/json",
      accept: "text/event-stream",
      "idempotency-key": taskId,
>>>>>>> upstream/main
    },
    body: JSON.stringify({ content, permission_mode: "bypassPermissions" }),
  })
  if (!res.ok || !res.body) {
<<<<<<< HEAD
    yield { event: "error", data: { message: `${res.status} ${await res.text().catch(() => "")}` } }
=======
    const body = await res.text().catch(() => "")
    yield { event: "error", data: { code: "send_failed", message: `${res.status} ${body}` } }
>>>>>>> upstream/main
    return
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
<<<<<<< HEAD
  let buf = "", curEvent = "message", curData = ""
=======
  let buf = ""
  let curEvent = "message"
  let curData = ""
>>>>>>> upstream/main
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

<<<<<<< HEAD
function assistantTextFromSdk(d: any): string | null {
  if (!d || d.type !== "assistant") return null
  const content = d.message?.content
  if (!Array.isArray(content)) return null
  const t = content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("")
  return t || null
}
function resultError(d: any): string | null {
  if (!d || d.type !== "result") return null
  return d.is_error === true ? (typeof d.result === "string" && d.result ? d.result : "agent error") : null
}

// ── Handlers ───────────────────────────────────────────────────────────────

async function handleStream(c: Context, reqId: unknown, parsed: ParsedMsg, cfg: A2AConfig) {
  return streamSSE(c, async (stream) => {
    const taskId = newId("task")
    const ctx = parsed.contextId
    const artifactId = newId("artifact")
    const send = (result: unknown) => stream.writeSSE({ data: JSON.stringify(rpcResult(reqId, result)) })
    // 1) initial Task
    await send(taskEvent(taskId, ctx, "working"))
    let firstChunk = true, gotDelta = false, fallbackText: string | null = null, errMsg: string | undefined
    const finish = async () => {
      if (errMsg) { await send(statusUpdate(taskId, ctx, "failed", errMsg)); return }
      if (!gotDelta && fallbackText) {
        await send(artifactUpdate(taskId, ctx, artifactId, fallbackText, false, true))
      } else {
        await send(artifactUpdate(taskId, ctx, artifactId, "", !firstChunk, true))
      }
      await send(statusUpdate(taskId, ctx, "completed"))
    }
    try {
      const loopId = await getOrCreateLoop(parsed, cfg)
      for await (const ev of loopbackTurn(loopId, parsed.text, taskId, cfg)) {
        if (ev.event === "assistant_delta" && typeof ev.data?.text === "string") {
          gotDelta = true
          await send(artifactUpdate(taskId, ctx, artifactId, ev.data.text, !firstChunk, false))
          firstChunk = false
        } else if (ev.event === "sdk_message") {
          const t = assistantTextFromSdk(ev.data); if (t) fallbackText = t
=======
function extractAssistantText(d: any): string | null {
  if (!d || d.type !== "assistant") return null
  const content = d.message?.content
  if (!Array.isArray(content)) return null
  const txt = content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("")
  return txt || null
}

function resultError(d: any): string | null {
  if (!d || d.type !== "result") return null
  if (d.is_error === true) return typeof d.result === "string" && d.result ? d.result : "agent error"
  return null
}

// ── Standard A2A streaming event builders ─────────────────────────────────
function artifactUpdate(reqId: unknown, taskId: string, contextId: string, artifactId: string, text: string, append: boolean, lastChunk: boolean) {
  return {
    jsonrpc: "2.0", id: reqId,
    result: {
      kind: "artifact-update",
      taskId, contextId, append, lastChunk,
      artifact: { artifactId, name: "response", parts: [{ kind: "text", text }] },
    },
  }
}
function statusUpdate(reqId: unknown, taskId: string, contextId: string, state: "working" | "completed" | "failed", final: boolean, errorText?: string) {
  const status: Record<string, unknown> = { state }
  if (errorText) {
    status.message = {
      kind: "message", role: "agent", messageId: `msg_${randomBytes(6).toString("hex")}`,
      parts: [{ kind: "text", text: errorText }], taskId, contextId,
    }
  }
  return { jsonrpc: "2.0", id: reqId, result: { kind: "status-update", taskId, contextId, status, final } }
}

async function handleStream(c: Context, reqId: unknown, parsed: ParsedMsg, callerAuth: string, cfg: A2AUserConfig) {
  return streamSSE(c, async (stream) => {
    const artifactId = `artifact_${randomBytes(8).toString("hex")}`
    const taskId = parsed.taskId || `task_${randomBytes(8).toString("hex")}`
    try {
      const { loopId, contextId } = await getOrCreateLoop(parsed, callerAuth, cfg)
      await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, taskId, contextId, "working", false)) })
      let gotDelta = false
      let fallbackText: string | null = null
      let errMsg: string | undefined
      const finish = async () => {
        if (errMsg) {
          await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, taskId, contextId, "failed", true, errMsg)) })
          return
        }
        if (!gotDelta && fallbackText) {
          await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, taskId, contextId, artifactId, fallbackText, false, false)) })
        }
        await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, taskId, contextId, artifactId, "", true, true)) })
        await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, taskId, contextId, "completed", true)) })
      }
      for await (const ev of loopbackTurn(loopId, parsed.text, taskId, callerAuth)) {
        if (ev.event === "assistant_delta" && typeof ev.data?.text === "string") {
          await stream.writeSSE({ data: JSON.stringify(artifactUpdate(reqId, taskId, contextId, artifactId, ev.data.text, gotDelta, false)) })
          gotDelta = true
        } else if (ev.event === "sdk_message") {
          const t = extractAssistantText(ev.data); if (t) fallbackText = t
>>>>>>> upstream/main
          const e = resultError(ev.data); if (e) errMsg = e
        } else if (ev.event === "done") {
          await finish(); return
        } else if (ev.event === "error" || ev.event === "interrupted") {
<<<<<<< HEAD
          errMsg = ev.data?.message ?? ev.event; await finish(); return
=======
          errMsg = ev.data?.message ?? ev.event
          await finish(); return
>>>>>>> upstream/main
        }
      }
      await finish()
    } catch (e: any) {
<<<<<<< HEAD
      await send(statusUpdate(taskId, ctx, "failed", e?.message ?? String(e)))
=======
      const taskIdSafe = taskId
      await stream.writeSSE({ data: JSON.stringify(statusUpdate(reqId, taskIdSafe, parsed.contextId ?? "", "failed", true, e?.message ?? String(e))) })
>>>>>>> upstream/main
    }
  })
}

<<<<<<< HEAD
async function handleSend(c: Context, reqId: unknown, parsed: ParsedMsg, cfg: A2AConfig) {
  const taskId = newId("task")
  const ctx = parsed.contextId
  const artifactId = newId("artifact")
  try {
    const loopId = await getOrCreateLoop(parsed, cfg)
    let full = "", fallbackText: string | null = null, errMsg: string | undefined
    for await (const ev of loopbackTurn(loopId, parsed.text, taskId, cfg)) {
      if (ev.event === "assistant_delta" && typeof ev.data?.text === "string") full += ev.data.text
      else if (ev.event === "sdk_message") {
        const t = assistantTextFromSdk(ev.data); if (t) fallbackText = t
        const e = resultError(ev.data); if (e) errMsg = e
      } else if (ev.event === "error" || ev.event === "interrupted") errMsg = ev.data?.message ?? ev.event
      else if (ev.event === "done") break
    }
    if (!full && fallbackText) full = fallbackText
    const failed = !!errMsg
    const status: any = { state: failed ? "failed" : "completed" }
    if (failed) status.message = { kind: "message", role: "agent", messageId: newId("msg"), parts: [{ kind: "text", text: errMsg }] }
    const task: any = {
      kind: "task", id: taskId, contextId: ctx, status,
      artifacts: failed ? [] : [{ artifactId, name: "response", parts: [{ kind: "text", text: full }] }],
      history: [],
    }
    return c.json(rpcResult(reqId, task))
=======
async function handleSend(c: Context, reqId: unknown, parsed: ParsedMsg, callerAuth: string, cfg: A2AUserConfig) {
  const artifactId = `artifact_${randomBytes(8).toString("hex")}`
  const taskId = parsed.taskId || `task_${randomBytes(8).toString("hex")}`
  try {
    const { loopId, contextId } = await getOrCreateLoop(parsed, callerAuth, cfg)
    let full = ""
    let fallbackText: string | null = null
    let errMsg: string | undefined
    for await (const ev of loopbackTurn(loopId, parsed.text, taskId, callerAuth)) {
      if (ev.event === "assistant_delta" && typeof ev.data?.text === "string") full += ev.data.text
      else if (ev.event === "sdk_message") {
        const t = extractAssistantText(ev.data); if (t) fallbackText = t
        const e = resultError(ev.data); if (e) errMsg = e
      }
      else if (ev.event === "error" || ev.event === "interrupted") errMsg = ev.data?.message ?? ev.event
      else if (ev.event === "done") break
    }
    if (!full && fallbackText) full = fallbackText
    if (errMsg && !full) full = errMsg
    const success = !errMsg
    // A2A Task object.
    return c.json({
      jsonrpc: "2.0",
      id: reqId,
      result: {
        kind: "task",
        id: taskId,
        contextId,
        status: { state: success ? "completed" : "failed" },
        artifacts: [{ artifactId, name: "response", parts: [{ kind: "text", text: full }] }],
      },
    })
>>>>>>> upstream/main
  } catch (e: any) {
    return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: e?.message ?? String(e) } })
  }
}

<<<<<<< HEAD
// ── Build sub-app ──────────────────────────────────────────────────────────

export function a2aRotate(): { configured: boolean; publicUrl: string | null; consumerKey: string | null } {
  const path = join(LOOPAT_HOME, "a2a.json")
  if (!existsSync(path)) return { configured: false, publicUrl: null, consumerKey: null }
  const cur = JSON.parse(readFileSync(path, "utf8"))
  cur.consumerKey = `a2ak_${randomBytes(24).toString("hex")}`
  writeFileSync(path, JSON.stringify(cur, null, 2))
  return { configured: true, publicUrl: cur.publicUrl ?? null, consumerKey: cur.consumerKey }
}

export async function a2aEnable(userId: string, publicUrl: string): Promise<{ configured: boolean; publicUrl: string | null }> {
  const existing = loadConfig()
  if (existing) return { configured: true, publicUrl: existing.publicUrl ?? publicUrl }
  const t = await createApiToken(userId, "a2a-service")
  const consumerKey = `a2ak_${randomBytes(24).toString("hex")}`
  const out = { token: t.token, tokenId: t.tokenId, consumerKey, publicUrl, createdBy: userId }
  writeFileSync(join(LOOPAT_HOME, "a2a.json"), JSON.stringify(out, null, 2))
  return { configured: true, publicUrl }
}

export function a2aDisable(): { configured: boolean; publicUrl: null } {
  const path = join(LOOPAT_HOME, "a2a.json")
  try {
    if (existsSync(path)) {
      const cur = JSON.parse(readFileSync(path, "utf8"))
      if (cur?.tokenId && cur?.createdBy) void revokeApiToken(cur.createdBy, cur.tokenId).catch(() => {})
      unlinkSync(path)
    }
  } catch { /* ignore */ }
  return { configured: false, publicUrl: null }
}

export function a2aStatus(): { configured: boolean; publicUrl: string | null; consumerKey: string | null } {
  const cfg = loadConfig()
  return { configured: !!cfg, publicUrl: cfg?.publicUrl ?? null, consumerKey: cfg?.consumerKey ?? null }
}

export function buildA2A() {
  const a = new Hono()

  const cardHandler = (c: Context) => c.json(agentCard(resolvePublicUrl(c, loadConfig())))
  a.get("/.well-known/agent.json", cardHandler)
  a.get("/.well-known/agent-card.json", cardHandler)
  a.get("/a2a/.well-known/agent.json", cardHandler)

  a.post("/a2a", async (c) => {
    const cfg = loadConfig()
    const rpc = await c.req.json().catch(() => null)
    const reqId = rpc?.id ?? null
    if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32600, message: "invalid request" } }, 400)
    }
    if (!cfg) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "a2a not configured (missing service token)" } }, 503)
    }
    const authz = c.req.header("authorization") ?? ""
    const presented = authz.replace(/^Bearer\s+/i, "").trim()
    if (!cfg.consumerKey || presented !== cfg.consumerKey) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32001, message: "unauthorized: missing or invalid A2A bearer token" } }, 401)
    }
    const parsed = parseMessage(rpc.params)
    if (!parsed.text) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32602, message: "no text content in message" } }, 400)
    }
    if (rpc.method === "message/stream") return handleStream(c, reqId, parsed, cfg)
    if (rpc.method === "message/send") return handleSend(c, reqId, parsed, cfg)
=======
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

  a.post("/a2a/:user", async (c) => {
    const user = c.req.param("user")
    const rpc = await c.req.json().catch(() => null)
    const reqId = rpc?.id ?? null
    if (!rpc || typeof rpc.method !== "string") {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32600, message: "invalid request" } }, 400)
    }
    // Per-user auth: the caller must present THIS user's loopat API token.
    const auth = c.req.header("authorization") ?? null
    const tokenUser = await resolveApiToken(auth)
    if (!tokenUser) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "unauthorized: present a loopat API token" } }, 401)
    }
    if (tokenUser !== user) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message: "token does not belong to this agent" } }, 403)
    }
    const cfg = await loadA2AConfig(user)
    const parsed = parseMessage(rpc.params)
    if (!parsed.text) {
      return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32602, message: "empty message" } }, 400)
    }
    if (rpc.method === "message/stream") return handleStream(c, reqId, parsed, auth!, cfg)
    if (rpc.method === "message/send") return handleSend(c, reqId, parsed, auth!, cfg)
>>>>>>> upstream/main
    return c.json({ jsonrpc: "2.0", id: reqId, error: { code: -32601, message: `method not found: ${rpc.method}` } }, 404)
  })

  return a
}
