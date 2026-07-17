/**
 * Offline usage aggregation: walk every loop's persisted SDK message log
 * (`loops/<id>/messages.jsonl`) and tally tool / skill / MCP usage. Read-only,
 * uses already-persisted data — no new instrumentation. Admin-only endpoint
 * calls collectUsageStats().
 *
 * Buckets a `tool_use` block by its `name`:
 *   - `mcp__<server>__<tool>`        → MCP bucket (split server + tool)
 *   - `Skill` / `SlashCommand`       → skill bucket (name from input.skill / .command)
 *   - everything else                → built-in tool bucket
 *
 * Skills are attributed to the module/tier that defines them (team / profile /
 * personal / marketplace) via an on-disk index built from the skills dirs.
 *
 * Caveats (documented for the caller):
 *   - The time window filters whole loops by meta.createdAt, not per-call.
 *   - Sub-agent (Agent tool) tool calls live in separate transcripts; include
 *     them with opts.subagents (best-effort — same tool_use shape).
 *   - Retried/errored tool_use blocks count as attempts (not deduped).
 */
import { readdir, readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  loopsDir,
  loopMetaPath,
  loopHistoryPath,
  loopClaudeDir,
  workspaceTeamSkillsDir,
  workspaceProfilesDir,
  personalSkillsDir,
  personalProfilesDir,
} from "./paths"
import { listUsers } from "./auth"

export type UsageStats = {
  generatedAt: string
  window: { since: string | null; until: string | null }
  subagents: boolean
  loopsScanned: number
  toolCalls: number
  /** Built-in tools (Bash/Read/Edit/...) by name. */
  tools: Record<string, number>
  /** CLIs invoked via Bash: leading binary of each command → count. */
  cli: Record<string, number>
  /** MCP tools: full `mcp__server__tool` name → count. */
  mcp: Record<string, number>
  /** MCP usage rolled up to the server. */
  mcpByServer: Record<string, number>
  /** Skill invocations: name → {count, module}. */
  skills: Array<{ name: string; module: string; count: number }>
  /** Skill calls rolled up to the defining module/tier. */
  byModule: Record<string, number>
  /** Tool calls attributed to the loop's driver. */
  byUser: Record<string, number>
  /** Tool calls attributed to each of the loop's profiles. */
  byProfile: Record<string, number>
  /** Skills defined on disk but never invoked in the window. */
  unusedSkills: Array<{ name: string; module: string }>
  /** Per-tool performance: success rate + duration P50/P95, by bucket/evkey.
   *  Only populated by aggregateUsageFromDb (DB-backed); collectUsageStats
   *  (jsonl-backed) returns [] since it has no ok/duration data. */
  toolPerf: Array<{
    bucket: string
    evkey: string
    tool?: string | null
    /** true when this row is rolled up by bucket+evkey for overview rows. */
    rollup?: boolean
    count: number
    successCount: number
    successRate: number  // 0..1, or NaN if count=0
    p50: number | null   // median duration_ms
    p95: number | null   // 95th percentile duration_ms
  }>
  /** Workspace-level average tool duration (ms) across all tool_use rows
   *  with non-null duration_ms and ok IS NOT NULL (matches the toolPerf
   *  denominator — in-flight/backfilled rows excluded). null when no
   *  duration data exists (collectUsageStats jsonl path, or empty window). */
  avgDurationMs: number | null
}

const inc = (m: Record<string, number>, k: string, n = 1) => {
  m[k] = (m[k] ?? 0) + n
}

const SHELL_BUILTINS = new Set([
  "cd", "echo", "export", "set", "unset", "true", "false", ":", "source", ".",
  "eval", "exec", "test", "[", "read", "pwd", "printf", "alias", "wait",
])

/** Best-effort: extract the primary CLI binary a Bash command runs. Strips
 *  leading `cd … &&`, env-var assignments and sudo/time/nohup wrappers, then
 *  takes the first token and basenames it. Returns null for shell builtins or
 *  when nothing meaningful is found. */
export function extractCli(command: string): string | null {
  let s = (command ?? "").split("\n").find((l) => l.trim()) ?? ""
  s = s.trim()
  // strip a leading `cd <dir> && ` / `cd <dir>;`
  s = s.replace(/^cd\s+[^\s;&|]+\s*(&&|;)\s*/, "")
  // strip leading env-var assignments: FOO=bar BAZ="x" …
  // and sudo/time/nohup/exec wrappers
  for (;;) {
    const next = s
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/, "")
      .replace(/^(?:sudo|time|nohup|exec|command|env)\s+/, "")
    if (next === s) break
    s = next
  }
  const m = s.match(/^([^\s;|&<>()]+)/)
  if (!m) return null
  let bin = m[1]
  if (bin.includes("/")) bin = bin.slice(bin.lastIndexOf("/") + 1)
  if (!bin || SHELL_BUILTINS.has(bin)) return null
  return bin.slice(0, 64)
}

/** Build skillName → module index from the on-disk skill dirs across tiers. */
export async function buildSkillModuleIndex(): Promise<Map<string, string>> {
  const idx = new Map<string, string>()
  const addDir = async (dir: string, module: string) => {
    if (!existsSync(dir)) return
    let entries: string[] = []
    try {
      entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
    } catch {
      return
    }
    for (const name of entries) {
      // First writer wins by precedence order below (team is set first); we
      // only set if absent so a personal/profile override doesn't relabel a
      // team skill of the same name (compose shadows at runtime, but for
      // attribution we report the canonical defining tier).
      if (!idx.has(name)) idx.set(name, module)
    }
  }

  // team (workspace)
  await addDir(workspaceTeamSkillsDir(), "team")
  // workspace profiles: profiles/<role>/.claude/skills
  const wpDir = workspaceProfilesDir()
  if (existsSync(wpDir)) {
    for (const role of await safeDirs(wpDir)) {
      await addDir(join(wpDir, role, ".claude", "skills"), `profile:${role}`)
    }
  }
  // personal (per user) + personal profiles
  let users: { id: string }[] = []
  try {
    users = await listUsers()
  } catch {}
  for (const u of users) {
    await addDir(personalSkillsDir(u.id), `personal:${u.id}`)
    const ppDir = personalProfilesDir(u.id)
    if (existsSync(ppDir)) {
      for (const role of await safeDirs(ppDir)) {
        await addDir(join(ppDir, role, ".claude", "skills"), `personal:${u.id}/profile:${role}`)
      }
    }
  }
  return idx
}

async function safeDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return []
  }
}

/** Resolve a skill invocation name to its module. Plugin-qualified names
 *  (`<plugin>:<skill>`) are marketplace skills. */
function skillModule(name: string, idx: Map<string, string>): string {
  if (name.includes(":")) return `marketplace:${name.split(":")[0]}`
  return idx.get(name) ?? "unknown"
}

/** Extract tool_use blocks from one JSONL line (loopat or CC-native shape). */
export function toolUsesInLine(line: string): Array<{ name: string; input: any }> {
  let d: any
  try {
    d = JSON.parse(line)
  } catch {
    return []
  }
  const content = d?.message?.content ?? d?.content
  if (!Array.isArray(content)) return []
  const out: Array<{ name: string; input: any }> = []
  for (const b of content) {
    if (b && typeof b === "object" && b.type === "tool_use" && typeof b.name === "string") {
      out.push({ name: b.name, input: b.input ?? {} })
    }
  }
  return out
}

async function* subagentTranscripts(loopId: string): AsyncGenerator<string> {
  // .claude/projects/<projdir>/<session>/subagents/agent-*.jsonl
  const projects = join(loopClaudeDir(loopId), "projects")
  if (!existsSync(projects)) return
  const stack = [projects]
  while (stack.length) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile() && e.name.startsWith("agent-") && e.name.endsWith(".jsonl")) yield p
    }
  }
}

export async function collectUsageStats(opts: {
  since?: number | null
  until?: number | null
  subagents?: boolean
} = {}): Promise<UsageStats> {
  const since = opts.since ?? null
  const until = opts.until ?? null
  const subagents = !!opts.subagents
  const skillIdx = await buildSkillModuleIndex()

  const stats: UsageStats = {
    generatedAt: new Date().toISOString(),
    window: { since: since ? new Date(since).toISOString() : null, until: until ? new Date(until).toISOString() : null },
    subagents,
    loopsScanned: 0,
    toolCalls: 0,
    tools: {},
    cli: {},
    mcp: {},
    mcpByServer: {},
    skills: [],
    byModule: {},
    byUser: {},
    byProfile: {},
    unusedSkills: [],
    toolPerf: [],
    avgDurationMs: null,
  }
  const skillCounts: Record<string, { module: string; count: number }> = {}

  let loopIds: string[] = []
  try {
    loopIds = (await readdir(loopsDir(), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    loopIds = []
  }

  for (const id of loopIds) {
    // meta: driver, profiles, createdAt — also used for the time-window filter.
    let createdBy = "unknown"
    let profiles: string[] = []
    let createdMs: number | null = null
    try {
      const meta = JSON.parse(await readFile(loopMetaPath(id), "utf8"))
      createdBy = meta.createdBy ?? meta.driver ?? "unknown"
      profiles = Array.isArray(meta?.config?.profiles) ? meta.config.profiles : []
      const ca = meta.createdAt ?? meta.created_at
      createdMs = ca ? Date.parse(ca) : null
    } catch {
      // no meta → skip (not a real loop dir)
      continue
    }
    if (since && createdMs !== null && createdMs < since) continue
    if (until && createdMs !== null && createdMs > until) continue

    const files = [loopHistoryPath(id)]
    if (subagents) for await (const f of subagentTranscripts(id)) files.push(f)

    let loopHadCalls = false
    for (const file of files) {
      if (!existsSync(file)) continue
      let raw: string
      try {
        raw = await readFile(file, "utf8")
      } catch {
        continue
      }
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue
        for (const tu of toolUsesInLine(line)) {
          stats.toolCalls++
          loopHadCalls = true
          inc(stats.byUser, createdBy)
          for (const p of profiles) inc(stats.byProfile, p)
          if (tu.name.startsWith("mcp__")) {
            inc(stats.mcp, tu.name)
            const server = tu.name.split("__")[1] ?? "?"
            inc(stats.mcpByServer, server)
          } else if (tu.name === "Skill" || tu.name === "SlashCommand") {
            const sk = (tu.input?.skill || tu.input?.command || "?").toString()
            const mod = skillModule(sk, skillIdx)
            const cur = skillCounts[sk] ?? { module: mod, count: 0 }
            cur.count++
            skillCounts[sk] = cur
            inc(stats.byModule, mod)
          } else {
            inc(stats.tools, tu.name)
            if (tu.name === "Bash" && typeof tu.input?.command === "string") {
              const cli = extractCli(tu.input.command)
              if (cli) inc(stats.cli, cli)
            }
          }
        }
      }
    }
    if (loopHadCalls || createdMs !== null) stats.loopsScanned++
  }

  stats.skills = Object.entries(skillCounts)
    .map(([name, v]) => ({ name, module: v.module, count: v.count }))
    .sort((a, b) => b.count - a.count)

  // Skills defined on disk but never invoked in the window.
  for (const [name, module] of skillIdx) {
    if (!skillCounts[name]) stats.unusedSkills.push({ name, module })
  }
  stats.unusedSkills.sort((a, b) => a.module.localeCompare(b.module) || a.name.localeCompare(b.name))

  return stats
}
