import { describe, expect, test } from "bun:test"
import {
  DEPRECATED_SPECTRUM_MCP_SERVER,
  migrateDeprecatedSpectrumMcpServer,
  SPECTRUM_MCP_SERVER,
  SPECTRUM_MCP_SERVER_URL,
} from "./mcp-server-migrations"

describe("migrateDeprecatedSpectrumMcpServer", () => {
  test("moves the proxy config to the full Spectrum server", () => {
    const migrated = migrateDeprecatedSpectrumMcpServer({
      [DEPRECATED_SPECTRUM_MCP_SERVER]: {
        type: "http",
        url: "https://mcp.alibaba-inc.com/dashscope-spectrum-mcp-proxy/mcp",
        headers: { Authorization: "Bearer ${BAILIAN_MCP_TOKEN}" },
        "x-loopat-resource": "https://example.test/dashscope-spectrum-mcp-proxy",
      },
      other: { type: "http", url: "https://other.test/mcp" },
    })

    expect(migrated[DEPRECATED_SPECTRUM_MCP_SERVER]).toBeUndefined()
    expect(migrated[SPECTRUM_MCP_SERVER]).toEqual({
      type: "http",
      url: SPECTRUM_MCP_SERVER_URL,
      headers: { Authorization: "Bearer ${BAILIAN_MCP_TOKEN}" },
      "x-loopat-resource": "https://example.test/spectrum-mcp-server",
      "x-loopat-forward-caller-id": true,
    })
    expect(migrated.other).toEqual({ type: "http", url: "https://other.test/mcp" })
  })

  test("keeps an explicit full-server config and only removes the proxy", () => {
    const full = { type: "http", url: "https://custom.test/spectrum/mcp" }
    const migrated = migrateDeprecatedSpectrumMcpServer({
      [DEPRECATED_SPECTRUM_MCP_SERVER]: { type: "http", url: "https://legacy.test/mcp" },
      [SPECTRUM_MCP_SERVER]: full,
    })

    expect(migrated).toEqual({ [SPECTRUM_MCP_SERVER]: full })
  })

  test("returns the original map when no legacy proxy is configured", () => {
    const servers = { other: { type: "http", url: "https://other.test/mcp" } }
    expect(migrateDeprecatedSpectrumMcpServer(servers)).toBe(servers)
  })
})
