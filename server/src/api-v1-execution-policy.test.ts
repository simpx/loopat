import { describe, expect, test } from "bun:test"
import { parseExecutionPolicy } from "./api-v1"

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
      scenarioId: "ptu_overflow",
    })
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
