import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { Hono } from "hono"

process.env.LOOPAT_HOME = `/tmp/loopat-answer-quality-${process.pid}`

const HOME = process.env.LOOPAT_HOME
const { buildAnswerQualityIntegration } = await import("../src/answer-quality-integration")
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
    ]
      .map(JSON.stringify)
      .join("\n") + "\n",
  )
}

beforeAll(async () => {
  await rm(HOME, { recursive: true, force: true })
  await seedLoop("loop-a", "alice", "2026-07-14T01:00:00.000Z")
  await seedLoop("loop-b", "bob", "2026-07-13T01:00:00.000Z")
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

  test("lists team loops instead of one token owner's loops", async () => {
    const response = await app.request("/api/integrations/answer-quality/loops?limit=1")
    expect(response.status).toBe(200)
    const body = (await response.json()) as any
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toMatchObject({ id: "loop-a", created_by: "alice" })
    expect(body).toMatchObject({ has_more: true, next_cursor: "loop-a" })

    const second = await app.request(
      `/api/integrations/answer-quality/loops?after=${body.next_cursor}`,
    )
    expect(((await second.json()) as any).data[0]).toMatchObject({ id: "loop-b", created_by: "bob" })

    const expiredWindow = await app.request(
      "/api/integrations/answer-quality/loops?after=loop-b&created_after=2026-07-14T00:00:00.000Z",
    )
    expect(expiredWindow.status).toBe(200)
    expect((await expiredWindow.json()) as any).toMatchObject({ data: [], has_more: false })

    const missingCursor = await app.request(
      "/api/integrations/answer-quality/loops?after=deleted-loop",
    )
    expect(await missingCursor.json()).toMatchObject({ cursor_reset: true, has_more: false })
  })

  test("returns persisted evidence history without private thinking", async () => {
    const response = await app.request("/api/integrations/answer-quality/loops/loop-a")
    const body = (await response.json()) as any
    expect(body.messages).toHaveLength(2)
    expect(JSON.stringify(body.messages)).not.toContain("private reasoning")
    expect(JSON.stringify(body.messages)).not.toContain("secret")
    expect(JSON.stringify(body.messages)).toContain("gateway timed out")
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
