/**
 * System prompt composition. Layers:
 *   L1 (preset)     Claude Code preset — built-in
 *   L2 (doctrine)   bundled platform doctrine (server/templates/CLAUDE.md):
 *                   sandbox layout, virtual paths, memory model. Always loaded.
 *                   Injected via `systemPrompt.append`.
 *   L2+ (workspace) optional workspace supplement at knowledge/.loopat/claude/CLAUDE.md.
 *                   Bound into CLAUDE_CONFIG_DIR/CLAUDE.md and auto-loaded by
 *                   Claude Code as user-tier (settingSources: ["user", ...]).
 *                   See bwrap.ts for the bind.
 *   L2++ (project)  optional <workdir>/CLAUDE.md auto-loaded by Claude Code
 *                   itself (enabled via `settingSources: [..., "project"]`).
 *   L3 (runtime)    per-loop dynamic info (title/id/branch/repo).
 *                   Injected via `systemPrompt.append`.
 *
 * Doctrine uses **virtual paths** (/loopat/loop/<id>/, /loopat/context/*) since
 * the loop runs inside the outer bwrap sandbox and that's what Claude sees.
 */
import { readFile } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { effectiveDriver, type LoopMeta } from "./loops"
import { listLoopAgents } from "./compose"
import { bundledDoctrinePath, personalNotesDir, personalKnowledgeDir, loopImportsManifestPath } from "./paths"

const execFileP = promisify(execFile)

let cachedBundled: string | null = null

async function loadBundled(): Promise<string> {
  if (cachedBundled !== null) return cachedBundled
  cachedBundled = await readFile(bundledDoctrinePath(), "utf8")
  return cachedBundled
}

export function invalidateDoctrineCache(): void {
  cachedBundled = null
}

async function detectTrunkBranch(repoDir: string): Promise<string> {
  try {
    const { stdout } = await execFileP("git", ["-C", repoDir, "symbolic-ref", "--short", "HEAD"])
    return stdout.trim() || "main"
  } catch {
    return "main"
  }
}

async function buildRuntimeBlock(loop: LoopMeta): Promise<string> {
  const repoLine = (() => {
    if (!loop.repo) return "(no repo bound — empty workdir)"
    const repos = loop.repo.split(",").map(s => s.trim()).filter(Boolean)
    const branches = (loop.branch ?? "").split(",").map(s => s.trim())
    return repos.map((r, i) => `${r} (branch ${branches[i] || "main"})`).join(", ")
  })()
  const driver = effectiveDriver(loop)
  const [notesTrunk, knowledgeTrunk] = await Promise.all([
    detectTrunkBranch(personalNotesDir(driver)),
    detectTrunkBranch(personalKnowledgeDir(driver)),
  ])
  const lines = [
    `## Runtime context (this loop)`,
    ``,
    `- title: ${loop.title}`,
    `- id: ${loop.id}`,
    `- driver: ${effectiveDriver(loop)}`,
    `- workdir: /loopat/loop/${loop.id}/workdir`,
    `- repo: ${repoLine}`,
    `- context worktrees: notes on branch \`loop/${loop.id}\` (trunk \`${notesTrunk}\`), knowledge on branch \`loop/${loop.id}\` (trunk \`${knowledgeTrunk}\`)`,
    `- created: ${loop.createdAt}`,
  ]
  if (loop.config?.goal) {
    const status = (loop.config as any).goalStatus === "completed" ? "completed" : "active"
    const statusNote = status === "completed"
      ? `(marked complete)`
      : `(active — work persistently; when done, tell the user so they can mark it complete)`
    lines.push(``)
    lines.push(`## Goal ${statusNote}`)
    lines.push(``)
    lines.push(loop.config.goal)
    lines.push(``)
    if (status === "active") {
      lines.push(`This is your top priority. Every action you take should move this goal forward.`)
      lines.push(`Break it into concrete steps, execute them, and verify the results.`)
      lines.push(`When you believe the goal is fully accomplished, explicitly tell the user what you did and ask them to confirm completion.`)
    } else {
      lines.push(`This goal has been marked complete. The user may set a new goal with /goal.`)
    }
  }
  return lines.join("\n").trim()
}

/**
 * Build the `@`-mention sub-agent block. Tells the model: when the user's
 * message starts with `@<agent-name>`, dispatch to that sub-agent via the
 * Agent tool. Skipped entirely when the loop has no composed agents.
 *
 * This is what makes the UI's `@`-picker actually trigger a real subagent
 * invocation — without it the `@foo` text would just sit there.
 */
async function buildAgentBlock(loopId: string): Promise<string> {
  const agents = await listLoopAgents(loopId)
  if (agents.length === 0) return ""
  const lines = agents.map(
    (a) => `- \`${a.name}\`${a.description ? ` — ${a.description}` : ""}`,
  )
  return `## @-mention sub-agents

The user can dispatch to a sub-agent by starting their message with \`@<agent-name>\` followed by the task. When you receive such a message, you MUST call the Agent tool with \`subagent_type\` set to the named agent and \`prompt\` set to the rest of the user's message (everything after the \`@<agent-name>\` token). Don't answer the request yourself — delegate. After the sub-agent returns, you may relay or summarize its result.

If the agent name isn't in the list below, treat the \`@\` as plain text and answer normally.

Available sub-agents in this loop:
${lines.join("\n")}`.trim()
}

/**
 * Read the loop's imports manifest and render it as a system-prompt
 * block. Returns "" when the loop has no imports (manifest absent /
 * empty / malformed).
 *
 * Why this is part of the system prompt rather than messages.jsonl:
 *   - SDK session resumes from CC's own jsonl under .claude/projects/.
 *     loopat's messages.jsonl is just our chat record — the SDK doesn't
 *     read it. A "preface user message" written there never reaches the
 *     AI's context, so the AI starts each session unaware of the
 *     uploaded files.
 *   - System-prompt append is reliable: every turn (including the first
 *     one in a new SDK session, including resumed ones) gets it, no
 *     persistence dance needed.
 *
 * Behavior baked in:
 *   - lazy load: explicitly tell the AI not to Read until a question
 *     warrants it
 *   - relative cwd path (`imported/<file>`): sandbox cwd is workdir
 *   - per-import line shows path / size / sha256-prefix so the AI can
 *     pick the right file when several archives coexist
 */
async function buildImportsBlock(loop: LoopMeta): Promise<string> {
  let manifestRaw: string
  try {
    manifestRaw = await readFile(loopImportsManifestPath(loop.id), "utf8")
  } catch {
    return ""
  }
  let manifest: any
  try {
    manifest = JSON.parse(manifestRaw)
  } catch {
    return ""
  }
  const items = Array.isArray(manifest?.imports) ? manifest.imports : []
  if (items.length === 0) return ""

  const fmtSize = (n: number) =>
    n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(2)} MiB`
      : n > 1024 ? `${(n / 1024).toFixed(1)} KiB`
        : `${n} 字节`

  const lines: string[] = [
    `## Imported archives (workdir/imported/)`,
    ``,
    `本 loop 收到了 ${items.length} 份外部归档,落在当前工作目录的 \`imported/\` 子目录下。`,
    `每份归档是用户在别处开发 / 对话的快照(jsonl / md / txt),不是本 loop 自己的历史。`,
    ``,
    `**懒加载原则**:仅记下文件存在和大小,**不要主动 Read** —— 不预读、不预先 compact / summarize。等用户提出具体问题时,再按需 Read 相关片段。`,
    ``,
    `**按需读取的姿势**:`,
    `- 找特定话题:用 \`Grep\` 工具搜关键词(\`Grep(pattern, path="imported/<file>")\`) → 拿到行号 → \`Read(file_path="imported/<file>", offset=N, limit=M)\` 局部读;`,
    `- 看末尾结论:\`Read(file_path="imported/<file>", offset=<approx-line>)\` 拿尾部;`,
    `- 文件大(>100 KiB)时**永远避免一次 Read 全文**,优先 Grep 定位 + offset/limit 切片;`,
    ``,
    `**归档清单**:`,
  ]
  for (const e of items) {
    const id = String(e?.import_id ?? "?")
    const fn = String(e?.filename ?? "?")
    const size = typeof e?.size === "number" ? fmtSize(e.size) : "?"
    const sha = String(e?.sha256 ?? "").slice(0, 12)
    const title = e?.title ? ` — ${e.title}` : ""
    lines.push(`- \`imported/${fn}\` (${size}, sha=${sha}…, id=${id})${title}`)
  }
  return lines.join("\n")
}

export async function buildLoopatAppend(loop: LoopMeta): Promise<string> {
  const bundled = await loadBundled()
  const runtime = await buildRuntimeBlock(loop)
  const agentBlock = await buildAgentBlock(loop.id)
  const importsBlock = await buildImportsBlock(loop)
  return [bundled, runtime, agentBlock, importsBlock].filter(Boolean).join("\n\n").trim()
}
