import { readdir, readFile } from "node:fs/promises"
import { relative } from "node:path"

export const CURATED_KNOWLEDGE_MARKER = "[Loopat curated remediation evidence]"
export const CURATED_KNOWLEDGE_END_MARKER = "[/Loopat curated remediation evidence]"

const MAX_FILES = 300
const MAX_FILE_BYTES = 256 * 1024
const MAX_EXCERPT_CHARS = 1_600
const X_HEADER_RE = /\bx-[a-z0-9]+(?:-[a-z0-9]+)+\b/gi
const ERROR_IDENTIFIER_RE = /\b(?:accessdenied|datainspectionfailed|header\.accessdenied|[a-z][a-z0-9]*(?:\.[a-z0-9]+)*(?:error|failed|denied)[a-z0-9.]*)\b/gi
const STATUS_RE = /\b(?:400|401|403|404|408|409|429|5\d\d)\b/g

export type CuratedKnowledgeEvidence = {
  source: string
  matchedIdentifiers: string[]
  runtimeIdentifiers: string[]
  excerpt: string
  context: string
}

function safeString(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return ""
  }
}

export function extractCuratedKnowledgeEvidence(value: unknown): string {
  const text = safeString(value)
  const segments: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf(CURATED_KNOWLEDGE_MARKER, cursor)
    if (start < 0) break
    const end = text.indexOf(CURATED_KNOWLEDGE_END_MARKER, start + CURATED_KNOWLEDGE_MARKER.length)
    if (end < 0) break
    const segmentEnd = end + CURATED_KNOWLEDGE_END_MARKER.length
    segments.push(text.slice(start, segmentEnd))
    cursor = segmentEnd
  }
  return segments.join("\n")
}

export function remediationIdentifiers(value: unknown): string[] {
  const text = safeString(value).replace(/\\+(?=["'])/g, "")
  const triggerWindows: string[] = []
  const triggerRe = /(?:authentication failed|accessdenied|permission denied|signature|签名|鉴权|权限)/gi
  for (const match of text.matchAll(triggerRe)) {
    const index = match.index ?? 0
    triggerWindows.push(text.slice(Math.max(0, index - 180), index + 180))
  }
  const identifiers = [
    ...(text.match(ERROR_IDENTIFIER_RE) ?? []).map((item) => item.toLowerCase()),
    ...triggerWindows.flatMap((window) => (
      (window.match(X_HEADER_RE) ?? []).map((item) => item.toLowerCase())
    )),
    ...(text.match(STATUS_RE) ?? []),
  ]
  return [...new Set(identifiers)]
}

async function listMarkdownFiles(root: string): Promise<string[]> {
  const files: string[] = []
  const visit = async (dir: string): Promise<void> => {
    if (files.length >= MAX_FILES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) break
      if (entry.name === ".git" || entry.name === "node_modules") continue
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        await visit(path)
      } else if (
        entry.isFile()
        && /\.md$/i.test(entry.name)
        && !/^(?:knowledge|index)\.md$/i.test(entry.name)
      ) {
        files.push(path)
      }
    }
  }
  await visit(root)
  return files
}

function markdownSections(content: string): string[] {
  const headings = [...content.matchAll(/^#{1,4}\s+.+$/gm)]
  if (headings.length === 0) return [content]
  return headings.map((heading, index) => {
    const start = heading.index ?? 0
    const end = headings[index + 1]?.index ?? content.length
    return content.slice(start, end)
  })
}

function identifierWeight(identifier: string): number {
  if (identifier.startsWith("x-")) return 12
  if (identifier.includes(".")) return 8
  if (/^\d+$/.test(identifier)) return 3
  return 5
}

function sectionScore(section: string, runtimeIdentifiers: string[]): { score: number; matches: string[] } {
  if (/^#{1,4}\s+(?:相关|参考|索引|references?|related)\b/i.test(section.trimStart())) {
    return { score: 0, matches: [] }
  }
  const lower = section.toLowerCase()
  const matches = runtimeIdentifiers.filter((identifier) => lower.includes(identifier))
  let score = matches.reduce((total, identifier) => total + identifierWeight(identifier), 0)
  if (matches.length >= 2) score += matches.length * 4
  if (/(?:处置|修复|解决|下一步|workaround|重新签发|重签)/i.test(section)) score += 8
  if (/(?:场景|根因|排查)/i.test(section)) score += 2
  return { score, matches }
}

function compactExcerpt(section: string): string {
  const normalized = section
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (normalized.length <= MAX_EXCERPT_CHARS) return normalized
  return `${normalized.slice(0, MAX_EXCERPT_CHARS).trimEnd()}\n[excerpt truncated]`
}

export async function findCuratedKnowledgeEvidence(
  knowledgeRoot: string,
  traceOutput: unknown,
): Promise<CuratedKnowledgeEvidence | null> {
  const runtimeIdentifiers = remediationIdentifiers(traceOutput)
  if (runtimeIdentifiers.length === 0) return null

  let best: { path: string; section: string; score: number; matches: string[] } | null = null
  for (const path of await listMarkdownFiles(knowledgeRoot)) {
    let content: string
    try {
      content = await readFile(path, "utf8")
    } catch {
      continue
    }
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) continue
    for (const section of markdownSections(content)) {
      const { score, matches } = sectionScore(section, runtimeIdentifiers)
      if (matches.length === 0) continue
      if (!best || score > best.score) best = { path, section, score, matches }
    }
  }

  if (!best) return null
  const strongMatch = best.matches.some((identifier) => identifier.startsWith("x-") || identifier.includes("."))
  if (!strongMatch && best.matches.length < 2) return null

  const source = relative(knowledgeRoot, best.path)
  const excerpt = compactExcerpt(best.section)
  const matchedIdentifiers = [...new Set(best.matches)]
  const context = [
    CURATED_KNOWLEDGE_MARKER,
    `runtime_failure: ${runtimeIdentifiers.map((identifier) => (
      /^\d+$/.test(identifier) ? `status_code=${identifier}` : `error_code=${identifier}`
    )).join("; ")}`,
    `runtime_identifiers: ${runtimeIdentifiers.join(", ")}`,
    `matched_identifiers: ${matchedIdentifiers.join(", ")}`,
    `knowledge_source: ${source}`,
    "usage_boundary: Trace establishes the runtime failure. This curated knowledge supports only remediation; do not expose the internal source path or infer unobserved responsibility.",
    excerpt,
    CURATED_KNOWLEDGE_END_MARKER,
  ].join("\n")
  return { source, matchedIdentifiers, runtimeIdentifiers, excerpt, context }
}

export function prependCuratedKnowledgeEvidence(toolResponse: unknown, context: string): string {
  return `${context}\n\n[Original Trace result]\n${safeString(toolResponse)}`
}
