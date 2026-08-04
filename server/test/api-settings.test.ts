/**
 * L2: HTTP-endpoint tests for /api/settings/personal/* — the Settings UI's
 * write path.
 *
 * Same bootstrap-suppression pattern as api-mcp.test.ts.
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

process.env.LOOPAT_HOME ??= `/tmp/loopat-api-settings-${process.pid}`
process.env.PORT = "0"
process.env.LOOPAT_SERVE_PORT = "0"

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })
await writeFile(join(HOME, "config.json"), JSON.stringify({
  knowledge: { git: "" }, notes: { git: "" }, repos: [], providers: {},
}))

const { app } = await import("../src/index")
const {
  personalDir,
  personalLoopatDir,
  personalLoopatConfigPath,
  personalVaultEnvPath,
  personalVaultEnvsDir,
} = await import("../src/paths")
const { createUser, createSession, activateUser, COOKIE_NAME } = await import("../src/auth")
const { clearPersonalCache, loadPersonalConfig, saveWorkspaceConfig } = await import("../src/config")

const USER = "settest"
const MEMBER = "setmember"
const SYNC_USER = "setsync"
let COOKIE = ""
let MEMBER_COOKIE = ""
let SYNC_COOKIE = ""
const execFileP = promisify(execFile)

async function authed(): Promise<Record<string, string>> {
  return { Cookie: `${COOKIE_NAME}=${COOKIE}` }
}

beforeAll(async () => {
  try { await createUser({ id: USER, password: "test1234" }) } catch {}
  try { await createUser({ id: MEMBER, password: "test1234" }) } catch {}
  try { await createUser({ id: SYNC_USER, password: "test1234" }) } catch {}
  await activateUser(MEMBER)
  COOKIE = createSession(USER)
  MEMBER_COOKIE = createSession(MEMBER)
  SYNC_COOKIE = createSession(SYNC_USER)
  await mkdir(personalLoopatDir(USER), { recursive: true })
  await mkdir(personalLoopatDir(MEMBER), { recursive: true })
  await mkdir(personalVaultEnvsDir(USER, "default"), { recursive: true })
})

afterAll(async () => { await rm(HOME, { recursive: true, force: true }) })

describe("GET /api/settings/personal/disk", () => {
  test("returns disk shape + refExists for each provider apiKey", async () => {
    await writeFile(personalLoopatConfigPath(USER), JSON.stringify({
      providers: {
        default: "anthropic",
        anthropic: { baseUrl: "https://api.anthropic.com", model: "x", apiKey: "${ANTHROPIC_API_KEY}" },
        openai:    { baseUrl: "https://openai.example.com", model: "y", apiKey: "${OPENAI_API_KEY}" },
        custom:    { baseUrl: "u", model: "z", apiKey: "sk-literal-here" },
      },
    }))
    // Only ANTHROPIC_API_KEY exists on disk
    await writeFile(personalVaultEnvPath(USER, "default", "ANTHROPIC_API_KEY"), "sk-ant-actual")
    clearPersonalCache(USER)

    const r = await app.request("/api/settings/personal/disk", { headers: await authed() })
    expect(r.status).toBe(200)
    const j = await r.json() as any

    expect(j.disk.providers).toBeDefined()
    expect(j.refExists["providers.anthropic.apiKey"]).toEqual({
      kind: "var", exists: true, varName: "ANTHROPIC_API_KEY",
    })
    expect(j.refExists["providers.openai.apiKey"]).toEqual({
      kind: "var", exists: false, varName: "OPENAI_API_KEY",
    })
    expect(j.refExists["providers.custom.apiKey"]).toEqual({
      kind: "literal", exists: true,
    })
  })

  test("does NOT leak resolved apiKey values to client", async () => {
    const r = await app.request("/api/settings/personal/disk", { headers: await authed() })
    const j = await r.json() as any
    // disk shape carries the template (${VAR}), not the resolved value
    expect(j.disk.providers.anthropic.apiKey).toBe("${ANTHROPIC_API_KEY}")
    // No field anywhere contains the real secret
    const all = JSON.stringify(j)
    expect(all.includes("sk-ant-actual")).toBe(false)
  })

  test("is never cacheable because it returns live personal state", async () => {
    const r = await app.request("/api/settings/personal/disk", { headers: await authed() })
    expect(r.status).toBe(200)
    expect(r.headers.get("cache-control")).toBe("no-store")
  })
})

describe("POST /api/settings/personal/value — write vault env", () => {
  test("writes the value to vaults/<v>/envs/<NAME>", async () => {
    const r = await app.request("/api/settings/personal/value", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({ name: "MY_NEW_KEY", value: "fresh-value", vault: "default" }),
    })
    expect(r.status).toBe(200)
    const written = await Bun.file(personalVaultEnvPath(USER, "default", "MY_NEW_KEY")).text()
    expect(written).toBe("fresh-value\n")
  })

  test("vault defaults to 'default' when omitted", async () => {
    const r = await app.request("/api/settings/personal/value", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({ name: "DEFAULT_VAULT_TEST", value: "v" }),
    })
    expect(r.status).toBe(200)
    expect(existsSync(personalVaultEnvPath(USER, "default", "DEFAULT_VAULT_TEST"))).toBe(true)
  })

  test("rejects missing name", async () => {
    const r = await app.request("/api/settings/personal/value", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({ value: "v" }),
    })
    expect(r.status).toBe(400)
  })

  test("rejects invalid vault name", async () => {
    const r = await app.request("/api/settings/personal/value", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({ name: "X", value: "v", vault: "../escape" }),
    })
    expect(r.status).toBe(400)
  })

  test("rejects invalid env name", async () => {
    const r = await app.request("/api/settings/personal/value", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({ name: "bad-name", value: "v" }),
    })
    expect(r.status).toBe(400)
  })
})

describe("PUT /api/settings/personal/disk — config.json structural patch", () => {
  test("saves providers patch", async () => {
    const r = await app.request("/api/settings/personal/disk", {
      method: "PUT",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({
        providers: {
          default: "new-one",
          "new-one": { baseUrl: "u", model: "m", apiKey: "${NEW_ONE_API_KEY}" },
        },
      }),
    })
    expect(r.status).toBe(200)
    const j = JSON.parse(await Bun.file(personalLoopatConfigPath(USER)).text())
    expect(j.providers["new-one"].baseUrl).toBe("u")
    expect(j.providers.default).toBe("new-one")
    const body = await r.json() as any
    expect(body.synced).toBe(false)
    expect(body.disk.providers["new-one"].model).toBe("m")
  })

  test("pulls, saves, pushes, and returns the post-push disk in one request", async () => {
    const repo = personalDir(SYNC_USER)
    const remote = join(HOME, "personal-remote.git")
    await rm(repo, { recursive: true, force: true })
    await mkdir(join(repo, ".loopat"), { recursive: true })
    await writeFile(join(repo, ".loopat", "config.json"), JSON.stringify({
      providers: {
        default: "bailian/qwen3.7-plus",
        bailian: {
          baseUrl: "https://provider.example",
          apiKey: "${BAILIAN_API_KEY}",
          models: [{ id: "qwen3.7-plus" }],
          maxContextTokens: 200_000,
        },
      },
    }, null, 2) + "\n")
    await execFileP("git", ["init", "--bare", remote])
    await execFileP("git", ["-C", repo, "init", "-b", "main"])
    await execFileP("git", ["-C", repo, "config", "user.name", "loopat-test"])
    await execFileP("git", ["-C", repo, "config", "user.email", "loopat-test@example.com"])
    await execFileP("git", ["-C", repo, "add", "."])
    await execFileP("git", ["-C", repo, "commit", "-m", "initial"])
    const initial = (await execFileP("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim()
    await execFileP("git", ["-C", repo, "remote", "add", "origin", remote])
    await execFileP("git", ["-C", repo, "push", "-u", "origin", "main"])
    await execFileP("git", ["--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/main"])

    // Move the remote ahead from another checkout. The settings replica is now
    // stale and must pull this unrelated field before applying the provider patch.
    const other = join(HOME, "other-personal-checkout")
    await execFileP("git", ["clone", remote, other])
    await execFileP("git", ["-C", other, "config", "user.name", "other-loopat-test"])
    await execFileP("git", ["-C", other, "config", "user.email", "other-loopat-test@example.com"])
    const otherConfigPath = join(other, ".loopat", "config.json")
    const otherConfig = JSON.parse(await Bun.file(otherConfigPath).text())
    otherConfig.repos = [{ name: "upstream", git: "https://git.example/upstream.git" }]
    await writeFile(otherConfigPath, JSON.stringify(otherConfig, null, 2) + "\n")
    await execFileP("git", ["-C", other, "add", ".loopat/config.json"])
    await execFileP("git", ["-C", other, "commit", "-m", "remote change"])
    await execFileP("git", ["-C", other, "push", "origin", "main"])
    clearPersonalCache(SYNC_USER)

    const put = await app.request("/api/settings/personal/disk", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        Cookie: `${COOKIE_NAME}=${SYNC_COOKIE}`,
      },
      body: JSON.stringify({
        providers: {
          default: "bailian/qwen3.7-plus",
          bailian: {
            baseUrl: "https://provider.example",
            apiKey: "${BAILIAN_API_KEY}",
            models: [{ id: "qwen3.7-plus", maxContextTokens: 1_000_000 }],
            maxContextTokens: 1_000_000,
          },
        },
      }),
    })
    expect(put.status).toBe(200)
    const saved = await put.json() as any
    expect(saved.synced).toBe(true)
    expect(saved.disk.providers.bailian.maxContextTokens).toBe(1_000_000)
    expect(saved.disk.providers.bailian.models[0].maxContextTokens).toBe(1_000_000)
    expect(saved.disk.repos).toEqual([{ name: "upstream", git: "https://git.example/upstream.git" }])

    const remoteConfig = JSON.parse((await execFileP(
      "git",
      ["--git-dir", remote, "show", "main:.loopat/config.json"],
    )).stdout)
    expect(remoteConfig.providers.bailian.maxContextTokens).toBe(1_000_000)
    expect(remoteConfig.repos).toEqual([{ name: "upstream", git: "https://git.example/upstream.git" }])

    // Simulate another backend replica whose clean checkout is still at the
    // pre-save commit. The combined refresh must fast-forward and read 1M on
    // that same request instead of returning the stale 200k file.
    await execFileP("git", ["-C", repo, "reset", "--hard", initial])
    clearPersonalCache(SYNC_USER)
    const refresh = await app.request("/api/settings/personal/disk/refresh", {
      method: "POST",
      headers: { Cookie: `${COOKIE_NAME}=${SYNC_COOKIE}` },
    })
    expect(refresh.status).toBe(200)
    const refreshed = await refresh.json() as any
    expect(refreshed.synced).toBe(true)
    expect(refreshed.disk.providers.bailian.maxContextTokens).toBe(1_000_000)

    // Exact production regression: this replica has already caught up to the
    // remote commit, but its working tree still carries an old settings file.
    // Generic pull/rebase preserves that file unless config.json is explicitly
    // treated as remote-authoritative.
    const staleDisk = JSON.parse(await Bun.file(join(repo, ".loopat", "config.json")).text())
    staleDisk.providers.bailian.maxContextTokens = 200_000
    staleDisk.providers.bailian.models = [{ id: "qwen3.7-plus" }]
    await writeFile(join(repo, ".loopat", "config.json"), JSON.stringify(staleDisk, null, 2) + "\n")
    clearPersonalCache(SYNC_USER)

    const dirtyRefresh = await app.request("/api/settings/personal/disk/refresh", {
      method: "POST",
      headers: { Cookie: `${COOKIE_NAME}=${SYNC_COOKIE}` },
    })
    expect(dirtyRefresh.status).toBe(200)
    const dirtyRefreshed = await dirtyRefresh.json() as any
    expect(dirtyRefreshed.synced).toBe(true)
    expect(dirtyRefreshed.disk.providers.bailian.maxContextTokens).toBe(1_000_000)
    expect(dirtyRefreshed.disk.providers.bailian.models[0].maxContextTokens).toBe(1_000_000)
    const status = (await execFileP("git", ["-C", repo, "status", "--porcelain"])).stdout.trim()
    expect(status).toBe("")
  })

  test("removing a provider stays removed on the next GET", async () => {
    await writeFile(personalLoopatConfigPath(USER), JSON.stringify({
      providers: {
        default: "keep/keep-model",
        keep: { baseUrl: "https://keep.example", model: "keep-model", apiKey: "${KEEP_API_KEY}" },
        stale: { baseUrl: "https://stale.example", model: "stale-model", apiKey: "${STALE_API_KEY}" },
      },
    }))
    clearPersonalCache(USER)

    const put = await app.request("/api/settings/personal/disk", {
      method: "PUT",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({
        providers: {
          default: "keep/keep-model",
          keep: { baseUrl: "https://keep.example", model: "keep-model", apiKey: "${KEEP_API_KEY}" },
        },
      }),
    })
    expect(put.status).toBe(200)

    const get = await app.request("/api/settings/personal/disk", { headers: await authed() })
    expect(get.status).toBe(200)
    const j = await get.json() as any
    expect(j.disk.providers.stale).toBeUndefined()
    expect(j.disk.providers.keep.model).toBe("keep-model")
  })

  test("rejects non-string default provider", async () => {
    const r = await app.request("/api/settings/personal/disk", {
      method: "PUT",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({ providers: { default: 123, foo: { baseUrl: "u", model: "m" } } }),
    })
    expect(r.status).toBe(400)
  })

  test("rejects provider missing baseUrl", async () => {
    const r = await app.request("/api/settings/personal/disk", {
      method: "PUT",
      headers: { "content-type": "application/json", ...(await authed()) },
      body: JSON.stringify({ providers: { foo: { model: "m" } } }),
    })
    expect(r.status).toBe(400)
  })
})

describe("workspace providers — member read-only access and personal default", () => {
  const workspaceProvider = {
    models: [
      { id: "workspace-sonnet", enabled: true, maxContextTokens: 200_000 },
      { id: "workspace-opus", enabled: true, maxContextTokens: 1_000_000 },
    ],
    baseUrl: "https://workspace-provider.example.com",
    apiKey: "sk-workspace-secret-value",
    enabled: true,
  }

  async function seedWorkspaceProvider() {
    await saveWorkspaceConfig({
      providers: { "team-provider": workspaceProvider },
      default: "team-provider/workspace-sonnet",
    })
  }

  function memberHeaders(): Record<string, string> {
    return { Cookie: `${COOKIE_NAME}=${MEMBER_COOKIE}` }
  }

  test("member can list workspace models without receiving the API key", async () => {
    await seedWorkspaceProvider()

    const r = await app.request("/api/settings/workspace", { headers: memberHeaders() })
    expect(r.status).toBe(200)
    const j = await r.json() as any

    expect(j.default).toBe("team-provider/workspace-sonnet")
    expect(j.providers["team-provider"]).toEqual({
      models: workspaceProvider.models,
      baseUrl: workspaceProvider.baseUrl,
      hasKey: true,
      enabled: true,
    })
    expect(j.tokenUsage).toEqual({})
    expect(JSON.stringify(j)).not.toContain(workspaceProvider.apiKey)
  })

  test("member still cannot edit workspace providers", async () => {
    await seedWorkspaceProvider()

    const r = await app.request("/api/settings/workspace", {
      method: "PUT",
      headers: { "content-type": "application/json", ...memberHeaders() },
      body: JSON.stringify({ providers: {} }),
    })
    expect(r.status).toBe(403)
  })

  test("member can persist a workspace model as the personal default", async () => {
    await seedWorkspaceProvider()
    await writeFile(personalLoopatConfigPath(MEMBER), JSON.stringify({ providers: {} }))
    clearPersonalCache(MEMBER)

    const selector = "team-provider/workspace-opus"
    const put = await app.request("/api/settings/personal/disk", {
      method: "PUT",
      headers: { "content-type": "application/json", ...memberHeaders() },
      body: JSON.stringify({ providers: { default: selector } }),
    })
    expect(put.status).toBe(200)

    const personal = await loadPersonalConfig(MEMBER)
    expect(personal.default).toBe(selector)
    expect(personal.providers["team-provider"]).toBeUndefined()

    const merged = await app.request("/api/providers", { headers: memberHeaders() })
    expect(merged.status).toBe(200)
    const j = await merged.json() as any
    expect(j.default).toBe(selector)
    expect(j.providers["team-provider"].source).toBe("workspace")
  })

  test("member cannot select a model that the workspace provider does not expose", async () => {
    await seedWorkspaceProvider()
    await writeFile(personalLoopatConfigPath(MEMBER), JSON.stringify({ providers: {} }))
    clearPersonalCache(MEMBER)

    const put = await app.request("/api/settings/personal/disk", {
      method: "PUT",
      headers: { "content-type": "application/json", ...memberHeaders() },
      body: JSON.stringify({ providers: { default: "team-provider/not-a-workspace-model" } }),
    })
    expect(put.status).toBe(400)
  })
})
