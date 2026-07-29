import type { User } from "./auth"

export const LOOPAT_CALLER_ID_HEADER = "X-Loopat-Caller-Id"
export const LOOPAT_FORWARD_CALLER_ID_MARKER = "x-loopat-forward-caller-id"

const EMPLOYEE_ID_RE = /^[0-9]{1,32}$/

export function isValidEmployeeId(value: unknown): value is string {
  return typeof value === "string" && EMPLOYEE_ID_RE.test(value)
}

/**
 * Resolve the corporate caller identity attached to an authenticated Loopat
 * account. Only the stable ID returned by a verified external-auth provider
 * is eligible; a local username is not a corporate identity, even when it is
 * numeric. Missing or non-numeric identities fail closed.
 */
export function callerIdFromUser(
  user: Pick<User, "id" | "oauthProvider" | "oauthId"> | null,
): string | null {
  if (!user) return null
  if (user.oauthProvider && isValidEmployeeId(user.oauthId)) return user.oauthId
  return null
}

export async function resolveAuthenticatedCallerId(userId: string | undefined): Promise<string | null> {
  if (!userId) return null
  // Keep the authentication store out of this module's import path. This is
  // also the boundary where a future signed caller assertion can obtain the
  // authenticated principal.
  const { findUser } = await import("./auth")
  return callerIdFromUser(await findUser(userId))
}

/**
 * Prepare the in-memory MCP configuration for one authenticated Loopat turn.
 *
 * The opt-in marker is stripped before the config reaches the SDK. Any
 * caller-id header from settings is also removed case-insensitively, so only
 * this server-side function can inject the authenticated identity.
 *
 * This is the transport boundary for a future signed/JWT assertion. The
 * current version intentionally sends only the bare numeric header and relies
 * on Spectrum MCP to authenticate the separate Loopat service credential.
 */
export function prepareMcpServersForCaller(
  servers: Record<string, unknown>,
  callerId: string | null,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, rawServer]) => {
      if (!rawServer || typeof rawServer !== "object" || Array.isArray(rawServer)) {
        return [name, rawServer]
      }

      const server = rawServer as Record<string, unknown>
      const shouldForward = server[LOOPAT_FORWARD_CALLER_ID_MARKER] === true
      const cleanServer = Object.fromEntries(
        Object.entries(server).filter(([key]) => !key.toLowerCase().startsWith("x-loopat")),
      ) as Record<string, unknown>

      const rawHeaders = server.headers
      const headers =
        rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)
          ? Object.fromEntries(
              Object.entries(rawHeaders as Record<string, unknown>).filter(
                ([key]) => key.toLowerCase() !== LOOPAT_CALLER_ID_HEADER.toLowerCase(),
              ),
            )
          : {}

      if (shouldForward && isValidEmployeeId(callerId)) {
        headers[LOOPAT_CALLER_ID_HEADER] = callerId
      }

      if (Object.keys(headers).length > 0) {
        cleanServer.headers = headers
      } else {
        delete cleanServer.headers
      }
      return [name, cleanServer]
    }),
  )
}
