/**
 * Per-user API tokens for the v1 Loop API.
 *
 * Storage: `$LOOPAT_HOME/api-tokens.json`. Tokens are SHA-256 hashed at rest;
 * the plaintext (`la_<hex>`) is only returned to the caller at creation.
 *
 * Each entry has a stable `tokenId` (independent of the token value) so the
 * web UI can list / revoke without exposing or suffix-matching the secret.
 *
 * Writes are serialized via an in-process promise chain. loopat is
 * single-process so file-level locking isn't needed.
 */
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createHash, randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
import { LOOPAT_HOME } from "./paths"

const TOKENS_PATH = join(LOOPAT_HOME, "api-tokens.json")

export const A2A_REQUIRED_REQUEST_FIELDS = [
  "message.contextId",
  "message.metadata.source",
  "message.metadata.user.nickname",
  "message.metadata.user.staffId",
] as const

export type A2ARequiredRequestField = typeof A2A_REQUIRED_REQUEST_FIELDS[number]

type StoredToken = {
  tokenId: string         // stable short id, surfaced to UI
  userId: string
  label: string
  createdAt: string
  lastUsedAt?: string
  // Per-token A2A overrides. When set, an A2A loop created with THIS token uses
  // these instead of the user-level A2A defaults (loadA2AConfig). Lets one user
  // expose multiple tokens that each drive a different profile / vault.
  profiles?: string[]
  vault?: string
  /** Per-token agent-card override (name/description/skills). Served at the
   *  per-token card URL so one user can expose multiple A2A agents. */
  card?: { name?: string; description?: string; skills?: A2ASkillStored[] }
  /** Caller identity/context fields enforced before an A2A turn is created. */
  requiredRequestFields?: A2ARequiredRequestField[]
}

export type A2ASkillStored = { id: string; name: string; description: string; tags?: string[]; examples?: string[]; streaming?: boolean; inputModes?: string[]; outputModes?: string[]; inputJsonSchema?: Record<string, unknown> }

type TokensFile = {
  // keyed by SHA-256(token plaintext)
  tokens: Record<string, StoredToken>
}

let cached: TokensFile | null = null

let writeLock: Promise<void> = Promise.resolve()
function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeLock.then(fn, fn)
  writeLock = next.then(() => {}, () => {})
  return next
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

function generateTokenValue(): string {
  return `la_${randomBytes(24).toString("hex")}`
}

function generateTokenId(): string {
  return `tok_${randomBytes(6).toString("hex")}`
}

async function readTokensFile(): Promise<TokensFile> {
  if (cached) return cached
  if (!existsSync(TOKENS_PATH)) {
    cached = { tokens: {} }
    return cached
  }
  try {
    const raw = await readFile(TOKENS_PATH, "utf8")
    const parsed = JSON.parse(raw) as TokensFile
    if (!parsed.tokens || typeof parsed.tokens !== "object") {
      cached = { tokens: {} }
    } else {
      cached = parsed
    }
    return cached
  } catch {
    cached = { tokens: {} }
    return cached
  }
}

async function writeTokensFile(data: TokensFile): Promise<void> {
  await mkdir(dirname(TOKENS_PATH), { recursive: true })
  await writeFile(TOKENS_PATH, JSON.stringify(data, null, 2) + "\n")
  cached = data
}

export type ApiTokenView = {
  tokenId: string
  label: string
  createdAt: string
  lastUsedAt?: string
  profiles?: string[]
  vault?: string
  card?: { name?: string; description?: string; skills?: A2ASkillStored[] }
  requiredRequestFields?: A2ARequiredRequestField[]
}

/** Resolve `Authorization: Bearer la_...` to a userId, or null. */
export async function resolveApiToken(authHeader: string | null): Promise<string | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null
  const bearerToken = authHeader.slice("Bearer ".length).trim()
  if (!bearerToken || !bearerToken.startsWith("la_")) return null
  const file = await readTokensFile()
  const entry = file.tokens[hashToken(bearerToken)]
  if (!entry) return null
  // Best-effort lastUsedAt update; don't block resolution on it.
  withWriteLock(async () => {
    const f = await readTokensFile()
    const h = hashToken(bearerToken)
    if (f.tokens[h]) {
      f.tokens[h].lastUsedAt = new Date().toISOString()
      await writeTokensFile(f)
    }
  }).catch(() => {})
  return entry.userId
}

/** Like resolveApiToken but returns the token's per-token A2A overrides too. */
export async function resolveApiTokenFull(
  authHeader: string | null,
): Promise<{ tokenId: string; userId: string; profiles?: string[]; vault?: string; card?: { name?: string; description?: string; skills?: A2ASkillStored[] }; requiredRequestFields?: A2ARequiredRequestField[] } | null> {
  const userId = await resolveApiToken(authHeader)
  if (!userId) return null
  const bearerToken = authHeader!.slice("Bearer ".length).trim()
  const file = await readTokensFile()
  const entry = file.tokens[hashToken(bearerToken)]
  if (!entry) return null
  return {
    tokenId: entry.tokenId,
    userId: entry.userId,
    profiles: entry.profiles,
    vault: entry.vault,
    card: entry.card,
    requiredRequestFields: entry.requiredRequestFields,
  }
}

export async function createApiToken(
  userId: string,
  label: string,
  opts?: { profiles?: string[]; vault?: string; card?: { name?: string; description?: string; skills?: A2ASkillStored[] }; requiredRequestFields?: A2ARequiredRequestField[] },
): Promise<{
  tokenId: string
  token: string
  label: string
  createdAt: string
}> {
  return withWriteLock(async () => {
    const file = await readTokensFile()
    const token = generateTokenValue()
    const tokenId = generateTokenId()
    const stored: StoredToken = {
      tokenId,
      userId,
      label: (label || "").trim() || "default",
      createdAt: new Date().toISOString(),
      ...(opts?.profiles && opts.profiles.length ? { profiles: opts.profiles } : {}),
      ...(opts?.vault ? { vault: opts.vault } : {}),
      ...(opts?.card ? { card: opts.card } : {}),
      ...(opts?.requiredRequestFields?.length ? { requiredRequestFields: opts.requiredRequestFields } : {}),
    }
    file.tokens[hashToken(token)] = stored
    await writeTokensFile(file)
    return { tokenId, token, label: stored.label, createdAt: stored.createdAt }
  })
}

/** Update a token's label / per-token A2A overrides (owner-scoped). Pass
 *  profiles=[] or vault="" to CLEAR the override (fall back to user defaults). */
export async function updateApiToken(
  userId: string,
  tokenId: string,
  patch: { label?: string; profiles?: string[]; vault?: string; card?: { name?: string; description?: string; skills?: A2ASkillStored[] }; requiredRequestFields?: A2ARequiredRequestField[] },
): Promise<boolean> {
  return withWriteLock(async () => {
    const file = await readTokensFile()
    const hash = Object.keys(file.tokens).find((h) => {
      const t = file.tokens[h]
      return t.userId === userId && t.tokenId === tokenId
    })
    if (!hash) return false
    const t = file.tokens[hash]
    if (typeof patch.label === "string" && patch.label.trim()) t.label = patch.label.trim()
    if (Array.isArray(patch.profiles)) {
      if (patch.profiles.length) t.profiles = patch.profiles
      else delete t.profiles
    }
    if (typeof patch.vault === "string") {
      if (patch.vault) t.vault = patch.vault
      else delete t.vault
    }
    if (patch.card !== undefined) {
      const hasCard = patch.card && (patch.card.name || patch.card.description || (patch.card.skills && patch.card.skills.length))
      if (hasCard) t.card = patch.card
      else delete t.card
    }
    if (Array.isArray(patch.requiredRequestFields)) {
      if (patch.requiredRequestFields.length) t.requiredRequestFields = patch.requiredRequestFields
      else delete t.requiredRequestFields
    }
    await writeTokensFile(file)
    return true
  })
}

export async function listApiTokens(userId: string): Promise<ApiTokenView[]> {
  const file = await readTokensFile()
  return Object.values(file.tokens)
    .filter((t) => t.userId === userId)
    .map((t) => ({
      tokenId: t.tokenId,
      label: t.label,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      profiles: t.profiles,
      vault: t.vault,
      card: t.card,
      requiredRequestFields: t.requiredRequestFields,
    }))
    .sort((a, b) => a.createdAt < b.createdAt ? 1 : -1)
}

export async function revokeApiToken(userId: string, tokenId: string): Promise<boolean> {
  return withWriteLock(async () => {
    const file = await readTokensFile()
    const hash = Object.keys(file.tokens).find((h) => {
      const t = file.tokens[h]
      return t.userId === userId && t.tokenId === tokenId
    })
    if (!hash) return false
    delete file.tokens[hash]
    await writeTokensFile(file)
    return true
  })
}

/** Look up a token by its (non-secret) tokenId for a user — used by the
 *  per-token agent-card URL. Returns the stored card override (if any). */
export async function getTokenCardById(userId: string, tokenId: string): Promise<{ name?: string; description?: string; skills?: A2ASkillStored[] } | null | undefined> {
  const file = await readTokensFile()
  const entry = Object.values(file.tokens).find((t) => t.userId === userId && t.tokenId === tokenId)
  if (!entry) return null            // token not found
  return entry.card ?? undefined     // found, may have no card override
}

/** For tests only — drops the in-memory cache. */
export function _resetCache(): void {
  cached = null
}
