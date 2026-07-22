import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { Hono } from "hono"

process.env.LOOPAT_HOME = `/tmp/loopat-answer-quality-${process.pid}`

const HOME = process.env.LOOPAT_HOME
const { buildAnswerQualityIntegration, executionStatus } = await import(
  "../src/answer-quality-integration"
)
const { loopDir, loopHistoryPath, loopMetaPath } = await import("../src/paths")

const distillRequests: Array<{ sourceId: string; payload: any }> = []
const app = new Hono()
app.route(
  "/api/integrations/answer-quality",
  buildAnswerQualityIntegration({
    startDistill: async (sourceId, payload) => {
      distillRequests.push({ sourceId, payload })
      return {
        request_id: payload.requestId,
        source_loop_id: sourceId,
        distill_loop_id: "distill-child",
        distill_loop_url: "/loop/distill-child",
        mode: payload.mode,
        status: "running",
        error: "",
        duplicate: false,
      }
    },
    getDistill: async (requestId) => ({
      request_id: requestId,
      source_loop_id: "loop-a",
      distill_loop_id: "distill-child",
      distill_loop_url: "/loop/distill-child",
      mode: "corrective",
      status: "completed",
      error: "",
      duplicate: true,
    }),
  }),
)
async function seedLoop(
  id: string,
  createdBy: string,
  createdAt: string,
  metadata?: Record<string, unknown>,
  result: Record<string, unknown> = {
    type: "result", subtype: "success", is_error: false, result: "gateway timed out",
  },
): Promise<void> {
  await mkdir(loopDir(id), { recursive: true })
  await writeFile(
    loopMetaPath(id),
    JSON.stringify({ id, title: `Loop ${id}`, createdBy, createdAt, metadata }),
  )
  await writeFile(
    loopHistoryPath(id),
    [
      { type: "user", message: { role: "user", content: "why timeout" } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private reasoning" },
            { type: "tool_use", id: "trace-1", name: "query_trace", input: { token: "secret" } },
            { type: "text", text: "gateway timed out" },
          ],
        },
      },
      result,
    ]
      .map(JSON.stringify)
      .join("\n") + "\n",
  )
}

beforeAll(async () => {
  await rm(HOME, { recursive: true, force: true })
  await seedLoop("loop-a", "alice", "2026-07-14T01:00:00.000Z", {
    a2a_context_id: "ctx_a",
    a2a_token_id: "tok_internal",
  })
  await seedLoop("loop-b", "bob", "2026-07-13T01:00:00.000Z", undefined, {
    type: "result", subtype: "error_during_execution", is_error: true,
    result: "request rejected",
  })
  await seedLoop("distill-loop", "alice", "2026-07-15T01:00:00.000Z", {
    loop_kind: "distill",
  })
})

afterAll(async () => {
  await rm(HOME, { recursive: true, force: true })
})

describe("Answer-quality feedback integration", () => {
  test("allows internal calls without a service token", async () => {
    const response = await app.request("/api/integrations/answer-quality/loops")
    expect(response.status).toBe(200)
  })

  test("returns daily turn latency without exposing raw events", async () => {
    const response = await app.request(
      "/api/integrations/answer-quality/latency/daily?start_date=2026-07-14&end_date=2026-07-15",
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      timezone: "Asia/Shanghai",
      startDate: "2026-07-14",
      endDate: "2026-07-15",
      data: [{ date: "2026-07-14" }, { date: "2026-07-15" }],
    })

    const invalid = await app.request(
      "/api/integrations/answer-quality/latency/daily?start_date=2026-07-16&end_date=2026-07-15",
    )
    expect(invalid.status).toBe(400)
  })

  test("returns a bounded slow-turn investigation view", async () => {
    const response = await app.request(
      "/api/integrations/answer-quality/latency/slow-turns?start_date=2026-07-14&end_date=2026-07-15&metric=ttft&limit=3",
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      timezone: "Asia/Shanghai",
      metric: "ttft",
      data: expect.any(Array),
    })
  })

  test("lists team loops instead of one token owner's loops", async () => {
    const response = await app.request("/api/integrations/answer-quality/loops?limit=1")
    expect(response.status).toBe(200)
    const body = (await response.json()) as any
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toMatchObject({
      id: "loop-a", created_by: "alice", source_type: "a2a", a2a_token_id: "tok_internal", execution_status: "success",
    })
    expect(body).toMatchObject({ has_more: true, next_cursor: "loop-a" })

    const second = await app.request(
      `/api/integrations/answer-quality/loops?after=${body.next_cursor}`,
    )
    expect(((await second.json()) as any).data[0]).toMatchObject({
      id: "loop-b", created_by: "bob", source_type: "other", execution_status: "failed",
    })

    const expiredWindow = await app.request(
      "/api/integrations/answer-quality/loops?after=loop-b&created_after=2026-07-14T00:00:00.000Z",
    )
    expect(expiredWindow.status).toBe(200)
    expect((await expiredWindow.json()) as any).toMatchObject({ data: [], has_more: false })

    const boundedWindow = await app.request(
      "/api/integrations/answer-quality/loops?created_after=2026-07-14T00:00:00.000Z&created_before=2026-07-14T02:00:00.000Z",
    )
    expect(boundedWindow.status).toBe(200)
    expect(((await boundedWindow.json()) as any).data.map((item: any) => item.id)).toEqual(["loop-a"])

    const invalidWindow = await app.request(
      "/api/integrations/answer-quality/loops?created_after=2026-07-14T02:00:00.000Z&created_before=2026-07-14T00:00:00.000Z",
    )
    expect(invalidWindow.status).toBe(400)

    const missingCursor = await app.request(
      "/api/integrations/answer-quality/loops?after=deleted-loop",
    )
    expect(await missingCursor.json()).toMatchObject({ cursor_reset: true, has_more: false })
  })

  test("returns persisted evidence history without private thinking", async () => {
    const response = await app.request("/api/integrations/answer-quality/loops/loop-a")
    const body = (await response.json()) as any
    expect(body.loop).toMatchObject({ source_type: "a2a", execution_status: "success" })
    expect(body.messages).toHaveLength(3)
    expect(JSON.stringify(body.messages)).not.toContain("private reasoning")
    expect(JSON.stringify(body.messages)).not.toContain("secret")
    expect(JSON.stringify(body.messages)).toContain("gateway timed out")
  })

  test("treats a final-turn error followed by a synthetic result as failed", () => {
    expect(executionStatus([
      { type: "user", message: { role: "user", content: "diagnose" } },
      { type: "error", message: "provider request failed" },
      { type: "result" },
    ])).toBe("failed")
  })

  test("starts corrective distill without storing a feedback record", async () => {
    const payload = {
      request_id: "quality-review:42:1",
      mode: "corrective",
      correct_investigation_steps: ["query gateway trace", "check instance version"],
      correct_conclusion: "instance version mismatch",
      evidence: "trace and deployment record",
      review_url: "https://modelboard.example/answer-quality",
    }
    const url = "/api/integrations/answer-quality/loops/loop-a/distill"
    const first = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    expect(first.status).toBe(201)
    expect(await first.json()).toMatchObject({
      request_id: "quality-review:42:1",
      distill_loop_id: "distill-child",
      mode: "corrective",
    })
    expect(distillRequests).toEqual([
      {
        sourceId: "loop-a",
        payload: expect.objectContaining({
          requestId: "quality-review:42:1",
          correctConclusion: "instance version mismatch",
        }),
      },
    ])

    const invalid = await app.request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, correct_investigation_steps: [] }),
    })
    expect(invalid.status).toBe(400)

    const status = await app.request("/api/integrations/answer-quality/distill/quality-review:42:1")
    expect(await status.json()).toMatchObject({ status: "completed", duplicate: true })
  })
})
