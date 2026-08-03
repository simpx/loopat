import type { User } from "./auth"

export const LOOPAT_CALLER_ID_HEADER = "X-Loopat-Caller-Id"
export const LOOPAT_FORWARD_CALLER_ID_MARKER = "x-loopat-forward-caller-id"
export const LOOP_CALLER_ID_MISMATCH_CODE = "LOOP_CALLER_ID_MISMATCH"

const EMPLOYEE_ID_RE = /^[0-9]{1,32}$/
const A2A_TURN_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/
const A2A_CALLER_TTL_MS = 5 * 60 * 1000

type A2ATurnCaller = {
  callerId: string | null
  expiresAt: number
}

export type A2ATurnCallerContext = Readonly<{ callerId: string | null }>

export type LoopCallerIdentityBinding = Readonly<{
  employeeId: string
  source: "a2a" | "authenticated-user"
  boundAt: string
}>

export type LoopCallerBindingResolution = Readonly<{
  callerId: string | null
  binding: LoopCallerIdentityBinding | null
}>

// A2A reaches /api/v1 over loopback HTTP. Carry the A2A marker and optional
// format-validated caller across that boundary by an unguessable per-turn id
// instead of placing either in a public body/header an API client could forge.
const a2aTurnCallers = new Map<string, A2ATurnCaller>()

export function isValidEmployeeId(value: unknown): value is string {
  return typeof value === "string" && EMPLOYEE_ID_RE.test(value)
}

/**
 * Extract the human caller supplied by the authenticated A2A request. UnitRace
 * remains responsible for checking whether that employee may read the target
 * trace; Loopat only validates the employee-id format before forwarding it.
 */
export function callerIdFromA2AMetadata(
  metadata: Record<string, unknown> | undefined,
): string | null {
  const user = metadata?.user
  if (!user || typeof user !== "object" || Array.isArray(user)) return null
  const staffId = (user as Record<string, unknown>).staffId
  return isValidEmployeeId(staffId) ? staffId : null
}

/** Return a format-validated employee ID from a persisted loop binding. */
export function callerIdFromLoopBinding(
  binding: LoopCallerIdentityBinding | null | undefined,
): string | null {
  return isValidEmployeeId(binding?.employeeId) ? binding.employeeId : null
}

/**
 * Resolve the immutable human identity for a single-user loop.
 *
 * The first trusted caller binds the loop. Later A2A turns may omit staffId
 * and reuse that binding, while a different asserted staffId fails closed.
 */
export function resolveLoopCallerBinding(
  existing: LoopCallerIdentityBinding | null | undefined,
  assertedCallerId: string | null,
  source: LoopCallerIdentityBinding["source"] = "a2a",
  boundAt = new Date().toISOString(),
): LoopCallerBindingResolution {
  const existingCallerId = callerIdFromLoopBinding(existing)
  const asserted = isValidEmployeeId(assertedCallerId) ? assertedCallerId : null
  if (existingCallerId && asserted && existingCallerId !== asserted) {
    throw new Error(`${LOOP_CALLER_ID_MISMATCH_CODE}: loop is already bound to another employee`)
  }
  if (existingCallerId) return { callerId: existingCallerId, binding: null }
  if (!asserted) return { callerId: null, binding: null }
  return {
    callerId: asserted,
    binding: { employeeId: asserted, source, boundAt },
  }
}

function sweepA2ATurnCallers(now = Date.now()): void {
  for (const [turnId, entry] of a2aTurnCallers) {
    if (entry.expiresAt <= now) a2aTurnCallers.delete(turnId)
  }
}

/** Stage an A2A marker and optional validated caller for one loopback request. */
export function registerA2ATurnCallerContext(
  turnId: string,
  callerId: string | null,
  now = Date.now(),
): void {
  sweepA2ATurnCallers(now)
  a2aTurnCallers.delete(turnId)
  if (!A2A_TURN_ID_RE.test(turnId)) return
  a2aTurnCallers.set(turnId, {
    callerId: isValidEmployeeId(callerId) ? callerId : null,
    expiresAt: now + A2A_CALLER_TTL_MS,
  })
}

/** Consume the A2A marker and optional caller exactly once at the API boundary. */
export function consumeA2ATurnCallerContext(
  turnId: string | undefined,
  now = Date.now(),
): A2ATurnCallerContext | null {
  sweepA2ATurnCallers(now)
  if (!turnId) return null
  const entry = a2aTurnCallers.get(turnId)
  a2aTurnCallers.delete(turnId)
  return entry && entry.expiresAt > now ? { callerId: entry.callerId } : null
}

/**
 * US UniTrace must always carry a verified human identity for the current
 * single-user loop. The identity may come from the immutable loop binding, the
 * current A2A assertion during initial binding, or verified corporate SSO.
 */
export function a2aUniTraceCallerDenial(
  toolName: string,
  toolInput: unknown,
  a2aCallerId: string | null,
): string | null {
  if (!/(?:^|__)uni_trace$/i.test(toolName)) return null
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return null
  const regionId = (toolInput as Record<string, unknown>).region_id
  if (typeof regionId !== "string" || regionId.trim().toLowerCase() !== "us") return null
  if (isValidEmployeeId(a2aCallerId)) return null
  return "uni_trace with region_id=us requires a verified employee identity bound to the current loop. The tool call was not sent."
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
