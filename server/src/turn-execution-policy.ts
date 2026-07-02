export type TurnExecutionPolicy = {
  allowedSkills?: string[]
  deniedTools?: string[]
  allowedMcpPrefixes?: string[]
  maxToolCalls?: number
  label?: string
}

type SkillToolInput = { skill?: unknown }

function skillNameFromInput(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return ""
  const skill = (input as SkillToolInput).skill
  return typeof skill === "string" ? skill : ""
}

/**
 * Returns a denial message when an A2A turn-level execution policy blocks a
 * tool call. `deniedTools` blocks exact tool names, `allowedSkills` whitelists
 * Skill tool ids, `allowedMcpPrefixes` scopes MCP tool names by prefix, and
 * `maxToolCalls` enforces a hard per-turn budget.
 */
export function executionPolicyDenial(
  policy: TurnExecutionPolicy | undefined,
  toolName: string,
  input: unknown,
  toolCallNumber: number,
): string | null {
  if (!policy) return null
  if (policy.maxToolCalls !== undefined && policy.maxToolCalls <= 0) {
    return `Invalid maxToolCalls value (${policy.maxToolCalls}). Stop using tools and answer from collected evidence.`
  }
  if (policy.maxToolCalls && toolCallNumber > policy.maxToolCalls) {
    return `Turn tool budget exceeded (${policy.maxToolCalls}). Stop exploring and answer from collected evidence.`
  }
  if (policy.deniedTools?.includes(toolName)) {
    return `${toolName} is not allowed by the current A2A execution policy. Use the routed tool and existing evidence.`
  }
  if (toolName === "Skill" && policy.allowedSkills?.length) {
    const skill = skillNameFromInput(input)
    if (!policy.allowedSkills.includes(skill)) {
      return `Skill ${skill || "(unknown)"} is not allowed for this routed turn. Allowed: ${policy.allowedSkills.join(", ")}.`
    }
    return null
  }
  if (toolName === "Skill") {
    return "Skill is not allowed by the current A2A execution policy. Use the routed tool and existing evidence."
  }
  if (toolName.startsWith("mcp__") && policy.allowedMcpPrefixes?.length) {
    if (!policy.allowedMcpPrefixes.some((prefix) => toolName.startsWith(prefix))) {
      return `${toolName} is outside the MCP scope for this routed turn.`
    }
  }
  if (policy.allowedMcpPrefixes?.length && !toolName.startsWith("mcp__")) {
    return `${toolName} is outside the MCP scope for this routed turn. Use the routed MCP tool or answer from collected evidence.`
  }
  return null
}
