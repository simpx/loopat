/**
 * Real-time tool/skill/MCP/CLI instrumentation + lightweight agent trace,
 * persisted in loopat's own SQLite DB (tool-events.db).
 *
 * Design:
 *   - `recordEvent()` is NON-BLOCKING: it only pushes to an in-memory buffer
 *     (O(1), no disk). A background flusher batches inserts every ~1s (or when
 *     the buffer fills). The turn/consume hot path never awaits a DB write.
 *   - Each turn emits `turn_start` → N×`tool_use` → `turn_end`. Aggregated over
 *     `tool_use` rows = usage stats; read in turn_id/seq order = the agent's
 *     execution trace (run chain).
 *   - Classification at emit time is cheap (regex only); skill→module join uses
 *     the on-disk index at aggregate time so it stays current.
 *   - Backfill rebuilds history from each loop's messages.jsonl (loops created
 *     before instrumentation), skipping loops that already have live rows.
 */
import { Database } from "bun:sqlite"
import { readdir, readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { toolEventsDbPath, loopsDir, loopMetaPath, loopHistoryPath } from "./paths"
import { extractCli, buildSkillModuleIndex, toolUsesInLine, type UsageStats } from "./usage-stats"

export type Bucket = "builtin" | "mcp" | "skill" | "cli"
export type EventType =
  | "turn_start"
  | "tool_use"
  | "turn_end"
  | "first_token"
  | "sandbox_start"
  | "sandbox_done"
  | "session_resume"
  | "a2a_request_start"
  | "a2a_first_response"
  | "a2a_route"
  | "policy_denial"
  | "policy_breaker"

export interface ToolEvent {
  ts?: number // ms epoch; defaults to now
  loopId: string
  user: string
  profiles?: string[]
  turnId: string
  seq: number
  type: EventType
  tool?: string | null // raw tool name (tool_use)
  bucket?: Bucket | null
  evkey?: string | null // bucket-specific key: mcp server / skill name / cli bin / builtin name
  toolUseId?: string | null // SDK tool_use block ID, for UPDATE on tool_result
  durationMs?: number | null
  ok?: number | null // 1/0
  detail?: string | null // turn_start: prompt preview; turn_end: result subtype
  src?: "live" | "backfill"
}

/** Cheap classification of a tool_use (no disk reads). */
export function classifyToolUse(name: string, input: any): { bucket: Bucket; evkey: string } {
  if (name.startsWith("mcp__")) {
    // Format: mcp__<server>__<tool>. Split on "__" and filter empty parts
    // (some MCP servers produce names with extra underscores, e.g.
    // mcp________get_recent_list when the server name is empty/sanitized —
    // in that case fall back to the tool name part so evkey isn't "?").
    const parts = name.split("__").filter((p) => p.length > 0)
    // parts[0]="mcp", parts[1]=server, parts[2]=tool. evkey = server only
    // (aggregate by MCP server, not per-tool). If server part is empty
    // (mcp________get_recent_list), parts[1] is the tool name — use as fallback.
    const evkey = parts.length >= 3 ? parts[1] : (parts[1] ?? "?")
    return { bucket: "mcp", evkey }
  }
  if (name === "Skill" || name === "SlashCommand") {
    return { bucket: "skill", evkey: String(input?.skill || input?.command || "?") }
  }
  if (name === "Bash" && typeof input?.command === "string") {
    const cli = extractCli(input.command)
    if (cli) return { bucket: "cli", evkey: cli }
  }
  return { bucket: "builtin", evkey: name }
}

/** Judge whether a tool_use succeeded, by bucket. Layer 1: SDK is_error
 *  (all buckets, ~70% coverage). Layer 2: bucket-specific semantics —
 *  cli (Bash) checks <exit_code>, mcp checks content for error JSON,
 *  skill checks content first segment for error keywords. */
export function judgeOk(bucket: string | null | undefined, resultContent: string, isError: boolean): number {
  if (isError) return 0
  if (bucket === "cli") {
    const m = resultContent.match(/<exit_code>(\d+)<\/exit_code>/)
    if (m) return parseInt(m[1]) === 0 ? 1 : 0
  }
  if (bucket === "mcp" && /"error"\s*:|Error:|failed to/i.test(resultContent)) return 0
  if (bucket === "skill" && /^(error|failed|exception)/i.test(resultContent.slice(0, 100))) return 0
  return 1
}

// ── DB ───────────────────────────────────────────────────────────────────
let _db: Database | null = null
function db(): Database {
  if (_db) return _db
  const d = new Database(toolEventsDbPath(), { create: true })
  // Step 1: PRAGMA + base table. CREATE TABLE IF NOT EXISTS is a no-op on
  // existing tables — it does NOT add columns the original schema lacks.
  d.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS tool_events (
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
      tool_use_id TEXT,
      duration_ms INTEGER,
      ok          INTEGER,
      detail      TEXT,
      src         TEXT    NOT NULL DEFAULT 'live'
    );
  `)
  // Step 2: Backfill the tool_use_id column on DBs created before it existed.
  // MUST run before Step 3 — idx_te_tool_use_id references this column, so
  // CREATE INDEX on a pre-column table throws "no such column: tool_use_id",
  // aborts the whole exec, leaves _db null, and every subsequent db() call
  // rethrows (manifests as HTTP 500 on GET /api/admin/usage-stats).
  try { d.exec("ALTER TABLE tool_events ADD COLUMN tool_use_id TEXT") } catch {}
  // Step 3: indexes (some reference tool_use_id — only safe after Step 2).
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_te_ts     ON tool_events(ts);
    CREATE INDEX IF NOT EXISTS idx_te_loop   ON tool_events(loop_id, turn_id, seq);
    CREATE INDEX IF NOT EXISTS idx_te_bucket ON tool_events(type, bucket);
    CREATE INDEX IF NOT EXISTS idx_te_tool_use_id ON tool_events(tool_use_id) WHERE type='tool_use';
    -- Covers getTurnLatency self-join on (turn_id, loop_id, type).
    CREATE INDEX IF NOT EXISTS idx_te_turn_loop_type ON tool_events(turn_id, loop_id, type);
  `)
  _db = d
  return d
}

const INSERT_SQL = `
  INSERT INTO tool_events (ts, loop_id, user, profiles, turn_id, seq, type, tool, bucket, evkey, tool_use_id, duration_ms, ok, detail, src)
  VALUES ($ts,$loop_id,$user,$profiles,$turn_id,$seq,$type,$tool,$bucket,$evkey,$tool_use_id,$duration_ms,$ok,$detail,$src)
`
function rowOf(e: ToolEvent) {
  return {
    $ts: e.ts ?? Date.now(),
    $loop_id: e.loopId,
    $user: e.user ?? "",
    $profiles: (e.profiles ?? []).join(","),
    $turn_id: e.turnId,
    $seq: e.seq ?? 0,
    $type: e.type,
    $tool: e.tool ?? null,
    $bucket: e.bucket ?? null,
    $evkey: e.evkey ?? null,
    $tool_use_id: e.toolUseId ?? null,
    $duration_ms: e.durationMs ?? null,
    $ok: e.ok ?? null,
    $detail: e.detail ?? null,
    $src: e.src ?? "live",
  }
}

function insertMany(events: ToolEvent[]): void {
  if (events.length === 0) return
  const d = db()
  const stmt = d.prepare(INSERT_SQL)
  const tx = d.transaction((rows: ToolEvent[]) => {
    for (const e of rows) stmt.run(rowOf(e))
  })
  tx(events)
}

const UPDATE_TOOL_RESULT_SQL = `
  UPDATE tool_events SET ok = $ok, duration_ms = $duration_ms
  WHERE tool_use_id = $tool_use_id AND type = 'tool_use'
`

/** Update a tool_use row with its result (ok + duration). Called when the
 *  SDK delivers the matching tool_result block. Synchronous (SQLite WAL,
 *  <1ms) — safe on the consume hot path. No-op if the tool_use_id isn't
 *  found (e.g. backfilled rows, or result arrived before use was flushed).
 *  Looks up the tool_use row's ts + bucket, judges ok via judgeOk(), and
 *  computes duration = Date.now() - ts. */
export function updateToolResult(toolUseId: string, isError: boolean, resultContent: string, toolResultTs?: number): void {
  try {
    // Only flush if the matching tool_use row might still be in the buffer.
    // Unconditional flush on every tool_result wastes the batch advantage
    // (10 tool_use in a turn = 10 flushes = 10 disk writes instead of 1).
    if (buffer.some((e) => e.toolUseId === toolUseId)) flush()
    const d = db()
    const row = d.prepare("SELECT ts, bucket FROM tool_events WHERE tool_use_id = ? AND type = 'tool_use' LIMIT 1").get(toolUseId) as { ts: number; bucket: string | null } | null
    if (!row) return  // tool_use row not found (backfilled or not yet flushed)
    const ok = judgeOk(row.bucket, resultContent, isError)
    // Use tool_result's _ts (from messages.jsonl) if provided — more accurate
    // than Date.now() because SDK may batch tool_use + tool_result in the same
    // tick, making Date.now() - row.ts ≈ 0 even for long-running tools.
    const endTs = toolResultTs ?? Date.now()
    const durationMs = Math.max(0, endTs - row.ts)
    d.prepare(UPDATE_TOOL_RESULT_SQL).run({ $tool_use_id: toolUseId, $ok: ok, $duration_ms: durationMs })
  } catch (e: any) {
    console.warn(`[tool-events] updateToolResult failed (tool_use_id=${toolUseId}): ${e?.message ?? e}`)
  }
}

// ── Non-blocking writer ────────────────────────────────────────────────────
const buffer: ToolEvent[] = []
let flushTimer: ReturnType<typeof setInterval> | null = null
const FLUSH_MS = 1000
const FLUSH_MAX = 200

function flush(): void {
  if (buffer.length === 0) return
  const batch = buffer.splice(0, buffer.length)
  try {
    insertMany(batch)
  } catch (e: any) {
    // Telemetry must never break the app — drop on error.
    console.warn(`[tool-events] flush failed (${batch.length} events dropped): ${e?.message ?? e}`)
  }
}

function ensureFlusher(): void {
  if (flushTimer) return
  flushTimer = setInterval(flush, FLUSH_MS)
  // Don't keep the event loop alive just for telemetry.
  if (typeof (flushTimer as any).unref === "function") (flushTimer as any).unref()
}

/** Enqueue an event. Non-blocking: only an array push + (rarely) a sync flush
 *  when the buffer is full. Never awaits disk; safe on the turn hot path. */
export function recordEvent(e: ToolEvent): void {
  // Capture the event time at the call site. Deferring Date.now() until the
  // batched SQLite flush shifts every un-timestamped event by up to FLUSH_MS
  // and makes sub-second A2A first-response measurements meaningless.
  buffer.push(e.ts == null ? { ...e, ts: Date.now() } : e)
  ensureFlusher()
  if (buffer.length >= FLUSH_MAX) flush()
}

/** Drain the buffer synchronously — call on shutdown. */
export function flushToolEvents(): void {
  flush()
}

// ── Aggregation (usage stats from DB) ──────────────────────────────────────
export async function aggregateUsageFromDb(opts: { since?: number | null; until?: number | null; user?: string | null; userNeq?: string | null } = {}): Promise<UsageStats> {
  try {
    return await aggregateUsageFromDbImpl(opts)
  } catch (e: any) {
    // Never let the admin stats endpoint 500 — degrade to empty stats so the
    // UI shows "no data" instead of a load_failed error. Matches getTurnLatency's
    // try-catch pattern. Triggers on schema-migration regressions or DB I/O faults.
    console.warn(`[tool-events] aggregateUsageFromDb failed (returning empty): ${e?.message ?? e}`)
    return {
      generatedAt: new Date().toISOString(),
      window: {
        since: opts.since ? new Date(opts.since).toISOString() : null,
        until: opts.until ? new Date(opts.until).toISOString() : null,
      },
      subagents: false,
      loopsScanned: 0,
      toolCalls: 0,
      tools: {}, cli: {}, mcp: {}, mcpByServer: {},
      skills: [], byModule: {}, byUser: {}, byProfile: {},
      unusedSkills: [], toolPerf: [],
      avgDurationMs: null,
    }
  }
}

async function aggregateUsageFromDbImpl(opts: { since?: number | null; until?: number | null; user?: string | null; userNeq?: string | null } = {}): Promise<UsageStats> {
  flush() // make the freshest events queryable
  const d = db()
  const since = opts.since ?? null
  const until = opts.until ?? null
  const where: string[] = ["type = 'tool_use'"]
  const params: Record<string, number | string> = {}
  if (since) { where.push("ts >= $since"); params.$since = since }
  if (until) { where.push("ts <= $until"); params.$until = until }
  if (opts.user) { where.push("user = $user"); params.$user = opts.user }
  if (opts.userNeq) { where.push("user != $userNeq"); params.$userNeq = opts.userNeq }
  const W = where.join(" AND ")

  const rows = d.prepare(`SELECT bucket, evkey, tool, COUNT(*) c FROM tool_events WHERE ${W} GROUP BY bucket, evkey, tool`).all(params) as any[]
  const userRows = d.prepare(`SELECT user, COUNT(*) c FROM tool_events WHERE ${W} GROUP BY user`).all(params) as any[]
  const profRows = d.prepare(`SELECT profiles, COUNT(*) c FROM tool_events WHERE ${W} GROUP BY profiles`).all(params) as any[]
  const totals = d.prepare(`SELECT COUNT(*) calls, COUNT(DISTINCT loop_id) loops FROM tool_events WHERE ${W}`).get(params) as any

  const tools: Record<string, number> = {}
  const cli: Record<string, number> = {}
  const mcp: Record<string, number> = {}
  const mcpByServer: Record<string, number> = {}
  const skillCounts: Record<string, number> = {}
  for (const r of rows) {
    const c = Number(r.c)
    if (r.bucket === "builtin") tools[r.tool || r.evkey] = (tools[r.tool || r.evkey] ?? 0) + c
    else if (r.bucket === "cli") cli[r.evkey] = (cli[r.evkey] ?? 0) + c
    else if (r.bucket === "mcp") {
      mcp[r.tool] = (mcp[r.tool] ?? 0) + c
      mcpByServer[r.evkey] = (mcpByServer[r.evkey] ?? 0) + c
    } else if (r.bucket === "skill") skillCounts[r.evkey] = (skillCounts[r.evkey] ?? 0) + c
  }

  const idx = await buildSkillModuleIndex()
  const skillModule = (name: string) => (name.includes(":") ? `marketplace:${name.split(":")[0]}` : idx.get(name) ?? "unknown")
  const skills = Object.entries(skillCounts)
    .map(([name, count]) => ({ name, module: skillModule(name), count }))
    .sort((a, b) => b.count - a.count)
  const byModule: Record<string, number> = {}
  for (const s of skills) byModule[s.module] = (byModule[s.module] ?? 0) + s.count
  const unusedSkills: Array<{ name: string; module: string }> = []
  for (const [name, module] of idx) if (!skillCounts[name]) unusedSkills.push({ name, module })
  unusedSkills.sort((a, b) => a.module.localeCompare(b.module) || a.name.localeCompare(b.name))

  const byUser: Record<string, number> = {}
  for (const r of userRows) byUser[r.user || "unknown"] = Number(r.c)
  const byProfile: Record<string, number> = {}
  for (const r of profRows) {
    for (const p of String(r.profiles || "").split(",").filter(Boolean)) byProfile[p] = (byProfile[p] ?? 0) + Number(r.c)
  }

  // Per-tool performance: success rate + duration P50/P95.
  // Pull all tool_use rows with ok+duration_ms, group in JS (data volume is
  // modest — a few tool_use per turn, hundreds-to-thousands per 24h).
  // Filter `ok IS NOT NULL`: backfilled historical rows (no tool_use_id and
  // no ok — backfillToolEvents never set ok) and in-flight live rows (tool_use
  // emitted but tool_result not yet received) both have ok=NULL. Counting them
  // in the denominator tanks successRate toward 0; excluding them yields the
  // true successRate = successCount / (success + failure), with "result
  // unknown" rows out of the ratio. The headline `count` shown in the UI comes
  // from a different SQL (rows above) so it still reflects all tool_use calls.
  const perfRows = d.prepare(
    `SELECT bucket, evkey, tool, ok, duration_ms FROM tool_events WHERE ${W} AND ok IS NOT NULL`,
  ).all(params) as any[]
  const perfGroups: Record<string, { bucket: string; evkey: string; tool?: string | null; rollup?: boolean; count: number; successCount: number; durations: number[] }> = {}
  const addPerfRow = (r: any, rollup: boolean) => {
    const key = rollup ? `rollup|${r.bucket}|${r.evkey}` : `tool|${r.bucket}|${r.evkey}|${r.tool ?? ""}`
    if (!perfGroups[key]) perfGroups[key] = { bucket: r.bucket, evkey: r.evkey, tool: rollup ? null : (r.tool ?? null), rollup, count: 0, successCount: 0, durations: [] }
    const g = perfGroups[key]
    g.count++
    if (r.ok === 1) g.successCount++
    if (typeof r.duration_ms === "number") g.durations.push(r.duration_ms)
  }
  for (const r of perfRows) {
    // Keep per-tool rows for drilldown/backward compatibility, and add a
    // bucket+evkey rollup row for overview lists such as MCP-by-server.
    addPerfRow(r, false)
    addPerfRow(r, true)
  }
  const toolPerf = Object.values(perfGroups).map((g) => {
    const sorted = g.durations.sort((a, b) => a - b)
    const p50 = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : null
    const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : null
    return {
      bucket: g.bucket, evkey: g.evkey, tool: g.tool ?? null, rollup: g.rollup === true,
      count: g.count, successCount: g.successCount,
      successRate: g.count ? g.successCount / g.count : NaN,
      p50, p95,
    }
  }).sort((a, b) => b.count - a.count)

  // Workspace-level average tool duration. Reuses perfRows (already filtered
  // to ok IS NOT NULL + duration_ms present) so it shares the same denominator
  // as toolPerf P50/P95. null when no rows — UI shows "—".
  const allDurations = perfRows
    .map((r) => Number(r.duration_ms))
    .filter((n) => Number.isFinite(n) && n >= 0)
  const avgDurationMs = allDurations.length > 0
    ? allDurations.reduce((s, n) => s + n, 0) / allDurations.length
    : null

  return {
    generatedAt: new Date().toISOString(),
    window: { since: since ? new Date(since).toISOString() : null, until: until ? new Date(until).toISOString() : null },
    subagents: false,
    loopsScanned: Number(totals?.loops ?? 0),
    toolCalls: Number(totals?.calls ?? 0),
    tools, cli, mcp, mcpByServer, skills, byModule, byUser, byProfile, unusedSkills,
    toolPerf,
    avgDurationMs,
  }
}

// ── Per-tool duration distribution (for histogram view) ───────────────────
/** Return all duration_ms values for a specific tool (by bucket+evkey+tool),
 *  for the frontend to render a histogram. Only rows with non-null duration. */
export function getToolPerfDistribution(opts: {
  bucket?: string | null
  evkey?: string | null
  tool?: string | null
  since?: number | null
  until?: number | null
  user?: string | null
  userNeq?: string | null
}): { durations: number[]; count: number; successCount: number } {
  flush()
  const d = db()
  const where: string[] = ["type = 'tool_use'", "duration_ms IS NOT NULL"]
  const params: Record<string, string | number> = {}
  if (opts.bucket) { where.push("bucket = $bucket"); params.$bucket = opts.bucket }
  if (opts.evkey) { where.push("evkey = $evkey"); params.$evkey = opts.evkey }
  if (opts.tool) { where.push("tool = $tool"); params.$tool = opts.tool }
  if (opts.since) { where.push("ts >= $since"); params.$since = opts.since }
  if (opts.until) { where.push("ts <= $until"); params.$until = opts.until }
  if (opts.user) { where.push("user = $user"); params.$user = opts.user }
  if (opts.userNeq) { where.push("user != $userNeq"); params.$userNeq = opts.userNeq }
  const W = where.join(" AND ")
  const rows = d.prepare(`SELECT duration_ms, ok FROM tool_events WHERE ${W}`).all(params) as any[]
  const durations = rows.map((r) => Number(r.duration_ms)).filter((n) => Number.isFinite(n))
  const successCount = rows.filter((r) => r.ok === 1).length
  return { durations, count: durations.length, successCount }
}

/** Turn-level latency: TTFT (first_token - turn_start) + TTLT (turn_end - turn_start).
 *  Uses SQL JOIN on turn_id+loop_id to compute in DB (fast — no JS full-scan
 *  of all rows). Returns raw duration arrays for frontend histogram.
 *  Try-catch: never throws — failure returns empty arrays (observability
 *  must not break the service). */
export function getTurnLatency(opts: { since?: number | null; until?: number | null; user?: string | null; userNeq?: string | null } = {}): { ttft: number[]; ttlt: number[]; count: number } {
  try {
    flush()
    const d = db()
    const where: string[] = ["t1.type = 'turn_start'"]
    const params: Record<string, number | string> = {}
    if (opts.since) { where.push("t1.ts >= $since"); params.$since = opts.since }
    if (opts.until) { where.push("t1.ts <= $until"); params.$until = opts.until }
    if (opts.user) { where.push("t1.user = $user"); params.$user = opts.user }
    if (opts.userNeq) { where.push("t1.user != $userNeq"); params.$userNeq = opts.userNeq }
    const W = where.join(" AND ")
    const rows = d.prepare(`
      SELECT DISTINCT
        ft.ts - t1.ts as ttft,
        te.ts - t1.ts as ttlt
      FROM tool_events t1
      LEFT JOIN tool_events ft ON ft.turn_id = t1.turn_id AND ft.loop_id = t1.loop_id AND ft.type = 'first_token'
      LEFT JOIN tool_events te ON te.turn_id = t1.turn_id AND te.loop_id = t1.loop_id AND te.type = 'turn_end'
      WHERE ${W}
    `).all(params) as any[]
    const ttft: number[] = []
    const ttlt: number[] = []
    for (const r of rows) {
      if (typeof r.ttft === "number" && r.ttft >= 0) ttft.push(r.ttft)
      if (typeof r.ttlt === "number" && r.ttlt >= 0) ttlt.push(r.ttlt)
    }
    return { ttft, ttlt, count: rows.length }
  } catch (e: any) {
    console.warn(`[tool-events] getTurnLatency failed: ${e?.message ?? e}`)
    return { ttft: [], ttlt: [], count: 0 }
  }
}

export type DailyTurnLatencyPoint = {
  date: string
  turnCount: number
  a2aFirstResponseCount: number
  a2aFirstResponseAvgMs: number | null
  a2aFirstResponseP50Ms: number | null
  a2aFirstResponseP95Ms: number | null
  ttftCount: number
  ttftAvgMs: number | null
  ttftP50Ms: number | null
  ttftP95Ms: number | null
  ttltCount: number
  ttltAvgMs: number | null
  ttltP50Ms: number | null
  ttltP95Ms: number | null
}

export type DailyTurnLatency = {
  generatedAt: string
  timezone: "Asia/Shanghai"
  startDate: string
  endDate: string
  data: DailyTurnLatencyPoint[]
}

export type SlowTurnLatency = {
  loopId: string
  turnId: string
  startedAt: string
  ttftMs: number | null
  ttltMs: number | null
  ok: boolean | null
  resultSubtype: string
  toolCalls: number
  toolDurationMs: number
  slowestTools: Array<{
    tool: string
    bucket: string
    key: string
    durationMs: number | null
    ok: boolean | null
  }>
}

export type AnswerQualityTurn = {
  cursor: string
  loopId: string
  turnId: string
  startedAt: string
  ttftMs: number | null
  ttltMs: number | null
  a2aFirstResponseMs: number | null
  a2aRouterEligible: boolean | null
  a2aRouterRouted: boolean | null
  a2aRouterRolloutPercent: number | null
  a2aRouterBucket: number | null
  ok: boolean | null
  resultSubtype: string
  toolCalls: number
  toolDurationMs: number
}

export type AnswerQualityTurnPage = {
  data: AnswerQualityTurn[]
  nextCursor: string | null
  hasMore: boolean
}

const DAY_MS = 24 * 60 * 60 * 1000
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function dateEpoch(value: string): number {
  if (!DATE_PATTERN.test(value)) return Number.NaN
  const [year, month, day] = value.split("-").map(Number)
  const epoch = Date.UTC(year, month - 1, day)
  const parsed = new Date(epoch)
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day
    ? epoch
    : Number.NaN
}

function latencySummary(values: number[]): { count: number; avg: number | null; p50: number | null; p95: number | null } {
  if (values.length === 0) return { count: 0, avg: null, p50: null, p95: null }
  const sorted = values.sort((a, b) => a - b)
  return {
    count: sorted.length,
    avg: Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.floor(sorted.length * 0.95)],
  }
}

function parseTurnCursor(value: string): { ts: number; id: number } | null {
  const match = /^(\d+):(\d+)$/.exec(value)
  if (!match) return null
  const ts = Number(match[1])
  const id = Number(match[2])
  return Number.isSafeInteger(ts) && Number.isSafeInteger(id) ? { ts, id } : null
}

type A2ARouteEvent = {
  eligible?: unknown
  routed?: unknown
  rolloutPercent?: unknown
  bucket?: unknown
}

function parseA2ARouteEvent(value: string | null): {
  eligible: boolean | null
  routed: boolean | null
  rolloutPercent: number | null
  bucket: number | null
} {
  if (!value) return { eligible: null, routed: null, rolloutPercent: null, bucket: null }
  try {
    const parsed = JSON.parse(value) as A2ARouteEvent
    const number = (candidate: unknown) =>
      typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null
    return {
      eligible: typeof parsed.eligible === "boolean" ? parsed.eligible : null,
      routed: typeof parsed.routed === "boolean" ? parsed.routed : null,
      rolloutPercent: number(parsed.rolloutPercent),
      bucket: number(parsed.bucket),
    }
  } catch {
    return { eligible: null, routed: null, rolloutPercent: null, bucket: null }
  }
}

/** List turn-scoped runtime records for answer-quality synchronization.
 * The cursor is based on the immutable turn_start row, so a reused Loop can
 * contribute multiple independently pageable evaluation units. */
export function listAnswerQualityTurns(
  createdAfter: Date,
  createdBefore: Date,
  after: string,
  limit: number,
): AnswerQualityTurnPage {
  const since = createdAfter.getTime()
  const until = createdBefore.getTime()
  if (!Number.isFinite(since) || !Number.isFinite(until) || until <= since) {
    throw new RangeError("created_before must be later than created_after")
  }
  const cursor = after ? parseTurnCursor(after) : null
  if (after && !cursor) throw new RangeError("after must be a valid turn cursor")
  const boundedLimit = Math.min(Math.max(Math.floor(limit), 1), 100)
  flush()
  const d = db()
  const rows = d.prepare(`
    SELECT t1.id AS start_id, t1.loop_id, t1.turn_id, t1.ts AS start_ts,
      (SELECT MIN(ack.ts) FROM tool_events ack
        WHERE ack.turn_id=t1.turn_id AND ack.loop_id=t1.loop_id AND ack.type='a2a_first_response')
      - (SELECT MIN(req.ts) FROM tool_events req
        WHERE req.turn_id=t1.turn_id AND req.loop_id=t1.loop_id AND req.type='a2a_request_start') AS a2a_first_response,
      (SELECT route.detail FROM tool_events route
        WHERE route.turn_id=t1.turn_id AND route.loop_id=t1.loop_id AND route.type='a2a_route'
        ORDER BY route.ts LIMIT 1) AS a2a_route,
      (SELECT MIN(ft.ts) FROM tool_events ft
        WHERE ft.turn_id=t1.turn_id AND ft.loop_id=t1.loop_id AND ft.type='first_token' AND ft.ts>=t1.ts) - t1.ts AS ttft,
      (SELECT MIN(te.ts) FROM tool_events te
        WHERE te.turn_id=t1.turn_id AND te.loop_id=t1.loop_id AND te.type='turn_end' AND te.ts>=t1.ts) - t1.ts AS ttlt,
      (SELECT te.ok FROM tool_events te
        WHERE te.turn_id=t1.turn_id AND te.loop_id=t1.loop_id AND te.type='turn_end' AND te.ts>=t1.ts ORDER BY te.ts LIMIT 1) AS result_ok,
      (SELECT te.detail FROM tool_events te
        WHERE te.turn_id=t1.turn_id AND te.loop_id=t1.loop_id AND te.type='turn_end' AND te.ts>=t1.ts ORDER BY te.ts LIMIT 1) AS result_subtype,
      (SELECT COUNT(*) FROM tool_events tools
        WHERE tools.turn_id=t1.turn_id AND tools.loop_id=t1.loop_id AND tools.type='tool_use') AS tool_calls,
      (SELECT COALESCE(SUM(tools.duration_ms), 0) FROM tool_events tools
        WHERE tools.turn_id=t1.turn_id AND tools.loop_id=t1.loop_id AND tools.type='tool_use') AS tool_duration_ms
    FROM tool_events t1
    WHERE t1.type = 'turn_start' AND t1.ts >= $since AND t1.ts < $until
      AND ($after_ts < 0 OR t1.ts > $after_ts OR (t1.ts = $after_ts AND t1.id > $after_id))
    ORDER BY t1.ts, t1.id
    LIMIT $limit
  `).all({
    $since: since,
    $until: until,
    $after_ts: cursor?.ts ?? -1,
    $after_id: cursor?.id ?? -1,
    $limit: boundedLimit + 1,
  }) as Array<{
    start_id: number
    loop_id: string
    turn_id: string
    start_ts: number
    a2a_first_response: number | null
    a2a_route: string | null
    ttft: number | null
    ttlt: number | null
    result_ok: number | null
    result_subtype: string | null
    tool_calls: number
    tool_duration_ms: number
  }>
  const hasMore = rows.length > boundedLimit
  const page = rows.slice(0, boundedLimit)
  const data = page.map((row) => {
    const route = parseA2ARouteEvent(row.a2a_route)
    return {
      cursor: `${row.start_ts}:${row.start_id}`,
      loopId: row.loop_id,
      turnId: row.turn_id,
      startedAt: new Date(row.start_ts).toISOString(),
      ttftMs: row.ttft,
      ttltMs: row.ttlt,
      a2aFirstResponseMs: row.a2a_first_response,
      a2aRouterEligible: route.eligible,
      a2aRouterRouted: route.routed,
      a2aRouterRolloutPercent: route.rolloutPercent,
      a2aRouterBucket: route.bucket,
      ok: row.result_ok == null ? null : row.result_ok === 1,
      resultSubtype: row.result_subtype ?? "",
      toolCalls: Number(row.tool_calls) || 0,
      toolDurationMs: Number(row.tool_duration_ms) || 0,
    }
  })
  return {
    data,
    nextCursor: hasMore ? data.at(-1)?.cursor ?? null : null,
    hasMore,
  }
}

export function getAnswerQualityTurn(loopId: string, turnId: string): AnswerQualityTurn | null {
  flush()
  const d = db()
  const row = d.prepare(`
    SELECT t1.id AS start_id, t1.ts AS start_ts,
      (SELECT MIN(ack.ts) FROM tool_events ack
        WHERE ack.turn_id=t1.turn_id AND ack.loop_id=t1.loop_id AND ack.type='a2a_first_response')
      - (SELECT MIN(req.ts) FROM tool_events req
        WHERE req.turn_id=t1.turn_id AND req.loop_id=t1.loop_id AND req.type='a2a_request_start') AS a2a_first_response,
      (SELECT route.detail FROM tool_events route
        WHERE route.turn_id=t1.turn_id AND route.loop_id=t1.loop_id AND route.type='a2a_route'
        ORDER BY route.ts LIMIT 1) AS a2a_route,
      (SELECT MIN(ft.ts) FROM tool_events ft
        WHERE ft.turn_id=t1.turn_id AND ft.loop_id=t1.loop_id AND ft.type='first_token') - t1.ts AS ttft,
      (SELECT MIN(te.ts) FROM tool_events te
        WHERE te.turn_id=t1.turn_id AND te.loop_id=t1.loop_id AND te.type='turn_end') - t1.ts AS ttlt,
      (SELECT te.ok FROM tool_events te
        WHERE te.turn_id=t1.turn_id AND te.loop_id=t1.loop_id AND te.type='turn_end' ORDER BY te.ts LIMIT 1) AS result_ok,
      (SELECT te.detail FROM tool_events te
        WHERE te.turn_id=t1.turn_id AND te.loop_id=t1.loop_id AND te.type='turn_end' ORDER BY te.ts LIMIT 1) AS result_subtype,
      (SELECT COUNT(*) FROM tool_events tools
        WHERE tools.turn_id=t1.turn_id AND tools.loop_id=t1.loop_id AND tools.type='tool_use') AS tool_calls,
      (SELECT COALESCE(SUM(tools.duration_ms), 0) FROM tool_events tools
        WHERE tools.turn_id=t1.turn_id AND tools.loop_id=t1.loop_id AND tools.type='tool_use') AS tool_duration_ms
    FROM tool_events t1
    WHERE t1.loop_id=$loop AND t1.turn_id=$turn AND t1.type='turn_start'
    ORDER BY t1.ts LIMIT 1
  `).get({ $loop: loopId, $turn: turnId }) as {
    start_id: number
    start_ts: number
    a2a_first_response: number | null
    a2a_route: string | null
    ttft: number | null
    ttlt: number | null
    result_ok: number | null
    result_subtype: string | null
    tool_calls: number
    tool_duration_ms: number
  } | null
  if (!row) return null
  const route = parseA2ARouteEvent(row.a2a_route)
  return {
    cursor: `${row.start_ts}:${row.start_id}`,
    loopId,
    turnId,
    startedAt: new Date(row.start_ts).toISOString(),
    ttftMs: row.ttft,
    ttltMs: row.ttlt,
    a2aFirstResponseMs: row.a2a_first_response,
    a2aRouterEligible: route.eligible,
    a2aRouterRouted: route.routed,
    a2aRouterRolloutPercent: route.rolloutPercent,
    a2aRouterBucket: route.bucket,
    ok: row.result_ok == null ? null : row.result_ok === 1,
    resultSubtype: row.result_subtype ?? "",
    toolCalls: Number(row.tool_calls) || 0,
    toolDurationMs: Number(row.tool_duration_ms) || 0,
  }
}

/** Aggregate completed Loopat turn latency by Asia/Shanghai natural day.
 * Missing first_token / turn_end events are excluded from that metric's
 * denominator instead of being reported as zero latency. */
export function getDailyTurnLatency(startDate: string, endDate: string): DailyTurnLatency {
  const startEpoch = dateEpoch(startDate)
  const endEpoch = dateEpoch(endDate)
  const dayCount = Math.floor((endEpoch - startEpoch) / DAY_MS) + 1
  if (!Number.isFinite(startEpoch) || !Number.isFinite(endEpoch) || dayCount < 1 || dayCount > 31) {
    throw new RangeError("start_date and end_date must define 1 to 31 valid days")
  }

  flush()
  const d = db()
  const since = startEpoch - SHANGHAI_OFFSET_MS
  const until = endEpoch + DAY_MS - SHANGHAI_OFFSET_MS
  const rows = d.prepare(`
    SELECT t1.ts AS start_ts,
      (SELECT MIN(ack.ts) FROM tool_events ack
        WHERE ack.turn_id=t1.turn_id AND ack.loop_id=t1.loop_id AND ack.type='a2a_first_response')
      - (SELECT MIN(req.ts) FROM tool_events req
        WHERE req.turn_id=t1.turn_id AND req.loop_id=t1.loop_id AND req.type='a2a_request_start') AS a2a_first_response,
      MIN(ft.ts) - t1.ts AS ttft,
      MIN(te.ts) - t1.ts AS ttlt
    FROM tool_events t1
    LEFT JOIN tool_events ft
      ON ft.turn_id = t1.turn_id AND ft.loop_id = t1.loop_id
      AND ft.type = 'first_token' AND ft.ts >= t1.ts
    LEFT JOIN tool_events te
      ON te.turn_id = t1.turn_id AND te.loop_id = t1.loop_id
      AND te.type = 'turn_end' AND te.ts >= t1.ts
    WHERE t1.type = 'turn_start' AND t1.ts >= $since AND t1.ts < $until
    GROUP BY t1.id, t1.ts
  `).all({ $since: since, $until: until }) as Array<{
    start_ts: number
    a2a_first_response: number | null
    ttft: number | null
    ttlt: number | null
  }>

  const grouped = new Map<string, {
    turns: number
    a2aFirstResponse: number[]
    ttft: number[]
    ttlt: number[]
  }>()
  for (const row of rows) {
    const date = new Date(row.start_ts + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10)
    const group = grouped.get(date) ?? { turns: 0, a2aFirstResponse: [], ttft: [], ttlt: [] }
    group.turns += 1
    if (typeof row.a2a_first_response === "number" && row.a2a_first_response >= 0) {
      group.a2aFirstResponse.push(row.a2a_first_response)
    }
    if (typeof row.ttft === "number" && row.ttft >= 0) group.ttft.push(row.ttft)
    if (typeof row.ttlt === "number" && row.ttlt >= 0) group.ttlt.push(row.ttlt)
    grouped.set(date, group)
  }

  const data: DailyTurnLatencyPoint[] = []
  for (let index = 0; index < dayCount; index++) {
    const date = new Date(startEpoch + index * DAY_MS).toISOString().slice(0, 10)
    const group = grouped.get(date) ?? { turns: 0, a2aFirstResponse: [], ttft: [], ttlt: [] }
    const a2aFirstResponse = latencySummary(group.a2aFirstResponse)
    const ttft = latencySummary(group.ttft)
    const ttlt = latencySummary(group.ttlt)
    data.push({
      date,
      turnCount: group.turns,
      a2aFirstResponseCount: a2aFirstResponse.count,
      a2aFirstResponseAvgMs: a2aFirstResponse.avg,
      a2aFirstResponseP50Ms: a2aFirstResponse.p50,
      a2aFirstResponseP95Ms: a2aFirstResponse.p95,
      ttftCount: ttft.count,
      ttftAvgMs: ttft.avg,
      ttftP50Ms: ttft.p50,
      ttftP95Ms: ttft.p95,
      ttltCount: ttlt.count,
      ttltAvgMs: ttlt.avg,
      ttltP50Ms: ttlt.p50,
      ttltP95Ms: ttlt.p95,
    })
  }
  return {
    generatedAt: new Date().toISOString(),
    timezone: "Asia/Shanghai",
    startDate,
    endDate,
    data,
  }
}

/** Return a bounded set of slow turns for internal latency investigation.
 * Prompts, tool results and raw event details are intentionally excluded. */
export function getSlowTurnLatency(
  startDate: string,
  endDate: string,
  metric: "ttft" | "ttlt",
  limit: number,
): SlowTurnLatency[] {
  const startEpoch = dateEpoch(startDate)
  const endEpoch = dateEpoch(endDate)
  const dayCount = Math.floor((endEpoch - startEpoch) / DAY_MS) + 1
  if (!Number.isFinite(startEpoch) || !Number.isFinite(endEpoch) || dayCount < 1 || dayCount > 7) {
    throw new RangeError("start_date and end_date must define 1 to 7 valid days")
  }
  const boundedLimit = Math.min(Math.max(Math.floor(limit), 1), 20)
  flush()
  const d = db()
  const since = startEpoch - SHANGHAI_OFFSET_MS
  const until = endEpoch + DAY_MS - SHANGHAI_OFFSET_MS
  const rows = d.prepare(`
    SELECT t1.loop_id, t1.turn_id, t1.ts AS start_ts,
      MIN(ft.ts) - t1.ts AS ttft,
      MIN(te.ts) - t1.ts AS ttlt,
      MIN(te.ok) AS result_ok,
      MIN(te.detail) AS result_subtype
    FROM tool_events t1
    LEFT JOIN tool_events ft
      ON ft.turn_id = t1.turn_id AND ft.loop_id = t1.loop_id
      AND ft.type = 'first_token' AND ft.ts >= t1.ts
    LEFT JOIN tool_events te
      ON te.turn_id = t1.turn_id AND te.loop_id = t1.loop_id
      AND te.type = 'turn_end' AND te.ts >= t1.ts
    WHERE t1.type = 'turn_start' AND t1.ts >= $since AND t1.ts < $until
    GROUP BY t1.id, t1.loop_id, t1.turn_id, t1.ts
  `).all({ $since: since, $until: until }) as Array<{
    loop_id: string
    turn_id: string
    start_ts: number
    ttft: number | null
    ttlt: number | null
    result_ok: number | null
    result_subtype: string | null
  }>
  const selected = rows
    .filter((row) => typeof row[metric] === "number" && row[metric] >= 0)
    .sort((left, right) => Number(right[metric]) - Number(left[metric]))
    .slice(0, boundedLimit)

  return selected.map((row) => {
    const tools = d.prepare(`
      SELECT tool, bucket, evkey, duration_ms, ok
      FROM tool_events
      WHERE loop_id = $loop AND turn_id = $turn AND type = 'tool_use'
      ORDER BY COALESCE(duration_ms, -1) DESC
    `).all({ $loop: row.loop_id, $turn: row.turn_id }) as Array<{
      tool: string | null
      bucket: string | null
      evkey: string | null
      duration_ms: number | null
      ok: number | null
    }>
    return {
      loopId: row.loop_id,
      turnId: row.turn_id,
      startedAt: new Date(row.start_ts).toISOString(),
      ttftMs: row.ttft,
      ttltMs: row.ttlt,
      ok: row.result_ok == null ? null : row.result_ok === 1,
      resultSubtype: row.result_subtype ?? "",
      toolCalls: tools.length,
      toolDurationMs: tools.reduce(
        (sum, tool) => sum + (typeof tool.duration_ms === "number" ? tool.duration_ms : 0),
        0,
      ),
      slowestTools: tools.slice(0, 5).map((tool) => ({
        tool: tool.tool ?? "",
        bucket: tool.bucket ?? "",
        key: tool.evkey ?? "",
        durationMs: tool.duration_ms,
        ok: tool.ok == null ? null : tool.ok === 1,
      })),
    }
  })
}

// ── Agent trace ────────────────────────────────────────────────────────────
export interface TraceEvent {
  ts: number
  turnId: string
  seq: number
  type: EventType
  tool: string | null
  bucket: string | null
  evkey: string | null
  durationMs: number | null
  ok: number | null
  detail: string | null
}

/** Ordered event chain for one loop (the agent's run trace). */
export function getLoopTrace(loopId: string): { loopId: string; turns: number; events: TraceEvent[] } {
  flush()
  const d = db()
  const rows = d.prepare(
    `SELECT ts, turn_id, seq, type, tool, bucket, evkey, duration_ms, ok, detail
     FROM tool_events WHERE loop_id = $loop ORDER BY ts, turn_id, seq`,
  ).all({ $loop: loopId }) as any[]
  const turns = new Set<string>()
  const events: TraceEvent[] = rows.map((r) => {
    turns.add(r.turn_id)
    return {
      ts: Number(r.ts), turnId: r.turn_id, seq: Number(r.seq), type: r.type,
      tool: r.tool, bucket: r.bucket, evkey: r.evkey,
      durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
      ok: r.ok == null ? null : Number(r.ok), detail: r.detail,
    }
  })
  return { loopId, turns: turns.size, events }
}

// ── Backfill from messages.jsonl (history) ─────────────────────────────────
/** Rebuild historical tool_use events from each loop's messages.jsonl. Skips
 *  loops that already have live rows (avoids double counting post-deploy turns).
 *  Re-running clears prior backfill rows first. */
export async function backfillToolEvents(): Promise<{ loops: number; events: number }> {
  const d = db()
  d.exec(`DELETE FROM tool_events WHERE src = 'backfill'`)
  const liveLoops = new Set(
    (d.prepare(`SELECT DISTINCT loop_id FROM tool_events WHERE src = 'live'`).all() as any[]).map((r) => r.loop_id),
  )
  let loopIds: string[] = []
  try {
    loopIds = (await readdir(loopsDir(), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch { return { loops: 0, events: 0 } }

  let loops = 0, events = 0
  const batch: ToolEvent[] = []
  for (const id of loopIds) {
    if (liveLoops.has(id)) continue
    let user = "unknown", profiles: string[] = [], createdMs = Date.now()
    try {
      const meta = JSON.parse(await readFile(loopMetaPath(id), "utf8"))
      user = meta.createdBy ?? meta.driver ?? "unknown"
      profiles = Array.isArray(meta?.config?.profiles) ? meta.config.profiles : []
      const ca = meta.createdAt ?? meta.created_at
      if (ca) createdMs = Date.parse(ca) || createdMs
    } catch { continue }
    const f = loopHistoryPath(id)
    if (!existsSync(f)) continue
    let raw: string
    try { raw = await readFile(f, "utf8") } catch { continue }
    let seq = 0, had = false
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      for (const tu of toolUsesInLine(line)) {
        const { bucket, evkey } = classifyToolUse(tu.name, tu.input)
        batch.push({ ts: createdMs, loopId: id, user, profiles, turnId: `bf:${id}`, seq: seq++, type: "tool_use", tool: tu.name, bucket, evkey, src: "backfill" })
        events++; had = true
        if (batch.length >= 500) { insertMany(batch.splice(0, batch.length)) }
      }
    }
    if (had) loops++
  }
  insertMany(batch)
  return { loops, events }
}
