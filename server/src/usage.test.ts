/**
 * Regression test for the schema-migration order bug in usage.ts `db()`:
 *   - Pre-fix: CREATE INDEX idx_usage_turn (references turn_id) ran BEFORE
 *     ALTER TABLE ADD COLUMN turn_id, so on an old DB (created before the
 *     column existed) the whole schema exec threw "no such column: turn_id",
 *     _db stayed null, and every queryWorkspaceTokenUsage /
 *     insertUsageDb call rethrew → HTTP 500 on GET /api/settings/workspace
 *     and every consume() that called persistUsage → insertUsageDb.
 *   - Post-fix: ALTER runs before CREATE INDEX, so the column is
 *     backfilled and the index builds cleanly.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { Database } from "bun:sqlite"

// Share LOOPAT_HOME with other test files in the same bun test process
// (paths.ts module is loaded once; first writer wins). Matches the
// `??= /tmp/loopat-<name>-${pid}` pattern used by other server tests.
process.env.LOOPAT_HOME ??= `/tmp/loopat-usage-${process.pid}`
await mkdir(process.env.LOOPAT_HOME, { recursive: true })

const { insertUsageDb, queryWorkspaceTokenUsage, queryLlmMetrics, rebuildUsageDb } = await import("./usage")
const { usageDbPath } = await import("./paths")

afterAll(() => {})

describe("usage.ts: db() backfills turn_id on legacy DBs", () => {
  beforeAll(() => {
    // Build a DB with the pre-turn_id schema (no turn_id column at all).
    // Mimics the production upgrade path where usage.db was created by
    // an older build, then a newer build added turn_id to the schema.
    const old = new Database(usageDbPath(), { create: true })
    old.exec(`
      CREATE TABLE usage (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        ts            TEXT    NOT NULL,
        loop_id       TEXT    NOT NULL,
        user          TEXT    NOT NULL,
        model         TEXT    NOT NULL,
        input_tokens  INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read    INTEGER NOT NULL DEFAULT 0,
        cache_create  INTEGER NOT NULL DEFAULT 0,
        session_num   INTEGER NOT NULL DEFAULT 0
      );
    `)
    // Sanity: the legacy DB really doesn't have the column yet.
    const cols = old.prepare("PRAGMA table_info(usage)").all() as any[]
    expect(cols.map((c) => c.name)).not.toContain("turn_id")
    old.close()
  })

  test("insertUsageDb + queryWorkspaceTokenUsage work on a pre-turn_id DB", () => {
    // INSERT references turn_id; with the schema-order bug, insertUsageDb
    // would rethrow → every consume() hot path crashes. Post-fix, db()'s
    // ALTER TABLE backfills the column first and the INSERT succeeds.
    insertUsageDb([{
      ts: "2026-07-13T00:00:00.000Z",
      loopId: "loop_legacy",
      user: "tester",
      model: "claude-opus-4-7",
      input: 100,
      output: 50,
      cacheRead: 0,
      cacheCreate: 0,
      session: 1,
      turnId: "turn_legacy_1",
    }])

    // queryWorkspaceTokenUsage calls db() and runs a SELECT — pre-fix this
    // was the surface that surfaced as HTTP 500 on /api/settings/workspace.
    const result = queryWorkspaceTokenUsage()
    expect(result["claude-opus-4-7"]).toBeDefined()
    expect(result["claude-opus-4-7"].inputTokens).toBe(100)
    expect(result["claude-opus-4-7"].outputTokens).toBe(50)

    // Verify the column + index were actually added to the on-disk DB.
    const verify = new Database(usageDbPath(), { readonly: true })
    const colsAfter = verify.prepare("PRAGMA table_info(usage)").all() as any[]
    expect(colsAfter.map((c) => c.name)).toContain("turn_id")
    const idx = verify.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_usage_turn'").get() as { name: string } | null
    expect(idx?.name).toBe("idx_usage_turn")
    verify.close()
  })
})

describe("usage.ts: queryLlmMetrics aggregates LLM-level stats", () => {
  beforeAll(async () => {
    // Isolate from the legacy-DB rows inserted above. rebuildUsageDb uses the
    // module's own db() connection so the DELETE is visible to subsequent
    // queries (same WAL connection — no cross-connection snapshot skew).
    await rebuildUsageDb([])
  })

  test("aggregates request count, avg/P50/P95 context, cache hit rate", () => {
    const now = Date.now()
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString()
    // 4 rows in window. ctx = input_tokens (NOT input + cache_read + cache_create
    // — input_tokens from assistant.message.usage already includes the cache
    // portion, adding cache_read double-counts). cache_read is written for
    // cacheHitRate = cache_read / input_tokens.
    // Row input_tokens: [1000, 2000, 3000, 4000]. cache_read: [0, 1000, 0, 2000].
    insertUsageDb([
      { ts: iso(60_000),  loopId: "l1", user: "u1", model: "m", input: 1000, output: 0, cacheRead: 0,    cacheCreate: 0, session: 1, turnId: "t1" },
      { ts: iso(120_000), loopId: "l1", user: "u1", model: "m", input: 2000, output: 0, cacheRead: 1000, cacheCreate: 0, session: 1, turnId: "t2" },
      { ts: iso(180_000), loopId: "l1", user: "u1", model: "m", input: 3000, output: 0, cacheRead: 0,    cacheCreate: 0, session: 1, turnId: "t3" },
      { ts: iso(240_000), loopId: "l1", user: "u1", model: "m", input: 4000, output: 0, cacheRead: 2000, cacheCreate: 0, session: 1, turnId: "t4" },
    ])

    const r = queryLlmMetrics({ since: now - 300_000, until: now })
    expect(r.requestCount).toBe(4)
    // avg = (1000+2000+3000+4000) / 4 = 2500
    expect(r.avgContextLength).toBe(2500)
    // sorted input = [1000, 2000, 3000, 4000]; P50 idx floor(4*0.5)=2 → 3000
    expect(r.p50ContextLength).toBe(3000)
    // P95 idx floor(4*0.95)=3 → 4000
    expect(r.p95ContextLength).toBe(4000)
    // cache_read sum = 0+1000+0+2000 = 3000; total input = 10000 → 0.3
    expect(r.cacheHitRate).toBeCloseTo(0.3, 5)
  })

  test("respects since/until window bounds (1d-2d returns nothing for fresh rows)", () => {
    const now = Date.now()
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString()
    insertUsageDb([
      { ts: iso(30_000),   loopId: "l2", user: "u2", model: "m", input: 500, output: 0, cacheRead: 0, cacheCreate: 0, session: 1, turnId: "fresh1" },
      { ts: iso(150_000),  loopId: "l2", user: "u2", model: "m", input: 500, output: 0, cacheRead: 0, cacheCreate: 0, session: 1, turnId: "fresh2" },
    ])

    // Past 1 day to 2 days = msAgo 86400000..172800000 — none match → 0
    const past1to2 = queryLlmMetrics({ since: now - 2 * 86400000, until: now - 86400000 })
    expect(past1to2.requestCount).toBe(0)
    expect(past1to2.avgContextLength).toBe(0)
    expect(past1to2.p50ContextLength).toBeNull()
    expect(past1to2.cacheHitRate).toBe(0)

    // Past 1 hour = msAgo 0..3600000 — all 6 prior rows match
    const past1h = queryLlmMetrics({ since: now - 3600000, until: now })
    expect(past1h.requestCount).toBe(6)
  })

  test("returns zeros (never throws) when window is empty", async () => {
    await rebuildUsageDb([])
    const r = queryLlmMetrics()
    expect(r.requestCount).toBe(0)
    expect(r.avgContextLength).toBe(0)
    expect(r.p50ContextLength).toBeNull()
    expect(r.p95ContextLength).toBeNull()
    expect(r.cacheHitRate).toBe(0)
  })
})
