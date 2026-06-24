import { readdir, readFile, writeFile, stat, lstat, mkdir, rmdir, unlink } from "node:fs/promises"
import { join, normalize, relative, sep, dirname } from "node:path"
import { loopDir } from "./paths"

export type FileEntry = {
  name: string
  path: string // relative to workdir, posix-style
  type: "file" | "dir"
  size?: number
}

function safeJoin(rootAbs: string, rel: string): string | null {
  const candidate = normalize(join(rootAbs, rel))
  const insideRel = relative(rootAbs, candidate)
  if (insideRel.startsWith("..") || insideRel.startsWith("/" + sep)) return null
  return candidate
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".bun", ".claude"])

export async function listDir(loopId: string, relPath: string): Promise<FileEntry[]> {
  const root = loopDir(loopId)
  const abs = safeJoin(root, relPath)
  if (!abs) throw new Error("path escapes workdir")
  let names: string[] = []
  try {
    names = await readdir(abs)
  } catch {
    return []
  }
  const out: FileEntry[] = []
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue
    if (name === ".git" || name === ".DS_Store") continue
    const childRel = relPath ? `${relPath}/${name}` : name
    let isDir = false
    let size: number | undefined
    try {
      // stat follows symlinks → symlinked-dir reports as dir
      const s = await stat(join(abs, name))
      isDir = s.isDirectory()
      if (!isDir) size = s.size
    } catch {
      continue
    }
    out.push({ name, path: childRel, type: isDir ? "dir" : "file", size })
  }
  out.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return out
}

const MAX_BYTES = 256 * 1024

/**
 * Read a workdir file with optional byte-range slicing.
 *
 * Default behavior (no offset / limit): reads up to MAX_BYTES from the
 * start; returns truncated:true when the file is larger. Same backwards-
 * compatible semantics older callers depend on.
 *
 * Pagination: pass `offset >= 0` and/or `limit > 0` to read an arbitrary
 * window. The window is clamped to the file's actual size and to MAX_BYTES
 * (per-call hard cap, prevents huge slurps). Each call returns:
 *   - content:   the requested byte slice as utf8
 *   - size:      the WHOLE file's byte length (for the UI to show "x of N")
 *   - offset:    byte offset of `content` within the file
 *   - bytesRead: actual length of `content` (in bytes)
 *   - truncated: true iff there are more bytes after offset+bytesRead
 *                that this call did not return
 *
 * Note: byte-range slicing on UTF-8 may split a multi-byte char at the
 * window boundary. Buffer.toString("utf8") replaces the broken byte(s)
 * with U+FFFD; the next call (starting one byte before the split) will
 * cleanly include the original char. Acceptable for paged viewing.
 */
export async function readWorkdirFile(
  loopId: string,
  relPath: string,
  opts?: { offset?: number; limit?: number },
): Promise<{ content: string; truncated: boolean; size: number; offset: number; bytesRead: number } | null> {
  const root = loopDir(loopId)
  const abs = safeJoin(root, relPath)
  if (!abs) return null
  try {
    const s = await stat(abs)
    if (!s.isFile()) return null

    const fileSize = s.size
    let off = Math.max(0, Math.floor(opts?.offset ?? 0))
    if (off > fileSize) off = fileSize
    const requested = opts?.limit ? Math.max(0, Math.floor(opts.limit)) : MAX_BYTES
    // Clamp per-call to MAX_BYTES so a malicious client can't ask for an
    // arbitrarily large slice in one go.
    const limit = Math.min(requested, MAX_BYTES)
    const end = Math.min(fileSize, off + limit)

    const buf = await readFile(abs)
    const slice = buf.subarray(off, end)
    return {
      content: slice.toString("utf8"),
      truncated: end < fileSize,
      size: fileSize,
      offset: off,
      bytesRead: slice.length,
    }
  } catch {
    return null
  }
}

export async function writeWorkdirFile(loopId: string, relPath: string, content: string): Promise<boolean> {
  const root = loopDir(loopId)
  const abs = safeJoin(root, relPath)
  if (!abs) return false
  try {
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content)
    return true
  } catch {
    return false
  }
}

export async function deleteWorkdirFile(loopId: string, relPath: string): Promise<{ ok: boolean; error?: string }> {
  const root = loopDir(loopId)
  const abs = safeJoin(root, relPath)
  if (!abs) return { ok: false, error: "path escapes workdir" }
  try {
    const s = await lstat(abs)
    if (s.isDirectory()) {
      await rmdir(abs)
    } else {
      await unlink(abs)
    }
    return { ok: true }
  } catch (e: any) {
    if (e?.code === "ENOTEMPTY" || e?.code === "EEXIST") return { ok: false, error: "directory_not_empty" }
    if (e?.code === "ENOENT") return { ok: false, error: "not_found" }
    return { ok: false, error: e?.message ?? "delete failed" }
  }
}

export async function createWorkdirFolder(loopId: string, relPath: string): Promise<boolean> {
  const root = loopDir(loopId)
  const abs = safeJoin(root, relPath)
  if (!abs) return false
  try {
    await mkdir(abs, { recursive: true })
    return true
  } catch {
    return false
  }
}

const MAX_RECURSIVE_ENTRIES = 5000
const MAX_RECURSIVE_DEPTH = 20

/**
 * Recursively list all files and directories under a root path within a loop.
 * Returns a flat array sorted dirs-first then alpha. One HTTP call replaces
 * the frontend's recursive fetchAllFiles waterfall.
 */
export async function listDirRecursive(
  loopId: string,
  relPath: string,
): Promise<FileEntry[]> {
  const root = loopDir(loopId)
  const abs = safeJoin(root, relPath)
  if (!abs) return []

  const result: FileEntry[] = []
  const skip = new Set(SKIP_DIRS)
  skip.add(".git").add(".DS_Store")

  async function walk(absPath: string, prefix: string, depth: number) {
    if (result.length >= MAX_RECURSIVE_ENTRIES) return
    if (depth > MAX_RECURSIVE_DEPTH) return

    let names: string[]
    try {
      names = await readdir(absPath)
    } catch {
      return
    }

    const entries: Array<{ name: string; isDir: boolean }> = []
    for (const name of names) {
      if (skip.has(name)) continue
      try {
        const s = await stat(join(absPath, name))
        entries.push({ name, isDir: s.isDirectory() })
      } catch {
        continue
      }
    }
    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    for (const { name, isDir } of entries) {
      if (result.length >= MAX_RECURSIVE_ENTRIES) break
      const childRel = prefix ? `${prefix}/${name}` : name
      result.push({ name, path: childRel, type: isDir ? "dir" : "file" })
      if (isDir) {
        await walk(join(absPath, name), childRel, depth + 1)
      }
    }
  }

  await walk(abs, relPath, 0)
  return result
}
