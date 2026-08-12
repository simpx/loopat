import type { MiddlewareHandler } from "hono"

export const API_STATS_INTERVAL_MS = 30_000
export const DEFAULT_SLOW_API_THRESHOLD_MS = 1_000
const ANSWER_QUALITY_API_PREFIX = "/api/integrations/answer-quality"

export type ApiStatsSnapshot = {
  slowApi: Record<string, number>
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

function emptySnapshot(): ApiStatsSnapshot {
  return { slowApi: {}, answerQualityApi: {} }
}

function incrementPath(paths: Record<string, number>, path: string): void {
  paths[path] = (paths[path] ?? 0) + 1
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
    const flushed = snapshot
    snapshot = emptySnapshot()
    log(`[api]: ${JSON.stringify(flushed)}`)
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
      if (durationMs >= slowThresholdMs) incrementPath(snapshot.slowApi, path)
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
