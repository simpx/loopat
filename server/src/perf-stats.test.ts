import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import {
  PERF_STATS_INTERVAL_MS,
  createPerfStats,
  type EventLoopHistogram,
} from "./perf-stats"

class FakeEventLoopHistogram implements EventLoopHistogram {
  count = 0
  mean = 0
  max = 0
  enableCalls = 0
  disableCalls = 0
  resetCalls = 0
  percentiles = new Map<number, number>()

  percentile(value: number): number {
    return this.percentiles.get(value) ?? 0
  }

  reset(): void {
    this.resetCalls++
    this.count = 0
    this.mean = 0
    this.max = 0
    this.percentiles.clear()
  }

  enable(): boolean {
    this.enableCalls++
    return true
  }

  disable(): boolean {
    this.disableCalls++
    return true
  }
}

const memoryUsage = (): NodeJS.MemoryUsage => ({
  rss: 1_000,
  heapTotal: 800,
  heapUsed: 600,
  external: 200,
  arrayBuffers: 100,
})

describe("process-wide performance statistics", () => {
  test("aggregates all regular API paths into one latency histogram", async () => {
    let clock = 0
    const logs: string[] = []
    const eventLoopHistogram = new FakeEventLoopHistogram()
    const stats = createPerfStats({
      intervalMs: 0,
      slowApiThresholdMs: 100,
      eventLoopHistogram,
      now: () => clock,
      timestamp: () => "2026-08-16T00:00:00.000Z",
      cpuUsage: () => ({ user: 0, system: 0 }),
      memoryUsage,
      uptime: () => 10,
      commit: "test-commit",
      log: (line) => logs.push(line),
    })
    const app = new Hono()
    app.use("/api/*", stats.middleware)
    app.get("/api/fast", (c) => {
      clock += 50
      return c.text("fast")
    })
    app.get("/api/slow/:id", (c) => {
      clock += 150
      return c.text("slow")
    })

    await app.request("/api/fast")
    await app.request("/api/slow/loop-secret-id")

    const snapshot = stats.flush()
    expect(snapshot.api).toMatchObject({
      requests: 2,
      errors: 0,
      maxInFlight: 1,
      streamingRequests: 0,
      slow: {
        thresholdMs: 100,
        count: 1,
        rate: 0.5,
        meanMs: 150,
        maxMs: 150,
      },
    })
    expect(snapshot.api.latencyMs.count).toBe(2)
    expect(snapshot.api.latencyMs.mean).toBeCloseTo(100, 0)
    expect(snapshot.api.latencyMs.p95).toBeCloseTo(150, 0)
    expect(snapshot.api.latencyMs.max).toBeCloseTo(150, 0)
    expect(logs).toHaveLength(1)
    expect(logs[0]).not.toContain("/api/fast")
    expect(logs[0]).not.toContain("loop-secret-id")
  })

  test("tracks errors and the maximum number of in-flight requests", async () => {
    let clock = 0
    let entered = 0
    let releaseRequests!: () => void
    let observeBoth!: () => void
    const gate = new Promise<void>((resolve) => { releaseRequests = resolve })
    const bothEntered = new Promise<void>((resolve) => { observeBoth = resolve })
    const stats = createPerfStats({
      intervalMs: 0,
      eventLoopHistogram: new FakeEventLoopHistogram(),
      now: () => clock,
      cpuUsage: () => ({ user: 0, system: 0 }),
      memoryUsage,
      log: () => {},
    })
    const app = new Hono()
    app.use("/api/*", stats.middleware)
    app.get("/api/wait", async (c) => {
      entered++
      if (entered === 2) observeBoth()
      await gate
      clock += 10
      return c.text("ok")
    })
    app.get("/api/error", (c) => {
      clock += 5
      return c.text("failed", 500)
    })

    const first = app.request("/api/wait")
    const second = app.request("/api/wait")
    await bothEntered
    releaseRequests()
    await Promise.all([first, second])
    await app.request("/api/error")

    expect(stats.flush().api).toMatchObject({
      requests: 3,
      errors: 1,
      maxInFlight: 2,
    })
  })

  test("excludes event streams from request latency and slow counts", async () => {
    let clock = 0
    const stats = createPerfStats({
      intervalMs: 0,
      slowApiThresholdMs: 100,
      eventLoopHistogram: new FakeEventLoopHistogram(),
      now: () => clock,
      cpuUsage: () => ({ user: 0, system: 0 }),
      memoryUsage,
      log: () => {},
    })
    const app = new Hono()
    app.use("/api/*", stats.middleware)
    app.get("/api/events", () => {
      clock += 5_000
      return new Response("data: ready\n\n", {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      })
    })

    await app.request("/api/events")

    expect(stats.flush().api).toMatchObject({
      requests: 1,
      streamingRequests: 1,
      latencyMs: { count: 0 },
      slow: { count: 0, rate: 0 },
    })
  })

  test("reports and resets one actual runtime window", () => {
    let clock = 0
    let cpu = { user: 0, system: 0 }
    const logs: string[] = []
    const eventLoopHistogram = new FakeEventLoopHistogram()
    eventLoopHistogram.count = 3
    eventLoopHistogram.mean = 10_000_000
    eventLoopHistogram.max = 30_000_000
    eventLoopHistogram.percentiles.set(95, 20_000_000)
    eventLoopHistogram.percentiles.set(99, 29_000_000)
    eventLoopHistogram.percentiles.set(99.9, 30_000_000)
    const stats = createPerfStats({
      intervalMs: 0,
      eventLoopResolutionMs: 20,
      eventLoopHistogram,
      getLoadSnapshot: () => ({ sessions: 38, generating: 12 }),
      now: () => clock,
      timestamp: () => "2026-08-16T00:01:00.000Z",
      cpuUsage: () => cpu,
      memoryUsage,
      uptime: () => 86_400,
      commit: "37ff6bf3",
      log: (line) => logs.push(line),
    })

    stats.start()
    clock = 60_025
    cpu = { user: 1_000_000, system: 200_000 }
    const snapshot = stats.flush()

    expect(snapshot).toMatchObject({
      v: 1,
      kind: "perf-window",
      ts: "2026-08-16T00:01:00.000Z",
      windowMs: 60_025,
      uptimeSec: 86_400,
      commit: "37ff6bf3",
      eventLoopDelayMs: {
        resolutionMs: 20,
        count: 3,
        mean: 10,
        p95: 20,
        p99: 29,
        p999: 30,
        max: 30,
      },
      cpu: {
        userMs: 1_000,
        systemMs: 200,
        utilizationPercent: 2,
      },
      memory: {
        rssBytes: 1_000,
        heapUsedBytes: 600,
        externalBytes: 200,
      },
      load: { sessions: 38, generating: 12 },
    })
    expect(eventLoopHistogram.enableCalls).toBe(1)
    expect(eventLoopHistogram.resetCalls).toBe(1)
    expect(logs).toHaveLength(1)

    const empty = stats.flush()
    expect(empty.api.requests).toBe(0)
    expect(empty.eventLoopDelayMs.count).toBe(0)
    expect(logs).toHaveLength(2)

    stats.stop()
    stats.stop()
    expect(eventLoopHistogram.disableCalls).toBe(1)
  })

  test("uses a one-minute reporting interval by default", () => {
    expect(PERF_STATS_INTERVAL_MS).toBe(60_000)
  })
})
