import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { appendFile, readFile } from "node:fs/promises"
import { usageDbPath, loopUsagePath } from "./paths"

// ── Layer 1: per-loop usage.jsonl (SoT) ──

export interface UsageEntry {
  ts: string
  loopId: string
  user: string
  model: string
  input: number
  output: number
  cacheRead: number
  cacheCreate: number
  session: number
  turnId?: string
}

export async function appendLoopUsage(loopId: string, entries: UsageEntry[]): Promise<void> {
  if (entries.length === 0) return
  const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n"
  await appendFile(loopUsagePath(loopId), lines)
}

export async function appendLoopUsageClear(loopId: string, session: number, ts: string): Promise<void> {
  await appendFile(loopUsagePath(loopId), JSON.stringify({ type: "clear", session, ts }) + "\n")
}

export async function readLoopUsage(loopId: string): Promise<UsageEntry[]> {
  const p = loopUsagePath(loopId)
  if (!existsSync(p)) return []
  let raw: string
  try { raw = await readFile(p, "utf8") } catch { return [] }
  const entries: UsageEntry[] = []
  for (const line of raw.split("\n")) {
    if (!line) continue
    try {
      const obj = JSON.parse(line)
      if (obj.type === "clear") continue
      entries.push(obj as UsageEntry)
    } catch {}
  }
  return entries
}

// ── Layer 2: workspace usage.db (SQLite, rebuildable from L1) ──

let _db: Database | null = null

function db(): Database {
  if (_db) return _db
  const d = new Database(usageDbPath(), { create: true })
  // Step 1: PRAGMA + base table. CREATE TABLE IF NOT EXISTS is a no-op on
  // existing tables — it does NOT add columns the original schema lacks.
  d.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS usage (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ts            TEXT    NOT NULL,
      loop_id       TEXT    NOT NULL,
      user          TEXT    NOT NULL,
      model         TEXT    NOT NULL,
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read    INTEGER NOT NULL DEFAULT 0,
      cache_create  INTEGER NOT NULL DEFAULT 0,
      session_num   INTEGER NOT NULL DEFAULT 0,
      turn_id       TEXT
    );
  `)
  // Step 2: Backfill the turn_id column on DBs created before it existed.
  // MUST run before Step 3 — idx_usage_turn references this column, so
  // CREATE INDEX on a pre-column table throws "no such column: turn_id",
  // aborts the whole exec, leaves _db null, and every subsequent db() call
  // rethrows (manifests as HTTP 500 on GET /api/settings/workspace and
  // every consume() that calls persistUsage → insertUsageDb).
  try { d.exec("ALTER TABLE usage ADD COLUMN turn_id TEXT") } catch {}
  // Step 3: indexes (idx_usage_turn references turn_id — only safe after Step 2).
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_usage_user ON usage(user, ts);
    CREATE INDEX IF NOT EXISTS idx_usage_loop ON usage(loop_id);
    CREATE INDEX IF NOT EXISTS idx_usage_ts   ON usage(ts);
    CREATE INDEX IF NOT EXISTS idx_usage_turn ON usage(turn_id);
  `)
  _db = d
  return d
}

const INSERT_SQL = `
  INSERT INTO usage (ts, loop_id, user, model, input_tokens, output_tokens, cache_read, cache_create, session_num, turn_id)
  VALUES ($ts, $loopId, $user, $model, $input, $output, $cacheRead, $cacheCreate, $session, $turnId)
`

export function insertUsageDb(entries: UsageEntry[]): void {
  if (entries.length === 0) return
  const d = db()
  const stmt = d.prepare(INSERT_SQL)
  const tx = d.transaction(() => {
    for (const e of entries) {
      stmt.run({
        $ts: e.ts,
        $loopId: e.loopId,
        $user: e.user,
        $model: e.model,
        $input: e.input,
        $output: e.output,
        $cacheRead: e.cacheRead,
        $cacheCreate: e.cacheCreate,
        $session: e.session,
        $turnId: e.turnId ?? null,
      })
    }
  })
  tx()
}

// ── Query helpers (replace old full-scan recompute functions) ──

type TokenUsageEntry = {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
}

export function queryUserTokenUsage(userId: string): Record<string, TokenUsageEntry> {
  try {
    const rows = db().query(`
      SELECT model,
             SUM(input_tokens)  AS input,
             SUM(output_tokens) AS output,
             SUM(cache_read)    AS cacheRead,
             SUM(cache_create)  AS cacheCreate
      FROM usage WHERE user = $user
      GROUP BY model
    `).all({ $user: userId }) as Array<{ model: string; input: number; output: number; cacheRead: number; cacheCreate: number }>

    const result: Record<string, TokenUsageEntry> = {}
    for (const r of rows) {
      result[r.model] = {
        inputTokens: r.input,
        outputTokens: r.output,
        cacheReadInputTokens: r.cacheRead,
        cacheCreationInputTokens: r.cacheCreate,
      }
    }
    return result
  } catch (e: any) {
    // Degrade to empty instead of 500'ing the admin/settings endpoints.
    // Matches aggregateUsageFromDb + getTurnLatency try-catch pattern.
    console.warn(`[usage] queryUserTokenUsage failed (returning empty): ${e?.message ?? e}`)
    return {}
  }
}

export function queryWorkspaceTokenUsage(): Record<string, TokenUsageEntry> {
  try {
    const rows = db().query(`
      SELECT model,
             SUM(input_tokens)  AS input,
             SUM(output_tokens) AS output,
             SUM(cache_read)    AS cacheRead,
             SUM(cache_create)  AS cacheCreate
      FROM usage
      GROUP BY model
    `).all() as Array<{ model: string; input: number; output: number; cacheRead: number; cacheCreate: number }>

    const result: Record<string, TokenUsageEntry> = {}
    for (const r of rows) {
      result[r.model] = {
        inputTokens: r.input,
        outputTokens: r.output,
        cacheReadInputTokens: r.cacheRead,
        cacheCreationInputTokens: r.cacheCreate,
      }
    }
    return result
  } catch (e: any) {
    console.warn(`[usage] queryWorkspaceTokenUsage failed (returning empty): ${e?.message ?? e}`)
    return {}
  }
}

export function queryDailyTokenUsage(userId: string): Record<string, Record<string, TokenUsageEntry>> {
  try {
    const rows = db().query(`
      SELECT model,
             substr(ts, 1, 10) AS date,
             SUM(input_tokens)  AS input,
             SUM(output_tokens) AS output,
             SUM(cache_read)    AS cacheRead,
             SUM(cache_create)  AS cacheCreate
      FROM usage WHERE user = $user
      GROUP BY model, date
    `).all({ $user: userId }) as Array<{ model: string; date: string; input: number; output: number; cacheRead: number; cacheCreate: number }>

    const daily: Record<string, Record<string, TokenUsageEntry>> = {}
    for (const r of rows) {
      daily[r.model] ??= {}
      daily[r.model][r.date] = {
        inputTokens: r.input,
        outputTokens: r.output,
        cacheReadInputTokens: r.cacheRead,
        cacheCreationInputTokens: r.cacheCreate,
      }
    }
    return daily
  } catch (e: any) {
    console.warn(`[usage] queryDailyTokenUsage failed (returning empty): ${e?.message ?? e}`)
    return {}
  }
}

export function queryLoopTokenUsage(userId: string): Array<{
  loopId: string
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  model: string
  lastActivity: string
}> {
  try {
    return db().query(`
      SELECT loop_id       AS loopId,
             GROUP_CONCAT(DISTINCT model) AS model,
             SUM(input_tokens)  AS inputTokens,
             SUM(output_tokens) AS outputTokens,
             SUM(cache_read)    AS cacheReadInputTokens,
             SUM(cache_create)  AS cacheCreationInputTokens,
             MAX(ts)            AS lastActivity
      FROM usage WHERE user = $user
      GROUP BY loop_id
      ORDER BY lastActivity DESC
    `).all({ $user: userId }) as any[]
  } catch (e: any) {
    console.warn(`[usage] queryLoopTokenUsage failed (returning empty): ${e?.message ?? e}`)
    return []
  }
}

// ── Rebuild L2 from L1 ──

export async function rebuildUsageDb(loops: Array<{ id: string }>): Promise<number> {
  const d = db()
  d.exec("DELETE FROM usage")
  let total = 0
  for (const loop of loops) {
    const entries = await readLoopUsage(loop.id)
    if (entries.length > 0) {
      insertUsageDb(entries)
      total += entries.length
    }
  }
  return total
}

// ── LLM-level metrics (request count, context length, cache hit rate) ──

export type LlmMetrics = {
  requestCount: number
  avgContextLength: number
  p50ContextLength: number | null
  p95ContextLength: number | null
  /** 0..1. cache_read / (input_tokens + cache_read + cache_create). 0 when
   *  no rows. NaN-safe: returns 0 if total context is 0. */
  cacheHitRate: number
}

/** Aggregate LLM-level metrics over a [since, until] window. Each row in the
 *  `usage` table is one LLM API call (assistant message, deduped by
 *  message.id). **Context length = `input_tokens`** — the total input size
 *  the LLM service processed for this call (system prompt + tools schema +
 *  history + user message + cache portion). Anthropic's `message.usage.input_tokens`
 *  from the message_start event is the full request size, NOT the non-cached
 *  input — so do NOT add `cache_read + cache_create`, they're subsets of
 *  input_tokens and adding them double-counts.
 *
 *  Prior bug: read `result.usage` (turn-level cumulative) which sums all
 *  API calls in a turn (~15/turn) → p95 ballooned to 4M+. Switching to
 *  per-API-call assistant.message.usage.input_tokens gives real single-call
 *  context (verified < 1M on pre-loopat, matches Bailian SLS).
 *
 *  Cache hit rate: cache_read / input_tokens (cache portion over total input).
 *  If the provider doesn't return cache_read (e.g. deepseek-v4-flash locally),
 *  cacheHitRate is 0.
 *
 *  Try-catch: never throws — matches queryUserTokenUsage pattern so admin
 *  endpoints never 500 on schema/IO faults.
 *
 *  ts affinity note: usage.ts stores ts as TEXT (ISO 8601). SQLite applies
 *  NUMERIC affinity when comparing TEXT column vs INTEGER bind — ISO strings
 *  would be cast to a NUMERIC prefix (`2026-07-…` → 2026) and the comparison
 *  would silently match nothing. Bind since/until as ISO strings so the
 *  comparison is TEXT-vs-TEXT (lexicographic == chronological for ISO 8601).
 *
 *  user filter: opts.user matches `user` exactly (the "me" / "specific user"
 *  case); opts.userNeq excludes one user (the "others" case — everyone except
 *  the current admin). Both optional, both string. */
export function queryLlmMetrics(opts: { since?: number | null; until?: number | null; user?: string | null; userNeq?: string | null } = {}): LlmMetrics {
  try {
    const d = db()
    const where: string[] = []
    const params: Record<string, string | number> = {}
    if (opts.since) { where.push("ts >= $since"); params.$since = new Date(opts.since).toISOString() }
    if (opts.until) { where.push("ts <= $until"); params.$until = new Date(opts.until).toISOString() }
    if (opts.user) { where.push("user = $user"); params.$user = opts.user }
    if (opts.userNeq) { where.push("user != $userNeq"); params.$userNeq = opts.userNeq }
    const W = where.length ? `WHERE ${where.join(" AND ")}` : ""

    // ctx = input_tokens (total input including cache portion). Do NOT add
    // cache_read + cache_create — they're subsets of input_tokens.
    const agg = d.prepare(`
      SELECT COUNT(*)                          AS cnt,
             COALESCE(SUM(input_tokens), 0)    AS total_ctx,
             COALESCE(SUM(cache_read), 0)      AS cache_read_sum
      FROM usage ${W}
    `).get(params) as { cnt: number; total_ctx: number; cache_read_sum: number } | undefined
    const cnt = Number(agg?.cnt ?? 0)
    const totalCtx = Number(agg?.total_ctx ?? 0)
    const cacheReadSum = Number(agg?.cache_read_sum ?? 0)

    // SQLite has no native percentile — pull input_tokens per row into JS.
    const ctxRows = d.prepare(
      `SELECT input_tokens AS ctx FROM usage ${W}`,
    ).all(params) as Array<{ ctx: number }>
    const ctxs = ctxRows
      .map((r) => Number(r.ctx))
      .filter((n) => Number.isFinite(n) && n >= 0)
      .sort((a, b) => a - b)
    const p50 = ctxs.length ? ctxs[Math.floor(ctxs.length * 0.5)] : null
    const p95 = ctxs.length ? ctxs[Math.floor(ctxs.length * 0.95)] : null

    return {
      requestCount: cnt,
      avgContextLength: cnt > 0 ? totalCtx / cnt : 0,
      p50ContextLength: p50,
      p95ContextLength: p95,
      cacheHitRate: totalCtx > 0 ? cacheReadSum / totalCtx : 0,
    }
  } catch (e: any) {
    // Degrade to empty instead of 500'ing the admin endpoint. Matches the
    // queryUserTokenUsage / aggregateUsageFromDb try-catch pattern. Triggers
    // on schema-migration regressions or DB I/O faults.
    console.warn(`[usage] queryLlmMetrics failed (returning empty): ${e?.message ?? e}`)
    return {
      requestCount: 0,
      avgContextLength: 0,
      p50ContextLength: null,
      p95ContextLength: null,
      cacheHitRate: 0,
    }
  }
}
