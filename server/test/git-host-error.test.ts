import { describe, expect, it } from "bun:test"
import { gitHostErrorMessage } from "../src/git-host"

describe("gitHostErrorMessage", () => {
  it("keeps the provider message and appends verified permission context", () => {
    const error = Object.assign(new Error("Namespace is not valid."), {
      providerOperation: "create repo",
      providerStatus: 400,
      providerMessage: "Namespace is not valid.",
      providerCode: "SYSTEM_ILLEGAL_ARGUMENT_ERROR",
      providerTraceId: "create-trace",
      providerUserHint:
        'Namespace "bailian_daily_bot" 已存在，但当前 Code Token 无权在其中创建仓库。',
      providerCause: {
        status: 403,
        message: "没有权限",
        errorCode: "SYSTEM_FORBIDDEN_ERROR",
        traceId: "permission-trace",
      },
    })

    expect(gitHostErrorMessage(error, "ensure repo failed")).toBe(
      'Namespace is not valid. Namespace "bailian_daily_bot" 已存在，但当前 Code Token 无权在其中创建仓库。 (没有权限; traceId: create-trace)',
    )
  })

  it("keeps the existing contextual prefix for unstructured errors", () => {
    expect(
      gitHostErrorMessage(new Error("network unavailable"), "ensure repo failed"),
    ).toBe("ensure repo failed: network unavailable")
  })
})
