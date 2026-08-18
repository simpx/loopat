import { describe, expect, test } from "bun:test"
import { parseExecutionPolicy } from "./api-v1"
import { routeA2ATurn } from "./a2a-execution-router"
import { executionPolicyDenial } from "./turn-execution-policy"

describe("parseExecutionPolicy", () => {
  test("preserves bounded knowledge and trace-first controls across loopback API", () => {
    const parsed = parseExecutionPolicy({
      allowedTools: ["Read", "Grep"],
      allowedToolCapabilities: ["trace_request"],
      toolResultReadOnly: true,
      maxToolResultReadCalls: 2,
      knowledgeReadOnly: true,
      maxKnowledgeReadCalls: 2,
      requiredInitialToolCapability: "trace_request",
      requiredInitialToolInput: {
        fast_mode: true,
        merge_log: true,
      },
      stopAfterRequiredInitialToolFailure: true,
      maxConsecutivePolicyDenials: 3,
      protectBashSecrets: true,
      protectCiArtifacts: true,
      scenarioId: "ptu_overflow",
      label: "this-label-is-observability-only",
    })

    expect(parsed).toMatchObject({
      knowledgeReadOnly: true,
      maxKnowledgeReadCalls: 2,
      requiredInitialToolCapability: "trace_request",
      requiredInitialToolInput: {
        fast_mode: true,
        merge_log: true,
      },
      stopAfterRequiredInitialToolFailure: true,
      maxConsecutivePolicyDenials: 3,
      protectBashSecrets: true,
      protectCiArtifacts: true,
      scenarioId: "ptu_overflow",
    })
  })

  test("preserves explicit zero read budgets across loopback API", () => {
    const parsed = parseExecutionPolicy({
      maxToolResultReadCalls: 0,
      maxKnowledgeReadCalls: 0,
    })

    expect(parsed?.maxToolResultReadCalls).toBe(0)
    expect(parsed?.maxKnowledgeReadCalls).toBe(0)
  })

  test("preserves the CI artifact guard from router through loopback parsing", () => {
    const route = routeA2ATurn(
      "诊断 https://dashscope-spectrum.alibaba-inc.com/console/devops/ci-summary/detail?cnm=unici_chimp_case.yaml&wid=670185ef",
      { skillId: "pipeline_diagnose", cardName: "研小喵" },
    )
    const parsed = parseExecutionPolicy(route.executionPolicy)

    expect(parsed?.protectCiArtifacts).toBe(true)
    expect(executionPolicyDenial(parsed, "Bash", { command: "ls /tmp" }, 1)).toContain("may not read or write shared /tmp")
  })

  test("preserves the exact Batch query guard through loopback parsing", () => {
    const batchId = "batch_acdfabf9-6209-46fd-b7b0-2f51dedc0963"
    const route = routeA2ATurn(`查询batch任务${batchId}执行情况`)
    const parsed = parseExecutionPolicy(route.executionPolicy)

    expect(parsed?.protectBatchQuery).toBe(true)
    expect(executionPolicyDenial(parsed, "Bash", {
      command: `curl --fail --silent --show-error --max-time 15 --location --request GET "https://dashscope-admin.aliyun-inc.com/api/robot/batches/${batchId}?env=PROD" | jq -c '{success, data: (.data | {status, requestCounts, errors, batchTaskId})}'`,
    }, 2)).toBeNull()
    expect(executionPolicyDenial(parsed, "Bash", {
      command: `curl --fail --silent --show-error --max-time 15 --location --request GET "https://dashscope-admin.aliyun-inc.com/api/robot/users/1808342417264262/batch-statistics?env=PROD&startTime=1784428787000" | jq -c '{success, data: [(.data // [])[] | {model: (.model | sub("^pre-"; "") | split("@")[0]), status, batchCount, total, running, pending, completed, failed, canceled}]}'`,
    }, 2)).toBeNull()
    expect(executionPolicyDenial(parsed, "Bash", { command: "curl https://example.com" }, 2)).toContain("exact read-only curl command")
  })

  test("clamps budgets and drops unsafe required-input values", () => {
    const parsed = parseExecutionPolicy({
      maxKnowledgeReadCalls: 999,
      maxConsecutivePolicyDenials: 999,
      requiredInitialToolCapability: "trace_request; rm -rf /",
      requiredInitialToolInput: {
        fast_mode: true,
        nested: { unsafe: true },
      },
      scenarioId: "invented_from_label",
    })

    expect(parsed?.maxKnowledgeReadCalls).toBe(10)
    expect(parsed?.maxConsecutivePolicyDenials).toBe(10)
    expect(parsed?.requiredInitialToolCapability).toBeUndefined()
    expect(parsed?.requiredInitialToolInput).toEqual({ fast_mode: true })
    expect(parsed?.scenarioId).toBeUndefined()
  })
})
