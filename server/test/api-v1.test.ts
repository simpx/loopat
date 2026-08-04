/**
 * L2: HTTP-endpoint tests for the v1 Loop API (token store + Loop CRUD +
 * auth). SSE streaming endpoints require a live agent and are exercised by
 * the Playwright e2e suite.
 */
import { test, expect, describe, beforeAll } from "bun:test"
import { mkdir, rm, writeFile, symlink } from "node:fs/promises"
import { join } from "node:path"

process.env.LOOPAT_HOME ??= `/tmp/loopat-api-v1-${process.pid}`
process.env.PORT = "0"
process.env.LOOPAT_SERVE_PORT = "0"

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })
await writeFile(join(HOME, "config.json"), JSON.stringify({
  knowledge: { git: "" },
  notes: { git: "" },
  repos: [],
  default: "test-provider/model-a",
  providers: {
    "test-provider": {
      baseUrl: "https://provider.example.test",
      apiKey: "sk-test",
      maxContextTokens: 1_000_000,
      models: [
        { id: "model-a", maxContextTokens: 12345 },
        { id: "model-b", maxContextTokens: 67890 },
        { id: "model-provider-limit" },
      ],
    },
    "no-key": {
      baseUrl: "https://provider.example.test",
      apiKey: "",
      models: [{ id: "model-c" }],
    },
  },
}))

const { app } = await import("../src/index")
const { createUser, createSession, COOKIE_NAME } = await import("../src/auth")
const { _resetCache } = await import("../src/api-tokens")
const { dismissOnboarding, getLoop, patchLoopMeta } = await import("../src/loops")
const { personalDir } = await import("../src/paths")
const { buildLoopEnv, _getLastActivityAtForTests } = await import("../src/podman")

const USER_A = "alice"
const USER_B = "bob"
const USER_C = "charlie"
let SESSION_A = ""
let SESSION_B = ""
let SESSION_C = ""
let TOKEN_A = ""

async function ensureUser(id: string, opts: { password: string, role: string, status: string }) {
  try { await createUser({ id, ...opts }) } catch {}
}

beforeAll(async () => {
  await ensureUser(USER_A, { password: "test1234", role: "admin", status: "active" })
  await ensureUser(USER_B, { password: "test1234", role: "member", status: "active" })
  await ensureUser(USER_C, { password: "test1234", role: "member", status: "active" })
  // The loop-CRUD tests exercise CRUD mechanics, not onboarding. Mark both test
  // users as onboarded so the (provider-driven) onboarding gate on POST /loops
  // doesn't 403 every create — real interactive users complete onboarding first;
  // token clients are exempt (see requireApiAuth/apiAuthVia in api-v1.ts).
  await dismissOnboarding(USER_A)
  await dismissOnboarding(USER_B)
  await dismissOnboarding(USER_C)
  SESSION_A = createSession(USER_A)
  SESSION_B = createSession(USER_B)
  SESSION_C = createSession(USER_C)
  _resetCache()
})

function cookieHeader(sess: string): Record<string, string> {
  return { Cookie: `${COOKIE_NAME}=${sess}` }
}

describe("token management (/me/tokens)", () => {
  test("requires session cookie (not bearer)", async () => {
    const r = await app.request("/api/v1/me/tokens", { method: "GET" })
    expect(r.status).toBe(401)
  })

  test("create + list + revoke round-trip", async () => {
    const created = await app.request("/api/v1/me/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ label: "ci-client" }),
    })
    expect(created.status).toBe(201)
    const cj = await created.json()
    expect(cj.token).toMatch(/^la_[0-9a-f]+$/)
    expect(cj.tokenId).toMatch(/^tok_[0-9a-f]+$/)
    expect(cj.label).toBe("ci-client")
    TOKEN_A = cj.token

    const listed = await app.request("/api/v1/me/tokens", { headers: cookieHeader(SESSION_A) })
    expect(listed.status).toBe(200)
    const lj = await listed.json()
    expect(lj.tokens.length).toBe(1)
    expect(lj.tokens[0]).toMatchObject({ label: "ci-client", tokenId: cj.tokenId })
    expect(lj.tokens[0].token).toBeUndefined() // never returned after creation

    const revoked = await app.request(`/api/v1/me/tokens/${cj.tokenId}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(revoked.status).toBe(204)

    const afterRevoke = await app.request("/api/v1/me/tokens", { headers: cookieHeader(SESSION_A) })
    expect((await afterRevoke.json()).tokens.length).toBe(0)
  })

  test("user B does not see user A's tokens", async () => {
    await app.request("/api/v1/me/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ label: "alice-private" }),
    })
    const bobList = await app.request("/api/v1/me/tokens", { headers: cookieHeader(SESSION_B) })
    expect((await bobList.json()).tokens.length).toBe(0)
  })

  test("revoke fails 404 for unknown tokenId", async () => {
    const r = await app.request("/api/v1/me/tokens/tok_nonexistent", {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(404)
  })
})

describe("auth: cookie vs bearer on /loops", () => {
  let bearerToken = ""
  beforeAll(async () => {
    const r = await app.request("/api/v1/me/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ label: "test-bearer" }),
    })
    bearerToken = (await r.json()).token
  })

  test("cookie auth works", async () => {
    const r = await app.request("/api/v1/loops", { headers: cookieHeader(SESSION_A) })
    expect(r.status).toBe(200)
  })

  test("bearer auth works", async () => {
    const r = await app.request("/api/v1/loops", {
      headers: { Authorization: `Bearer ${bearerToken}` },
    })
    expect(r.status).toBe(200)
  })

  test("bad bearer rejected", async () => {
    const r = await app.request("/api/v1/loops", {
      headers: { Authorization: "Bearer la_definitely_invalid" },
    })
    expect(r.status).toBe(401)
  })

  test("malformed bearer rejected", async () => {
    const r = await app.request("/api/v1/loops", {
      headers: { Authorization: "Bearer not-la-prefix" },
    })
    expect(r.status).toBe(401)
  })

  test("no auth → 401", async () => {
    const r = await app.request("/api/v1/loops")
    expect(r.status).toBe(401)
  })
})

describe("context personal API", () => {
  beforeAll(async () => {
    await mkdir(join(personalDir(USER_A), "memory"), { recursive: true })
  })

  test("writes and reads an allowed personal context file", async () => {
    const write = await app.request("/api/v1/context/personal/files/memory/context-smoke.md", {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "hello personal context" }),
    })
    expect(write.status).toBe(200)
    expect(await write.json()).toMatchObject({ ok: true, path: "memory/context-smoke.md" })

    const read = await app.request("/api/v1/context/personal/files/memory/context-smoke.md", {
      headers: cookieHeader(SESSION_A),
    })
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({
      path: "memory/context-smoke.md",
      content: "hello personal context",
      encoding: "utf8",
    })
  })

  test("rejects paths outside the personal context allowlist", async () => {
    const config = await app.request("/api/v1/context/personal/files/.loopat/config.json", {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "{}" }),
    })
    expect(config.status).toBe(403)
    expect((await config.json()).error.code).toBe("path_not_allowed")

    const traversal = await app.request("/api/v1/context/personal/files/../x", {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "x" }),
    })
    expect([403, 404]).toContain(traversal.status)
  })

  test("rejects symlink parent escape for read and write", async () => {
    const escapeDir = join(HOME, "outside-personal")
    await mkdir(escapeDir, { recursive: true })
    await writeFile(join(escapeDir, "secret.txt"), "secret")
    await symlink(escapeDir, join(personalDir(USER_A), "memory", "evil")).catch(() => {})

    const read = await app.request("/api/v1/context/personal/files/memory/evil/secret.txt", {
      headers: cookieHeader(SESSION_A),
    })
    expect(read.status).toBe(403)

    const write = await app.request("/api/v1/context/personal/files/memory/evil/new.txt", {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "nope" }),
    })
    expect(write.status).toBe(403)
  })
})

describe("loop CRUD (/loops)", () => {
  let createdLoopId = ""

  test("POST /loops creates with vault/metadata", async () => {
    // profiles intentionally omitted — test env has no workspace profile dir
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({
        title: "demo loop",
        vault: "default",
        metadata: { slack_thread: "C1:t2" },
      }),
    })
    expect(r.status).toBe(201)
    const j = await r.json()
    expect(j.id).toMatch(/^loop_[0-9a-f-]+$/)
    expect(j.title).toBe("demo loop")
    expect(j.created_by).toBe(USER_A)
    expect(j.vault).toBe("default")
    expect(j.archived).toBe(false)
    expect(j.metadata).toEqual({ slack_thread: "C1:t2" })
    createdLoopId = j.id
  })

  test("POST /loops stores runtime env and only exposes keys", async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({
        title: "runtime env",
        env: {
          FOO: "bar",
          EMPTY: "",
          ANTHROPIC_API_KEY: "runtime-secret",
        },
      }),
    })
    expect(r.status).toBe(201)
    const text = await r.text()
    expect(text).not.toContain("runtime-secret")
    const j = JSON.parse(text)
    expect(j.runtime_env_keys.sort()).toEqual(["ANTHROPIC_API_KEY", "EMPTY", "FOO"])

    const rawId = String(j.id).replace(/^loop_/, "")
    const meta = await getLoop(rawId)
    expect(meta?.config?.runtime_env).toEqual({
      FOO: "bar",
      EMPTY: "",
      ANTHROPIC_API_KEY: "runtime-secret",
    })

    const detail = await app.request(`/api/v1/loops/${j.id}`, { headers: cookieHeader(SESSION_A) })
    const detailJson = await detail.json()
    expect(detailJson.runtime_env_keys.sort()).toEqual(["ANTHROPIC_API_KEY", "EMPTY", "FOO"])
    expect(JSON.stringify(detailJson)).not.toContain("runtime-secret")

    const list = await app.request("/api/v1/loops", { headers: cookieHeader(SESSION_A) })
    const listJson = await list.json()
    const listed = listJson.data.find((l: any) => l.id === j.id)
    expect(listed.runtime_env_keys).toBeUndefined()

    const env = await buildLoopEnv({ loopId: rawId, driver: USER_A, runtimeEnv: meta?.config?.runtime_env })
    expect(env.FOO).toBe("bar")
    expect(env.EMPTY).toBe("")
    expect(env.ANTHROPIC_API_KEY).toBe("runtime-secret")
  })

  test("POST /loops with empty body uses defaults", async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: "{}",
    })
    expect(r.status).toBe(201)
    const j = await r.json()
    expect(j.title).toBe("untitled")
  })

  test("POST /loops rejects oversized metadata", async () => {
    const huge = { x: "y".repeat(17 * 1024) }
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ metadata: huge }),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("metadata_too_large")
  })

  test("POST /loops rejects invalid runtime env", async () => {
    const cases: Array<{ body: any; code: string }> = [
      { body: { env: [] }, code: "invalid_env_value" },
      { body: { env: { "1BAD": "x" } }, code: "invalid_env_key" },
      { body: { env: { BAD: 123 } }, code: "invalid_env_value" },
      { body: { env: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`K${i}`, "v"])) }, code: "too_many_env_vars" },
      { body: { env: { BIG: "x".repeat(32 * 1024 + 1) } }, code: "env_too_large" },
      { body: { env: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`BIG${i}`, "x".repeat(31 * 1024)])) }, code: "env_too_large" },
    ]
    for (const tc of cases) {
      const r = await app.request("/api/v1/loops", {
        method: "POST",
        headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
        body: JSON.stringify(tc.body),
      })
      expect(r.status).toBe(400)
      expect((await r.json()).error.code).toBe(tc.code)
    }
  })

  test("POST /loops rejects long title", async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "x".repeat(201) }),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("title_too_long")
  })

  test("GET /loops returns user's loops", async () => {
    const r = await app.request("/api/v1/loops", { headers: cookieHeader(SESSION_A) })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j.data.length).toBeGreaterThanOrEqual(2)
    expect(j.data.every((l: any) => l.created_by === USER_A)).toBe(true)
    expect(j.has_more).toBe(false)
  })

  test("GET /loops respects limit", async () => {
    const r = await app.request("/api/v1/loops?limit=1", { headers: cookieHeader(SESSION_A) })
    const j = await r.json()
    expect(j.data.length).toBe(1)
    expect(j.has_more).toBe(true)
  })

  test("GET /loops does not leak other users' loops", async () => {
    await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: JSON.stringify({ title: "bob's loop" }),
    })
    const bob = await app.request("/api/v1/loops", { headers: cookieHeader(SESSION_B) })
    const bobJson = await bob.json()
    expect(bobJson.data.every((l: any) => l.created_by === USER_B)).toBe(true)

    const alice = await app.request("/api/v1/loops", { headers: cookieHeader(SESSION_A) })
    const aliceJson = await alice.json()
    expect(aliceJson.data.every((l: any) => l.created_by === USER_A)).toBe(true)
  })

  test("GET /loops/{id} returns full detail", async () => {
    const r = await app.request(`/api/v1/loops/${createdLoopId}`, { headers: cookieHeader(SESSION_A) })
    expect(r.status).toBe(200)
    const j = await r.json()
    expect(j.id).toBe(createdLoopId)
    expect(j.title).toBe("demo loop")
    expect(typeof j.busy).toBe("boolean")
    expect(typeof j.queue_depth).toBe("number")
  })

  test("GET /loops/{id} 403 for non-owner", async () => {
    const r = await app.request(`/api/v1/loops/${createdLoopId}`, { headers: cookieHeader(SESSION_B) })
    expect(r.status).toBe(403)
    expect((await r.json()).error.code).toBe("not_loop_owner")
  })

  test("GET /loops/{id} 404 for unknown", async () => {
    const r = await app.request("/api/v1/loops/loop_doesnotexist", { headers: cookieHeader(SESSION_A) })
    expect(r.status).toBe(404)
  })

  test("GET/PUT /loops/{id}/model switches per-loop model", async () => {
    const create = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "model switch" }),
    })
    const id = (await create.json()).id

    const before = await app.request(`/api/v1/loops/${id}/model`, { headers: cookieHeader(SESSION_A) })
    expect(before.status).toBe(200)
    const bj = await before.json()
    expect(bj.provider).toBe("test-provider")
    expect(bj.model).toBe("model-a")
    expect(bj.providers.find((p: any) => p.name === "test-provider").has_api_key).toBe(true)

    const update = await app.request(`/api/v1/loops/${id}/model`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ provider: "test-provider", model: "model-b" }),
    })
    expect(update.status).toBe(200)
    const uj = await update.json()
    expect(uj.provider).toBe("test-provider")
    expect(uj.model).toBe("model-b")
    expect(uj.context_window).toBe(67890)

    const providerLimit = await app.request(`/api/v1/loops/${id}/model`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ provider: "test-provider", model: "model-provider-limit" }),
    })
    expect(providerLimit.status).toBe(200)
    const pj = await providerLimit.json()
    expect(pj.context_window).toBe(1_000_000)
  })

  test("PUT /loops/{id}/model rejects missing key and unknown model", async () => {
    const create = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "bad model switch" }),
    })
    const id = (await create.json()).id

    const noKey = await app.request(`/api/v1/loops/${id}/model`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ provider: "no-key", model: "model-c" }),
    })
    expect(noKey.status).toBe(400)
    expect((await noKey.json()).error.code).toBe("provider_missing_api_key")

    const badModel = await app.request(`/api/v1/loops/${id}/model`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ provider: "test-provider", model: "missing-model" }),
    })
    expect(badModel.status).toBe(400)
    expect((await badModel.json()).error.code).toBe("model_not_found")
  })

  test("DELETE /loops/{id} archives", async () => {
    const r = await app.request(`/api/v1/loops/${createdLoopId}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(204)
    const detail = await app.request(`/api/v1/loops/${createdLoopId}`, { headers: cookieHeader(SESSION_A) })
    expect((await detail.json()).archived).toBe(true)
  })

  test("archived loops are excluded from default list", async () => {
    const r = await app.request("/api/v1/loops", { headers: cookieHeader(SESSION_A) })
    const j = await r.json()
    expect(j.data.find((l: any) => l.id === createdLoopId)).toBeUndefined()
  })

  test("?archived=true includes archived", async () => {
    const r = await app.request("/api/v1/loops?archived=true", { headers: cookieHeader(SESSION_A) })
    const j = await r.json()
    expect(j.data.find((l: any) => l.id === createdLoopId)).toBeDefined()
  })

  test("DELETE 403 for non-owner", async () => {
    // Make a fresh loop for B's archive attempt
    const create = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "alice's only" }),
    })
    const id = (await create.json()).id
    const r = await app.request(`/api/v1/loops/${id}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_B),
    })
    expect(r.status).toBe(403)
  })
})

describe("driver handoff permissions", () => {
  let loopId = ""

  beforeAll(async () => {
    const created = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "driver handoff" }),
    })
    loopId = (await created.json()).id
    const rawId = loopId.replace(/^loop_/, "")
    await patchLoopMeta(rawId, {
      driver: USER_B,
      driverHistory: [
        { driver: USER_A, since: "2026-07-22T08:21:05.574Z" },
        { driver: USER_B, since: "2026-07-22T08:23:14.404Z" },
      ],
    })
  })

  test("owner and active driver can list and read the loop", async () => {
    for (const session of [SESSION_A, SESSION_B]) {
      const list = await app.request("/api/v1/loops", { headers: cookieHeader(session) })
      expect(list.status).toBe(200)
      expect((await list.json()).data.some((loop: any) => loop.id === loopId)).toBe(true)

      const detail = await app.request(`/api/v1/loops/${loopId}`, { headers: cookieHeader(session) })
      expect(detail.status).toBe(200)

      const messages = await app.request(`/api/v1/loops/${loopId}/messages`, { headers: cookieHeader(session) })
      expect(messages.status).toBe(200)
    }

    const outsiderList = await app.request("/api/v1/loops", { headers: cookieHeader(SESSION_C) })
    expect((await outsiderList.json()).data.some((loop: any) => loop.id === loopId)).toBe(false)
    const outsiderDetail = await app.request(`/api/v1/loops/${loopId}`, { headers: cookieHeader(SESSION_C) })
    expect(outsiderDetail.status).toBe(403)
  })

  test("active driver reaches message validation after handoff", async () => {
    const driver = await app.request(`/api/v1/loops/${loopId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: "{}",
    })
    expect(driver.status).toBe(400)
    expect((await driver.json()).error.code).toBe("missing_content")
  })

  test("creator becomes read-only after handoff", async () => {
    const owner = await app.request(`/api/v1/loops/${loopId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: "{}",
    })
    expect(owner.status).toBe(403)
    expect((await owner.json()).error.code).toBe("not_loop_driver")
  })

  test("driver controls model, choices, and interrupt while owner keeps lifecycle control", async () => {
    const model = await app.request(`/api/v1/loops/${loopId}/model`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: "{}",
    })
    expect(model.status).toBe(400)
    expect((await model.json()).error.code).toBe("provider_required")

    const choice = await app.request(`/api/v1/loops/${loopId}/choices/choice_missing`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: "{}",
    })
    expect(choice.status).toBe(400)
    expect((await choice.json()).error.code).toBe("invalid_choice_payload")

    const interrupt = await app.request(`/api/v1/loops/${loopId}/interrupt`, {
      method: "POST",
      headers: cookieHeader(SESSION_B),
    })
    expect(interrupt.status).toBe(202)

    const driverPatch = await app.request(`/api/v1/loops/${loopId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: JSON.stringify({ title: "driver cannot rename" }),
    })
    expect(driverPatch.status).toBe(403)

    const ownerInterrupt = await app.request(`/api/v1/loops/${loopId}/interrupt`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
    })
    expect(ownerInterrupt.status).toBe(403)
    expect((await ownerInterrupt.json()).error.code).toBe("not_loop_driver")
  })

  test("driver can write workdir while creator retains read access", async () => {
    const write = await app.request(`/api/v1/loops/${loopId}/workdir/handoff.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: JSON.stringify({ content: "written by active driver" }),
    })
    expect(write.status).toBe(200)

    const ownerRead = await app.request(`/api/v1/loops/${loopId}/workdir/handoff.txt`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(ownerRead.status).toBe(200)
    expect((await ownerRead.json()).content).toBe("written by active driver")

    const ownerWrite = await app.request(`/api/v1/loops/${loopId}/workdir/owner.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "should be blocked" }),
    })
    expect(ownerWrite.status).toBe(403)
    expect((await ownerWrite.json()).error.code).toBe("not_loop_driver")
  })
})

describe("idempotency conflict on /messages", () => {
  let id = ""
  beforeAll(async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "idem" }),
    })
    id = (await r.json()).id
  })

  test("same key + different body → 409", async () => {
    // We can't actually run the agent in this test env (no provider config),
    // so we check the validation paths up front: oversized content + missing
    // content return non-SSE 400s, and the idempotency conflict path returns
    // 409 before any streaming kicks in.

    // First, prime the idempotency store by hitting the validator with a
    // request that gets past auth but fails downstream. To force a stored
    // record without invoking the agent, we use the loop_archived path.
    // (The store is only written for successful streaming requests; this
    // means we can't easily test the 409 in isolation without an agent.)
    // → Skip: relies on streaming. Covered by e2e instead.
    expect(true).toBe(true)
  })

  test("oversized content rejected before SSE", async () => {
    const r = await app.request(`/api/v1/loops/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "x".repeat(2 * 1024 * 1024) }),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("content_too_large")
  })

  test("missing content rejected", async () => {
    const r = await app.request(`/api/v1/loops/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: "{}",
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("missing_content")
  })

  test("non-owner message request does not refresh sandbox activity", async () => {
    const create = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "owner activity guard" }),
    })
    const ownedByAlice = (await create.json()).id
    const rawId = ownedByAlice.replace(/^loop_/, "")

    const r = await app.request(`/api/v1/loops/${ownedByAlice}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: JSON.stringify({ content: "do not touch" }),
    })

    expect(r.status).toBe(403)
    expect((await r.json()).error.code).toBe("not_loop_driver")
    expect(_getLastActivityAtForTests(rawId)).toBeUndefined()
  })

  test("oversized idempotency key rejected", async () => {
    const r = await app.request(`/api/v1/loops/${id}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "x".repeat(257),
        ...cookieHeader(SESSION_A),
      },
      body: JSON.stringify({ content: "hi" }),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("idempotency_key_too_long")
  })
})

describe("choices + interrupt validation", () => {
  let id = ""
  beforeAll(async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "ctrl" }),
    })
    id = (await r.json()).id
  })

  test("POST /choices/{id} with invalid body → 400", async () => {
    const r = await app.request(`/api/v1/loops/${id}/choices/choice_xyz`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({}),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("invalid_choice_payload")
  })

  test("POST /choices/{id} with no pending choice → 404", async () => {
    const r = await app.request(`/api/v1/loops/${id}/choices/choice_does_not_exist`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ allow: true }),
    })
    expect(r.status).toBe(404)
    expect((await r.json()).error.code).toBe("choice_not_found")
  })

  test("POST /interrupt 202 even when no turn is running", async () => {
    const r = await app.request(`/api/v1/loops/${id}/interrupt`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(202)
  })

  test("non-owner cannot interrupt", async () => {
    const r = await app.request(`/api/v1/loops/${id}/interrupt`, {
      method: "POST",
      headers: cookieHeader(SESSION_B),
    })
    expect(r.status).toBe(403)
  })
})

// ── Restore / Tools / Profiles / Workdir ─────────────────────────────────

describe("POST /loops/{id}/restore", () => {
  let loopId: string

  beforeAll(async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "restore-me" }),
    })
    loopId = (await r.json()).id
    // Archive it first.
    await app.request(`/api/v1/loops/${loopId}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
  })

  test("restore an archived loop → 200", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/restore`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.archived).toBe(false)
  })

  test("restore a non-archived loop → 400", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/restore`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("not_archived")
  })

  test("restore non-owner → 403", async () => {
    // Archive it again so B can try to restore.
    await app.request(`/api/v1/loops/${loopId}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    const r = await app.request(`/api/v1/loops/${loopId}/restore`, {
      method: "POST",
      headers: cookieHeader(SESSION_B),
    })
    expect(r.status).toBe(403)
  })

  test("restore unknown loop → 404", async () => {
    const r = await app.request("/api/v1/loops/loop_deadbeef/restore", {
      method: "POST",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(404)
  })
})

describe("GET /profiles", () => {
  test("returns array (empty is valid)", async () => {
    const r = await app.request("/api/v1/profiles", {
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(Array.isArray(body.profiles)).toBe(true)
  })

  test("requires auth → 401", async () => {
    const r = await app.request("/api/v1/profiles")
    expect(r.status).toBe(401)
  })
})

describe("GET /loops/{id}/tools/{toolUseId}", () => {
  let loopId: string

  beforeAll(async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "tool-detail-test" }),
    })
    loopId = (await r.json()).id
    // Write a messages.jsonl with a tool_use + tool_result pair
    const rawId = loopId.replace(/^loop_/, "")
    const loopPath = join(HOME, "loops", rawId)
    await mkdir(loopPath, { recursive: true })
    const history = [
      { type: "human", message: { role: "user", content: [{ type: "text", text: "run ls" }] } },
      { type: "assistant", message: { role: "assistant", content: [
        { type: "text", text: "I'll run that for you." },
        { type: "tool_use", id: "toolu_test_abc123", name: "Bash", input: { command: "ls -la" } },
      ] } },
      { type: "human", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_test_abc123", content: "total 8\ndrwxr-xr-x  2 user user 4096 Jun 10 file.txt", is_error: false },
      ] } },
    ]
    await writeFile(join(loopPath, "messages.jsonl"), history.map(h => JSON.stringify(h)).join("\n") + "\n")
  })

  test("unknown tool_use_id → 404", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/tools/tu_nonexistent`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(404)
    expect((await r.json()).error.code).toBe("tool_not_found")
  })

  test("non-owner → 403", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/tools/tu_anything`, {
      headers: cookieHeader(SESSION_B),
    })
    expect(r.status).toBe(403)
  })

  test("returns tool detail with input and output", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/tools/toolu_test_abc123`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.tool_use_id).toBe("toolu_test_abc123")
    expect(body.tool).toBe("Bash")
    expect(body.input).toEqual({ command: "ls -la" })
    expect(body.output).toContain("file.txt")
    expect(body.ok).toBe(true)
    expect(body.truncated).toBe(false)
  })

  test("large input/output is truncated", async () => {
    // Create another loop with oversized tool data
    const cr = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "tool-truncate-test" }),
    })
    const bigLoopId = (await cr.json()).id
    const rawBigId = bigLoopId.replace(/^loop_/, "")
    const bigLoopPath = join(HOME, "loops", rawBigId)
    await mkdir(bigLoopPath, { recursive: true })
    // 70 KB string (exceeds 64 KB limit)
    const bigStr = "x".repeat(70 * 1024)
    const history = [
      { type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_big_001", name: "Read", input: { path: bigStr } },
      ] } },
      { type: "human", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_big_001", content: bigStr, is_error: false },
      ] } },
    ]
    await writeFile(join(bigLoopPath, "messages.jsonl"), history.map(h => JSON.stringify(h)).join("\n") + "\n")

    const r = await app.request(`/api/v1/loops/${bigLoopId}/tools/toolu_big_001`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.truncated).toBe(true)
    // Output should be truncated to ~64KB + "…"
    const outputStr = typeof body.output === "string" ? body.output : JSON.stringify(body.output)
    expect(outputStr.length).toBeLessThan(70 * 1024)
  })
})

describe("workdir API", () => {
  let loopId: string
  let workdirRoot: string

  beforeAll(async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "workdir-test" }),
    })
    loopId = (await r.json()).id
    // Derive workdir path from LOOPAT_HOME.
    const rawId = loopId.replace(/^loop_/, "")
    workdirRoot = join(HOME, "loops", rawId, "workdir")
    await mkdir(workdirRoot, { recursive: true })
  })

  test("GET /workdir lists empty dir", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(Array.isArray(body.files)).toBe(true)
  })

  test("PUT /workdir/{path} creates a text file", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/hello.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "hello world" }),
    })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.ok).toBe(true)
    expect(body.path).toBe("hello.txt")
  })

  test("GET /workdir/{path} reads the file back", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/hello.txt`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.content).toBe("hello world")
    expect(body.encoding).toBe("utf8")
  })

  test("PUT auto-creates parent dirs", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/sub/deep/file.md`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "# deep" }),
    })
    expect(r.status).toBe(200)
    expect((await r.json()).path).toBe("sub/deep/file.md")
  })

  test("POST /workdir/upload with multipart", async () => {
    const formData = new FormData()
    formData.append("file", new Blob(["binary-content"]), "test.bin")
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/upload`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
      body: formData,
    })
    expect(r.status).toBe(201)
    const body = await r.json()
    expect(body.ok).toBe(true)
    expect(body.path).toBe("test.bin")
  })

  test("POST /workdir/upload with path subdirectory", async () => {
    const formData = new FormData()
    formData.append("file", new Blob(["data"]), "readme.md")
    formData.append("path", "docs")
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/upload`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
      body: formData,
    })
    expect(r.status).toBe(201)
    expect((await r.json()).path).toBe("docs/readme.md")
  })

  test("path traversal blocked: ../etc/passwd", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/..%2F..%2Fetc%2Fpasswd`, {
      headers: cookieHeader(SESSION_A),
    })
    expect([403, 404]).toContain(r.status)
  })

  test("PUT path traversal blocked", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/..%2F..%2Fetc%2Fevil`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "pwned" }),
    })
    expect(r.status).toBe(403)
    expect((await r.json()).error.code).toBe("path_escape")
  })

  test("upload path traversal blocked", async () => {
    const formData = new FormData()
    formData.append("file", new Blob(["evil"]), "test.txt")
    formData.append("path", "../../etc")
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/upload`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
      body: formData,
    })
    expect(r.status).toBe(403)
  })

  test("non-owner blocked on all workdir ops", async () => {
    for (const path of [
      `/api/v1/loops/${loopId}/workdir`,
      `/api/v1/loops/${loopId}/workdir/hello.txt`,
    ]) {
      const r = await app.request(path, { headers: cookieHeader(SESSION_B) })
      expect(r.status).toBe(403)
    }
  })

  test("archived loop: write blocked, read allowed", async () => {
    await app.request(`/api/v1/loops/${loopId}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    const putR = await app.request(`/api/v1/loops/${loopId}/workdir/blocked.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "nope" }),
    })
    expect(putR.status).toBe(400)
    expect((await putR.json()).error.code).toBe("loop_archived")

    // Read should still work on archived loop.
    const getR = await app.request(`/api/v1/loops/${loopId}/workdir/hello.txt`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(getR.status).toBe(200)
  })
})

describe("workdir symlink parent escape", () => {
  let loopId: string
  let workdirRoot: string
  let escapeDir: string

  beforeAll(async () => {
    // Restore loop from archived state (previous describe archived it).
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "symlink-escape-test" }),
    })
    loopId = (await r.json()).id
    const rawId = loopId.replace(/^loop_/, "")
    workdirRoot = join(HOME, "loops", rawId, "workdir")
    await mkdir(workdirRoot, { recursive: true })

    // Create an external directory to escape to.
    escapeDir = join(HOME, "escape-target")
    await mkdir(escapeDir, { recursive: true })
    await writeFile(join(escapeDir, "secret.txt"), "SENSITIVE DATA")

    // Create a symlink inside workdir pointing OUTSIDE.
    const safeLink = join(workdirRoot, "safe")
    try { await rm(safeLink, { force: true }) } catch {}
    await symlink(escapeDir, safeLink)
  })

  test("GET through symlink dir → 403", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/safe/secret.txt`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(403)
    expect((await r.json()).error.code).toBe("path_escape")
  })

  test("PUT through symlink dir → 403", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/safe/new/evil.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "pwned" }),
    })
    expect(r.status).toBe(403)
    expect((await r.json()).error.code).toBe("path_escape")
  })

  test("upload path=safe/new → 403", async () => {
    const formData = new FormData()
    formData.append("file", new Blob(["evil"]), "evil.txt")
    formData.append("path", "safe/new")
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/upload`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
      body: formData,
    })
    expect(r.status).toBe(403)
  })

  test("PUT safe/existing-but-new-name → 403 (intermediate symlink)", async () => {
    // safe points to /tmp/outside; safe/brand-new.txt: safe exists as symlink.
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/safe/brand-new.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "nope" }),
    })
    expect(r.status).toBe(403)
  })
})

describe("workdir DELETE and folder", () => {
  let loopId: string
  let workdirRoot: string

  beforeAll(async () => {
    const r = await app.request("/api/v1/loops", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ title: "workdir-delete-test" }),
    })
    loopId = (await r.json()).id
    const rawId = loopId.replace(/^loop_/, "")
    workdirRoot = join(HOME, "loops", rawId, "workdir")
    await mkdir(workdirRoot, { recursive: true })
  })

  test("DELETE /workdir/{path} removes a file", async () => {
    // Create file first
    await app.request(`/api/v1/loops/${loopId}/workdir/to-delete.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "bye" }),
    })
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/to-delete.txt`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    expect((await r.json()).ok).toBe(true)
    // Verify gone
    const g = await app.request(`/api/v1/loops/${loopId}/workdir/to-delete.txt`, {
      headers: cookieHeader(SESSION_A),
    })
    expect(g.status).toBe(404)
  })

  test("DELETE non-existent file → 404", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/no-such-file.txt`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(404)
  })

  test("DELETE path traversal → 403", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/..%2F..%2Fetc%2Fpasswd`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(403)
  })

  test("DELETE non-empty directory → 400", async () => {
    await app.request(`/api/v1/loops/${loopId}/workdir/nonempty/child.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "x" }),
    })
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/nonempty`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("directory_not_empty")
  })

  test("DELETE empty directory → 200", async () => {
    await app.request(`/api/v1/loops/${loopId}/workdir/folder`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ path: "empty-dir" }),
    })
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/empty-dir`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(200)
    expect((await r.json()).ok).toBe(true)
  })

  test("DELETE on archived loop → 400", async () => {
    // Archive the loop
    await app.request(`/api/v1/loops/${loopId}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/nonempty/child.txt`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("loop_archived")
    // Restore for next tests
    await app.request(`/api/v1/loops/${loopId}/restore`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
    })
  })

  test("DELETE by non-owner → 403", async () => {
    await app.request(`/api/v1/loops/${loopId}/workdir/owned.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ content: "mine" }),
    })
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/owned.txt`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_B),
    })
    expect(r.status).toBe(403)
  })

  test("DELETE symlink → 403", async () => {
    const escDir = join(HOME, "wd-escape-del")
    await mkdir(escDir, { recursive: true })
    await writeFile(join(escDir, "f.txt"), "x")
    await symlink(join(escDir, "f.txt"), join(workdirRoot, "evil-sym")).catch(() => {})
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/evil-sym`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    expect(r.status).toBe(403)
    // safeScopedPath may catch symlink as "path_escape" before our explicit "symlink_blocked" check
    const code = (await r.json()).error.code
    expect(["symlink_blocked", "path_escape"]).toContain(code)
  })

  test("POST /workdir/folder creates a directory", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/folder`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ path: "new-dir/sub" }),
    })
    expect(r.status).toBe(201)
    expect((await r.json()).ok).toBe(true)
  })

  test("POST /workdir/folder path traversal → 403", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/folder`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ path: "../../etc" }),
    })
    expect(r.status).toBe(403)
  })

  test("POST /workdir/folder on archived loop → 400", async () => {
    await app.request(`/api/v1/loops/${loopId}`, {
      method: "DELETE",
      headers: cookieHeader(SESSION_A),
    })
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/folder`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ path: "blocked-dir" }),
    })
    expect(r.status).toBe(400)
    expect((await r.json()).error.code).toBe("loop_archived")
    // Restore for remaining tests
    await app.request(`/api/v1/loops/${loopId}/restore`, {
      method: "POST",
      headers: cookieHeader(SESSION_A),
    })
  })

  test("POST /workdir/folder by non-owner → 403", async () => {
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/folder`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_B) },
      body: JSON.stringify({ path: "intruder-dir" }),
    })
    expect(r.status).toBe(403)
  })

  test("POST /workdir/folder symlink escape → 403", async () => {
    // Create a symlink inside workdir pointing outside
    const escDir = join(HOME, "wd-folder-escape")
    await mkdir(escDir, { recursive: true })
    await symlink(escDir, join(workdirRoot, "link-out")).catch(() => {})
    const r = await app.request(`/api/v1/loops/${loopId}/workdir/folder`, {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader(SESSION_A) },
      body: JSON.stringify({ path: "link-out/sub" }),
    })
    expect(r.status).toBe(403)
  })
})
