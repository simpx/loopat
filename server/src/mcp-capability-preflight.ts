import { toolCapability } from "./turn-execution-policy"

export const A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE = "A2A_REQUIRED_CAPABILITY_UNAVAILABLE"

export type McpCapabilityStatus = {
  name: string
  status: string
  tools?: Array<{ name: string }>
}

/**
 * Return a stable blocker when MCP status proves the required routed
 * capability is unavailable. A connected legacy server that omits its tool
 * inventory is treated as unknown and allowed through to avoid false blocks.
 */
export function requiredCapabilityPreflightFailure(
  requiredCapability: string | undefined,
  statuses: readonly McpCapabilityStatus[],
): string | null {
  if (!requiredCapability) return null
  const connected = statuses.filter((status) => status.status === "connected")
  if (connected.some((status) => status.tools?.some((tool) => toolCapability(tool.name) === requiredCapability))) {
    return null
  }
  // `pending` immediately after SDK initialization is not proof that the
  // capability is absent. Let the normal tool round wait for the connection
  // instead of falsely blocking a healthy cold start.
  if (statuses.some((status) => status.status === "pending")) return null
  if (connected.some((status) => status.tools === undefined)) return null

  const reason = statuses.length === 0
    ? "not_configured"
    : connected.length === 0
      ? "no_connected_server"
      : "capability_not_exposed"
  const states = statuses
    .slice(0, 20)
    .map((status) => `${status.name}:${status.status}`)
    .join(",") || "none"
  return `${A2A_REQUIRED_CAPABILITY_UNAVAILABLE_CODE}:capability=${requiredCapability};reason=${reason};servers=${states}`
}
