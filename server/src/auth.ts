/**
 * Account system — single-workspace MVP.
 *
 * users.json (at LOOPAT_HOME/users.json):
 *   { users: [{ id, salt, hash, role, status, personalRepo?, createdAt, activatedAt? }] }
 *
 * Open registration: anyone can register. New accounts default to
 * role:"member", status:"pending" and must be activated by an admin before
 * login is allowed. The first account ever to register bootstraps as
 * role:"admin", status:"active" so the system isn't unreachable.
 *
 * Sessions persist to sessions.json so server restarts don't log everyone out.
 * Cookie is HttpOnly + SameSite=Lax + maxAge 30d.
 */
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto"
import { promisify } from "node:util"
import type { Context, MiddlewareHandler } from "hono"
import { getCookie, setCookie, deleteCookie } from "hono/cookie"
import { join } from "node:path"
import { usersPath, workspaceDir } from "./paths"

const scrypt = promisify(scryptCb) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>

export const COOKIE_NAME = "loopat_session"
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60 // 30 days
const SCRYPT_KEYLEN = 64
const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const PASSWORD_MIN_LENGTH = 8
const PASSWORD_MAX_LENGTH = 72

export type UserRole = "admin" | "member"
export type UserStatus = "active" | "pending"

export type User = {
  id: string
  salt: string
  hash: string
  role: UserRole
  status: UserStatus
  personalRepo?: string
  createdAt: string
  activatedAt?: string
  /**
   * External OAuth provider id (from ExternalAuth.id). Set only for accounts
   * created via the external-auth callback — these accounts have empty
   * salt/hash and authenticate exclusively via SSO.
   */
  oauthProvider?: string
  /** Stable external user id returned by ExternalAuth.verify(). */
  oauthId?: string
  /** Email, when known (from SSO verify() or git-host authenticate()). Surfaced
   *  to the provider's onboarding(ctx) so it can seed git identity / show it. */
  email?: string
}

export type PublicUser = {
  id: string
  role: UserRole
  status: UserStatus
  personalRepo?: string
  createdAt: string
  activatedAt?: string
}

/**
 * Strip HTTP(S) userinfo before a repository URL crosses the persistence or
 * presentation boundary. Git may temporarily need an authenticated clone URL,
 * but users.json and API responses must never contain its username or token.
 * SCP-style SSH URLs are intentionally left unchanged.
 */
export function sanitizePersonalRepoUrl(repoUrl: string): string {
  const trimmed = repoUrl.trim()
  if (!trimmed) return ""
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return trimmed
    }
    if (!parsed.username && !parsed.password) return trimmed
    parsed.username = ""
    parsed.password = ""
    return parsed.toString()
  } catch {
    return trimmed
  }
}

function toPublic(u: User): PublicUser {
  return {
    id: u.id,
    role: u.role,
    status: u.status,
    personalRepo: u.personalRepo,
    createdAt: u.createdAt,
    activatedAt: u.activatedAt,
  }
}

type UsersFile = { users: User[] }
type SessionsFile = { sessions: Record<string, string> } // token → userId

let cached: UsersFile | null = null

async function readUsersFile(): Promise<UsersFile> {
  if (cached) return cached
  const path = usersPath()
  if (!existsSync(path)) {
    cached = { users: [] }
    return cached
  }
  const raw = await readFile(path, "utf8")
  const parsed = JSON.parse(raw) as UsersFile
  if (!Array.isArray(parsed.users)) throw new Error("users.json: missing users array")
  let sanitized = false
  const users = parsed.users.map((user) => {
    if (!user.personalRepo) return user
    const personalRepo = sanitizePersonalRepoUrl(user.personalRepo)
    if (personalRepo === user.personalRepo) return user
    sanitized = true
    return { ...user, personalRepo: personalRepo || undefined }
  })
  cached = { users }
  if (sanitized) await writeUsersFile(cached)
  return cached
}

async function writeUsersFile(data: UsersFile): Promise<void> {
  await mkdir(workspaceDir(), { recursive: true })
  await writeFile(usersPath(), JSON.stringify(data, null, 2) + "\n")
  cached = data
}

export async function listUsers(): Promise<PublicUser[]> {
  const f = await readUsersFile()
  return f.users.map(toPublic)
}

export async function findUser(id: string): Promise<User | null> {
  const f = await readUsersFile()
  return f.users.find((u) => u.id === id) ?? null
}

export async function hashPassword(password: string, salt?: string): Promise<{ salt: string; hash: string }> {
  const s = salt ?? randomBytes(16).toString("hex")
  const buf = await scrypt(password, s, SCRYPT_KEYLEN)
  return { salt: s, hash: buf.toString("hex") }
}

export async function verifyPassword(password: string, salt: string, hash: string): Promise<boolean> {
  const buf = await scrypt(password, salt, SCRYPT_KEYLEN)
  const expected = Buffer.from(hash, "hex")
  if (buf.length !== expected.length) return false
  return timingSafeEqual(buf, expected)
}

export function isValidUsername(id: string): boolean {
  return USERNAME_RE.test(id)
}

/**
 * Validate password strength. Enforces:
 * - Minimum 8 characters (OWASP recommendation)
 * - Maximum 72 characters (scrypt DoS guard; also avoids bcrypt's 72-byte limit pitfalls)
 * - Must not be all whitespace
 */
export function validatePassword(password: string): void {
  if (!password || password.length < PASSWORD_MIN_LENGTH)
    throw new Error(`password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  if (password.length > PASSWORD_MAX_LENGTH)
    throw new Error(`password must be at most ${PASSWORD_MAX_LENGTH} characters`)
  if (password.trim().length === 0)
    throw new Error("password must not be all whitespace")
}

/**
 * Open registration. Anyone with a valid username + password can create an
 * account. New accounts default to status:"pending" — they cannot log in
 * until an admin activates them. The very first account ever created
 * bootstraps as role:"admin", status:"active" so the system is reachable
 * without manual seeding.
 */
export async function createUser(input: {
  id: string
  password: string
  personalRepo?: string
}): Promise<User> {
  if (!isValidUsername(input.id)) throw new Error("invalid username (lowercase a-z0-9_- , 1-32 chars, leading alnum)")
  validatePassword(input.password)
  const f = await readUsersFile()
  if (f.users.some((u) => u.id === input.id)) throw new Error("username taken")
  const { salt, hash } = await hashPassword(input.password)
  const isFirst = f.users.length === 0
  const now = new Date().toISOString()
  const user: User = {
    id: input.id,
    salt,
    hash,
    role: isFirst ? "admin" : "member",
    status: isFirst ? "active" : "pending",
    personalRepo: input.personalRepo
      ? sanitizePersonalRepoUrl(input.personalRepo) || undefined
      : undefined,
    createdAt: now,
    activatedAt: isFirst ? now : undefined,
  }
  await writeUsersFile({ users: [...f.users, user] })
  return user
}

export async function activateUser(id: string): Promise<User | null> {
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === id)
  if (idx < 0) return null
  if (f.users[idx].status === "active") return f.users[idx]
  const updated: User = { ...f.users[idx], status: "active", activatedAt: new Date().toISOString() }
  const users = f.users.slice()
  users[idx] = updated
  await writeUsersFile({ users })
  return updated
}

export async function setUserRole(id: string, role: UserRole): Promise<User | null> {
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === id)
  if (idx < 0) return null
  const target = f.users[idx]
  if (target.role === role) return target
  if (target.role === "admin" && role !== "admin") {
    const adminCount = f.users.filter((u) => u.role === "admin").length
    if (adminCount <= 1) throw new Error("cannot demote the last admin")
  }
  const updated: User = { ...target, role }
  const users = f.users.slice()
  users[idx] = updated
  await writeUsersFile({ users })
  return updated
}

export async function resetPassword(id: string, newPassword: string): Promise<User | null> {
  validatePassword(newPassword)
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === id)
  if (idx < 0) return null
  const { salt, hash } = await hashPassword(newPassword)
  const updated: User = { ...f.users[idx], salt, hash }
  const users = f.users.slice()
  users[idx] = updated
  await writeUsersFile({ users })
  return updated
}

/**
 * One-time password setup for SSO accounts. createOAuthUser leaves salt/hash
 * empty, so verifyPassword always fails — locking the user out of git-crypt
 * export / personal-repo deletion. This sets the first password WITHOUT an old
 * password, but ONLY for an SSO account that has never had one. Local users and
 * already-passworded SSO users must use change-password (which verifies the old
 * password) — refusing them here keeps this from becoming a bypass.
 */
export async function setInitialPassword(id: string, password: string): Promise<User> {
  validatePassword(password)
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === id)
  if (idx < 0) throw new Error("user not found")
  const target = f.users[idx]
  if (!target.oauthProvider)
    throw new Error("cannot set initial password for a local user")
  if (target.hash !== "" || target.salt !== "")
    throw new Error("password already set; use change-password")
  const { salt, hash } = await hashPassword(password)
  const updated: User = { ...target, salt, hash }
  const users = f.users.slice()
  users[idx] = updated
  await writeUsersFile({ users })
  return updated
}

/**
 * Remove a user from users.json. Does NOT touch personal/<id>/ on disk —
 * data is preserved for safety. Caller must guard against self-delete and
 * last-admin removal at the route layer (see /api/admin/users/:id).
 */
export async function deleteUser(id: string): Promise<boolean> {
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === id)
  if (idx < 0) return false
  const target = f.users[idx]
  if (target.role === "admin") {
    const adminCount = f.users.filter((u) => u.role === "admin").length
    if (adminCount <= 1) throw new Error("cannot delete the last admin")
  }
  const users = f.users.filter((u) => u.id !== id)
  await writeUsersFile({ users })
  // Drop any sessions belonging to this user so the deletion is immediate.
  for (const [token, uid] of sessions.entries()) {
    if (uid === id) sessions.delete(token)
  }
  await saveSessions()
  return true
}

/**
 * Find a user by their external OAuth identity (provider + oauthId pair).
 * Returns null if no such user exists.
 */
export async function findUserByOAuth(provider: string, oauthId: string): Promise<User | null> {
  const f = await readUsersFile()
  return f.users.find((u) => u.oauthProvider === provider && u.oauthId === oauthId) ?? null
}

/**
 * Create an account linked to an external OAuth identity.
 *
 * Security model: empty salt/hash means password login is intentionally
 * impossible for this account. Authentication is entirely delegated to the
 * external provider's `verify()` function, which MUST validate token freshness
 * and prevent replay attacks. loopat trusts the oauthId returned by verify()
 * unconditionally.
 *
 * The account starts as role:"member", status:"active" — activation is not
 * required because the external IdP has already authenticated the user.
 */
export async function createOAuthUser(input: {
  id: string
  oauthProvider: string
  oauthId: string
  email?: string
}): Promise<User> {
  if (!isValidUsername(input.id)) throw new Error("invalid username (lowercase a-z0-9_- , 1-32 chars, leading alnum)")
  if (!input.oauthProvider || !input.oauthId) throw new Error("oauthProvider and oauthId required")
  const f = await readUsersFile()
  if (f.users.some((u) => u.id === input.id)) throw new Error("username taken")
  const now = new Date().toISOString()
  const isFirst = f.users.length === 0
  const user: User = {
    id: input.id,
    salt: "",
    hash: "",
    role: isFirst ? "admin" : "member",
    status: "active",
    oauthProvider: input.oauthProvider,
    oauthId: input.oauthId,
    ...(input.email ? { email: input.email } : {}),
    createdAt: now,
    activatedAt: now,
  }
  await writeUsersFile({ users: [...f.users, user] })
  return user
}

/**
 * Persist a user's personalRepo URL. Used when the user filled it in after
 * registration (via the import dialog). Idempotent — no-op if the value is
 * unchanged.
 */
export async function setPersonalRepo(userId: string, repoUrl: string): Promise<User | null> {
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === userId)
  if (idx < 0) return null
  const personalRepo = sanitizePersonalRepoUrl(repoUrl)
  const updated = { ...f.users[idx], personalRepo: personalRepo || undefined }
  const users = f.users.slice()
  users[idx] = updated
  await writeUsersFile({ users })
  return updated
}

// ── Persistent sessions (disk-backed, survives restarts) ──

function sessionsPath(): string {
  return join(workspaceDir(), "sessions.json")
}

const sessions = new Map<string, string>() // token → userId

async function loadSessions(): Promise<void> {
  const path = sessionsPath()
  if (!existsSync(path)) return
  try {
    const raw = await readFile(path, "utf8")
    const data = JSON.parse(raw) as SessionsFile
    for (const [token, userId] of Object.entries(data.sessions ?? {})) {
      sessions.set(token, userId)
    }
  } catch {}
}

async function saveSessions(): Promise<void> {
  await mkdir(workspaceDir(), { recursive: true })
  const data: SessionsFile = { sessions: Object.fromEntries(sessions) }
  await writeFile(sessionsPath(), JSON.stringify(data, null, 2) + "\n").catch(() => {})
}

// Load sessions from disk at import time
loadSessions()

export function createSession(userId: string): string {
  const token = randomUUID()
  sessions.set(token, userId)
  saveSessions()
  return token
}

export function destroySession(token: string): void {
  sessions.delete(token)
  saveSessions()
}

export function lookupSession(token: string): string | null {
  return sessions.get(token) ?? null
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: COOKIE_MAX_AGE,
  })
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, COOKIE_NAME, { path: "/" })
}

export function getRequestUserId(c: Context): string | null {
  const token = getCookie(c, COOKIE_NAME)
  if (!token) return null
  return lookupSession(token)
}

/**
 * Hono middleware: requires a valid session cookie. Sets `userId` on context
 * for downstream handlers (`c.get("userId")`).
 */
export const requireAuth: MiddlewareHandler = async (c, next) => {
  const userId = getRequestUserId(c)
  if (!userId) return c.json({ error: "unauthorized" }, 401)
  c.set("userId", userId)
  await next()
}

/**
 * Hono middleware: requires the session user to be role:"admin".
 * Layer this *after* requireAuth (or on its own — it re-checks the cookie).
 */
export const requireAdmin: MiddlewareHandler = async (c, next) => {
  const userId = getRequestUserId(c)
  if (!userId) return c.json({ error: "unauthorized" }, 401)
  const user = await findUser(userId)
  if (!user || user.role !== "admin") return c.json({ error: "forbidden" }, 403)
  c.set("userId", userId)
  await next()
}
