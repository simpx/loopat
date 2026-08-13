import type { MiddlewareHandler } from "hono"

export const API_STATS_INTERVAL_MS = 30_000
export const DEFAULT_SLOW_API_THRESHOLD_MS = 1_000
const ANSWER_QUALITY_API_PREFIX = "/api/integrations/answer-quality"

export type SlowApiAggregate = {
  method: string
  path: string
  count: number
  avgDurationMs: number
}

export type ApiStatsSnapshot = {
  slowApi: Record<string, SlowApiAggregate>
  answerQualityApi: Record<string, number>
}

type MutableApiStatsSnapshot = {
  slowApi: Record<string, Omit<SlowApiAggregate, "avgDurationMs"> & { totalDurationMs: number }>
  answerQualityApi: Record<string, number>
}

export type ApiStatsMiddlewareOptions = {
  intervalMs?: number
  slowThresholdMs?: number
  now?: () => number
  log?: (line: string) => void
}

export type ApiStatsMiddleware = {
  middleware: MiddlewareHandler
  flush: () => ApiStatsSnapshot
  stop: () => void
}

function emptySnapshot(): MutableApiStatsSnapshot {
  return { slowApi: {}, answerQualityApi: {} }
}

function incrementPath(paths: Record<string, number>, path: string): void {
  paths[path] = (paths[path] ?? 0) + 1
}

function recordSlowApi(
  paths: MutableApiStatsSnapshot["slowApi"],
  method: string,
  path: string,
  durationMs: number,
): void {
  const key = `${method} ${path}`
  const current = paths[key]
  if (current) {
    current.count++
    current.totalDurationMs += durationMs
    return
  }
  paths[key] = { method, path, count: 1, totalDurationMs: durationMs }
}

function finalizeSnapshot(snapshot: MutableApiStatsSnapshot): ApiStatsSnapshot {
  const slowApi: Record<string, SlowApiAggregate> = {}
  for (const [key, aggregate] of Object.entries(snapshot.slowApi)) {
    slowApi[key] = {
      method: aggregate.method,
      path: aggregate.path,
      count: aggregate.count,
      avgDurationMs: Math.round((aggregate.totalDurationMs / aggregate.count) * 100) / 100,
    }
  }
  return { slowApi, answerQualityApi: snapshot.answerQualityApi }
}

function isAnswerQualityPath(path: string): boolean {
  return path === ANSWER_QUALITY_API_PREFIX || path.startsWith(`${ANSWER_QUALITY_API_PREFIX}/`)
}

/**
 * Create the API statistics middleware and its interval-based log lifecycle.
 * The default threshold treats requests taking at least one second as slow.
 */
export function createApiStatsMiddleware(options: ApiStatsMiddlewareOptions = {}): ApiStatsMiddleware {
  const now = options.now ?? (() => Date.now())
  const slowThresholdMs = options.slowThresholdMs ?? DEFAULT_SLOW_API_THRESHOLD_MS
  const log = options.log ?? ((line: string) => console.log(line))
  let snapshot = emptySnapshot()

  const flush = (): ApiStatsSnapshot => {
    const flushed = finalizeSnapshot(snapshot)
    snapshot = emptySnapshot()
    if (Object.keys(flushed.slowApi).length > 0) {
      log(`[api]: ${JSON.stringify(flushed)}`)
    }
    return flushed
  }

  const intervalMs = options.intervalMs ?? API_STATS_INTERVAL_MS
  const timer = intervalMs > 0 ? setInterval(flush, intervalMs) : undefined
  if (timer && typeof (timer as any).unref === "function") (timer as any).unref()

  const middleware: MiddlewareHandler = async (c, next) => {
    const startedAt = now()
    try {
      await next()
    } finally {
      const path = c.req.path
      if (isAnswerQualityPath(path)) incrementPath(snapshot.answerQualityApi, path)

      const durationMs = Math.max(0, now() - startedAt)
      if (durationMs >= slowThresholdMs) {
        recordSlowApi(snapshot.slowApi, c.req.method.toUpperCase(), path, durationMs)
      }
    }
  }

  return {
    middleware,
    flush,
    stop: () => {
      if (timer) clearInterval(timer)
    },
  }
}
