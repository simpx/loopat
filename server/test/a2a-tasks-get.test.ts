/**
 * A2A async task model — tasks/get route (issue: long message/send turns time
 * out the JSON-RPC connection). message/send now returns a non-terminal task
 * once it crosses SEND_SYNC_BUDGET_MS and keeps running in the background; the
 * client polls tasks/get for the result. These cover the new route's wiring
 * and auth. The background-completion path needs a real turn (dogfood e2e).
 */
import { test, expect } from "bun:test"

process.env.LOOPAT_HOME ??= `/tmp/loopat-a2a-tasksget-${process.pid}`

const { buildA2A } = await import("../src/a2a")
const { createApiToken, resolveApiTokenFull } = await import("../src/api-tokens")

const USER = "a2auser"
const rpc = (method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", id: "t1", method, params })

test("tasks/get unknown id → 404 task not found (auth OK)", async () => {
  const { token, tokenId } = await createApiToken(USER, "a2a-test")
  expect(await resolveApiTokenFull(`Bearer ${token}`)).toMatchObject({ tokenId, userId: USER })
  const app = buildA2A()
  const res = await app.request(`/a2a/${USER}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: rpc("tasks/get", { id: "task_does_not_exist" }),
  })
  expect(res.status).toBe(404)
  const body: any = await res.json()
  expect(body.error.message).toContain("task not found")
})

test("tasks/get without token → 401 unauthorized", async () => {
  const app = buildA2A()
  const res = await app.request(`/a2a/${USER}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: rpc("tasks/get", { id: "x" }),
  })
  expect(res.status).toBe(401)
})

test("tasks/get with a token belonging to another user → 403", async () => {
  const { token } = await createApiToken("other-user", "a2a-test")
  const app = buildA2A()
  const res = await app.request(`/a2a/${USER}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: rpc("tasks/get", { id: "x" }),
  })
  expect(res.status).toBe(403)
})

test("A2A Task and streaming updates return loopMeta.loopId", async () => {
  const { token } = await createApiToken(USER, "loop-meta")
  const app = buildA2A()
  const originalFetch = globalThis.fetch
  const loopId = "loop_a2a_meta_test"
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/api/v1/loops") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: loopId }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.endsWith(`/api/v1/loops/${loopId}/messages`) && init?.method === "POST") {
      return new Response("event: done\ndata: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof globalThis.fetch

  const request = (method: string, contextId: string, taskId: string) => app.request(`/a2a/${USER}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: rpc(method, { message: { role: "user", messageId: `msg_${taskId}`, contextId, taskId, parts: [{ kind: "text", text: "hello" }] } }),
  })

  try {
    const send = await request("message/send", "ctx-loop-meta-send", "task-loop-meta-send")
    const sendBody: any = await send.json()
    expect(sendBody.result.metadata).toEqual({ loopMeta: { loopId } })

    const get = await app.request(`/a2a/${USER}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: rpc("tasks/get", { id: "task-loop-meta-send" }),
    })
    const getBody: any = await get.json()
    expect(getBody.result.metadata).toEqual({ loopMeta: { loopId } })

    const stream = await request("message/stream", "ctx-loop-meta-stream", "task-loop-meta-stream")
    const events = (await stream.text()).split("\n\n")
      .filter((event) => event.startsWith("data: "))
      .map((event) => JSON.parse(event.slice(6)))
    expect(events.length).toBeGreaterThan(2)
    for (const event of events) expect(event.result.metadata).toEqual({ loopMeta: { loopId } })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("failed A2A stream retains loopMeta.loopId after loop creation", async () => {
  const { token } = await createApiToken(USER, "loop-meta-stream-error")
  const app = buildA2A()
  const originalFetch = globalThis.fetch
  const loopId = "loop_a2a_meta_stream_error"
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/api/v1/loops") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: loopId }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.endsWith(`/api/v1/loops/${loopId}/messages`) && init?.method === "POST") {
      return new Response(new ReadableStream({
        pull(controller) {
          controller.error(new Error("upstream stream failed"))
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof globalThis.fetch

  try {
    const stream = await app.request(`/a2a/${USER}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: rpc("message/stream", {
        message: {
          role: "user",
          messageId: "msg-loop-meta-stream-error",
          contextId: "ctx-loop-meta-stream-error",
          taskId: "task-loop-meta-stream-error",
          parts: [{ kind: "text", text: "hello" }],
        },
      }),
    })
    const events = (await stream.text()).split("\n\n")
      .filter((event) => event.startsWith("data: "))
      .map((event) => JSON.parse(event.slice(6)))
    const failed = events.at(-1).result
    expect(failed.kind).toBe("status-update")
    expect(failed.status.state).toBe("failed")
    expect(failed.metadata).toEqual({ loopMeta: { loopId } })
  } finally {
    globalThis.fetch = originalFetch
  }
})
