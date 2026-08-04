import { describe, expect, test } from "bun:test"
import { sanitizeHistoryForEvaluation } from "./answer-quality-integration"

describe("sanitizeHistoryForEvaluation", () => {
  test("redacts credentials from assistant summaries and tool results", () => {
    const sanitized = sanitizeHistoryForEvaluation([
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "MCP_SPECTRUM_TOKEN=secret-value" }],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "tool-1",
            content: {
              api_token: "another-secret",
              output: "Authorization: Bearer third-secret",
              status: "ok",
            },
          }],
        },
      },
    ])

    const text = JSON.stringify(sanitized)
    expect(text).not.toContain("secret-value")
    expect(text).not.toContain("another-secret")
    expect(text).not.toContain("third-secret")
    expect(text).toContain("[redacted]")
    expect(text).toContain("status")
  })
})
