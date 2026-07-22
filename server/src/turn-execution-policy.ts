export type TurnExecutionPolicy = {
  allowedSkills?: string[]
  allowedTools?: string[]
  deniedTools?: string[]
  allowedToolCapabilities?: string[]
  deniedToolCapabilities?: string[]
  allowedMcpPrefixes?: string[]
  maxToolCalls?: number
  label?: string
}

function toolCapability(toolName: string): string {
  if (!toolName.startsWith("mcp__")) return toolName
  return toolName.split("__").at(-1) ?? toolName
}

function inputStringField(input: unknown, field: string): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return ""
  const value = (input as Record<string, unknown>)[field]
  return typeof value === "string" ? value : ""
}

/**
 * Returns a denial message when an A2A turn-level execution policy blocks a
 * tool call. `deniedTools` blocks exact tool names, `allowedTools` optionally
 * restricts exact tool names, `allowedSkills` whitelists Skill tool ids,
 * `allowedMcpPrefixes` scopes MCP tool names by prefix, and `maxToolCalls`
 * enforces a hard per-turn budget.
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
  // PreToolUse increments before calling this helper, so maxToolCalls=N allows
  // calls 1..N and rejects the N+1th call.
  if (typeof policy.maxToolCalls === "number" && toolCallNumber > policy.maxToolCalls) {
    return `Turn tool budget exceeded (${policy.maxToolCalls}). Stop exploring and answer from collected evidence.`
  }
  if (policy.deniedTools?.includes(toolName)) {
    return `${toolName} is not allowed by the current A2A execution policy. Use the routed tool and existing evidence.`
  }
  const capability = toolCapability(toolName)
  if (policy.deniedToolCapabilities?.includes(capability)) {
    return `${capability} is not allowed by the current A2A execution policy. Use a customer-safe diagnostic capability or answer from collected evidence.`
  }
  const hasExactToolAllowlist = (policy.allowedTools?.length ?? 0) > 0
  const hasCapabilityAllowlist = (policy.allowedToolCapabilities?.length ?? 0) > 0
  if (policy.allowedTools?.includes(toolName)) return null
  if (toolName.startsWith("mcp__") && policy.allowedToolCapabilities?.includes(capability)) return null
  if (toolName === "Skill" && policy.allowedSkills?.length) {
    const skill = inputStringField(input, "skill")
    if (!policy.allowedSkills.includes(skill)) {
      return `Skill ${skill || "(unknown)"} is not allowed for this routed turn. Allowed: ${policy.allowedSkills.join(", ")}.`
    }
    return null
  }
  if (toolName === "Skill") {
    return "Skill is not allowed by the current A2A execution policy. Use the routed tool and existing evidence."
  }
  if (toolName.startsWith("mcp__")) {
    if (hasExactToolAllowlist || hasCapabilityAllowlist) {
      return `${toolName} is outside the diagnostic capability allowlist for this routed turn.`
    }
    if (policy.allowedMcpPrefixes?.length && !policy.allowedMcpPrefixes.some((prefix) => toolName.startsWith(prefix))) {
      return `${toolName} is outside the MCP scope for this routed turn.`
    }
    return null
  }
  if (hasExactToolAllowlist || hasCapabilityAllowlist) {
    return `${toolName} is outside the diagnostic capability allowlist for this routed turn.`
  }
  if (policy.allowedMcpPrefixes?.length && !toolName.startsWith("mcp__")) {
    return `${toolName} is outside the MCP scope for this routed turn. Use the routed MCP tool or answer from collected evidence.`
  }
  return null
}
