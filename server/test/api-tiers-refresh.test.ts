/**
 * L2: POST /api/tiers/refresh — the Settings "refresh" button surface. Pulls
 * the workspace knowledge mirror so getTiers reflects newly-added profiles.
 * Core sync behavior lives in workspace-knowledge-sync.test.ts (G-SET-04); this
 * pins the HTTP contract: auth-gated, returns the {ok,updated,behind} shape.
 *
 * Bootstrap-suppression pattern as api-settings.test.ts (knowledge.git="" →
 * local bare backend, so refresh is a safe no-op in the test home).
 */
import { test, expect, beforeAll } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

process.env.LOOPAT_HOME ??= `/tmp/loopat-api-tiers-refresh-${process.pid}`
process.env.PORT = "0"
process.env.LOOPAT_SERVE_PORT = "0"

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })
await writeFile(join(HOME, "config.json"), JSON.stringify({
  knowledge: { git: "" }, notes: { git: "" }, repos: [], providers: {},
}))

const { app } = await import("../src/index")
const { createUser, createSession, COOKIE_NAME } = await import("../src/auth")

const USER = "tiersrefresh"
let COOKIE = ""

beforeAll(async () => {
  try { await createUser({ id: USER, password: "test1234" }) } catch {}
  COOKIE = createSession(USER)
})

test("POST /api/tiers/refresh requires auth", async () => {
  const r = await app.request("/api/tiers/refresh", { method: "POST" })
  expect(r.status).toBe(401)
})

test("POST /api/tiers/refresh returns the refresh result shape", async () => {
  const r = await app.request("/api/tiers/refresh", {
    method: "POST",
    headers: { Cookie: `${COOKIE_NAME}=${COOKIE}` },
  })
  expect(r.status).toBe(200)
  const body = await r.json()
  expect(body.ok).toBe(true)
  expect(typeof body.updated).toBe("boolean")
  expect(typeof body.behind).toBe("number")
})
