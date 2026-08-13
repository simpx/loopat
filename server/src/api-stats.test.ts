import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import {
  API_STATS_INTERVAL_MS,
  createApiStatsMiddleware,
} from "./api-stats"

describe("API statistics middleware", () => {
  test("aggregates slow requests by method and path with average duration", async () => {
    let clock = 0
    let getDuration = 100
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
      clock += getDuration
      getDuration += 100
      return c.text("slow")
    })
    app.post("/api/slow", (c) => {
      clock += 300
      return c.text("slow")
    })
    app.get("/api/integrations/answer-quality/loops", (c) => c.json({ ok: true }))

    try {
      await app.request("/api/slow?source=test")
      await app.request("/api/slow")
      await app.request("/api/slow", { method: "POST" })
      await app.request("/api/integrations/answer-quality/loops")

      const flushed = stats.flush()
      expect(flushed).toEqual({
        slowApi: {
          "GET /api/slow": {
            method: "GET",
            path: "/api/slow",
            count: 2,
            avgDurationMs: 150,
          },
          "POST /api/slow": {
            method: "POST",
            path: "/api/slow",
            count: 1,
            avgDurationMs: 300,
          },
        },
        answerQualityApi: {
          "/api/integrations/answer-quality/loops": 1,
        },
      })
      expect(logs).toEqual([`[api]: ${JSON.stringify(flushed)}`])
      expect(stats.flush()).toEqual({ slowApi: {}, answerQualityApi: {} })
      expect(logs).toHaveLength(1)
    } finally {
      stats.stop()
    }
  })

  test("does not log a window without slow requests", async () => {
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
    app.get("/api/fast", (c) => {
      clock += 99
      return c.text("fast")
    })
    app.get("/api/integrations/answer-quality/loops", (c) => c.json({ ok: true }))

    try {
      await app.request("/api/fast")
      await app.request("/api/integrations/answer-quality/loops")

      expect(stats.flush()).toEqual({
        slowApi: {},
        answerQualityApi: { "/api/integrations/answer-quality/loops": 1 },
      })
      expect(logs).toEqual([])
    } finally {
      stats.stop()
    }
  })

  test("uses a 30-second reporting interval by default", () => {
    expect(API_STATS_INTERVAL_MS).toBe(30_000)
  })
})
