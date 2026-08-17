import { createHistogram, monitorEventLoopDelay, performance } from "node:perf_hooks"
import type { MiddlewareHandler } from "hono"

export const PERF_STATS_INTERVAL_MS = 60_000
export const DEFAULT_SLOW_API_THRESHOLD_MS = 1_000
export const DEFAULT_EVENT_LOOP_RESOLUTION_MS = 20

const NANOSECONDS_PER_MILLISECOND = 1_000_000

export type PerfHistogram = {
  readonly count: number
  readonly mean: number
  readonly max: number
  percentile(percentile: number): number
  reset(): void
}

export type EventLoopHistogram = PerfHistogram & {
  enable(): boolean
  disable(): boolean
}

export type PerfLoadSnapshot = {
  sessions: number
  generating: number
}

export type PerfLatencySummary = {
  count: number
  mean: number
  p95: number
  p99: number
  max: number
}

export type PerfSnapshot = {
  v: 1
  kind: "perf-window"
  ts: string
  windowMs: number
  pid: number
  uptimeSec: number
  bunVersion: string
  commit: string
  api: {
    requests: number
    errors: number
    maxInFlight: number
    streamingRequests: number
    latencyMs: PerfLatencySummary
    slow: {
      thresholdMs: number
      count: number
      rate: number
      meanMs: number
      maxMs: number
    }
  }
  eventLoopDelayMs: PerfLatencySummary & {
    resolutionMs: number
    p999: number
  }
  cpu: {
    userMs: number
    systemMs: number
    utilizationPercent: number
  }
  memory: {
    rssBytes: number
    heapUsedBytes: number
    externalBytes: number
  }
  load: PerfLoadSnapshot
}

export type PerfStatsOptions = {
  intervalMs?: number
  slowApiThresholdMs?: number
  eventLoopResolutionMs?: number
  getLoadSnapshot?: () => PerfLoadSnapshot
  now?: () => number
  timestamp?: () => string
  cpuUsage?: () => NodeJS.CpuUsage
  memoryUsage?: () => NodeJS.MemoryUsage
  uptime?: () => number
  log?: (line: string) => void
  eventLoopHistogram?: EventLoopHistogram
  requestHistogram?: PerfHistogram & { record(value: number): void }
  commit?: string
}

export type PerfStats = {
  middleware: MiddlewareHandler
  start: () => void
  flush: () => PerfSnapshot
  stop: () => void
}

function configuredPositiveNumber(name: string, fallback: number): number {
  const configured = Number(process.env[name])
  return Number.isFinite(configured) && configured > 0 ? configured : fallback
}

function round(value: number, digits = 2): number {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function nanosecondsToMilliseconds(value: number): number {
  return value / NANOSECONDS_PER_MILLISECOND
}

function summarizeHistogram(histogram: PerfHistogram): PerfLatencySummary {
  if (histogram.count === 0) {
    return { count: 0, mean: 0, p95: 0, p99: 0, max: 0 }
  }
  return {
    count: histogram.count,
    mean: round(nanosecondsToMilliseconds(histogram.mean)),
    p95: round(nanosecondsToMilliseconds(histogram.percentile(95))),
    p99: round(nanosecondsToMilliseconds(histogram.percentile(99))),
    max: round(nanosecondsToMilliseconds(histogram.max)),
  }
}

function isStreamingResponse(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") ?? false
}

/**
 * Collect one low-cardinality, process-wide performance window.
 * API paths and request identities are deliberately excluded.
 */
export function createPerfStats(options: PerfStatsOptions = {}): PerfStats {
  const intervalMs = options.intervalMs
    ?? configuredPositiveNumber("LOOPAT_PERF_INTERVAL_MS", PERF_STATS_INTERVAL_MS)
  const slowApiThresholdMs = options.slowApiThresholdMs
    ?? configuredPositiveNumber("LOOPAT_PERF_SLOW_API_THRESHOLD_MS", DEFAULT_SLOW_API_THRESHOLD_MS)
  const eventLoopResolutionMs = options.eventLoopResolutionMs
    ?? configuredPositiveNumber("LOOPAT_PERF_EVENT_LOOP_RESOLUTION_MS", DEFAULT_EVENT_LOOP_RESOLUTION_MS)
  const now = options.now ?? (() => performance.now())
  const timestamp = options.timestamp ?? (() => new Date().toISOString())
  const cpuUsage = options.cpuUsage ?? (() => process.cpuUsage())
  const memoryUsage = options.memoryUsage ?? (() => process.memoryUsage())
  const uptime = options.uptime ?? (() => process.uptime())
  const log = options.log ?? ((line: string) => console.log(line))
  const getLoadSnapshot = options.getLoadSnapshot ?? (() => ({ sessions: 0, generating: 0 }))
  const requestHistogram = options.requestHistogram ?? createHistogram()
  // Bun 1.3.x returns a process-wide singleton here. This module must remain
  // the sole owner of enable, reset, and disable in the server process.
  const eventLoopHistogram = options.eventLoopHistogram
    ?? monitorEventLoopDelay({ resolution: eventLoopResolutionMs })
  const commit = options.commit
    ?? process.env.LOOPAT_COMMIT
    ?? process.env.GIT_COMMIT
    ?? "unknown"

  let started = false
  let timer: ReturnType<typeof setInterval> | undefined
  let windowStartedAt = now()
  let previousCpuUsage = cpuUsage()
  let requests = 0
  let errors = 0
  let inFlight = 0
  let maxInFlight = 0
  let streamingRequests = 0
  let slowCount = 0
  let slowDurationMs = 0
  let slowMaxDurationMs = 0

  const middleware: MiddlewareHandler = async (c, next) => {
    const startedAt = now()
    let failed = false
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await next()
    } catch (error) {
      failed = true
      throw error
    } finally {
      inFlight--
      requests++
      if (failed || c.res.status >= 500) errors++

      if (isStreamingResponse(c.res)) {
        streamingRequests++
      } else {
        const durationMs = Math.max(0, now() - startedAt)
        requestHistogram.record(Math.max(1, Math.round(durationMs * NANOSECONDS_PER_MILLISECOND)))
        if (durationMs >= slowApiThresholdMs) {
          slowCount++
          slowDurationMs += durationMs
          slowMaxDurationMs = Math.max(slowMaxDurationMs, durationMs)
        }
      }
    }
  }

  const flush = (): PerfSnapshot => {
    const endedAt = now()
    const windowMs = Math.max(1, endedAt - windowStartedAt)
    const currentCpuUsage = cpuUsage()
    const userMicros = Math.max(0, currentCpuUsage.user - previousCpuUsage.user)
    const systemMicros = Math.max(0, currentCpuUsage.system - previousCpuUsage.system)
    const memory = memoryUsage()
    let load: PerfLoadSnapshot
    try {
      load = getLoadSnapshot()
    } catch {
      load = { sessions: 0, generating: 0 }
    }

    const apiLatency = summarizeHistogram(requestHistogram)
    const eventLoopDelay = summarizeHistogram(eventLoopHistogram)
    const snapshot: PerfSnapshot = {
      v: 1,
      kind: "perf-window",
      ts: timestamp(),
      windowMs: round(windowMs),
      pid: process.pid,
      uptimeSec: Math.round(uptime()),
      bunVersion: (process.versions as Record<string, string | undefined>).bun ?? "unknown",
      commit,
      api: {
        requests,
        errors,
        maxInFlight,
        streamingRequests,
        latencyMs: apiLatency,
        slow: {
          thresholdMs: slowApiThresholdMs,
          count: slowCount,
          rate: apiLatency.count > 0 ? round(slowCount / apiLatency.count, 6) : 0,
          meanMs: slowCount > 0 ? round(slowDurationMs / slowCount) : 0,
          maxMs: round(slowMaxDurationMs),
        },
      },
      eventLoopDelayMs: {
        resolutionMs: eventLoopResolutionMs,
        ...eventLoopDelay,
        p999: eventLoopHistogram.count > 0
          ? round(nanosecondsToMilliseconds(eventLoopHistogram.percentile(99.9)))
          : 0,
      },
      cpu: {
        userMs: round(userMicros / 1_000),
        systemMs: round(systemMicros / 1_000),
        utilizationPercent: round(((userMicros + systemMicros) / 1_000 / windowMs) * 100),
      },
      memory: {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        externalBytes: memory.external,
      },
      load,
    }

    requestHistogram.reset()
    eventLoopHistogram.reset()
    requests = 0
    errors = 0
    maxInFlight = inFlight
    streamingRequests = 0
    slowCount = 0
    slowDurationMs = 0
    slowMaxDurationMs = 0
    previousCpuUsage = currentCpuUsage
    windowStartedAt = endedAt
    log(`[perf]: ${JSON.stringify(snapshot)}`)
    return snapshot
  }

  const start = () => {
    if (started) return
    started = true
    windowStartedAt = now()
    previousCpuUsage = cpuUsage()
    eventLoopHistogram.enable()
    if (intervalMs > 0) {
      timer = setInterval(flush, intervalMs)
      if (typeof (timer as any).unref === "function") (timer as any).unref()
    }
  }

  const stop = () => {
    if (!started) return
    started = false
    if (timer) clearInterval(timer)
    timer = undefined
    eventLoopHistogram.disable()
  }

  return { middleware, start, flush, stop }
}
