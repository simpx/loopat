/**
 * Tests for /api/v1/context/personal-full/* endpoints.
 *
 * Verifies:
 * - Normal files can be listed/read/written/deleted
 * - .git/** blocked (read/write/delete/list → 403)
 * - .loopat/vault/** blocked
 * - .loopat/vaults/** blocked
 * - ../ path traversal fails
 * - symlink escape fails
 * - upload to blocked directory → 403
 * - folder creation to blocked directory → 403
 * - sync endpoints work with Bearer token
 */
import { test, expect, describe, beforeAll } from "bun:test"
import { mkdir, rm, writeFile, symlink } from "node:fs/promises"
import { join } from "node:path"

process.env.LOOPAT_HOME ??= `/tmp/loopat-pf-${process.pid}`
process.env.PORT = "0"
process.env.LOOPAT_SERVE_PORT = "0"

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })
await writeFile(join(HOME, "config.json"), JSON.stringify({
  knowledge: { git: "" },
  notes: { git: "" },
  repos: [],
  providers: {},
}))

const { app } = await import("../src/index")
const { createUser, createSession, COOKIE_NAME } = await import("../src/auth")
const { dismissOnboarding } = await import("../src/loops")
const { personalDir } = await import("../src/paths")

const USER = "pf-user"
let SESSION = ""

beforeAll(async () => {
  try { await createUser({ id: USER, password: "test1234" }) } catch {}
  await dismissOnboarding(USER)
  SESSION = createSession(USER)
  // Prepare personal directory with various files
  const pDir = personalDir(USER)
  await mkdir(join(pDir, "memory"), { recursive: true })
  await mkdir(join(pDir, "docs"), { recursive: true })
  await mkdir(join(pDir, ".git", "objects"), { recursive: true })
  await mkdir(join(pDir, ".loopat", "vault", "secrets"), { recursive: true })
  await mkdir(join(pDir, ".loopat", "vaults", "team"), { recursive: true })
  await mkdir(join(pDir, ".loopat", ".claude"), { recursive: true })
  await writeFile(join(pDir, "memory", "note.md"), "my note")
  await writeFile(join(pDir, "docs", "readme.md"), "# readme")
  await writeFile(join(pDir, ".git", "config"), "[core]\n")
  await writeFile(join(pDir, ".loopat", "vault", "secrets", "key.pem"), "secret-key")
  await writeFile(join(pDir, ".loopat", "vaults", "team", "pass.txt"), "password")
  await writeFile(join(pDir, ".loopat", ".claude", "CLAUDE.md"), "# system prompt")
  // node_modules should be visible in personal-full (no extra filtering)
  await mkdir(join(pDir, "node_modules", "some-pkg"), { recursive: true })
  await writeFile(join(pDir, "node_modules", "some-pkg", "index.js"), "module.exports = {}")
})

function h(): Record<string, string> {
  return { Cookie: `${COOKIE_NAME}=${SESSION}` }
}

// ─── Normal file operations ──────────────────────────────────────────────

describe("personal-full: normal file CRUD", () => {
  test("list root shows memory, docs, .loopat/.claude — not .git or vault", async () => {
    const r = await app.request("/api/v1/context/personal-full/files", { headers: h() })
    expect(r.status).toBe(200)
    const { files } = await r.json() as any
    const paths = files.map((f: any) => f.path)
    expect(paths).toContain("memory")
    expect(paths).toContain("docs")
    // .git must NOT appear
    expect(paths.filter((p: string) => p === ".git" || p.startsWith(".git/"))).toHaveLength(0)
    // .loopat/vault must NOT appear
    expect(paths.filter((p: string) => p === ".loopat/vault" || p.startsWith(".loopat/vault/"))).toHaveLength(0)
    // .loopat/vaults must NOT appear
    expect(paths.filter((p: string) => p === ".loopat/vaults" || p.startsWith(".loopat/vaults/"))).toHaveLength(0)
  })

  test("node_modules is visible (no extra filtering beyond blocklist)", async () => {
    const r = await app.request("/api/v1/context/personal-full/files", { headers: h() })
    const { files } = await r.json() as any
    const paths = files.map((f: any) => f.path)
    expect(paths).toContain("node_modules")
  })

  test("list subdirectory", async () => {
    const r = await app.request("/api/v1/context/personal-full/files?path=memory", { headers: h() })
    expect(r.status).toBe(200)
    const { files } = await r.json() as any
    expect(files.some((f: any) => f.path === "memory/note.md")).toBe(true)
  })

  test("read a normal file", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/docs/readme.md", { headers: h() })
    expect(r.status).toBe(200)
    const body = await r.json() as any
    expect(body.content).toBe("# readme")
    expect(body.encoding).toBe("utf8")
  })

  test("write a new file", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/docs/new.md", {
      method: "PUT",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ content: "new content" }),
    })
    expect(r.status).toBe(200)
    expect((await r.json() as any).ok).toBe(true)
  })

  test("delete a file", async () => {
    // create then delete
    await app.request("/api/v1/context/personal-full/files/docs/tmp.md", {
      method: "PUT",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ content: "tmp" }),
    })
    const r = await app.request("/api/v1/context/personal-full/files/docs/tmp.md", {
      method: "DELETE",
      headers: h(),
    })
    expect(r.status).toBe(200)
    expect((await r.json() as any).ok).toBe(true)
  })
})

// ─── Blocked paths ───────────────────────────────────────────────────────

describe("personal-full: blocked paths", () => {
  test(".git/config read → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.git/config", { headers: h() })
    expect(r.status).toBe(403)
    expect((await r.json() as any).error.code).toBe("path_blocked")
  })

  test(".git/config write → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.git/config", {
      method: "PUT",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ content: "evil" }),
    })
    expect(r.status).toBe(403)
  })

  test(".git/config delete → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.git/config", {
      method: "DELETE",
      headers: h(),
    })
    expect(r.status).toBe(403)
  })

  test(".loopat/vault/secrets/key.pem read → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.loopat/vault/secrets/key.pem", { headers: h() })
    expect(r.status).toBe(403)
  })

  test(".loopat/vault write → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.loopat/vault/new.txt", {
      method: "PUT",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ content: "nope" }),
    })
    expect(r.status).toBe(403)
  })

  test(".loopat/vaults/team/pass.txt read → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.loopat/vaults/team/pass.txt", { headers: h() })
    expect(r.status).toBe(403)
  })

  test(".loopat/vaults delete → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.loopat/vaults/team/pass.txt", {
      method: "DELETE",
      headers: h(),
    })
    expect(r.status).toBe(403)
  })

  test("list .git directory → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files?path=.git", { headers: h() })
    expect(r.status).toBe(403)
  })

  test("list .loopat/vault directory → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files?path=.loopat/vault", { headers: h() })
    expect(r.status).toBe(403)
  })
})

// ─── Path traversal bypasses ─────────────────────────────────────────────

describe("personal-full: traversal bypass attempts", () => {
  test("foo/../.git/config → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/docs/../.git/config", { headers: h() })
    expect(r.status).toBe(403)
  })

  test("./.git/config → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/./.git/config", { headers: h() })
    expect(r.status).toBe(403)
  })

  test(".loopat/vault/../vault/secrets/key.pem → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/.loopat/vault/../vault/secrets/key.pem", { headers: h() })
    expect(r.status).toBe(403)
  })

  test("../ escape out of personal dir → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/..%2F..%2Fetc%2Fpasswd", { headers: h() })
    expect(r.status).toBe(403)
  })
})

// ─── Symlink escape ──────────────────────────────────────────────────────

describe("personal-full: symlink escape", () => {
  beforeAll(async () => {
    const pDir = personalDir(USER)
    const escapeTarget = join(HOME, "outside-personal-full")
    await mkdir(escapeTarget, { recursive: true })
    await writeFile(join(escapeTarget, "secret.txt"), "leaked!")
    await symlink(escapeTarget, join(pDir, "docs", "evil-link")).catch(() => {})
  })

  test("read through symlink → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/docs/evil-link/secret.txt", { headers: h() })
    expect(r.status).toBe(403)
  })

  test("write through symlink → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/files/docs/evil-link/injected.txt", {
      method: "PUT",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ content: "pwned" }),
    })
    expect(r.status).toBe(403)
  })
})

// ─── Upload and folder to blocked paths ──────────────────────────────────

describe("personal-full: upload/folder blocked paths", () => {
  test("upload to .git directory → 403", async () => {
    const formData = new FormData()
    formData.append("file", new Blob(["evil"]), "hook.sh")
    formData.append("path", ".git/hooks")
    const r = await app.request("/api/v1/context/personal-full/files/upload", {
      method: "POST",
      headers: h(),
      body: formData,
    })
    expect(r.status).toBe(403)
  })

  test("upload to .loopat/vault → 403", async () => {
    const formData = new FormData()
    formData.append("file", new Blob(["secret"]), "key.pem")
    formData.append("path", ".loopat/vault")
    const r = await app.request("/api/v1/context/personal-full/files/upload", {
      method: "POST",
      headers: h(),
      body: formData,
    })
    expect(r.status).toBe(403)
  })

  test("folder creation in .git → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/folders", {
      method: "POST",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ path: ".git/refs/evil" }),
    })
    expect(r.status).toBe(403)
  })

  test("folder creation in .loopat/vaults → 403", async () => {
    const r = await app.request("/api/v1/context/personal-full/folders", {
      method: "POST",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ path: ".loopat/vaults/new-team" }),
    })
    expect(r.status).toBe(403)
  })

  test("folder creation in allowed path → 201", async () => {
    const r = await app.request("/api/v1/context/personal-full/folders", {
      method: "POST",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({ path: "docs/subdir" }),
    })
    expect(r.status).toBe(201)
    expect((await r.json() as any).ok).toBe(true)
  })
})

// ─── Sync endpoints ──────────────────────────────────────────────────────

describe("personal-full: sync endpoints accessible", () => {
  test("sync/status returns valid response", async () => {
    const r = await app.request("/api/v1/context/personal-full/sync/status", { headers: h() })
    expect(r.status).toBe(200)
    const body = await r.json() as any
    expect(typeof body.isGitRepo).toBe("boolean")
  })

  test("sync/pull returns ok or expected error", async () => {
    const r = await app.request("/api/v1/context/personal-full/sync/pull", {
      method: "POST",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({}),
    })
    // No remote configured → 400 (not a git repo or no upstream); either way not 5xx
    expect(r.status).toBeLessThan(500)
    const body = await r.json() as any
    expect(typeof body.ok).toBe("boolean")
  })

  test("sync/push returns ok or expected error", async () => {
    const r = await app.request("/api/v1/context/personal-full/sync/push", {
      method: "POST",
      headers: { "content-type": "application/json", ...h() },
      body: JSON.stringify({}),
    })
    expect(r.status).toBeLessThan(500)
    const body = await r.json() as any
    expect(typeof body.ok).toBe("boolean")
  })
})
