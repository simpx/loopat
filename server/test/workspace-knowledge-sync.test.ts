/**
 * G-SET-04: the Settings "refresh" (refreshWorkspaceKnowledge) pulls the
 * workspace knowledge MIRROR up to its origin so /api/tiers (getTiers, which
 * reads the workspace knowledge worktree) reflects profiles added elsewhere
 * (another instance / a loop promote / a direct push to the knowledge repo).
 *
 * Local bare repo as origin + a second clone to simulate the "other" writer,
 * mirroring ui-notes-sync.test.ts. Profiles are written into the worktree but
 * (unlike notes) are NOT committed by the app, so the refresh must be safe on a
 * dirty worktree: ff-only is held back, never reset/rebased.
 */
import { test, expect, beforeAll, afterAll } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { promisify } from "node:util"
import { execFile } from "node:child_process"

const run = promisify(execFile)
const g = (args: string[], cwd?: string) => run("git", cwd ? ["-C", cwd, ...args] : args)

let home: string
let loops: any
let tiers: any
let paths: any
let knowledgeDir: string
let other: string

async function seedProfile(repo: string, name: string, body: string) {
  const dir = join(repo, ".loopat", "profiles", name, ".claude")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "CLAUDE.md"), body)
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "loopat-wsknow-"))
  process.env.LOOPAT_HOME = home
  loops = await import("../src/loops.ts")
  tiers = await import("../src/tiers.ts")
  paths = await import("../src/paths.ts")

  const origin = join(home, "knowledge-origin.git")
  other = join(home, "other")
  await g(["init", "--bare", "-b", "main", origin])

  knowledgeDir = paths.workspaceKnowledgeDir()
  await mkdir(dirname(knowledgeDir), { recursive: true })
  await g(["clone", origin, knowledgeDir])
  await seedProfile(knowledgeDir, "alpha", "# alpha profile\n")
  await g(["add", "-A"], knowledgeDir)
  await g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "seed alpha"], knowledgeDir)
  await g(["push", "origin", "HEAD:main"], knowledgeDir)
  await g(["clone", origin, other])
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

async function otherPushesProfile(name: string, body: string, msg: string) {
  await g(["fetch", "origin"], other)
  await g(["reset", "--hard", "origin/main"], other)
  await seedProfile(other, name, body)
  await g(["add", "-A"], other)
  await g(["-c", "user.email=o@o", "-c", "user.name=o", "commit", "-m", msg], other)
  await g(["push", "origin", "HEAD:main"], other)
}

test("refresh pulls a profile pushed elsewhere into the mirror; getTiers sees it", async () => {
  await otherPushesProfile("beta", "# beta profile\n", "add beta")

  const r = await loops.refreshWorkspaceKnowledge()
  expect(r.ok).toBe(true)
  expect(r.updated).toBe(true)
  expect(r.behind).toBeGreaterThan(0)

  expect(existsSync(join(knowledgeDir, ".loopat", "profiles", "beta", ".claude", "CLAUDE.md"))).toBe(true)

  const t = await tiers.getTiers("anyuser", true)
  expect(t.tiers.some((x: any) => x.id === "profile:beta")).toBe(true)
})

test("refresh when already up to date is a no-op (updated:false, behind:0)", async () => {
  const r = await loops.refreshWorkspaceKnowledge()
  expect(r.ok).toBe(true)
  expect(r.updated).toBe(false)
  expect(r.behind).toBe(0)
})

test("uncommitted local profile edits are preserved across a refresh", async () => {
  // admin is mid-edit: a brand-new profile dir exists in the worktree, uncommitted
  await seedProfile(knowledgeDir, "draft", "# draft, not yet saved\n")
  // meanwhile someone pushes an unrelated profile
  await otherPushesProfile("gamma", "# gamma profile\n", "add gamma")

  const r = await loops.refreshWorkspaceKnowledge()
  expect(r.ok).toBe(true)

  // the remote profile is pulled in...
  expect(existsSync(join(knowledgeDir, ".loopat", "profiles", "gamma", ".claude", "CLAUDE.md"))).toBe(true)
  // ...and the local uncommitted draft is NOT lost
  expect(existsSync(join(knowledgeDir, ".loopat", "profiles", "draft", ".claude", "CLAUDE.md"))).toBe(true)
})
