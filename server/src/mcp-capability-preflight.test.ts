import { describe, expect, test } from "bun:test"
import {
  A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE,
  requiredCapabilityPreflightFailure,
} from "./mcp-capability-preflight"

describe("required MCP capability preflight", () => {
  test("passes when a connected server exposes the required capability", () => {
    expect(requiredCapabilityPreflightFailure("trace_request", [{
      name: "spectrum-mcp",
      status: "connected",
      tools: [{ name: "trace_request" }],
    }])).toBeNull()
  })

  test("blocks before model execution when the capability is absent", () => {
    const failure = requiredCapabilityPreflightFailure("trace_request", [{
      name: "spectrum-mcp",
      status: "connected",
      tools: [{ name: "sls_query" }],
    }])
    expect(failure).toContain(A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE)
    expect(failure).toContain("reason=capability_not_exposed")
  })

  test("reports connection and configuration blockers", () => {
    expect(requiredCapabilityPreflightFailure("trace_request", [])).toContain("reason=not_configured")
    expect(requiredCapabilityPreflightFailure("trace_request", [{
      name: "spectrum-mcp",
      status: "needs-auth",
      tools: [],
    }])).toContain("reason=no_connected_server")
  })

  test("allows legacy connected status without a tool inventory", () => {
    expect(requiredCapabilityPreflightFailure("trace_request", [{
      name: "legacy-spectrum",
      status: "connected",
    }])).toBeNull()
  })

  test("does not falsely block a server that is still connecting", () => {
    expect(requiredCapabilityPreflightFailure("trace_request", [{
      name: "spectrum-mcp",
      status: "pending",
      tools: [],
    }])).toBeNull()
  })
})
