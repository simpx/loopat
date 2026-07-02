export type TurnExecutionPolicy = {
  allowedSkills?: string[]
  deniedTools?: string[]
  allowedMcpPrefixes?: string[]
  maxToolCalls?: number
  label?: string
}

export function executionPolicyDenial(
  policy: TurnExecutionPolicy | undefined,
  toolName: string,
  input: unknown,
  toolCallNumber: number,
): string | null {
  if (!policy) return null
  if (policy.maxToolCalls && toolCallNumber > policy.maxToolCalls) {
    return `Turn tool budget exceeded (${policy.maxToolCalls}). Stop exploring and answer from collected evidence.`
  }
  if (policy.deniedTools?.includes(toolName)) {
    return `${toolName} is not allowed by the current A2A execution policy. Use the routed SRE tool and existing evidence.`
  }
  if (toolName === "Skill" && policy.allowedSkills?.length) {
    const skill = typeof (input as any)?.skill === "string" ? (input as any).skill : ""
    if (!policy.allowedSkills.includes(skill)) {
      return `Skill ${skill || "(unknown)"} is not allowed for this routed turn. Allowed: ${policy.allowedSkills.join(", ")}.`
    }
  }
  if (toolName.startsWith("mcp__") && policy.allowedMcpPrefixes?.length) {
    if (!policy.allowedMcpPrefixes.some((prefix) => toolName.startsWith(prefix))) {
      return `${toolName} is outside the MCP scope for this routed turn.`
    }
  }
  return null
}
