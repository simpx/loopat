/**
 * Chimp3-agent binding proxy.
 *
 * The browser cannot hold the chimp3 AK/SK (would leak). This module is the
 * trusted server-side boundary: it signs each request (AK/SK header scheme
 * matching chimp3-gateway's AkSkAuthFilter), injects X-Loopat-User-Id from the
 * current Loopat session, and forwards to chimp3-agent. chimp3-agent's scoped
 * mode isolates bindings per X-Loopat-User-Id.
 *
 * Signing algorithm ported from chimp_cli/http_client.py::_chimp3_sign (tested
 * working against the gateway). Key gotcha (verified empirically): the signed
 * uri MUST be the full path including the /svc/chimpagent/api prefix, and
 * paramsMd5 covers ONLY the body (query string lives in the uri segment only).
 */
import { createHmac, createHash } from "node:crypto"
import { readFile, writeFile, rename } from "node:fs/promises"
import { join } from "node:path"
import type { Context } from "hono"
import { getRequestUserId } from "./auth"
import { createApiToken, revokeApiToken } from "./api-tokens"
import { LOOPAT_HOME } from "./paths"

// Sidecar mapping chimp3 bindingId → loopat tokenId, so deleting a binding can
// auto-revoke the token that was auto-generated for it. Keyed by user+binding.
const TOKEN_MAP_PATH = join(LOOPAT_HOME, "chimp3-binding-tokens.json")

type TokenMap = Record<string, string>   // `${userId}:${bindingId}` → tokenId

async function readTokenMap(): Promise<TokenMap> {
  try {
    const raw = await readFile(TOKEN_MAP_PATH, "utf8")
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

async function writeTokenMapAtomic(map: TokenMap): Promise<void> {
  const tmp = `${TOKEN_MAP_PATH}.tmp`
  await writeFile(tmp, JSON.stringify(map, null, 2) + "\n", "utf8")
  await rename(tmp, TOKEN_MAP_PATH)
}

// In-process write chain so concurrent record/revoke on the map serialize
// (avoids read-modify-write races losing an entry). Single-process loopat.
let tokenMapWriteChain: Promise<void> = Promise.resolve()
async function withTokenMapLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = tokenMapWriteChain
  let release!: () => void
  tokenMapWriteChain = new Promise<void>((r) => { release = r })
  await prev.catch(() => {})   // a prior failure must not poison the chain
  try {
    return await fn()
  } finally {
    release()
  }
}
/** Test-only: reset the write chain between tests. */
export function _resetChimp3ProxyState(): void {
  tokenMapWriteChain = Promise.resolve()
}

async function recordBindingToken(userId: string, bindingId: number, tokenId: string): Promise<void> {
  await withTokenMapLock(async () => {
    const map = await readTokenMap()
    map[`${userId}:${bindingId}`] = tokenId
    await writeTokenMapAtomic(map)
  })
}

/** Revoke the Loopat token auto-generated for a binding (best-effort).
 *  Revokes only if the mapping is found; on revoke failure keeps the mapping
 *  (so a later retry/compaction can retry).
 *  reason: "revoked" | "no_mapping" | "revoke_failed" */
export async function revokeBindingToken(userId: string, bindingId: number): Promise<{ revoked: boolean; tokenId: string | null; reason: "revoked" | "no_mapping" | "revoke_failed" }> {
  return withTokenMapLock(async () => {
    const map = await readTokenMap()
    const key = `${userId}:${bindingId}`
    const tokenId = map[key]
    if (!tokenId) return { revoked: false, tokenId: null, reason: "no_mapping" }
    const revoked = await revokeApiToken(userId, tokenId)
    if (revoked) {
      delete map[key]
      await writeTokenMapAtomic(map)
      return { revoked: true, tokenId, reason: "revoked" }
    }
    return { revoked: false, tokenId, reason: "revoke_failed" }
  })
}

const IS_DEV = process.env.NODE_ENV === "development"
// In production the host is fixed. In dev, LOOPAT_CHIMP3_BASE may override it
// (HOST ONLY, e.g. https://pre-chimp3.alibaba-inc.com — never the /svc/... path).
const CHIMP3_HOST = IS_DEV
  ? (process.env.LOOPAT_CHIMP3_BASE ?? "https://chimp3.alibaba-inc.com").replace(/\/+$/, "")
  : "https://chimp3.alibaba-inc.com"
// Host for fetch (full URL); the api path prefix is also the signed path segment.
// The gateway signs/compares only the PATH (/svc/chimpagent/api/...), NOT the host.
const CHIMP3_API_PATH_PREFIX = "/svc/chimpagent/api"
const CHIMP3_AK = process.env.LOOPAT_CHIMP3_AK ?? ""
const CHIMP3_SK = process.env.LOOPAT_CHIMP3_SK ?? ""

export function chimp3Configured(): boolean {
  return CHIMP3_AK.length > 0 && CHIMP3_SK.length > 0
}

/** Stable 503 body when AK/SK unset. */
export function respondChimp3NotConfigured(c: Context) {
  return c.json(
    { error: { code: "chimp3_not_configured", message: "Chimp3 binding proxy is not configured" } },
    503,
  )
}

/** MD5 over sorted, non-blank key+value concatenation — matches Java SignUtils.paramsMd5. */
function paramsMd5(params: Record<string, string>): string {
  const sb: string[] = []
  for (const key of Object.keys(params).sort()) {
    const v = params[key]
    if (v != null && v !== "") sb.push(`${key}${v}`)
  }
  return createHash("md5").update(sb.join("")).digest("hex")
}

/** Serialize a body value to the same string fastjson2 would produce server-side. */
function toSignStr(v: unknown): string {
  if (Array.isArray(v) || (typeof v === "object" && v !== null)) {
    return JSON.stringify(v)
  }
  if (typeof v === "boolean") return v ? "true" : "false"
  return String(v)
}

interface SignInput {
  method: string
  /** full path including /svc/chimpagent/api, plus optional query string */
  fullPath: string
  /** body params only (no query); query lives in fullPath */
  bodyParams: Record<string, string>
}

function signHeaders({ method, fullPath, bodyParams }: SignInput): Record<string, string> {
  const ts = Date.now().toString()
  const md5 = paramsMd5(bodyParams)
  const signContent = `paramsMd5${md5}ak${CHIMP3_AK}ts${ts}method${method.toUpperCase()}uri${fullPath}`
  const signature = createHmac("sha256", CHIMP3_SK).update(signContent).digest("hex")
  return {
    "Chimp-Access-Key": CHIMP3_AK,
    "Chimp-Timestamp": ts,
    "Chimp-Params-Md5": md5,
    "Chimp-Signature": signature,
  }
}

/** Redact sensitive values from a string before logging. */
function redactForLog(s: string): string {
  if (!s) return s
  return s
    .replace(/(Bearer\s+)[A-Za-z0-9_.-]+/gi, "$1***")
    .replace(/la_[A-Za-z0-9]+/gi, "la_***")
    .replace(/("loopatToken"\s*:\s*")[^"]+(")/gi, "$1***$2")
    .replace(/("dingtalkClientSecret"\s*:\s*")[^"]+(")/gi, "$1***$2")
    .replace(/("Chimp-Access-Key"\s*:\s*")[^"]+(")/gi, "$1***$2")
    .replace(/("Chimp-Signature"\s*:\s*")[^"]+(")/gi, "$1***$2")
}

export interface Chimp3CallOpts {
  method: "GET" | "POST" | "PUT" | "DELETE"
  /** business path relative to /api, e.g. "/bindings" or "/bindings/12/test" */
  bizpath: string
  body?: Record<string, unknown>
  query?: Record<string, string>
}

export interface Chimp3Result {
  status: number
  json: unknown
}

/**
 * Forward a request to chimp3-agent as the current Loopat user.
 * The caller is responsible for checking chimp3Configured() first.
 */
export async function chimp3Call(c: Context, opts: Chimp3CallOpts): Promise<Chimp3Result> {
  const userId = getRequestUserId(c)
  if (!userId) return { status: 401, json: { error: { code: "unauthorized", message: "login required" } } }

  const hasQuery = opts.query && Object.keys(opts.query).length > 0
  const qs = hasQuery
    ? "?" + new URLSearchParams(opts.query as Record<string, string>).toString()
    : ""
  // CRITICAL: the gateway's AkSkAuthFilter canonicalizes request.getURI() — that's
  // the PATH only (/svc/chimpagent/api/...), never the host. So the signed path and
  // the fetch URL differ: sign the path, fetch the full URL.
  const signPath = `${CHIMP3_API_PATH_PREFIX}${opts.bizpath}${qs}`
  const url = `${CHIMP3_HOST}${signPath}`

  // Body params for signing: only JSON body fields (query is in signPath, NOT in md5).
  let bodyStr: string | undefined
  let bodyParams: Record<string, string> = {}
  if (opts.body && Object.keys(opts.body).length > 0) {
    bodyParams = {}
    for (const [k, v] of Object.entries(opts.body)) {
      if (v == null) continue
      const s = toSignStr(v)
      if (s !== "") bodyParams[k] = s
    }
    bodyStr = JSON.stringify(opts.body)
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Loopat-User-Id": userId,
    ...signHeaders({ method: opts.method, fullPath: signPath, bodyParams }),
  }

  let resp: Response
  try {
    resp = await fetch(url, {
      method: opts.method,
      headers,
      body: bodyStr,
    })
  } catch (e: any) {
    console.error(`[chimp3-proxy] fetch failed ${opts.method} ${opts.bizpath}: ${e?.message ?? e}`)
    return { status: 502, json: { error: { code: "chimp3_unreachable", message: "Chimp3 service unreachable" } } }
  }

  let json: unknown = null
  const text = await resp.text()
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { error: { code: "chimp3_bad_response", message: "Chimp3 returned non-JSON" }, preview: text.slice(0, 200) }
  }

  // 5xx → uniform error, don't leak raw body. 4xx → pass through (client-fixable).
  if (resp.status >= 500) {
    console.error(
      `[chimp3-proxy] ${opts.method} ${opts.bizpath} → ${resp.status} (user=${userId}) body=${redactForLog(text.slice(0, 500))}`,
    )
    return { status: 502, json: { error: { code: "chimp3_service_error", message: "Chimp3 service error" } } }
  }
  if (resp.status >= 400) {
    console.warn(
      `[chimp3-proxy] ${opts.method} ${opts.bizpath} → ${resp.status} (user=${userId}) body=${redactForLog(text.slice(0, 500))}`,
    )
  }
  return { status: resp.status, json }
}

/**
 * Create a DingTalk binding on chimp3-agent, auto-generating a Loopat API token
 * to use as the binding's loopatToken. Returns the chimp3 result plus the
 * generated tokenId (for cleanup/diagnostics) and whether a token was left
 * orphaned when the binding create failed.
 */
export async function createDingTalkBindingAsUser(
  c: Context,
  fields: {
    name?: string
    dingtalkClientId?: string
    dingtalkClientSecret?: string
    description?: string
    loopatProfiles?: string
    loopatVault?: string
  },
): Promise<{ status: number; json: unknown; tokenId?: string; tokenOrphaned?: boolean }> {
  const userId = getRequestUserId(c)
  if (!userId) return { status: 401, json: { error: { code: "unauthorized", message: "login required" } } }
  // Caller (route handler) validates these are non-empty before calling.
  if (!fields.name || !fields.dingtalkClientId || !fields.dingtalkClientSecret) {
    return { status: 400, json: { error: { code: "invalid_request_error", message: "name / dingtalkClientId / dingtalkClientSecret required" } } }
  }

  // 1. Auto-generate a Loopat API token (plaintext returned once).
  const label = `dingtalk:${fields.name}`.slice(0, 64)
  let created
  try {
    created = await createApiToken(userId, label)
  } catch (e: any) {
    console.error(`[chimp3-proxy] auto token create failed user=${userId}: ${e?.message ?? e}`)
    return { status: 502, json: { error: { code: "token_create_failed", message: "Failed to create Loopat API token" } } }
  }

  // 2. Create the binding on chimp3 with that token.
  const body: Record<string, unknown> = {
    platform: "DINGTALK",
    name: fields.name,
    loopatToken: created.token,
    dingtalkClientId: fields.dingtalkClientId,
    dingtalkClientSecret: fields.dingtalkClientSecret,
  }
  if (fields.description) body.description = fields.description
  if (fields.loopatProfiles) body.loopatProfiles = fields.loopatProfiles
  if (fields.loopatVault) body.loopatVault = fields.loopatVault

  const result = await chimp3Call(c, { method: "POST", bizpath: "/bindings", body })
  const tokenOrphaned = result.status >= 400
  if (tokenOrphaned) {
    console.warn(
      `[chimp3-proxy] binding create failed (status=${result.status}) but Loopat token ${created.tokenId} (label=${label}) was already created and is retained for user=${userId}`,
    )
  } else {
    // Success: record the bindingId → tokenId mapping so delete can auto-revoke.
    try {
      const content = (result.json as any)?.content
      const bindingId = typeof content?.id === "number" ? content.id : null
      if (bindingId != null) await recordBindingToken(userId, bindingId, created.tokenId)
    } catch (e: any) {
      console.warn(`[chimp3-proxy] failed to record binding-token mapping: ${e?.message ?? e}`)
    }
  }
  return { ...result, tokenId: created.tokenId, tokenOrphaned }
}

/** Validation/parse error for loopatProfiles. Carries a stable error code. */
export class ProfileError extends Error {
  code = "invalid_loopat_profiles" as const
}

/** Normalize loopatProfiles to a JSON array string, or undefined to omit it.
 *  Accepts: array of strings, a JSON array string, or null/undefined (omit).
 *  Throws ProfileError on any malformed/invalid name. */
function normalizeLoopatProfiles(raw: unknown): string | undefined {
  if (raw == null) return undefined
  let arr: unknown
  if (Array.isArray(raw)) {
    arr = raw
  } else if (typeof raw === "string") {
    const t = raw.trim()
    if (!t) return undefined
    try {
      arr = JSON.parse(t)
    } catch {
      throw new ProfileError("loopatProfiles must be a JSON array string")
    }
  } else {
    throw new ProfileError("loopatProfiles must be an array")
  }
  if (!Array.isArray(arr)) throw new ProfileError("loopatProfiles must be an array")
  const profiles = arr.map((x) => {
    if (typeof x !== "string") throw new ProfileError("profile name must be string")
    return x.trim()
  })
  // empty-string entries → strict 400 (surfaces a frontend bug instead of silently dropping)
  if (profiles.some((p) => p === "")) throw new ProfileError("profile name cannot be empty")
  if (profiles.length > 20) throw new ProfileError("too many profiles")
  for (const p of profiles) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p)) throw new ProfileError("invalid profile name")
  }
  if (profiles.length === 0) return undefined   // empty array → don't send the field
  return JSON.stringify(profiles)
}

/** Allowlist + normalize the fields a frontend may send for create/update.
 *  May throw ProfileError if loopatProfiles is malformed. */
export function pickBindingFields(
  body: Record<string, unknown>,
): {
  name?: string
  description?: string
  dingtalkClientId?: string
  dingtalkClientSecret?: string
  loopatProfiles?: string
  loopatVault?: string
} {
  const out: Record<string, string> = {}
  const str = (v: unknown): string | undefined =>
    typeof v === "string" ? v : undefined
  const pick = (k: string, key: keyof typeof out) => {
    const s = str(body[k])
    if (s !== undefined) out[key] = s
  }
  pick("name", "name")
  pick("description", "description")
  pick("dingtalkClientId", "dingtalkClientId")
  pick("dingtalkClientSecret", "dingtalkClientSecret")
  pick("loopatVault", "loopatVault")

  const profilesStr = normalizeLoopatProfiles(body.loopatProfiles)
  if (profilesStr !== undefined) out.loopatProfiles = profilesStr
  return out
}
