/**
 * L1 — github createPullRequest (the createReview cross-review primitive).
 * Mocks the HTTP layer (global fetch) to assert the request shape + the
 * 422 "already exists" idempotency lookup.  // G-REVIEW-01
 */
import { test, expect, describe, afterEach } from "bun:test"

const { createPullRequest, githubClient } = await import("../src/github")

const origFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = origFetch })

function mockFetch(handler: (method: string, url: string, body: any) => { status: number; body?: any }) {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const body = init?.body ? JSON.parse(init.body) : undefined
    const r = handler(method, url, body)
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status })
  }) as any
}

const c = githubClient("tok")
const owner = "alice"
const name = "knowledge"
const opts = { head: "loop/abc123", base: "main", title: "distill: x", body: "proposal" }

describe("createPullRequest — G-REVIEW-01", () => {
  test("201 → returns created PR url+number, with the right request body", async () => {
    mockFetch((method, url, body) => {
      expect(method).toBe("POST")
      expect(url).toContain("/repos/alice/knowledge/pulls")
      expect(body).toEqual({ title: "distill: x", head: "loop/abc123", base: "main", body: "proposal" })
      return { status: 201, body: { html_url: "https://github.com/alice/knowledge/pull/7", number: 7 } }
    })
    const r = await createPullRequest(c, owner, name, opts)
    expect(r).toEqual({ url: "https://github.com/alice/knowledge/pull/7", number: 7 })
  })

  test("422 'already exists' → looks up the open PR and returns it (idempotent)", async () => {
    mockFetch((method, url) => {
      if (method === "POST") {
        return { status: 422, body: { message: "A pull request already exists for alice:loop/abc123." } }
      }
      // GET lookup must scope by head=owner:branch, base, state=open.
      expect(url).toContain("head=alice%3Aloop%2Fabc123")
      expect(url).toContain("base=main")
      expect(url).toContain("state=open")
      return { status: 200, body: [{ html_url: "https://github.com/alice/knowledge/pull/3", number: 3 }] }
    })
    const r = await createPullRequest(c, owner, name, opts)
    expect(r).toEqual({ url: "https://github.com/alice/knowledge/pull/3", number: 3 })
  })

  test("422 with no matching open PR → throws (not a dup, e.g. no commits between)", async () => {
    mockFetch((method) => method === "POST"
      ? { status: 422, body: { message: "No commits between main and loop/abc123" } }
      : { status: 200, body: [] })
    await expect(createPullRequest(c, owner, name, opts)).rejects.toThrow(/create pull request failed \(422\)/)
  })

  test("non-422 error → throws verbatim", async () => {
    mockFetch(() => ({ status: 403, body: { message: "Resource not accessible by integration" } }))
    await expect(createPullRequest(c, owner, name, opts)).rejects.toThrow(/create pull request failed \(403\)/)
  })
})
