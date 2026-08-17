export type A2AExecutionIntent =
  | "batch_task_status"
  | "user_batch_task_summary"
  | "model_availability"
  | "ci_report_diagnosis"
  | "request_diagnosis"
  | "quota_request_diagnosis"
  | "ttft_comparison"
  | "throttling_analysis"
  | "product_behavior"
  | "integration_config"
  | "mixed"
  | "general"

/** Stable scenario identity shared by routing, execution hooks and evidence
 * decisions. Unlike the human-readable policy label, these values are part of
 * the server contract and must not encode multiple fields in one string. */
export type A2AScenarioId =
  | "general"
  | "batch_task_status"
  | "user_batch_task_summary"
  | "ci_report"
  | "us_request"
  | "bailian_unified"
  | "model_gateway_apig"
  | "ptu_overflow"
  | "model_availability"
  | "request_diagnosis"
  | "ttft_comparison"
  | "throttling_analysis"
  | "product_behavior"
  | "integration_config"
  | "mixed"

export type A2AScenarioSpec = {
  id: A2AScenarioId
  forcedBoundary: boolean
  decisionMode: "agent" | "evidence_priority"
}

/** Registry entries contain routing metadata only. Tool behavior and prompts
 * remain in their scenario modules so this does not grow into a routing DSL. */
export const A2A_SCENARIOS = {
  general: { id: "general", forcedBoundary: false, decisionMode: "agent" },
  batch_task_status: { id: "batch_task_status", forcedBoundary: true, decisionMode: "evidence_priority" },
  user_batch_task_summary: { id: "user_batch_task_summary", forcedBoundary: true, decisionMode: "evidence_priority" },
  ci_report: { id: "ci_report", forcedBoundary: true, decisionMode: "evidence_priority" },
  us_request: { id: "us_request", forcedBoundary: true, decisionMode: "evidence_priority" },
  bailian_unified: { id: "bailian_unified", forcedBoundary: true, decisionMode: "agent" },
  model_gateway_apig: { id: "model_gateway_apig", forcedBoundary: false, decisionMode: "evidence_priority" },
  ptu_overflow: { id: "ptu_overflow", forcedBoundary: false, decisionMode: "evidence_priority" },
  model_availability: { id: "model_availability", forcedBoundary: false, decisionMode: "agent" },
  request_diagnosis: { id: "request_diagnosis", forcedBoundary: false, decisionMode: "agent" },
  ttft_comparison: { id: "ttft_comparison", forcedBoundary: false, decisionMode: "agent" },
  throttling_analysis: { id: "throttling_analysis", forcedBoundary: false, decisionMode: "agent" },
  product_behavior: { id: "product_behavior", forcedBoundary: false, decisionMode: "agent" },
  integration_config: { id: "integration_config", forcedBoundary: false, decisionMode: "agent" },
  mixed: { id: "mixed", forcedBoundary: false, decisionMode: "agent" },
} as const satisfies Record<A2AScenarioId, A2AScenarioSpec>

const A2A_SCENARIO_IDS = new Set<string>(Object.keys(A2A_SCENARIOS))

export function isA2AScenarioId(value: unknown): value is A2AScenarioId {
  return typeof value === "string" && A2A_SCENARIO_IDS.has(value)
}

export function resolveA2AScenarioId(
  intent: A2AExecutionIntent,
  boundaries: {
    usUnitraceOnly: boolean
    bailianUnifiedDiagnosis: boolean
    modelGatewayApig?: boolean
  },
): A2AScenarioId {
  // Boundary signals take precedence over intent. The two remaining aliases
  // keep public intent names separate from stable execution-policy identities.
  if (boundaries.usUnitraceOnly) return "us_request"
  if (boundaries.bailianUnifiedDiagnosis) return "bailian_unified"
  if (boundaries.modelGatewayApig) return "model_gateway_apig"
  if (intent === "ci_report_diagnosis") return "ci_report"
  if (intent === "quota_request_diagnosis") return "ptu_overflow"
  return intent
}

export function isForcedA2AScenario(scenarioId: A2AScenarioId): boolean {
  return A2A_SCENARIOS[scenarioId].forcedBoundary
}
