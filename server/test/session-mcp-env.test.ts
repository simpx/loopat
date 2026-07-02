import { expect, test } from "bun:test"
import { expandMcpServerEnvRefs } from "../src/session"

test("expandMcpServerEnvRefs expands nested MCP server env references", () => {
  const input = {
    spectrum: {
      type: "http",
      url: "https://example.test/mcp?tenant=${TENANT:-default}",
      headers: {
        Authorization: "Bearer ${MCP_TOKEN}",
        "X-Static": "unchanged",
      },
    },
  }

  expect(expandMcpServerEnvRefs(input, { MCP_TOKEN: "token-123" })).toEqual({
    spectrum: {
      type: "http",
      url: "https://example.test/mcp?tenant=default",
      headers: {
        Authorization: "Bearer token-123",
        "X-Static": "unchanged",
      },
    },
  })
})
