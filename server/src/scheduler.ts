/**
 * Scheduled tasks — run a loop turn on a schedule (once / interval / daily / cron).
 *
 * A scheduled task fires a prompt either into an EXISTING loop (continue the
 * conversation) or by creating a FRESH loop each time (a recurring "job").
 * Firing reuses the normal turn path (createLoop + session.sendUserText), so a
 * scheduled run is indistinguishable from a user-typed turn — same sandbox,
 * profiles, vault, providers.
 *
 * Store: $LOOPAT_HOME/schedules.json (plain JSON, keyed by id, carries userId —
 * no secrets; the credential to act is the user's own loop/session).
 */
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomBytes } from "node:crypto"
import { LOOPAT_HOME } from "./paths"
import { createLoop, getLoop } from "./loops"
import { getSession } from "./session"

const SCHEDULES_PATH = join(LOOPAT_HOME, "schedules.json")
const TICK_MS = 30_000

// ── schedule kinds ──────────────────────────────────────────────────────────
export type Schedule =
  | { kind: "once"; at: string }                          // ISO timestamp
  | { kind: "interval"; everyMinutes: number }            // fixed cadence
  | { kind: "daily"; time: string; days?: number[] }      // "HH:MM" local; days = 0..6 (Sun..Sat), empty = every day
  | { kind: "cron"; expr: string }                        // standard 5-field cron (min hour dom mon dow), local time

export type ScheduledTask = {
  id: string
  userId: string
  label: string
  prompt: string
  /** Target an existing loop (continue it). Mutually exclusive with newLoop. */
  loopId?: string
  /** Create a fresh loop each fire. */
  newLoop?: { repo?: string; profiles?: string[]; vault?: string; mountAllLoops?: boolean }
  schedule: Schedule
  enabled: boolean
  createdAt: string
  nextRunAt?: number          // epoch ms; undefined once a "once" task is done
  lastRunAt?: string
  lastError?: string
  lastLoopId?: string
}

export type ScheduledTaskView = Omit<ScheduledTask, "userId">

type SchedulesFile = { schedules: Record<string, ScheduledTask> }

let cached: SchedulesFile | null = null
let writeLock: Promise<void> = Promise.resolve()
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeLock.then(fn, fn)
  writeLock = next.then(() => {}, () => {})
  return next
}

async function read(): Promise<SchedulesFile> {
  if (cached) return cached
  if (!existsSync(SCHEDULES_PATH)) { cached = { schedules: {} }; return cached }
  try {
    const parsed = JSON.parse(await readFile(SCHEDULES_PATH, "utf8")) as SchedulesFile
    cached = parsed && typeof parsed.schedules === "object" ? parsed : { schedules: {} }
  } catch { cached = { schedules: {} } }
  return cached
}
async function write(data: SchedulesFile): Promise<void> {
  await mkdir(dirname(SCHEDULES_PATH), { recursive: true })
  await writeFile(SCHEDULES_PATH, JSON.stringify(data, null, 2) + "\n")
  cached = data
}

function genId(): string { return `sch_${randomBytes(6).toString("hex")}` }

// ── next-run computation ────────────────────────────────────────────────────
// All schedules are evaluated in the server's LOCAL timezone.

/** Parse one cron field (min/hour/dom/mon/dow) into a membership test. */
function cronFieldMatcher(field: string, min: number, max: number): (v: number) => boolean {
  if (field === "*") return () => true
  const allow = new Set<number>()
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/")
    const step = stepPart ? parseInt(stepPart, 10) : 1
    if (!step || step < 1) continue
    let lo = min, hi = max
    if (rangePart && rangePart !== "*") {
      const [a, b] = rangePart.split("-")
      lo = parseInt(a, 10)
      hi = b !== undefined ? parseInt(b, 10) : lo
      if (Number.isNaN(lo)) continue
      if (Number.isNaN(hi)) hi = lo
    }
    for (let v = lo; v <= hi; v += step) if (v >= min && v <= max) allow.add(v)
  }
  return (v) => allow.has(v)
}

function cronMatchers(expr: string) {
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) throw new Error(`cron must have 5 fields (min hour dom mon dow), got ${f.length}`)
  return {
    minute: cronFieldMatcher(f[0], 0, 59),
    hour: cronFieldMatcher(f[1], 0, 23),
    dom: cronFieldMatcher(f[2], 1, 31),
    month: cronFieldMatcher(f[3], 1, 12),
    dow: cronFieldMatcher(f[4], 0, 6),
    domRestricted: f[2] !== "*",
    dowRestricted: f[4] !== "*",
  }
}

/** Validate a schedule (throws on bad input). Call before persisting. */
export function validateSchedule(s: Schedule): void {
  if (s.kind === "once") { if (Number.isNaN(Date.parse(s.at))) throw new Error("once.at must be an ISO timestamp") }
  else if (s.kind === "interval") { if (!(s.everyMinutes >= 1)) throw new Error("interval.everyMinutes must be >= 1") }
  else if (s.kind === "daily") { if (!/^\d{1,2}:\d{2}$/.test(s.time)) throw new Error("daily.time must be HH:MM") }
  else if (s.kind === "cron") { cronMatchers(s.expr) /* throws if malformed */ }
  else throw new Error("unknown schedule kind")
}

/** Next fire time (epoch ms) strictly after `fromMs`, or null if none (past once). */
export function computeNextRun(s: Schedule, fromMs: number): number | null {
  if (s.kind === "once") {
    const t = Date.parse(s.at)
    return t > fromMs ? t : null
  }
  if (s.kind === "interval") {
    return fromMs + s.everyMinutes * 60_000
  }
  if (s.kind === "daily") {
    const [hh, mm] = s.time.split(":").map((x) => parseInt(x, 10))
    const days = s.days && s.days.length ? new Set(s.days) : null
    const d = new Date(fromMs)
    for (let i = 0; i <= 8; i++) {
      const cand = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, hh, mm, 0, 0)
      if (cand.getTime() > fromMs && (!days || days.has(cand.getDay()))) return cand.getTime()
    }
    return null
  }
  if (s.kind === "cron") {
    const m = cronMatchers(s.expr)
    // Scan minute-by-minute from the next whole minute, up to ~1 year.
    let t = new Date(Math.floor(fromMs / 60_000) * 60_000 + 60_000)
    for (let i = 0; i < 366 * 24 * 60; i++) {
      const domOk = m.dom(t.getDate())
      const dowOk = m.dow(t.getDay())
      // cron semantics: if BOTH dom and dow are restricted, match if EITHER holds.
      const dayOk = (m.domRestricted && m.dowRestricted) ? (domOk || dowOk)
        : (m.domRestricted ? domOk : (m.dowRestricted ? dowOk : true))
      if (m.minute(t.getMinutes()) && m.hour(t.getHours()) && m.month(t.getMonth() + 1) && dayOk) {
        return t.getTime()
      }
      t = new Date(t.getTime() + 60_000)
    }
    return null
  }
  return null
}

// ── CRUD ────────────────────────────────────────────────────────────────────
function toView(t: ScheduledTask): ScheduledTaskView {
  const { userId, ...rest } = t
  return rest
}

export async function listSchedules(userId: string): Promise<ScheduledTaskView[]> {
  const f = await read()
  return Object.values(f.schedules)
    .filter((t) => t.userId === userId)
    .map(toView)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

// A task whose prompt expects the cross-loop view (it reads `/loopat/loops`
// or talks about mountAllLoops) but doesn't actually request the mount fires
// an empty run: the loop opens, finds `/loopat/loops` missing, and gives up.
// That exact drift bit the "知识保鲜" task — its prompt claimed the mount was
// on while newLoop was `{}`. Auto-correct on save so prompt and config can't
// diverge: new-loop tasks with cross-loop intent in the prompt get
// mountAllLoops forced on. (No-op for tasks targeting an existing loopId —
// there's no newLoop to mount.)
const CROSS_LOOP_HINT = /\/loopat\/loops|mountAllLoops|mount_all_loops|cross-loop|cross loop|跨\s*loop/i
function autoEnableCrossLoopMount(task: ScheduledTask): void {
  if (task.loopId || !task.newLoop || task.newLoop.mountAllLoops) return
  if (CROSS_LOOP_HINT.test(task.prompt)) {
    task.newLoop = { ...task.newLoop, mountAllLoops: true }
  }
}

export async function createSchedule(userId: string, input: {
  label?: string; prompt: string; loopId?: string;
  newLoop?: { repo?: string; profiles?: string[]; vault?: string; mountAllLoops?: boolean };
  schedule: Schedule; enabled?: boolean;
}): Promise<ScheduledTaskView> {
  if (!input.prompt || !input.prompt.trim()) throw new Error("prompt required")
  validateSchedule(input.schedule)
  const now = Date.now()
  const task: ScheduledTask = {
    id: genId(),
    userId,
    label: (input.label || "").trim() || "scheduled task",
    prompt: input.prompt,
    loopId: input.loopId || undefined,
    newLoop: input.loopId ? undefined : (input.newLoop ?? {}),
    schedule: input.schedule,
    enabled: input.enabled !== false,
    createdAt: new Date(now).toISOString(),
    nextRunAt: computeNextRun(input.schedule, now) ?? undefined,
  }
  autoEnableCrossLoopMount(task)
  return withLock(async () => {
    const f = await read()
    f.schedules[task.id] = task
    await write(f)
    return toView(task)
  })
}

export async function updateSchedule(userId: string, id: string, patch: {
  label?: string; prompt?: string; schedule?: Schedule; enabled?: boolean;
  loopId?: string; newLoop?: { repo?: string; profiles?: string[]; vault?: string; mountAllLoops?: boolean };
}): Promise<ScheduledTaskView | null> {
  if (patch.schedule) validateSchedule(patch.schedule)
  return withLock(async () => {
    const f = await read()
    const t = f.schedules[id]
    if (!t || t.userId !== userId) return null
    if (typeof patch.label === "string" && patch.label.trim()) t.label = patch.label.trim()
    if (typeof patch.prompt === "string" && patch.prompt.trim()) t.prompt = patch.prompt
    if (patch.loopId !== undefined) { t.loopId = patch.loopId || undefined; if (t.loopId) t.newLoop = undefined }
    if (patch.newLoop !== undefined && !t.loopId) t.newLoop = patch.newLoop
    if (patch.schedule) t.schedule = patch.schedule
    if (typeof patch.enabled === "boolean") t.enabled = patch.enabled
    // Re-apply cross-loop auto-correct: a prompt or newLoop edit may have just
    // introduced cross-loop intent (or cleared the mount), so keep them in sync.
    autoEnableCrossLoopMount(t)
    // Recompute next run whenever schedule/enabled changed.
    t.nextRunAt = t.enabled ? (computeNextRun(t.schedule, Date.now()) ?? undefined) : undefined
    await write(f)
    return toView(t)
  })
}

export async function deleteSchedule(userId: string, id: string): Promise<boolean> {
  return withLock(async () => {
    const f = await read()
    const t = f.schedules[id]
    if (!t || t.userId !== userId) return false
    delete f.schedules[id]
    await write(f)
    return true
  })
}

/** Fire a task right now (manual "run"); does not affect the schedule. */
export async function runScheduleNow(userId: string, id: string): Promise<{ ok: boolean; error?: string; loopId?: string }> {
  const f = await read()
  const t = f.schedules[id]
  if (!t || t.userId !== userId) return { ok: false, error: "not found" }
  return fireTask(t)
}

// ── firing ──────────────────────────────────────────────────────────────────
async function fireTask(t: ScheduledTask): Promise<{ ok: boolean; error?: string; loopId?: string }> {
  try {
    let loopId = t.loopId
    if (loopId) {
      const meta = await getLoop(loopId)
      if (!meta) throw new Error(`target loop ${loopId} not found`)
      if (meta.createdBy !== t.userId) throw new Error("target loop not owned by scheduler user")
    } else {
      const ts = new Date().toISOString().slice(5, 16).replace("T", " ")
      const meta = await createLoop({
        title: `${t.label} · ${ts}`,
        createdBy: t.userId,
        profiles: t.newLoop?.profiles,
        vault: t.newLoop?.vault,
        repo: t.newLoop?.repo,
        mountAllLoops: t.newLoop?.mountAllLoops,
      })
      loopId = meta.id
    }
    // Fire the turn the same way a user message does. bypassPermissions so the
    // unattended run isn't blocked on a permission prompt.
    await getSession(loopId).sendUserText(
      t.prompt,
      "bypassPermissions",
      undefined,
      undefined,
      { authenticatedUserId: t.userId },
    )
    return { ok: true, loopId }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) }
  }
}

// ── scheduler tick ──────────────────────────────────────────────────────────
let started = false
export function startScheduler(): void {
  if (started) return
  started = true
  const tick = async () => {
    const now = Date.now()
    let due: ScheduledTask[] = []
    try {
      const f = await read()
      due = Object.values(f.schedules).filter((t) => t.enabled && t.nextRunAt !== undefined && t.nextRunAt <= now)
    } catch { return }
    for (const t of due) {
      const res = await fireTask(t)
      await withLock(async () => {
        const f = await read()
        const cur = f.schedules[t.id]
        if (!cur) return
        cur.lastRunAt = new Date().toISOString()
        cur.lastError = res.ok ? undefined : res.error
        if (res.loopId) cur.lastLoopId = res.loopId
        const nxt = computeNextRun(cur.schedule, Date.now())
        if (nxt === null) { cur.nextRunAt = undefined; cur.enabled = false } // once / past
        else cur.nextRunAt = nxt
        await write(f)
      })
      console.log(`[scheduler] fired ${t.id} (${t.label}) ok=${res.ok}${res.error ? ` err=${res.error}` : ""}${res.loopId ? ` loop=${res.loopId.slice(0, 8)}` : ""}`)
    }
  }
  setInterval(() => { void tick().catch((e) => console.warn(`[scheduler] tick: ${e?.message ?? e}`)) }, TICK_MS)
  console.log(`[scheduler] started (tick ${TICK_MS / 1000}s)`)
}

/** For tests. */
export function _resetCache(): void { cached = null }
