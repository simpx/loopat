/**
 * Regression test for the schema-migration order bug in `db()`:
 *   - Pre-fix: CREATE INDEX idx_te_tool_use_id (references tool_use_id)
 *     ran BEFORE ALTER TABLE ADD COLUMN tool_use_id, so on an old DB
 *     (created before the column existed) the whole schema exec threw
 *     "no such column: tool_use_id", _db stayed null, and every
 *     aggregateUsageFromDb call → HTTP 500 on /api/admin/usage-stats.
 *   - Post-fix: ALTER runs before CREATE INDEX, so the column is
 *     backfilled and the index builds cleanly.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { Database } from "bun:sqlite"

// Share LOOPAT_HOME with other test files in the same bun test process
// (paths.ts module is loaded once; first writer wins). Matches the
// `??= /tmp/loopat-<name>-${pid}` pattern used by other server tests.
process.env.LOOPAT_HOME ??= `/tmp/loopat-tool-events-${process.pid}`
await mkdir(process.env.LOOPAT_HOME, { recursive: true })

const {
  recordEvent,
  aggregateUsageFromDb,
  flushToolEvents,
  getAnswerQualityTurn,
  getDailyTurnLatency,
  getSlowTurnLatency,
} = await import("./tool-events")
const { toolEventsDbPath } = await import("./paths")

afterAll(() => {
  flushToolEvents()
})

describe("tool-events: db() backfills tool_use_id on legacy DBs", () => {
  test("aggregation works on a DB created before the tool_use_id column existed", async () => {
    const dbPath = toolEventsDbPath()
    // Build a DB with the pre-tool_use_id schema (no tool_use_id column at all).
    const old = new Database(dbPath, { create: true })
    old.exec(`
      CREATE TABLE tool_events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts          INTEGER NOT NULL,
        loop_id     TEXT    NOT NULL,
        user        TEXT    NOT NULL DEFAULT '',
        profiles    TEXT    NOT NULL DEFAULT '',
        turn_id     TEXT    NOT NULL,
        seq         INTEGER NOT NULL DEFAULT 0,
        type        TEXT    NOT NULL,
        tool        TEXT,
        bucket      TEXT,
        evkey       TEXT,
        duration_ms INTEGER,
        ok          INTEGER,
        detail      TEXT,
        src         TEXT    NOT NULL DEFAULT 'live'
      );
    `)
    // Sanity: the legacy DB really doesn't have the column yet.
    const cols = old.prepare("PRAGMA table_info(tool_events)").all() as any[]
    expect(cols.map((c) => c.name)).not.toContain("tool_use_id")
    old.close()

    // Queue an event that carries a toolUseId; the INSERT references the
    // missing column. With the schema-order bug, flush() would drop it
    // and aggregateUsageFromDb would rethrow → 500. Post-fix, db()'s
    // ALTER TABLE backfills the column first and the INSERT succeeds.
    recordEvent({
      ts: Date.now(),
      loopId: "loop_legacy",
      user: "tester",
      turnId: "turn_1",
      seq: 0,
      type: "tool_use",
      tool: "Bash",
      bucket: "cli",
      evkey: "bash",
      toolUseId: "toolu_legacy_1",
      durationMs: 42,
      ok: 1,
    })

    const stats = await aggregateUsageFromDb({})
    expect(stats.toolCalls).toBe(1)
    expect(stats.cli.bash).toBe(1)

    // Verify the column was actually added to the on-disk DB.
    const verify = new Database(dbPath, { readonly: true })
    const colsAfter = verify.prepare("PRAGMA table_info(tool_events)").all() as any[]
    expect(colsAfter.map((c) => c.name)).toContain("tool_use_id")
    // And the index that previously crashed on creation now exists.
    const idx = verify.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_te_tool_use_id'").get() as { name: string } | null
    expect(idx?.name).toBe("idx_te_tool_use_id")
    verify.close()
  })
})

describe("tool-events: successRate excludes ok=NULL rows", () => {
  beforeAll(() => {
    // Clear rows left by the previous describe (shared DB, cached _db).
    flushToolEvents()
    const d = new Database(toolEventsDbPath())
    d.exec("DELETE FROM tool_events")
    d.close()
  })

  test("backfill / in-flight rows (ok IS NULL) don't tank the success rate", async () => {
    // Three tool_use rows for the same tool (cli/bash):
    //   1) ok=1, duration=50    — succeeded
    //   2) ok=0, duration=200   — failed
    //   3) ok=NULL (backfill, no tool_result) — result unknown
    // Pre-fix: all three entered perfGroups.count, only row 1 entered
    // successCount → successRate = 1/3 ≈ 0.33 (looks bad).
    // Post-fix (perfRows filter `ok IS NOT NULL`): only rows 1+2 enter the
    // ratio → successRate = 1/2 = 0.5 (true success/fail ratio).
    // The headline toolCalls count still reflects ALL tool_use rows (3).
    recordEvent({
      ts: Date.now(),
      loopId: "loop_okfilter",
      user: "tester",
      turnId: "turn_okfilter",
      seq: 0,
      type: "tool_use",
      tool: "Bash",
      bucket: "cli",
      evkey: "bash",
      toolUseId: "toolu_ok_1",
      durationMs: 50,
      ok: 1,
    })
    recordEvent({
      ts: Date.now(),
      loopId: "loop_okfilter",
      user: "tester",
      turnId: "turn_okfilter",
      seq: 1,
      type: "tool_use",
      tool: "Bash",
      bucket: "cli",
      evkey: "bash",
      toolUseId: "toolu_ok_2",
      durationMs: 200,
      ok: 0,
    })
    recordEvent({
      ts: Date.now(),
      loopId: "loop_okfilter",
      user: "tester",
      turnId: "turn_okfilter",
      seq: 2,
      type: "tool_use",
      tool: "Bash",
      bucket: "cli",
      evkey: "bash",
      toolUseId: "toolu_ok_3",
      // ok omitted — simulates a backfill / in-flight row (no tool_result yet)
    })

    const stats = await aggregateUsageFromDb({})
    // Headline count from the other SQL (rows above) — all tool_use rows.
    expect(stats.toolCalls).toBe(3)
    expect(stats.cli.bash).toBe(3)
    // Per-tool perf — only rows with ok set enter the ratio.
    const bash = stats.toolPerf.find((p) => p.bucket === "cli" && p.evkey === "bash")
    expect(bash).toBeDefined()
    expect(bash!.count).toBe(2)            // ok=1 + ok=0, the NULL row is excluded
    expect(bash!.successCount).toBe(1)
    expect(bash!.successRate).toBe(0.5)    // 1 success / 2 decided — not 1/3
  })
})

describe("tool-events: toolPerf includes bucket+evkey rollups", () => {
  beforeAll(() => {
    flushToolEvents()
    const d = new Database(toolEventsDbPath())
    d.exec("DELETE FROM tool_events")
    d.close()
  })

  test("MCP server overview uses a combined perf row instead of the last tool row", async () => {
    const base = Date.now()
    recordEvent({
      ts: base,
      loopId: "loop_rollup",
      user: "tester",
      turnId: "turn_rollup",
      seq: 0,
      type: "tool_use",
      tool: "mcp__spectrum-ops-mcp-server__sls_query",
      bucket: "mcp",
      evkey: "spectrum-ops-mcp-server",
      toolUseId: "toolu_rollup_1",
      durationMs: 100,
      ok: 1,
    })
    recordEvent({
      ts: base + 1,
      loopId: "loop_rollup",
      user: "tester",
      turnId: "turn_rollup",
      seq: 1,
      type: "tool_use",
      tool: "mcp__spectrum-ops-mcp-server__sls_query",
      bucket: "mcp",
      evkey: "spectrum-ops-mcp-server",
      toolUseId: "toolu_rollup_2",
      durationMs: 400,
      ok: 0,
    })
    recordEvent({
      ts: base + 2,
      loopId: "loop_rollup",
      user: "tester",
      turnId: "turn_rollup",
      seq: 2,
      type: "tool_use",
      tool: "mcp__spectrum-ops-mcp-server__authenticate",
      bucket: "mcp",
      evkey: "spectrum-ops-mcp-server",
      toolUseId: "toolu_rollup_3",
      durationMs: 0,
      ok: 0,
    })
    recordEvent({
      ts: base + 3,
      loopId: "loop_rollup",
      user: "tester",
      turnId: "turn_rollup",
      seq: 3,
      type: "tool_use",
      tool: "mcp__spectrum-ops-mcp-server__list_resources",
      bucket: "mcp",
      evkey: "spectrum-ops-mcp-server",
      toolUseId: "toolu_rollup_4",
      durationMs: 20,
      // ok omitted: in-flight/backfilled row should not enter perf rate.
    })

    const stats = await aggregateUsageFromDb({})
    expect(stats.toolCalls).toBe(4)
    expect(stats.mcpByServer["spectrum-ops-mcp-server"]).toBe(4)

    const rollup = stats.toolPerf.find((p) => p.bucket === "mcp" && p.evkey === "spectrum-ops-mcp-server" && p.rollup)
    expect(rollup).toBeDefined()
    expect(rollup!.tool).toBeNull()
    expect(rollup!.count).toBe(3)
    expect(rollup!.successCount).toBe(1)
    expect(rollup!.successRate).toBeCloseTo(1 / 3)
    expect(rollup!.p50).toBe(100)
    expect(rollup!.p95).toBe(400)

    const slsQuery = stats.toolPerf.find((p) => p.tool === "mcp__spectrum-ops-mcp-server__sls_query" && !p.rollup)
    expect(slsQuery).toBeDefined()
    expect(slsQuery!.count).toBe(2)
    expect(slsQuery!.successCount).toBe(1)
  })
})

describe("tool-events: daily turn latency", () => {
  beforeAll(() => {
    flushToolEvents()
    const d = new Database(toolEventsDbPath())
    d.exec("DELETE FROM tool_events")
    d.close()
  })

  test("captures default timestamps when the event is recorded, not when the batch flushes", async () => {
    recordEvent({
      loopId: "loop_timestamp",
      turnId: "turn_timestamp",
      seq: 0,
      type: "a2a_request_start",
      user: "tester",
    })
    const recordedUpperBound = Date.now()
    await Bun.sleep(25)
    flushToolEvents()
    const d = new Database(toolEventsDbPath())
    const row = d.prepare(
      "SELECT ts FROM tool_events WHERE loop_id = ? AND turn_id = ? LIMIT 1",
    ).get("loop_timestamp", "turn_timestamp") as { ts: number }
    d.close()
    expect(row.ts).toBeLessThanOrEqual(recordedUpperBound)
  })

  test("aggregates TTFT and TTLT by Shanghai natural day", () => {
    const firstTurn = Date.parse("2026-07-20T16:10:00.000Z")
    const secondTurn = Date.parse("2026-07-20T17:00:00.000Z")
    const nextDayTurn = Date.parse("2026-07-21T16:00:00.000Z")
    const events = [
      { ts: firstTurn - 200, loopId: "loop_latency", turnId: "turn_1", seq: -3, type: "a2a_request_start" },
      { ts: firstTurn - 200, loopId: "loop_latency", turnId: "turn_1", seq: -2, type: "a2a_route", detail: JSON.stringify({ eligible: true, routed: true, rolloutPercent: 80, bucket: 12 }) },
      { ts: firstTurn - 100, loopId: "loop_latency", turnId: "turn_1", seq: -1, type: "a2a_first_response" },
      { ts: firstTurn, loopId: "loop_latency", turnId: "turn_1", seq: 0, type: "turn_start" },
      { ts: firstTurn + 500, loopId: "loop_latency", turnId: "turn_1", seq: 1, type: "first_token" },
      { ts: firstTurn + 600, loopId: "loop_latency", turnId: "turn_1", seq: 2, type: "tool_use", tool: "Bash", bucket: "cli", evkey: "curl", durationMs: 1_200, ok: 1 },
      { ts: firstTurn + 2_000, loopId: "loop_latency", turnId: "turn_1", seq: 3, type: "turn_end" },
      { ts: secondTurn, loopId: "loop_latency", turnId: "turn_2", seq: 0, type: "turn_start" },
      { ts: secondTurn + 1_000, loopId: "loop_latency", turnId: "turn_2", seq: 1, type: "turn_end" },
      { ts: nextDayTurn - 500, loopId: "loop_latency", turnId: "turn_3", seq: -3, type: "a2a_request_start" },
      { ts: nextDayTurn - 250, loopId: "loop_latency", turnId: "turn_3", seq: -1, type: "a2a_first_response" },
      { ts: nextDayTurn, loopId: "loop_latency", turnId: "turn_3", seq: 0, type: "turn_start" },
      { ts: nextDayTurn + 800, loopId: "loop_latency", turnId: "turn_3", seq: 1, type: "first_token" },
      { ts: nextDayTurn + 3_000, loopId: "loop_latency", turnId: "turn_3", seq: 2, type: "turn_end" },
    ] as const
    for (const event of events) recordEvent({ ...event, user: "tester" })

    const result = getDailyTurnLatency("2026-07-21", "2026-07-22")
    expect(result.timezone).toBe("Asia/Shanghai")
    expect(result.data).toEqual([
      {
        date: "2026-07-21",
        turnCount: 2,
        a2aFirstResponseCount: 1,
        a2aFirstResponseAvgMs: 100,
        a2aFirstResponseP50Ms: 100,
        a2aFirstResponseP95Ms: 100,
        ttftCount: 1,
        ttftAvgMs: 500,
        ttftP50Ms: 500,
        ttftP95Ms: 500,
        ttltCount: 2,
        ttltAvgMs: 1_500,
        ttltP50Ms: 2_000,
        ttltP95Ms: 2_000,
      },
      {
        date: "2026-07-22",
        turnCount: 1,
        a2aFirstResponseCount: 1,
        a2aFirstResponseAvgMs: 250,
        a2aFirstResponseP50Ms: 250,
        a2aFirstResponseP95Ms: 250,
        ttftCount: 1,
        ttftAvgMs: 800,
        ttftP50Ms: 800,
        ttftP95Ms: 800,
        ttltCount: 1,
        ttltAvgMs: 3_000,
        ttltP50Ms: 3_000,
        ttltP95Ms: 3_000,
      },
    ])
    expect(getAnswerQualityTurn("loop_latency", "turn_1")).toMatchObject({
      a2aFirstResponseMs: 100,
      a2aRouterEligible: true,
      a2aRouterRouted: true,
      a2aRouterRolloutPercent: 80,
      a2aRouterBucket: 12,
    })
  })

  test("rejects invalid or oversized date ranges", () => {
    expect(() => getDailyTurnLatency("2026-02-30", "2026-03-01")).toThrow()
    expect(() => getDailyTurnLatency("2026-07-01", "2026-08-01")).toThrow()
  })

  test("returns bounded slow turns with tool timing but no prompt details", () => {
    const slow = getSlowTurnLatency("2026-07-21", "2026-07-22", "ttft", 2)
    expect(slow.map((turn) => [turn.loopId, turn.ttftMs])).toEqual([
      ["loop_latency", 800],
      ["loop_latency", 500],
    ])
    expect(slow[1]).toMatchObject({
      ttltMs: 2_000,
      toolCalls: 1,
      toolDurationMs: 1_200,
      slowestTools: [{ tool: "Bash", key: "curl", durationMs: 1_200, ok: true }],
    })
    expect(JSON.stringify(slow)).not.toContain("prompt")
  })
})
