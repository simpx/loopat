import { Hono } from "hono"

import { sanitizeResponseText } from "./a2a-redaction"
import { distillLoop, getLoop, listLoops, patchLoopMeta, type LoopMeta } from "./loops"
import { getSession, peekSession, readHistoryFromDisk } from "./session"
import {
  getAnswerQualityTurn,
  getDailyTurnLatency,
  getLoopTrace,
  getSlowTurnLatency,
  listAnswerQualityTurns,
  type AnswerQualityTurn,
} from "./tool-events"

const LOOP_PREFIX = "loop_"
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/
const DISTILL_MODES = new Set(["confirmed", "corrective"])
const pendingDistills = new Map<string, Promise<DistillView>>()

interface DistillPayload {
  requestId: string
  mode: "confirmed" | "corrective"
  reviewUrl: string
  distillLens: string
  correctInvestigationSteps: string[]
  correctConclusion: string
  evidence: string
  scope: string
}

interface DistillView {
  request_id: string
  source_loop_id: string
  distill_loop_id: string
  distill_loop_url: string
  mode: DistillPayload["mode"]
  status: string
  error: string
  duplicate: boolean
}

interface AnswerQualityIntegrationOptions {
  startDistill?: (sourceId: string, payload: DistillPayload) => Promise<DistillView>
  getDistill?: (requestId: string) => Promise<DistillView | null>
}

function rawLoopId(value: string): string {
  return value.startsWith(LOOP_PREFIX) ? value.slice(LOOP_PREFIX.length) : value
}

function sourceType(meta: LoopMeta): "a2a" | "other" {
  return boundedText(meta.metadata?.a2a_context_id, 256) ? "a2a" : "other"
}

export function createdInWindow(
  createdAt: string,
  createdAfter: Date | null,
  createdBefore: Date | null,
): boolean {
  const timestamp = new Date(createdAt).getTime()
  if (!Number.isFinite(timestamp)) return false
  if (createdAfter && timestamp < createdAfter.getTime()) return false
  return !createdBefore || timestamp < createdBefore.getTime()
}

export function executionStatus(messages: unknown[]): "success" | "failed" | "incomplete" {
  const lastUser = messages.findLastIndex(
    (entry) => isRecord(entry) && entry.type === "user",
  )
  const turn = messages.slice(Math.max(lastUser, 0))
  if (turn.some((entry) => isRecord(entry) && entry.type === "error")) return "failed"
  const result = turn.findLast((entry) => isRecord(entry) && entry.type === "result")
  if (!isRecord(result)) return "incomplete"
  if (result.is_error === true || boundedText(result.subtype, 80).startsWith("error")) {
    return "failed"
  }
  if (result.is_error === false || result.subtype === "success") return "success"
  return "incomplete"
}

function loopView(meta: LoopMeta, history: unknown[]): Record<string, unknown> {
  return {
    id: meta.id,
    api_id: `${LOOP_PREFIX}${meta.id}`,
    title: meta.title,
    created_at: meta.createdAt,
    created_by: meta.createdBy,
    archived: meta.archived === true,
    profiles: meta.config?.profiles ?? [],
    repo: meta.repo ?? null,
    source_type: sourceType(meta),
    a2a_token_id: boundedText(meta.metadata?.a2a_token_id, 64) || null,
    execution_status: executionStatus(history),
  }
}

function turnView(
  meta: LoopMeta,
  turn: AnswerQualityTurn,
  history: unknown[],
): Record<string, unknown> {
  return {
    ...loopView(meta, history),
    turn_id: turn.turnId,
    turn_started_at: turn.startedAt,
    a2a_first_response_ms: turn.a2aFirstResponseMs,
    ttft_ms: turn.ttftMs,
    ttlt_ms: turn.ttltMs,
    a2a_router_eligible: turn.a2aRouterEligible,
    a2a_router_routed: turn.a2aRouterRouted,
    a2a_router_rollout_percent: turn.a2aRouterRolloutPercent,
    a2a_router_bucket: turn.a2aRouterBucket,
    tool_calls: turn.toolCalls,
    tool_duration_ms: turn.toolDurationMs,
    execution_status: turn.ok === false
      ? "failed"
      : turn.ok === true
        ? "success"
        : executionStatus(history),
  }
}

async function evaluationHistory(loopId: string): Promise<unknown[]> {
  const session = peekSession(loopId)
  return session ? await session.getHistory() : await readHistoryFromDisk(loopId)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function messageTurnId(value: unknown): string {
  return isRecord(value) ? boundedText(value.turn_id, 160) : ""
}

function rootUserText(value: unknown): string {
  if (!isRecord(value) || value.type !== "user" || !isRecord(value.message)) return ""
  if (value.message.role !== "user" || value.parent_tool_use_id != null) return ""
  const content = value.message.content
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  return content
    .filter((block) => isRecord(block) && block.type === "text")
    .map((block) => boundedText((block as Record<string, unknown>).text, 100_000))
    .filter(Boolean)
    .join("\n")
    .trim()
}

type HistorySegment = { messages: unknown[]; rootText: string; explicitTurnId: string }

function historySegments(messages: unknown[]): HistorySegment[] {
  const segments: HistorySegment[] = []
  let current: HistorySegment | null = null
  for (const message of messages) {
    const rootText = rootUserText(message)
    if (rootText) {
      current = {
        messages: [message],
        rootText,
        explicitTurnId: messageTurnId(message),
      }
      segments.push(current)
    } else if (current) {
      current.messages.push(message)
      if (!current.explicitTurnId) current.explicitTurnId = messageTurnId(message)
    }
  }
  return segments
}

/** Return only one user question and its generated evidence/result. New history
 * carries turn_id directly. Legacy history is matched to ordered turn_start
 * events, preferring their prompt preview before falling back to tail order. */
export function historyForTurn(
  messages: unknown[],
  turnId: string,
  turnStarts: Array<{ turnId: string; detail: string | null }>,
): unknown[] {
  const exact = messages.filter((message) => messageTurnId(message) === turnId)
  if (exact.length > 0) return exact

  const segments = historySegments(messages)
  const target = turnStarts.find((turn) => turn.turnId === turnId)
  if (!target) return []
  const targetIndex = turnStarts.findIndex((turn) => turn.turnId === turnId)
  const offset = Math.max(segments.length - turnStarts.length, 0)
  const positional = segments[offset + targetIndex]
  const detail = target.detail?.trim() ?? ""
  if (detail) {
    if (positional && (
      positional.rootText.startsWith(detail)
      || detail.startsWith(positional.rootText.slice(0, 200))
    )) return positional.messages
    const matched = segments.find((segment) => (
      segment.rootText.startsWith(detail) || detail.startsWith(segment.rootText.slice(0, 200))
    ))
    if (matched) return matched.messages
  }
  return positional?.messages ?? []
}

async function evaluationTurnHistory(loopId: string, turnId: string): Promise<unknown[]> {
  const history = await evaluationHistory(loopId)
  const starts = getLoopTrace(loopId).events
    .filter((event) => event.type === "turn_start")
    .map((event) => ({ turnId: event.turnId, detail: event.detail }))
  return historyForTurn(history, turnId, starts)
}

/** Remove system events and private thinking while retaining user text, final
 * assistant text, tool calls and tool results needed for evidence review. */
export function sanitizeHistoryForEvaluation(messages: unknown[]): unknown[] {
  const sanitized: unknown[] = []
  for (const entry of messages) {
    if (!isRecord(entry) || !["user", "assistant", "result"].includes(String(entry.type))) continue
    if (entry.type === "result") {
      const result = sanitizeResponseText(boundedText(entry.result, 16_000))
      if (result) sanitized.push({ type: "result", result })
      continue
    }
    if (!isRecord(entry.message)) continue
    const role = entry.message.role
    if (role !== "user" && role !== "assistant") continue
    const rawContent = entry.message.content
    if (typeof rawContent === "string") {
      sanitized.push({
        type: entry.type,
        message: { role, content: sanitizeResponseText(rawContent.slice(0, 16_000)) },
      })
      continue
    }
    if (!Array.isArray(rawContent)) continue
    const content: unknown[] = []
    for (const block of rawContent) {
      if (!isRecord(block)) continue
      if (block.type === "text") {
        const text = sanitizeResponseText(boundedText(block.text, 16_000))
        if (text) content.push({ type: "text", text })
      } else if (role === "assistant" && block.type === "tool_use") {
        const id = boundedText(block.id, 200)
        const name = boundedText(block.name, 160)
        if (id) content.push({ type: "tool_use", id, name })
      } else if (role === "user" && block.type === "tool_result") {
        const toolUseId = boundedText(block.tool_use_id, 200)
        if (toolUseId) {
          content.push({
            type: "tool_result",
            tool_use_id: toolUseId,
            content: redactEvaluationValue(block.content),
          })
        }
      }
    }
    if (content.length === 0) continue
    sanitized.push({
      type: entry.type,
      message: { role, content },
    })
  }
  return sanitized
}

const EVALUATION_SECRET_KEY_RE = /(?:^|_)(?:api_?key|access_?key|auth|credential|password|secret|token)(?:_|$)/i

function redactEvaluationValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeResponseText(value.slice(0, 16_000))
  if (Array.isArray(value)) return value.slice(0, 100).map(redactEvaluationValue)
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    EVALUATION_SECRET_KEY_RE.test(key) ? "[redacted]" : redactEvaluationValue(item),
  ]))
}

function boundedText(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : ""
}

function parseDistill(value: unknown): DistillPayload | null {
  if (!isRecord(value)) return null
  const requestId = boundedText(value.request_id, 160)
  const mode = boundedText(value.mode, 40)
  const correctInvestigationSteps = Array.isArray(value.correct_investigation_steps)
    ? value.correct_investigation_steps
        .map((step) => boundedText(step, 1_000))
        .filter(Boolean)
        .slice(0, 30)
    : []
  const correctConclusion = boundedText(value.correct_conclusion, 4_000)
  if (!requestId || !REQUEST_ID_PATTERN.test(requestId) || !DISTILL_MODES.has(mode)) return null
  if (mode === "corrective" && (correctInvestigationSteps.length === 0 || !correctConclusion)) {
    return null
  }
  return {
    requestId,
    mode: mode as DistillPayload["mode"],
    reviewUrl: boundedText(value.review_url, 500),
    distillLens: boundedText(value.distill_lens, 2_000),
    correctInvestigationSteps,
    correctConclusion,
    evidence: boundedText(value.evidence, 6_000),
    scope: boundedText(value.scope, 2_000),
  }
}

function distillMetadata(meta: LoopMeta): Record<string, unknown> | null {
  const value = meta.metadata?.answer_quality_distill
  return isRecord(value) ? value : null
}

function distillView(meta: LoopMeta, duplicate: boolean): DistillView | null {
  const data = distillMetadata(meta)
  if (!data) return null
  const requestId = boundedText(data.request_id, 160)
  const sourceLoopId = boundedText(data.source_loop_id, 160)
  const mode = boundedText(data.mode, 40)
  if (!requestId || !sourceLoopId || !DISTILL_MODES.has(mode)) return null
  return {
    request_id: requestId,
    source_loop_id: sourceLoopId,
    distill_loop_id: meta.id,
    distill_loop_url: `/loop/${meta.id}`,
    mode: mode as DistillPayload["mode"],
    status: boundedText(data.status, 40) || "running",
    error: boundedText(data.error, 1_000),
    duplicate,
  }
}

async function findDistill(requestId: string): Promise<DistillView | null> {
  const child = (await listLoops()).find(
    (loop) => boundedText(distillMetadata(loop)?.request_id, 160) === requestId,
  )
  return child ? distillView(child, true) : null
}

function buildDistillKickoff(payload: DistillPayload): string {
  const correction =
    payload.mode === "corrective"
      ? [
          "本次是纠错蒸馏。原诊断已被研发终审判定为不正确或不完整，以下人工结论优先于源对话中的错误结论。",
          `正确排查链路：\n${payload.correctInvestigationSteps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
          `正确结论：${payload.correctConclusion}`,
          payload.evidence ? `判断依据：${payload.evidence}` : "",
          payload.scope ? `适用范围：${payload.scope}` : "",
          "对照原诊断找出偏离点，修正文档、Skill、规则或工具使用方式；不要把单次故障详情泛化成通用规则。",
        ]
      : [
          "本次诊断已被研发终审确认正确。只沉淀可复用的排查顺序、证据标准、工具用法和适用边界；已有知识已覆盖时明确说明无需修改。",
          payload.distillLens ? `沉淀重点：${payload.distillLens}` : "",
        ]
  return [
    ...correction,
    payload.reviewUrl ? `答疑质量终审记录：${payload.reviewUrl}` : "",
    "通读 workdir/source/ 的源对话，按 distill loop 的 CLAUDE.md 产出并提交 review-ready 知识提案。禁止自动合并或直接推送知识主分支。",
  ]
    .filter(Boolean)
    .join("\n\n")
}

async function startDistill(sourceId: string, payload: DistillPayload): Promise<DistillView> {
  const existing = await findDistill(payload.requestId)
  if (existing) return existing
  const inFlight = pendingDistills.get(payload.requestId)
  if (inFlight) return { ...(await inFlight), duplicate: true }

  const started = (async () => {
    const source = await getLoop(sourceId)
    if (!source) throw new Error(`source loop ${sourceId} not found`)
    const metadata = {
      answer_quality_distill: {
        request_id: payload.requestId,
        source_loop_id: sourceId,
        mode: payload.mode,
        status: "running",
      },
    }
    const child = await distillLoop(sourceId, source.createdBy, metadata)
    getSession(child.id)
      .sendUserText(buildDistillKickoff(payload), "bypassPermissions", undefined, undefined, {
        authenticatedUserId: source.createdBy,
      })
      .then(async () => {
        await patchLoopMeta(child.id, {
          metadata: {
            ...child.metadata,
            answer_quality_distill: { ...metadata.answer_quality_distill, status: "completed" },
          },
        })
      })
      .catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message.slice(0, 1_000) : "distill failed"
        await patchLoopMeta(child.id, {
          metadata: {
            ...child.metadata,
            answer_quality_distill: {
              ...metadata.answer_quality_distill,
              status: "failed",
              error: message,
            },
          },
        })
      })
    return distillView(child, false)!
  })()
  pendingDistills.set(payload.requestId, started)
  try {
    return await started
  } finally {
    pendingDistills.delete(payload.requestId)
  }
}

export function buildAnswerQualityIntegration(
  options: AnswerQualityIntegrationOptions = {},
): Hono {
  const api = new Hono()
  const start = options.startDistill ?? startDistill
  const getDistill = options.getDistill ?? findDistill

  // DISABLED — slowest endpoint on the server, do not re-enable as-is.
  //
  // One week of SLS api-stats: 114 calls, 94 of them over the 1s slow
  // threshold (82%), which was 94 of the 100 slow requests logged server-wide
  // in that window. Cause: for EVERY turn in the page this read that loop's
  // whole messages.jsonl and JSON.parsed it, plus getLoopTrace() pulling all
  // of the loop's event rows (synchronous sqlite, so it blocks the event loop
  // for everyone), with no per-loop dedup and an unbounded Promise.all over up
  // to 100 turns.
  //
  // Worth knowing before re-enabling: that history was only ever used for
  // execution_status, and turnView() only falls back to it when turn.ok is
  // null — so on normal turns the whole read was thrown away. Make the history
  // lazy first, then this route can come back cheaply.
  //
  // api.get("/turns", async (c) => {
  //   const createdAfterRaw = c.req.query("created_after") ?? ""
  //   const createdBeforeRaw = c.req.query("created_before") ?? ""
  //   const createdAfter = new Date(createdAfterRaw)
  //   const createdBefore = new Date(createdBeforeRaw)
  //   if (!createdAfterRaw || Number.isNaN(createdAfter.getTime())) {
  //     return c.json({ error: "created_after must be an ISO timestamp" }, 400)
  //   }
  //   if (!createdBeforeRaw || Number.isNaN(createdBefore.getTime())) {
  //     return c.json({ error: "created_before must be an ISO timestamp" }, 400)
  //   }
  //   try {
  //     const page = listAnswerQualityTurns(
  //       createdAfter,
  //       createdBefore,
  //       c.req.query("after") ?? "",
  //       Number.parseInt(c.req.query("limit") ?? "100", 10) || 100,
  //     )
  //     const data = (await Promise.all(page.data.map(async (turn) => {
  //       const meta = await getLoop(turn.loopId)
  //       if (!meta || meta.metadata?.loop_kind === "distill") return null
  //       const history = await evaluationTurnHistory(turn.loopId, turn.turnId)
  //       return turnView(meta, turn, history)
  //     }))).filter(Boolean)
  //     return c.json({
  //       data,
  //       next_cursor: page.nextCursor,
  //       has_more: page.hasMore,
  //     })
  //   } catch (error) {
  //     if (error instanceof RangeError) return c.json({ error: error.message }, 400)
  //     throw error
  //   }
  // })

  api.get("/loops", async (c) => {
    const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "100", 10) || 100, 1), 100)
    const after = rawLoopId(c.req.query("after") ?? "")
    const createdAfterRaw = c.req.query("created_after") ?? ""
    const createdBeforeRaw = c.req.query("created_before") ?? ""
    const createdAfter = createdAfterRaw ? new Date(createdAfterRaw) : null
    const createdBefore = createdBeforeRaw ? new Date(createdBeforeRaw) : null
    if (createdAfter && Number.isNaN(createdAfter.getTime())) {
      return c.json({ error: "created_after must be an ISO timestamp" }, 400)
    }
    if (createdBefore && Number.isNaN(createdBefore.getTime())) {
      return c.json({ error: "created_before must be an ISO timestamp" }, 400)
    }
    if (createdAfter && createdBefore && createdBefore <= createdAfter) {
      return c.json({ error: "created_before must be later than created_after" }, 400)
    }

    let loops = (await listLoops()).filter(
      (loop) => loop.metadata?.loop_kind !== "distill"
        && createdInWindow(loop.createdAt, createdAfter, createdBefore),
    )
    if (after) {
      const cursorIndex = loops.findIndex((loop) => loop.id === after)
      if (cursorIndex < 0) {
        return c.json({ data: [], next_cursor: null, has_more: false, cursor_reset: true })
      }
      loops = loops.slice(cursorIndex + 1)
    }

    const page = loops.slice(0, limit)
    const data = await Promise.all(page.map(async (loop) => (
      loopView(loop, await evaluationHistory(loop.id))
    )))
    return c.json({
      data,
      next_cursor: page.length === limit && loops.length > limit ? page.at(-1)!.id : null,
      has_more: loops.length > limit,
    })
  })

  api.get("/latency/daily", (c) => {
    try {
      const now = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
      return c.json(getDailyTurnLatency(
        c.req.query("start_date") ?? now,
        c.req.query("end_date") ?? now,
      ))
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: error.message }, 400)
      throw error
    }
  })

  api.get("/latency/slow-turns", (c) => {
    try {
      const now = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
      const metric = c.req.query("metric") === "ttft" ? "ttft" : "ttlt"
      const limit = Number.parseInt(c.req.query("limit") ?? "5", 10) || 5
      return c.json({
        timezone: "Asia/Shanghai",
        metric,
        data: getSlowTurnLatency(
          c.req.query("start_date") ?? now,
          c.req.query("end_date") ?? now,
          metric,
          limit,
        ),
      })
    } catch (error) {
      if (error instanceof RangeError) return c.json({ error: error.message }, 400)
      throw error
    }
  })

  // DISABLED — slow API, do not re-enable as-is.
  //
  // GET /loops/:id returned ONE loop's entire sanitized transcript in a single
  // response: it read the full history (session or disk) and sanitized every
  // message, so its cost grew with loop length and long reused loops made it
  // the top entry in the server's slow-request log.
  //
  // Answer-quality review only ever needs one question plus its evidence, which
  // GET /loops/:id/turns/:turnId already returns at bounded cost. Callers now
  // get 404 here so nobody reaches for the whole-loop variant again. If a
  // whole-loop view is ever needed, add turn-level paging first.
  //
  // api.get("/loops/:id", async (c) => {
  //   const id = rawLoopId(c.req.param("id") ?? "")
  //   const meta = await getLoop(id)
  //   if (!meta) return c.json({ error: "not found" }, 404)
  //   const session = peekSession(id)
  //   const history = await evaluationHistory(id)
  //   return c.json({
  //     loop: loopView(meta, history),
  //     busy: session?.isBusy() ?? false,
  //     messages: sanitizeHistoryForEvaluation(history),
  //   })
  // })

  // DISABLED — turned off together with /turns and /loops/:id so the whole
  // read side of this integration is closed to callers.
  //
  // This one was the cheapest of the three (one week: 51 calls, none of them
  // over the slow threshold): a single history read plus one turn's worth of
  // sanitization. It is off by decision, not because of its own cost, so
  // restoring it is the natural first step if evidence collection comes back.
  //
  // api.get("/loops/:id/turns/:turnId", async (c) => {
  //   const id = rawLoopId(c.req.param("id") ?? "")
  //   const turnId = boundedText(c.req.param("turnId"), 160)
  //   const meta = await getLoop(id)
  //   const turn = turnId ? getAnswerQualityTurn(id, turnId) : null
  //   if (!meta || !turn) return c.json({ error: "not found" }, 404)
  //   const history = await evaluationTurnHistory(id, turnId)
  //   return c.json({
  //     loop: turnView(meta, turn, history),
  //     turn: {
  //       id: turn.turnId,
  //       started_at: turn.startedAt,
  //       ttft_ms: turn.ttftMs,
  //       ttlt_ms: turn.ttltMs,
  //       tool_calls: turn.toolCalls,
  //       tool_duration_ms: turn.toolDurationMs,
  //     },
  //     messages: sanitizeHistoryForEvaluation(history),
  //   })
  // })

  api.post("/loops/:id/distill", async (c) => {
    const id = rawLoopId(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return c.json({ error: "not found" }, 404)
    const payload = parseDistill(await c.req.json().catch(() => null))
    if (!payload) return c.json({ error: "invalid distill payload" }, 400)
    try {
      const result = await start(id, payload)
      return c.json(result, result.duplicate ? 200 : 201)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "distill failed"
      return c.json({ error: message }, /not found/i.test(message) ? 404 : 500)
    }
  })

  api.get("/distill/:requestId", async (c) => {
    const requestId = c.req.param("requestId") ?? ""
    if (!REQUEST_ID_PATTERN.test(requestId)) return c.json({ error: "invalid request id" }, 400)
    const result = await getDistill(requestId)
    return result ? c.json(result) : c.json({ error: "not found" }, 404)
  })

  return api
}
