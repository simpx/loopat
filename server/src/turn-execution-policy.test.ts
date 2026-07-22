import { describe, expect, test } from "bun:test"
import { executionPolicyDenial, type TurnExecutionPolicy } from "./turn-execution-policy"

const policy: TurnExecutionPolicy = {
  allowedSkills: ["sls-logs"],
  deniedTools: ["Agent", "WebSearch"],
  allowedMcpPrefixes: ["mcp__spectrum__sls_query"],
  maxToolCalls: 3,
}

describe("executionPolicyDenial", () => {
  test("does not affect turns without a policy", () => {
    expect(executionPolicyDenial(undefined, "Agent", {}, 99)).toBeNull()
  })

  test("allows routed skills and MCP tools", () => {
    expect(executionPolicyDenial(policy, "Skill", { skill: "sls-logs" }, 1)).toBeNull()
    expect(executionPolicyDenial(policy, "mcp__spectrum__sls_query", {}, 2)).toBeNull()
  })

  test("blocks unrelated skills and tools", () => {
    expect(executionPolicyDenial(policy, "Skill", { skill: "alert-assistant" }, 1)).toContain("not allowed")
    expect(executionPolicyDenial(policy, "Agent", {}, 1)).toContain("not allowed")
    expect(executionPolicyDenial(policy, "WebSearch", {}, 1)).toContain("not allowed")
    expect(executionPolicyDenial(policy, "Bash", {}, 1)).toContain("outside the MCP scope")
  })

  test("blocks MCP tools outside the routed scope", () => {
    expect(executionPolicyDenial(policy, "mcp__aone__search", {}, 1)).toContain("outside the MCP scope")
  })

  test("exact tool allowlist narrows MCP prefix scope", () => {
    const exact: TurnExecutionPolicy = {
      allowedTools: ["mcp__spectrum__sls_query"],
      allowedMcpPrefixes: ["mcp__spectrum__"],
    }
    expect(executionPolicyDenial(exact, "mcp__spectrum__sls_query", {}, 1)).toBeNull()
    expect(executionPolicyDenial(exact, "mcp__spectrum__raw_log_dump", {}, 1)).toContain("diagnostic capability allowlist")
    expect(executionPolicyDenial(exact, "Bash", {}, 1)).toContain("diagnostic capability allowlist")
  })

  test("matches MCP tools by capability across server aliases", () => {
    const capabilityPolicy: TurnExecutionPolicy = {
      allowedToolCapabilities: ["trace_request", "sls_query"],
      deniedTools: ["Bash", "Agent"],
    }
    expect(executionPolicyDenial(capabilityPolicy, "mcp__spectrum-mcp__trace_request", {}, 1)).toBeNull()
    expect(executionPolicyDenial(capabilityPolicy, "mcp__spectrum-ops-mcp-server__trace_request", {}, 2)).toBeNull()
    expect(executionPolicyDenial(capabilityPolicy, "mcp__spectrum-ops-mcp-server__sls_query", {}, 3)).toBeNull()
    expect(executionPolicyDenial(capabilityPolicy, "mcp__aone__search", {}, 4)).toContain("capability allowlist")
    expect(executionPolicyDenial(capabilityPolicy, "Bash", {}, 5)).toContain("not allowed")
    expect(executionPolicyDenial(capabilityPolicy, "Agent", {}, 6)).toContain("not allowed")
  })

  test("denies customer-unsafe capabilities across server aliases", () => {
    const customerPolicy: TurnExecutionPolicy = {
      allowedToolCapabilities: ["trace_request"],
      deniedToolCapabilities: ["sls_query"],
    }
    expect(executionPolicyDenial(customerPolicy, "mcp__spectrum-ops-mcp-server__trace_request", {}, 1)).toBeNull()
    expect(executionPolicyDenial(customerPolicy, "mcp__spectrum-ops-mcp-server__sls_query", {}, 2)).toContain("not allowed")
  })

  test("removes the invalid calls observed in slow diagnostic loops", () => {
    const internal: TurnExecutionPolicy = {
      allowedToolCapabilities: ["trace_request", "sls_query"],
      deniedTools: ["Agent", "Bash", "Read", "Write", "Grep", "Glob"],
    }
    const historical = [
      "mcp__spectrum-ops-mcp-server__trace_request",
      ...Array(66).fill("Bash"),
    ]
    const allowed = historical.filter((tool, index) => executionPolicyDenial(internal, tool, {}, index + 1) === null)
    expect(allowed).toEqual(["mcp__spectrum-ops-mcp-server__trace_request"])
  })

  test("enforces the per-turn tool budget", () => {
    expect(executionPolicyDenial(policy, "mcp__spectrum__sls_query", {}, 3)).toBeNull()
    expect(executionPolicyDenial(policy, "Bash", {}, 4)).toContain("budget exceeded")
  })

  test("rejects invalid tool budgets defensively", () => {
    expect(executionPolicyDenial({ maxToolCalls: 0 }, "mcp__spectrum__sls_query", {}, 1)).toContain("Invalid maxToolCalls")
  })
})
