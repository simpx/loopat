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

const { insertUsageDb, queryWorkspaceTokenUsage } = await import("./usage")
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
