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
    expect(executionPolicyDenial(exact, "mcp__spectrum__raw_log_dump", {}, 1)).toContain("exact tool allowlist")
    expect(executionPolicyDenial(exact, "Bash", {}, 1)).toContain("exact tool allowlist")
  })

  test("enforces the per-turn tool budget", () => {
    expect(executionPolicyDenial(policy, "mcp__spectrum__sls_query", {}, 3)).toBeNull()
    expect(executionPolicyDenial(policy, "Bash", {}, 4)).toContain("budget exceeded")
  })

  test("rejects invalid tool budgets defensively", () => {
    expect(executionPolicyDenial({ maxToolCalls: 0 }, "mcp__spectrum__sls_query", {}, 1)).toContain("Invalid maxToolCalls")
  })
})
