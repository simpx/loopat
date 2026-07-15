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
