import { describe, expect, test } from "bun:test"

process.env.LOOPAT_HOME ??= `/tmp/loopat-a2a-required-fields-${process.pid}`

const { buildA2A, missingRequiredA2ARequestFields } = await import("../src/a2a")
const {
  A2A_REQUIRED_REQUEST_FIELDS,
  createApiToken,
  resolveApiTokenFull,
  updateApiToken,
} = await import("../src/api-tokens")

const rpc = (method: string, params: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: "required-fields-test", method, params })

function call(app: ReturnType<typeof buildA2A>, user: string, token: string, method: string, params: unknown) {
  return app.request(`/a2a/${user}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: rpc(method, params),
  })
}

describe("A2A required request fields", () => {
  test("checks presence without fixing metadata.source to a specific value", () => {
    const missing = missingRequiredA2ARequestFields({
      message: {
        contextId: "ctx-1",
        metadata: {
          source: "yanxiaomiao",
          user: { nickname: "小陟", staffId: 223146 },
        },
      },
    }, A2A_REQUIRED_REQUEST_FIELDS)

    expect(missing).toEqual([])
  })

  for (const method of ["message/send", "message/stream"]) {
    test(`${method} rejects missing configured fields before creating a Loop`, async () => {
      const user = `required-${method.replace("/", "-")}`
      const { token } = await createApiToken(user, "strict-a2a", {
        requiredRequestFields: [...A2A_REQUIRED_REQUEST_FIELDS],
      })
      const app = buildA2A()
      const originalFetch = globalThis.fetch
      let fetchCalls = 0
      globalThis.fetch = (async () => {
        fetchCalls += 1
        throw new Error("A rejected request must not call the Loop API")
      }) as typeof globalThis.fetch

      try {
        const response = await call(app, user, token, method, {
          message: {
            parts: [{ kind: "text", text: "诊断这个请求" }],
          },
        })

        expect(response.status).toBe(400)
        const body: any = await response.json()
        expect(body.error.code).toBe(-32602)
        expect(body.error.data.type).toBe("MISSING_REQUIRED_FIELDS")
        expect(body.error.data.missingFields).toEqual(A2A_REQUIRED_REQUEST_FIELDS)
        expect(body.error.data.example.message.metadata.source).toBe("<caller-source>")
        expect(body.error.data.hint).toContain("不限制为固定值")
        expect(fetchCalls).toBe(0)
      } finally {
        globalThis.fetch = originalFetch
      }
    })
  }

  test("tasks/get is not subject to message field validation", async () => {
    const user = "required-fields-task-get"
    const { token } = await createApiToken(user, "strict-a2a", {
      requiredRequestFields: [...A2A_REQUIRED_REQUEST_FIELDS],
    })
    const app = buildA2A()

    const response = await call(app, user, token, "tasks/get", { id: "missing-task" })
    expect(response.status).toBe(404)
    const body: any = await response.json()
    expect(body.error.message).toBe("task not found")
  })

  test("persists and clears the per-token request contract", async () => {
    const user = "required-fields-persistence"
    const { token, tokenId } = await createApiToken(user, "strict-a2a", {
      requiredRequestFields: [
        "message.contextId",
        "message.metadata.user.staffId",
      ],
    })

    expect(await resolveApiTokenFull(`Bearer ${token}`)).toMatchObject({
      tokenId,
      requiredRequestFields: [
        "message.contextId",
        "message.metadata.user.staffId",
      ],
    })

    expect(await updateApiToken(user, tokenId, { requiredRequestFields: [] })).toBe(true)
    expect((await resolveApiTokenFull(`Bearer ${token}`))?.requiredRequestFields).toBeUndefined()
  })
})
