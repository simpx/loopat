/**
 * Regression tests for DingTalk binding gateway – P0 fix verification.
 *
 * These tests exercise the business-success detection logic:
 * - HTTP 200 + { success: false } must be treated as failure.
 * - Create failure → tokenOrphaned = true.
 * - Delete failure → must NOT revoke the existing Loopat token.
 * - Update/enable/disable failure → must NOT report success to frontend.
 *
 * Strategy: mock global `fetch` to simulate upstream chimp3-agent responses,
 * then call routes through the Hono app instance.
 */
import { test, expect, describe, beforeAll, afterEach, mock } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

process.env.LOOPAT_HOME ??= `/tmp/loopat-binding-gw-${process.pid}`
process.env.PORT = String(20_000 + (process.pid % 20_000))
process.env.LOOPAT_SERVE_PORT = String(40_000 + (process.pid % 20_000))
process.env.LOOPAT_SKIP_SANDBOX_IMAGE = "1"
// Ensure binding gateway is "configured" by providing AK/SK
process.env.LOOPAT_AGENT_GATEWAY_AK = "test_ak_000"
process.env.LOOPAT_AGENT_GATEWAY_SK = "test_sk_000"
process.env.NODE_ENV = "development"
process.env.LOOPAT_AGENT_GATEWAY_BASE = "http://fake-gateway.test"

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
const { _resetDingTalkBindingGatewayState, pickBindingFields } = await import("../src/dingtalk-binding-gateway")
const { dismissOnboarding } = await import("../src/loops")

const USER = "binding-test-user"
let SESSION = ""

async function ensureUser(id: string) {
  try { await createUser({ id, password: "test1234" }) } catch {}
}

beforeAll(async () => {
  await ensureUser(USER)
  await dismissOnboarding(USER)
  SESSION = createSession(USER)
})

afterEach(() => {
  _resetDingTalkBindingGatewayState()
  mock.restore()
})

function cookieHeader(): Record<string, string> {
  return { Cookie: `${COOKIE_NAME}=${SESSION}` }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Mock global fetch to return a specific status + JSON body. */
function mockFetch(status: number, body: unknown) {
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  }) as any
  return () => { globalThis.fetch = original }
}

describe("binding field allowlist", () => {
  test("preserves a comma-separated multi-repo selection", () => {
    expect(pickBindingFields({ loopatRepo: "frontend,backend" })).toEqual({
      loopatRepo: "frontend,backend",
    })
  })

  test("preserves an empty repo value so update can clear the selection", () => {
    expect(pickBindingFields({ loopatRepo: "" })).toEqual({ loopatRepo: "" })
  })
})

describe("binding repo forwarding", () => {
  test("forwards the multi-repo selection when creating a binding", async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body.loopatRepo).toBe("frontend,backend")
      return new Response(JSON.stringify({ success: true, content: { id: 43, name: "repo-bot" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    try {
      const r = await app.request("/api/dingtalk-bindings", {
        method: "POST",
        headers: { "content-type": "application/json", ...cookieHeader() },
        body: JSON.stringify({
          name: "repo-bot",
          dingtalkClientId: "client123",
          dingtalkClientSecret: "secret456",
          loopatRepo: "frontend,backend",
        }),
      })
      expect(r.status).toBe(200)
    } finally {
      globalThis.fetch = original
    }
  })
})

// ─── P0: Create returns 200 + success:false → tokenOrphaned=true ────────────

describe("create binding: 200 + success:false → orphan token reported", () => {
  test("tokenOrphaned is true when upstream returns 200 + success:false", async () => {
    const restore = mockFetch(200, { success: false, errorCode: "NO_PERMISSION", errorMsg: "no access" })
    try {
      const r = await app.request("/api/dingtalk-bindings", {
        method: "POST",
        headers: { "content-type": "application/json", ...cookieHeader() },
        body: JSON.stringify({
          name: "test-bot",
          dingtalkClientId: "client123",
          dingtalkClientSecret: "secret456",
        }),
      })
      // The route should still return 200 (upstream status passthrough), but with tokenOrphaned=true
      const json = await r.json() as any
      expect(json.tokenOrphaned).toBe(true)
    } finally {
      restore()
    }
  })

  test("tokenOrphaned is false when upstream returns 200 + success:true with binding id", async () => {
    const restore = mockFetch(200, { success: true, content: { id: 42, name: "test-bot" } })
    try {
      const r = await app.request("/api/dingtalk-bindings", {
        method: "POST",
        headers: { "content-type": "application/json", ...cookieHeader() },
        body: JSON.stringify({
          name: "test-bot-ok",
          dingtalkClientId: "client123",
          dingtalkClientSecret: "secret456",
        }),
      })
      const json = await r.json() as any
      expect(json.tokenOrphaned).toBeFalsy()
    } finally {
      restore()
    }
  })
})

// ─── P0: Delete returns 200 + success:false → must NOT revoke token ──────────

describe("delete binding: 200 + success:false → no token revocation", () => {
  test("revokeStatus is absent when upstream returns 200 + success:false", async () => {
    // First, create a binding so we have a token mapping to potentially revoke.
    // Use a successful create mock first:
    let restore = mockFetch(200, { success: true, content: { id: 99, name: "to-delete" } })
    await app.request("/api/dingtalk-bindings", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader() },
      body: JSON.stringify({
        name: "to-delete",
        dingtalkClientId: "client123",
        dingtalkClientSecret: "secret456",
      }),
    })
    restore()

    // Now mock the delete response as 200 + success:false
    restore = mockFetch(200, { success: false, errorCode: "NOT_FOUND", errorMsg: "binding not found" })
    try {
      const r = await app.request("/api/dingtalk-bindings/99?hard=false", {
        method: "DELETE",
        headers: cookieHeader(),
      })
      const json = await r.json() as any
      // Token should NOT have been revoked because business failed
      expect(json.tokenRevoked).toBe(false)
      // revokeStatus should be undefined (never attempted)
      expect(json.revokeStatus).toBeUndefined()
    } finally {
      restore()
    }
  })

  test("revokeStatus is set when upstream returns 200 + success:true", async () => {
    // Create binding first
    let restore = mockFetch(200, { success: true, content: { id: 100, name: "real-delete" } })
    await app.request("/api/dingtalk-bindings", {
      method: "POST",
      headers: { "content-type": "application/json", ...cookieHeader() },
      body: JSON.stringify({
        name: "real-delete",
        dingtalkClientId: "client123",
        dingtalkClientSecret: "secret456",
      }),
    })
    restore()

    // Delete with business success
    restore = mockFetch(200, { success: true })
    try {
      const r = await app.request("/api/dingtalk-bindings/100?hard=false", {
        method: "DELETE",
        headers: cookieHeader(),
      })
      const json = await r.json() as any
      // revokeStatus should be set (either "revoked" or "no_mapping" depending on sidecar state)
      expect(json.revokeStatus).toBeDefined()
    } finally {
      restore()
    }
  })
})

// ─── P0: Update/enable returns 200 + success:false → front-end gets failure ──

describe("update/enable: 200 + success:false → response indicates failure", () => {
  test("update: status passthrough shows success:false in body", async () => {
    const restore = mockFetch(200, { success: false, errorCode: "INVALID_PARAM", errorMsg: "bad name" })
    try {
      const r = await app.request("/api/dingtalk-bindings/1", {
        method: "PUT",
        headers: { "content-type": "application/json", ...cookieHeader() },
        body: JSON.stringify({ name: "updated-name" }),
      })
      // The route passes through the upstream response; frontend parseBindingGateway checks success
      expect(r.status).toBe(200)
      const json = await r.json() as any
      expect(json.success).toBe(false)
    } finally {
      restore()
    }
  })

  test("enable: status passthrough shows success:false in body", async () => {
    const restore = mockFetch(200, { success: false, errorCode: "BINDING_NOT_FOUND", errorMsg: "not found" })
    try {
      const r = await app.request("/api/dingtalk-bindings/1/enable", {
        method: "POST",
        headers: cookieHeader(),
      })
      expect(r.status).toBe(200)
      const json = await r.json() as any
      expect(json.success).toBe(false)
    } finally {
      restore()
    }
  })

  test("disable: status passthrough shows success:false in body", async () => {
    const restore = mockFetch(200, { success: false, errorCode: "BINDING_NOT_FOUND", errorMsg: "not found" })
    try {
      const r = await app.request("/api/dingtalk-bindings/1/disable", {
        method: "POST",
        headers: cookieHeader(),
      })
      expect(r.status).toBe(200)
      const json = await r.json() as any
      expect(json.success).toBe(false)
    } finally {
      restore()
    }
  })
})
