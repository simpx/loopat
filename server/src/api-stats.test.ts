import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import {
  API_STATS_INTERVAL_MS,
  createApiStatsMiddleware,
} from "./api-stats"

describe("API statistics middleware", () => {
  test("logs slow paths and answer-quality access counts per window", async () => {
    let clock = 0
    const logs: string[] = []
    const stats = createApiStatsMiddleware({
      intervalMs: 0,
      slowThresholdMs: 100,
      now: () => clock,
      log: (line) => logs.push(line),
    })
    const app = new Hono()
    app.use("/api/*", stats.middleware)
    app.get("/api/slow", (c) => {
      clock += 100
      return c.text("slow")
    })
    app.get("/api/integrations/answer-quality/loops", (c) => c.json({ ok: true }))
    app.post("/api/integrations/answer-quality/distill/quality-review:1", (c) => c.json({ ok: true }))

    try {
      await app.request("/api/slow?source=test")
      await app.request("/api/integrations/answer-quality/loops")
      await app.request("/api/integrations/answer-quality/distill/quality-review:1", { method: "POST" })

      const flushed = stats.flush()
      expect(flushed).toEqual({
        slowApi: { "/api/slow": 1 },
        answerQualityApi: {
          "/api/integrations/answer-quality/loops": 1,
          "/api/integrations/answer-quality/distill/quality-review:1": 1,
        },
      })
      expect(logs).toEqual([`[api]: ${JSON.stringify(flushed)}`])
      expect(stats.flush()).toEqual({ slowApi: {}, answerQualityApi: {} })
    } finally {
      stats.stop()
    }
  })

  test("uses a 30-second reporting interval by default", () => {
    expect(API_STATS_INTERVAL_MS).toBe(30_000)
  })
})
