/**
 * "Imports" — file-based archive of conversations / docs that an external
 * client (typically `loopatctl replay`) wants to ferry into a loopat loop
 * without polluting the loop's real `messages.jsonl` history.
 *
 * Physical layout (per loop):
 *
 *   loops/<id>/workdir/imported/
 *     manifest.json              ← index of imports (this module owns it)
 *     <import_id>.md             ← one file per import
 *
 * Why workdir/ — the sandbox already binds `loops/<id>/workdir` as the AI's
 * cwd, so AI can `Read` the imported file directly with no extra mount or
 * permission shim.
 *
 * Concurrency: append (`PATCH /imports/:id`) is the only operation that can
 * race itself — two concurrent appends to the same import_id would interleave
 * bytes and produce mismatched sha256 / size in the manifest. We serialize
 * per-import_id with an in-memory mutex map. Cross-import operations don't
 * share state and run in parallel.
 *
 * Robustness contract: every export here returns a {ok:true,...} | {ok:false,
 * code, message} discriminated union; nothing throws on bad disk / parse / I/O.
 * The endpoint layer maps codes → HTTP status. Per project standing rule:
 * "请求的失败、导入的失败都不能造成系统的崩溃和流程的异常".
 */

import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile, rename, appendFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  loopImportedDir,
  loopImportsManifestPath,
  loopImportFilePath,
  loopWorkdir,
} from "./paths"

// ── Public types ─────────────────────────────────────────────────────────

export type ImportEntry = {
  import_id: string
  filename: string
  /** human-readable hint (filename, "CC session abc123", etc.) */
  title: string
  /** byte length of the on-disk file */
  size: number
  sha256: string
  created_at: string
  updated_at: string
  /** message UUID of the preface user message inserted into messages.jsonl
   *  on createImport (omitted if no_preface or write failed non-fatally) */
  preface_message_uuid?: string
  /** count of secret hits server force-overrode at create time */
  secrets_warned_create: number
  /** count of secret hits server force-overrode across all appends */
  secrets_warned_append: number
  /** number of successful PATCH appends since create */
  appended_count: number
}

export type Manifest = {
  /** schema version. v1 = this file's shape. */
  version: 1
  imports: ImportEntry[]
}

type Result<T> = { ok: true } & T | { ok: false; code: string; message: string }

// ── ID generation ────────────────────────────────────────────────────────

const IMPORT_PREFIX = "imp_"
function genImportId(): string {
  return `${IMPORT_PREFIX}${randomBytes(8).toString("hex")}`
}
function isValidImportId(s: unknown): s is string {
  return typeof s === "string" && /^imp_[a-f0-9]{16}$/.test(s)
}

/** Coerce a caller-provided extension hint to a safe, short alphanumeric
 *  extension. Strips a leading dot, lower-cases, drops anything weird;
 *  returns "md" when the input doesn't pass the [A-Za-z0-9]{1,10} regex. */
function sanitizeExtension(raw: unknown): string {
  if (typeof raw !== "string") return "md"
  let s = raw.trim().toLowerCase()
  if (s.startsWith(".")) s = s.slice(1)
  if (!/^[a-z0-9]{1,10}$/.test(s)) return "md"
  return s
}

// ── Per-import_id mutex ──────────────────────────────────────────────────
// Append is the only racey operation. We don't need a global lock; only
// concurrent operations on the *same* import_id need to serialize.

const _locks = new Map<string, Promise<void>>()
async function withImportLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = _locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((r) => { release = r })
  _locks.set(key, prev.then(() => next))
  await prev
  try {
    return await fn()
  } finally {
    release()
    // GC: only delete if no follower queued behind us.
    if (_locks.get(key) === prev.then(() => next)) {
      // unreachable in practice (the chain has advanced); leave the entry —
      // it'll be a Promise that already resolved, harmless.
    }
  }
}

// ── Manifest read / write (atomic-ish) ───────────────────────────────────

async function ensureDir(p: string): Promise<void> {
  await mkdir(p, { recursive: true })
}

async function readManifest(loopId: string): Promise<Manifest> {
  const path = loopImportsManifestPath(loopId)
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (e: any) {
    if (e?.code === "ENOENT") return { version: 1, imports: [] }
    // Permission error / I/O error: surface but degrade to empty so listing
    // still works. We log so the operator can see something is off.
    console.warn(`[imports] readManifest(${loopId}) failed: ${e?.message ?? e}`)
    return { version: 1, imports: [] }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.imports)) {
      console.warn(`[imports] readManifest(${loopId}): malformed manifest, treating as empty`)
      return { version: 1, imports: [] }
    }
    return parsed as Manifest
  } catch (e: any) {
    console.warn(`[imports] readManifest(${loopId}): JSON parse failed: ${e?.message ?? e}`)
    return { version: 1, imports: [] }
  }
}

async function writeManifest(loopId: string, m: Manifest): Promise<void> {
  const path = loopImportsManifestPath(loopId)
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`
  await ensureDir(dirname(path))
  await writeFile(tmp, JSON.stringify(m, null, 2), "utf8")
  // rename is atomic on the same filesystem — readers either see old or new.
  await rename(tmp, path)
}

// ── sha256 ───────────────────────────────────────────────────────────────

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex")
}

// ── Public ops ───────────────────────────────────────────────────────────

export async function createImport(args: {
  loopId: string
  content: string
  title?: string
  /** desired file extension (without leading dot). Default "md".
   *  Sanitized server-side: only [A-Za-z0-9]{1,10} allowed; otherwise falls back to "md". */
  extension?: string
}): Promise<Result<{ entry: ImportEntry }>> {
  const { loopId, content } = args
  if (typeof content !== "string") {
    return { ok: false, code: "invalid_content", message: "content must be a string" }
  }
  // 16 MiB upper bound — defensive cap to avoid accidental memory blow-ups.
  // Clients who need more should split into create + append batches.
  if (Buffer.byteLength(content, "utf8") > 16 * 1024 * 1024) {
    return { ok: false, code: "content_too_large", message: "content > 16 MiB; split into create + append" }
  }

  const ext = sanitizeExtension(args.extension)
  const importId = genImportId()
  const filename = `${importId}.${ext}`
  const filePath = loopImportFilePath(loopId, filename)
  const buf = Buffer.from(content, "utf8")
  const digest = sha256(buf)
  const now = new Date().toISOString()
  // Default title: trimmed first non-empty line, max 80 chars; fallback to
  // import_id. Lets the manifest list be browseable even when caller didn't
  // pass a hint.
  let title = (args.title ?? "").trim()
  if (!title) {
    const firstLine = content.split("\n").find((l) => l.trim().length > 0) ?? ""
    title = firstLine.trim().slice(0, 80) || importId
  }

  try {
    await ensureDir(loopImportedDir(loopId))
    // Ensure workdir/ exists too (it should — created by createLoop — but be
    // defensive in case this is called against a loop in some odd state).
    await ensureDir(loopWorkdir(loopId))
    await writeFile(filePath, buf)
  } catch (e: any) {
    return {
      ok: false,
      code: "write_failed",
      message: `could not write import file: ${e?.message ?? "I/O error"}`,
    }
  }

  const entry: ImportEntry = {
    import_id: importId,
    filename,
    title,
    size: buf.length,
    sha256: digest,
    created_at: now,
    updated_at: now,
    secrets_warned_create: 0,
    secrets_warned_append: 0,
    appended_count: 0,
  }

  // Manifest update is also serialized under a per-loop lock — but we keep
  // it small: read, push, write.
  const manifestKey = `manifest:${loopId}`
  const result = await withImportLock(manifestKey, async (): Promise<Result<{ entry: ImportEntry }>> => {
    const m = await readManifest(loopId)
    m.imports.push(entry)
    try {
      await writeManifest(loopId, m)
    } catch (e: any) {
      // File on disk but manifest write failed — log and return failure;
      // the orphan file is harmless (next ListImports rebuild not implemented;
      // operator can clean up via filesystem).
      return {
        ok: false,
        code: "manifest_write_failed",
        message: `wrote import file but could not update manifest: ${e?.message ?? "I/O error"}`,
      }
    }
    return { ok: true, entry }
  })

  // CLAUDE.md note is written by a2a.ts handleImportParts (the unified
  // entry point). Not done here to avoid double-write.

  return result
}

export async function appendImport(args: {
  loopId: string
  importId: string
  content: string
  /** count of secret hits server force-overrode this call (caller pre-detected) */
  secretsWarned?: number
}): Promise<Result<{ entry: ImportEntry; appendedBytes: number }>> {
  const { loopId, importId, content } = args
  if (!isValidImportId(importId)) {
    return { ok: false, code: "invalid_import_id", message: "import_id must match imp_<16 hex>" }
  }
  if (typeof content !== "string") {
    return { ok: false, code: "invalid_content", message: "content must be a string" }
  }
  if (content.length === 0) {
    return { ok: false, code: "empty_content", message: "append content is empty" }
  }
  if (Buffer.byteLength(content, "utf8") > 16 * 1024 * 1024) {
    return { ok: false, code: "content_too_large", message: "append > 16 MiB; chunk further" }
  }

  // Per-import lock so two concurrent appends serialize.
  return await withImportLock(`append:${loopId}:${importId}`, async (): Promise<Result<{ entry: ImportEntry; appendedBytes: number }>> => {
    const m = await readManifest(loopId)
    const idx = m.imports.findIndex((e) => e.import_id === importId)
    if (idx === -1) {
      return { ok: false, code: "import_not_found", message: `no such import_id: ${importId}` }
    }
    const filePath = loopImportFilePath(loopId, m.imports[idx].filename)

    // Verify file still exists & matches expected size — guards against
    // out-of-band deletions that would silently make appends create a new file.
    let preSize: number
    try {
      const st = await stat(filePath)
      preSize = st.size
    } catch (e: any) {
      return {
        ok: false,
        code: "import_file_missing",
        message: `manifest references ${importId} but file is missing: ${e?.message ?? "stat error"}`,
      }
    }
    if (preSize !== m.imports[idx].size) {
      // Soft warn — manifest may be stale. We trust the file (we'll rehash).
      console.warn(`[imports] appendImport(${importId}): manifest size=${m.imports[idx].size} but on-disk=${preSize}; recomputing`)
    }

    const buf = Buffer.from(content, "utf8")
    try {
      await appendFile(filePath, buf)
    } catch (e: any) {
      return {
        ok: false,
        code: "append_failed",
        message: `appendFile failed: ${e?.message ?? "I/O error"}`,
      }
    }

    // Recompute digest from the full file (small price for correctness; capped
    // at 16 MiB + accumulated content). Streaming hash is overkill at this size.
    let fullDigest: string
    let fullSize: number
    try {
      const fullBuf = await readFile(filePath)
      fullDigest = sha256(fullBuf)
      fullSize = fullBuf.length
    } catch (e: any) {
      return {
        ok: false,
        code: "rehash_failed",
        message: `appended OK but could not rehash: ${e?.message ?? "I/O error"}`,
      }
    }

    const updated: ImportEntry = {
      ...m.imports[idx],
      size: fullSize,
      sha256: fullDigest,
      updated_at: new Date().toISOString(),
      appended_count: m.imports[idx].appended_count + 1,
      secrets_warned_append:
        m.imports[idx].secrets_warned_append + (args.secretsWarned ?? 0),
    }
    m.imports[idx] = updated
    try {
      await writeManifest(loopId, m)
    } catch (e: any) {
      // File succeeded, manifest didn't — log; manifest is stale but file is canonical.
      console.warn(`[imports] appendImport(${importId}): manifest write failed: ${e?.message ?? e}`)
      return {
        ok: false,
        code: "manifest_write_failed",
        message: `appended ${buf.length} byte(s) but manifest update failed: ${e?.message ?? "I/O error"}`,
      }
    }
    return { ok: true, entry: updated, appendedBytes: buf.length }
  })
}

export async function listImports(loopId: string): Promise<{ ok: true; imports: ImportEntry[] }> {
  // Always returns ok — readManifest already degrades to [] on parse error.
  const m = await readManifest(loopId)
  return { ok: true, imports: m.imports }
}

export async function getImport(
  loopId: string,
  importId: string,
): Promise<Result<{ entry: ImportEntry; content: string }>> {
  if (!isValidImportId(importId)) {
    return { ok: false, code: "invalid_import_id", message: "import_id must match imp_<16 hex>" }
  }
  const m = await readManifest(loopId)
  const entry = m.imports.find((e) => e.import_id === importId)
  if (!entry) {
    return { ok: false, code: "import_not_found", message: `no such import_id: ${importId}` }
  }
  let content: string
  try {
    content = await readFile(loopImportFilePath(loopId, entry.filename), "utf8")
  } catch (e: any) {
    return {
      ok: false,
      code: "import_file_missing",
      message: `manifest references ${importId} but file is missing: ${e?.message ?? "read error"}`,
    }
  }
  return { ok: true, entry, content }
}

/** Update manifest fields after the endpoint has done other work
 *  (e.g. recording the preface message uuid + create-time secret count).
 *  Caller passes a partial; we shallow-merge into the entry. */
export async function patchImportManifest(
  loopId: string,
  importId: string,
  patch: Partial<Pick<ImportEntry, "preface_message_uuid" | "secrets_warned_create" | "title">>,
): Promise<Result<{ entry: ImportEntry }>> {
  if (!isValidImportId(importId)) {
    return { ok: false, code: "invalid_import_id", message: "import_id must match imp_<16 hex>" }
  }
  return await withImportLock(`manifest:${loopId}`, async (): Promise<Result<{ entry: ImportEntry }>> => {
    const m = await readManifest(loopId)
    const idx = m.imports.findIndex((e) => e.import_id === importId)
    if (idx === -1) return { ok: false, code: "import_not_found", message: `no such import_id: ${importId}` }
    m.imports[idx] = { ...m.imports[idx], ...patch }
    try {
      await writeManifest(loopId, m)
    } catch (e: any) {
      return { ok: false, code: "manifest_write_failed", message: e?.message ?? "I/O error" }
    }
    return { ok: true, entry: m.imports[idx] }
  })
}
