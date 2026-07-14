import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Hono } from "hono"

process.env.LOOPAT_HOME = `/tmp/loopat-birds-eye-${process.pid}`
process.env.LOOPAT_BIRDS_EYE_TOKEN = "test-birds-eye-service-token"

const HOME = process.env.LOOPAT_HOME
const { buildBirdsEyeIntegration } = await import("../src/birds-eye-integration")
const { loopDir, loopHistoryPath, loopMetaPath } = await import("../src/paths")

const app = new Hono()
app.route("/api/integrations/birds-eye/answer-quality", buildBirdsEyeIntegration())
const auth = { Authorization: `Bearer ${process.env.LOOPAT_BIRDS_EYE_TOKEN}` }

async function seedLoop(id: string, createdBy: string, createdAt: string): Promise<void> {
  await mkdir(loopDir(id), { recursive: true })
  await writeFile(
    loopMetaPath(id),
    JSON.stringify({ id, title: `Loop ${id}`, createdBy, createdAt }),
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
})

afterAll(async () => {
  await rm(HOME, { recursive: true, force: true })
})

describe("Birds Eye answer-quality integration", () => {
  test("requires the dedicated service token", async () => {
    const response = await app.request("/api/integrations/birds-eye/answer-quality/loops")
    expect(response.status).toBe(401)
  })

  test("lists team loops instead of one token owner's loops", async () => {
    const response = await app.request(
      "/api/integrations/birds-eye/answer-quality/loops?limit=1",
      { headers: auth },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as any
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toMatchObject({ id: "loop-a", created_by: "alice" })
    expect(body).toMatchObject({ has_more: true, next_cursor: "loop-a" })

    const second = await app.request(
      `/api/integrations/birds-eye/answer-quality/loops?after=${body.next_cursor}`,
      { headers: auth },
    )
    expect(((await second.json()) as any).data[0]).toMatchObject({ id: "loop-b", created_by: "bob" })

    const expiredWindow = await app.request(
      "/api/integrations/birds-eye/answer-quality/loops?after=loop-b&created_after=2026-07-14T00:00:00.000Z",
      { headers: auth },
    )
    expect(expiredWindow.status).toBe(200)
    expect((await expiredWindow.json()) as any).toMatchObject({ data: [], has_more: false })

    const missingCursor = await app.request(
      "/api/integrations/birds-eye/answer-quality/loops?after=deleted-loop",
      { headers: auth },
    )
    expect(await missingCursor.json()).toMatchObject({ cursor_reset: true, has_more: false })
  })

  test("returns persisted evidence history without private thinking", async () => {
    const response = await app.request(
      "/api/integrations/birds-eye/answer-quality/loops/loop-a",
      { headers: auth },
    )
    const body = (await response.json()) as any
    expect(body.messages).toHaveLength(2)
    expect(JSON.stringify(body.messages)).not.toContain("private reasoning")
    expect(JSON.stringify(body.messages)).not.toContain("secret")
    expect(JSON.stringify(body.messages)).toContain("gateway timed out")
  })

  test("stores feedback idempotently and rejects conflicting reuse", async () => {
    const payload = {
      feedback_id: "birds-eye:42:1",
      outcome: "diagnosis_failure",
      diagnosis_verdict: "missed",
      diagnosis_component: "gateway",
      root_cause: "instance unavailable",
      comment: "confirmed by owner",
      reviewer: "alice",
      reviewed_at: "2026-07-14T02:00:00.000Z",
      source_url: "https://modelboard.example/answer-quality",
    }
    const url = "/api/integrations/birds-eye/answer-quality/loops/loop-a/feedback"
    const first = await app.request(url, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    expect(first.status).toBe(201)

    const duplicate = await app.request(url, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    expect(duplicate.status).toBe(200)
    expect((await duplicate.json()).duplicate).toBe(true)

    const conflict = await app.request(url, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ ...payload, root_cause: "different" }),
    })
    expect(conflict.status).toBe(409)

    const stored = JSON.parse(
      await readFile(join(loopDir("loop-a"), "quality-feedback", "birds-eye:42:1.json"), "utf8"),
    )
    expect(stored).toMatchObject({ schema_version: 1, loop_id: "loop-a", ...payload })
  })
})
