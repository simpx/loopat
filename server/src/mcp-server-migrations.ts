import { LOOPAT_FORWARD_CALLER_ID_MARKER } from "./caller-identity"

export const DEPRECATED_SPECTRUM_MCP_SERVER = "dashscope-spectrum-mcp-proxy"
export const SPECTRUM_MCP_SERVER = "spectrum-mcp-server"
export const SPECTRUM_MCP_SERVER_URL = "https://mcp.alibaba-inc.com/spectrum-mcp-server/mcp"

function replaceDeprecatedServerReferences(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replaceAll(DEPRECATED_SPECTRUM_MCP_SERVER, SPECTRUM_MCP_SERVER)
  }
  if (Array.isArray(value)) {
    return value.map(replaceDeprecatedServerReferences)
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        replaceDeprecatedServerReferences(item),
      ]),
    )
  }
  return value
}

/**
 * Retire the Loopat-only Spectrum proxy at the configuration boundary.
 *
 * Old loop snapshots are intentionally frozen, so merely changing the team
 * settings would leave existing loops calling the retired proxy forever. This
 * compatibility migration is applied both while composing new snapshots and
 * whenever an existing snapshot is loaded.
 */
export function migrateDeprecatedSpectrumMcpServer(
  servers: Record<string, unknown>,
): Record<string, unknown> {
  if (!Object.hasOwn(servers, DEPRECATED_SPECTRUM_MCP_SERVER)) return servers

  const migrated = { ...servers }
  const legacy = migrated[DEPRECATED_SPECTRUM_MCP_SERVER]
  delete migrated[DEPRECATED_SPECTRUM_MCP_SERVER]

  // An explicitly configured full server always wins over the legacy alias.
  if (Object.hasOwn(migrated, SPECTRUM_MCP_SERVER)) return migrated

  const normalized = replaceDeprecatedServerReferences(legacy)
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    migrated[SPECTRUM_MCP_SERVER] = normalized
    return migrated
  }

  migrated[SPECTRUM_MCP_SERVER] = {
    ...(normalized as Record<string, unknown>),
    type: "http",
    url: SPECTRUM_MCP_SERVER_URL,
    [LOOPAT_FORWARD_CALLER_ID_MARKER]: true,
  }
  return migrated
}
