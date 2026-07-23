import { describe, expect, test } from "bun:test"
import { executionPolicyDenial, type TurnExecutionPolicy } from "./turn-execution-policy"

const policy: TurnExecutionPolicy = {
  allowedSkills: ["sls-logs"],
  deniedTools: ["Agent", "WebSearch"],
  allowedMcpPrefixes: ["mcp__spectrum__sls_query"],
  maxToolCalls: 3,
}

describe("executionPolicyDenial", () => {
  const loopId = "612a2e55-2b3b-411e-b0b2-5170c3fca40a"
  const toolResultsDir = `/loopat/loop/${loopId}/.claude/projects/-loopat-loop-workdir/session/tool-results`
  const traceFile = `${toolResultsDir}/mcp-spectrum-mcp-trace_request-123.txt`
  const currentLoopTraceFile = `/current-loop/${loopId}/tool-results/mcp-spectrum-mcp-trace_request-123.json`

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

  test("allows read-only inspection of current-loop tool results", () => {
    const readOnly: TurnExecutionPolicy = {
      allowedTools: ["Bash", "Read", "Grep", "Glob"],
      allowedToolCapabilities: ["trace_request"],
      toolResultReadOnly: true,
    }
    const scope = { loopId }

    expect(executionPolicyDenial(readOnly, "Read", { file_path: traceFile }, 1, scope)).toBeNull()
    expect(executionPolicyDenial(readOnly, "Grep", { path: traceFile, pattern: "duration" }, 2, scope)).toBeNull()
    expect(executionPolicyDenial(readOnly, "Glob", { path: toolResultsDir, pattern: "*.txt" }, 3, scope)).toBeNull()
    expect(executionPolicyDenial(readOnly, "Bash", {
      command: `jq -r '.log_items[] | [.app.name, .span.duration] | @tsv' '${traceFile}'`,
    }, 4, scope)).toBeNull()
    expect(executionPolicyDenial(readOnly, "Bash", {
      command: `jq '[.log_items | to_entries[] | {node: .key, status: .value.status}]' '${currentLoopTraceFile}'`,
    }, 5, scope)).toBeNull()
    expect(executionPolicyDenial(readOnly, "Bash", {
      command: `cat '${currentLoopTraceFile}' | jq '[.log_items | to_entries[] | {node: .key, status: .value.status}]'`,
    }, 6, scope)).toBeNull()
  })

  test("enforces a separate per-turn tool-result read budget", () => {
    const readOnly: TurnExecutionPolicy = {
      allowedTools: ["Bash", "Read", "Grep", "Glob"],
      toolResultReadOnly: true,
      maxToolResultReadCalls: 3,
    }
    const input = { command: `jq '.log_items | length' '${traceFile}'` }

    expect(executionPolicyDenial(readOnly, "Bash", input, 2, {
      loopId,
      toolResultReadCallNumber: 3,
    })).toBeNull()
    expect(executionPolicyDenial(readOnly, "Bash", input, 3, {
      loopId,
      toolResultReadCallNumber: 4,
    })).toContain("read budget exceeded")
  })

  test("rejects invalid tool-result read budgets defensively", () => {
    expect(executionPolicyDenial({
      allowedTools: ["Read"],
      toolResultReadOnly: true,
      maxToolResultReadCalls: 0,
    }, "Read", { file_path: traceFile }, 1, {
      loopId,
      toolResultReadCallNumber: 1,
    })).toContain("Invalid maxToolResultReadCalls")
  })

  test("blocks tool-result readers from escaping the current loop", () => {
    const readOnly: TurnExecutionPolicy = {
      allowedTools: ["Bash", "Read", "Grep", "Glob"],
      toolResultReadOnly: true,
    }
    const scope = { loopId }
    const otherLoop = traceFile.replace(loopId, "00000000-0000-0000-0000-000000000000")

    expect(executionPolicyDenial(readOnly, "Read", { file_path: "/etc/passwd" }, 1, scope)).toContain("current loop")
    expect(executionPolicyDenial(readOnly, "Read", { file_path: otherLoop }, 2, scope)).toContain("current loop")
    expect(executionPolicyDenial(readOnly, "Glob", { path: toolResultsDir, pattern: "../*.txt" }, 3, scope)).toContain("cannot traverse")
    expect(executionPolicyDenial(readOnly, "Bash", { command: `cat '${traceFile}'` }, 4, scope)).toContain("exactly")
    expect(executionPolicyDenial(readOnly, "Bash", { command: `jq '.' '${traceFile}' > /tmp/out` }, 5, scope)).toContain("exactly")
    expect(executionPolicyDenial(readOnly, "Bash", { command: `jq 'env' '${traceFile}'` }, 6, scope)).toContain("exactly")
    expect(executionPolicyDenial(readOnly, "Bash", { command: `jq '.' '${otherLoop}'` }, 7, scope)).toContain("exactly")
    expect(executionPolicyDenial(readOnly, "Bash", { command: `jq '.' ${traceFile}*` }, 8, scope)).toContain("exactly")
    expect(executionPolicyDenial(readOnly, "Bash", { command: `jq '.' ${traceFile}$IFS/etc/passwd` }, 9, scope)).toContain("exactly")
    expect(executionPolicyDenial(readOnly, "Bash", {
      command: `cat '${currentLoopTraceFile}' | jq '.' | jq '.'`,
    }, 10, scope)).toContain("exactly")
    expect(executionPolicyDenial(readOnly, "Bash", {
      command: `cat '/current-loop/00000000-0000-0000-0000-000000000000/tool-results/result.json' | jq '.'`,
    }, 11, scope)).toContain("exactly")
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
