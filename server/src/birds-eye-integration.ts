import { timingSafeEqual } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Hono, type MiddlewareHandler } from "hono"

import { getLoop, listLoops } from "./loops"
import { loopDir } from "./paths"
import { peekSession, readHistoryFromDisk } from "./session"

const LOOP_PREFIX = "loop_"
const FEEDBACK_ID_PATTERN = /^[A-Za-z0-9._:-]+$/
const OUTCOMES = new Set(["diagnosis_success", "diagnosis_failure", "needs_evidence"])
const VERDICTS = new Set(["located", "partially_located", "missed", "unverifiable"])

type IntegrationVariables = { birdsEyeService: true }

interface FeedbackPayload {
  feedback_id: string
  outcome: string
  diagnosis_verdict: string
  diagnosis_component: string
  root_cause: string
  comment: string
  reviewer: string
  reviewed_at: string
  source_url: string
}

function rawLoopId(value: string): string {
  return value.startsWith(LOOP_PREFIX) ? value.slice(LOOP_PREFIX.length) : value
}

function bearerToken(value: string | undefined): string {
  return value?.startsWith("Bearer ") ? value.slice("Bearer ".length).trim() : ""
}

function equalSecret(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
}

const requireBirdsEyeService: MiddlewareHandler<{ Variables: IntegrationVariables }> = async (
  c,
  next,
) => {
  const expected = process.env.LOOPAT_BIRDS_EYE_TOKEN?.trim() ?? ""
  if (!expected) {
    return c.json({ error: "Birds Eye integration is not configured" }, 503)
  }
  if (!equalSecret(bearerToken(c.req.header("authorization")), expected)) {
    return c.json({ error: "unauthorized" }, 401)
  }
  c.set("birdsEyeService", true)
  await next()
}

function loopView(meta: Awaited<ReturnType<typeof getLoop>> & {}): Record<string, unknown> {
  return {
    id: meta.id,
    api_id: `${LOOP_PREFIX}${meta.id}`,
    title: meta.title,
    created_at: meta.createdAt,
    created_by: meta.createdBy,
    archived: meta.archived === true,
    profiles: meta.config?.profiles ?? [],
    repo: meta.repo ?? null,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Remove system events and private thinking while retaining user text, final
 * assistant text, tool calls and tool results needed for evidence review. */
export function sanitizeHistoryForEvaluation(messages: unknown[]): unknown[] {
  const sanitized: unknown[] = []
  for (const entry of messages) {
    if (!isRecord(entry) || !["user", "assistant", "result"].includes(String(entry.type))) continue
    if (entry.type === "result") {
      const result = boundedText(entry.result, 16_000)
      if (result) sanitized.push({ type: "result", result })
      continue
    }
    if (!isRecord(entry.message)) continue
    const role = entry.message.role
    if (role !== "user" && role !== "assistant") continue
    const rawContent = entry.message.content
    if (typeof rawContent === "string") {
      sanitized.push({ type: entry.type, message: { role, content: rawContent.slice(0, 16_000) } })
      continue
    }
    if (!Array.isArray(rawContent)) continue
    const content: unknown[] = []
    for (const block of rawContent) {
      if (!isRecord(block)) continue
      if (block.type === "text") {
        const text = boundedText(block.text, 16_000)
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
            content: block.content,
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

function boundedText(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : ""
}

function parseFeedback(value: unknown): FeedbackPayload | null {
  if (!isRecord(value)) return null
  const feedbackId = boundedText(value.feedback_id, 160)
  const outcome = boundedText(value.outcome, 40)
  const verdict = boundedText(value.diagnosis_verdict, 40)
  const reviewedAt = boundedText(value.reviewed_at, 80)
  if (
    !feedbackId ||
    !FEEDBACK_ID_PATTERN.test(feedbackId) ||
    !OUTCOMES.has(outcome) ||
    !VERDICTS.has(verdict) ||
    !reviewedAt ||
    Number.isNaN(new Date(reviewedAt).getTime())
  ) {
    return null
  }
  return {
    feedback_id: feedbackId,
    outcome,
    diagnosis_verdict: verdict,
    diagnosis_component: boundedText(value.diagnosis_component, 500),
    root_cause: boundedText(value.root_cause, 2_000),
    comment: boundedText(value.comment, 4_000),
    reviewer: boundedText(value.reviewer, 120),
    reviewed_at: reviewedAt,
    source_url: boundedText(value.source_url, 500),
  }
}

export function buildBirdsEyeIntegration(): Hono<{ Variables: IntegrationVariables }> {
  const api = new Hono<{ Variables: IntegrationVariables }>()
  api.use("*", requireBirdsEyeService)

  api.get("/loops", async (c) => {
    const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "100", 10) || 100, 1), 100)
    const after = rawLoopId(c.req.query("after") ?? "")
    const createdAfterRaw = c.req.query("created_after") ?? ""
    const createdAfter = createdAfterRaw ? new Date(createdAfterRaw) : null
    if (createdAfter && Number.isNaN(createdAfter.getTime())) {
      return c.json({ error: "created_after must be an ISO timestamp" }, 400)
    }

    let loops = await listLoops()
    if (after) {
      const cursorIndex = loops.findIndex((loop) => loop.id === after)
      if (cursorIndex < 0) {
        return c.json({ data: [], next_cursor: null, has_more: false, cursor_reset: true })
      }
      loops = loops.slice(cursorIndex + 1)
    }
    if (createdAfter) loops = loops.filter((loop) => new Date(loop.createdAt) >= createdAfter)

    const page = loops.slice(0, limit)
    return c.json({
      data: page.map(loopView),
      next_cursor: page.length === limit && loops.length > limit ? page.at(-1)!.id : null,
      has_more: loops.length > limit,
    })
  })

  api.get("/loops/:id", async (c) => {
    const id = rawLoopId(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return c.json({ error: "not found" }, 404)
    const session = peekSession(id)
    const history = session ? await session.getHistory() : await readHistoryFromDisk(id)
    return c.json({
      loop: loopView(meta),
      busy: session?.isBusy() ?? false,
      messages: sanitizeHistoryForEvaluation(history),
    })
  })

  api.put("/loops/:id/feedback", async (c) => {
    const id = rawLoopId(c.req.param("id") ?? "")
    const meta = await getLoop(id)
    if (!meta) return c.json({ error: "not found" }, 404)
    const feedback = parseFeedback(await c.req.json().catch(() => null))
    if (!feedback) return c.json({ error: "invalid feedback payload" }, 400)

    const feedbackDir = join(loopDir(id), "quality-feedback")
    const target = join(feedbackDir, `${feedback.feedback_id}.json`)
    const record = { schema_version: 1, loop_id: id, ...feedback }
    await mkdir(feedbackDir, { recursive: true })

    if (existsSync(target)) {
      const existing = JSON.parse(await readFile(target, "utf8")) as unknown
      if (JSON.stringify(existing) !== JSON.stringify(record)) {
        return c.json({ error: "feedback_id already exists with different content" }, 409)
      }
      return c.json({ ok: true, duplicate: true })
    }

    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" })
    await rename(temporary, target)
    return c.json({ ok: true, duplicate: false }, 201)
  })

  return api
}
