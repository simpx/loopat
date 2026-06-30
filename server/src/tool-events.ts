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
export type EventType = "turn_start" | "tool_use" | "turn_end"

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
  durationMs?: number | null
  ok?: number | null // 1/0
  detail?: string | null // turn_start: prompt preview; turn_end: result subtype
  src?: "live" | "backfill"
}

/** Cheap classification of a tool_use (no disk reads). */
export function classifyToolUse(name: string, input: any): { bucket: Bucket; evkey: string } {
  if (name.startsWith("mcp__")) return { bucket: "mcp", evkey: name.split("__")[1] || "?" }
  if (name === "Skill" || name === "SlashCommand") {
    return { bucket: "skill", evkey: String(input?.skill || input?.command || "?") }
  }
  if (name === "Bash" && typeof input?.command === "string") {
    const cli = extractCli(input.command)
    if (cli) return { bucket: "cli", evkey: cli }
  }
  return { bucket: "builtin", evkey: name }
}

// ── DB ───────────────────────────────────────────────────────────────────
let _db: Database | null = null
function db(): Database {
  if (_db) return _db
  const d = new Database(toolEventsDbPath(), { create: true })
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
      duration_ms INTEGER,
      ok          INTEGER,
      detail      TEXT,
      src         TEXT    NOT NULL DEFAULT 'live'
    );
    CREATE INDEX IF NOT EXISTS idx_te_ts     ON tool_events(ts);
    CREATE INDEX IF NOT EXISTS idx_te_loop   ON tool_events(loop_id, turn_id, seq);
    CREATE INDEX IF NOT EXISTS idx_te_bucket ON tool_events(type, bucket);
  `)
  _db = d
  return d
}

const INSERT_SQL = `
  INSERT INTO tool_events (ts, loop_id, user, profiles, turn_id, seq, type, tool, bucket, evkey, duration_ms, ok, detail, src)
  VALUES ($ts,$loop_id,$user,$profiles,$turn_id,$seq,$type,$tool,$bucket,$evkey,$duration_ms,$ok,$detail,$src)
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
  buffer.push(e)
  ensureFlusher()
  if (buffer.length >= FLUSH_MAX) flush()
}

/** Drain the buffer synchronously — call on shutdown. */
export function flushToolEvents(): void {
  flush()
}

// ── Aggregation (usage stats from DB) ──────────────────────────────────────
export async function aggregateUsageFromDb(opts: { since?: number | null; until?: number | null } = {}): Promise<UsageStats> {
  flush() // make the freshest events queryable
  const d = db()
  const since = opts.since ?? null
  const until = opts.until ?? null
  const where: string[] = ["type = 'tool_use'"]
  const params: Record<string, number> = {}
  if (since) { where.push("ts >= $since"); params.$since = since }
  if (until) { where.push("ts <= $until"); params.$until = until }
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

  return {
    generatedAt: new Date().toISOString(),
    window: { since: since ? new Date(since).toISOString() : null, until: until ? new Date(until).toISOString() : null },
    subagents: false,
    loopsScanned: Number(totals?.loops ?? 0),
    toolCalls: Number(totals?.calls ?? 0),
    tools, cli, mcp, mcpByServer, skills, byModule, byUser, byProfile, unusedSkills,
  }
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
