import { existsSync } from "node:fs"
import { readFile, writeFile, stat, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { listLoops } from "./loops"
import { loopHistoryPath, memberAggregateCachePath } from "./paths"
import type { LoopMeta } from "./loops"

// ── Types ──

export interface LoopDigest {
  loopId: string
  title: string
  owner: string
  tags: string[]
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number }
  messageCount: number
  lastModified: number
  processedBytes: number
}

export interface MemberStats {
  userId: string
  totalTokens: number
  inputTokens: number
  outputTokens: number
  loopCount: number
  tags: Record<string, number>
  loops: LoopDigest[]
}

export interface MemberAggregate {
  computedAt: string
  digests: Record<string, LoopDigest>
  members: MemberStats[]
}

// ── Tag Extraction ──

const TOPIC_RE = /(?<![\w])#([A-Za-z0-9][\w-]*)/g

const KEYWORD_TAG_MAP: [RegExp, string][] = [
  [/\b(fix|bug|debug)\b/i, "debug"],
  [/\b(feat|feature|add)\b/i, "feature"],
  [/\b(refactor)\b/i, "refactor"],
  [/\b(review|cr)\b/i, "review"],
  [/\b(test|spec)\b/i, "testing"],
  [/\b(doc|readme)\b/i, "docs"],
  [/\b(perf|optim)\b/i, "performance"],
  [/\b(ci|pipeline|deploy)\b/i, "ci-cd"],
  [/\b(style|css|ui)\b/i, "ui"],
  [/\b(config|setup|init)\b/i, "config"],
]

function extractTags(title: string, repo?: string): string[] {
  const tags = new Set<string>()

  let m: RegExpExecArray | null
  const re = new RegExp(TOPIC_RE.source, TOPIC_RE.flags)
  while ((m = re.exec(title)) !== null) {
    tags.add(m[1].toLowerCase())
  }

  for (const [pattern, tag] of KEYWORD_TAG_MAP) {
    if (pattern.test(title)) tags.add(tag)
  }

  if (repo) {
    const repoName = repo.split("/").pop() ?? repo
    if (repoName) tags.add(`repo:${repoName}`)
  }

  return [...tags]
}

// ── Incremental Processing ──

const CHANGE_THRESHOLD = 1024 // 1KB minimum growth to trigger reprocess

async function processLoop(loop: LoopMeta, existingDigest?: LoopDigest): Promise<LoopDigest | null> {
  const hp = loopHistoryPath(loop.id)
  if (!existsSync(hp)) return null

  let fileStat: { mtimeMs: number; size: number }
  try {
    fileStat = await stat(hp)
  } catch {
    return null
  }

  if (existingDigest) {
    const sameTime = Math.abs(fileStat.mtimeMs - existingDigest.lastModified) < 1000
    const smallGrowth = fileStat.size - existingDigest.processedBytes < CHANGE_THRESHOLD
    if (sameTime && smallGrowth) return existingDigest
  }

  let raw: string
  try {
    raw = await readFile(hp, "utf8")
  } catch {
    return null
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheRead = 0
  let cacheCreation = 0
  let messageCount = 0

  for (const line of raw.split("\n")) {
    if (!line) continue
    try {
      const msg = JSON.parse(line)
      if (msg.type === "result" && msg.modelUsage) {
        for (const mu of Object.values(msg.modelUsage) as any[]) {
          inputTokens += mu.inputTokens ?? 0
          outputTokens += mu.outputTokens ?? 0
          cacheRead += mu.cacheReadInputTokens ?? 0
          cacheCreation += mu.cacheCreationInputTokens ?? 0
        }
        messageCount++
      }
    } catch {}
  }

  if (inputTokens === 0 && outputTokens === 0) return null

  return {
    loopId: loop.id,
    title: loop.title || "Untitled",
    owner: loop.createdBy ?? "unknown",
    tags: extractTags(loop.title || "", loop.repo),
    tokens: { input: inputTokens, output: outputTokens, cacheRead, cacheCreation },
    messageCount,
    lastModified: fileStat.mtimeMs,
    processedBytes: fileStat.size,
  }
}

// ── Main Aggregation ──

export async function recomputeMemberAggregate(): Promise<MemberAggregate> {
  const cachePath = memberAggregateCachePath()
  let existing: MemberAggregate | null = null
  try {
    const raw = await readFile(cachePath, "utf8")
    existing = JSON.parse(raw)
  } catch {}

  const existingDigests = existing?.digests ?? {}
  const newDigests: Record<string, LoopDigest> = {}

  const allLoops = await listLoops()
  for (const loop of allLoops) {
    const digest = await processLoop(loop, existingDigests[loop.id])
    if (digest) newDigests[loop.id] = digest
  }

  const memberMap = new Map<string, MemberStats>()
  for (const digest of Object.values(newDigests)) {
    let ms = memberMap.get(digest.owner)
    if (!ms) {
      ms = { userId: digest.owner, totalTokens: 0, inputTokens: 0, outputTokens: 0, loopCount: 0, tags: {}, loops: [] }
      memberMap.set(digest.owner, ms)
    }
    const total = digest.tokens.input + digest.tokens.output + digest.tokens.cacheRead + digest.tokens.cacheCreation
    ms.totalTokens += total
    ms.inputTokens += digest.tokens.input
    ms.outputTokens += digest.tokens.output
    ms.loopCount++
    ms.loops.push(digest)
    for (const tag of digest.tags) {
      ms.tags[tag] = (ms.tags[tag] ?? 0) + 1
    }
  }

  const members = [...memberMap.values()].sort((a, b) => b.totalTokens - a.totalTokens)

  const result: MemberAggregate = {
    computedAt: new Date().toISOString(),
    digests: newDigests,
    members,
  }

  try {
    await mkdir(dirname(cachePath), { recursive: true })
    await writeFile(cachePath, JSON.stringify(result), "utf8")
  } catch {}

  return result
}
