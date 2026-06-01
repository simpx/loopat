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

export type UserRole = "admin" | "member"
export type UserStatus = "active" | "pending"

// Lifecycle of the platform-provisioned personal git repo. Decoupled from
// `personalRepo` so a user can have a manual personalRepo AND a managed one
// in flight (managed wins once ready and overwrites personalRepo).
//   none        — user never opted in (default for legacy users)
//   queued      — opt-in registered; worker will pick up
//   provisioning— worker actively creating repo / uploading deploy key
//   ready       — all steps done; managedRepo.url is set
//   failed      — one of the steps blew up; error stored, retry available
export type ManagedRepoState = "none" | "queued" | "provisioning" | "ready" | "failed"

export type ManagedRepoInfo = {
  state: ManagedRepoState
  url?: string
  error?: string
  deployKeyId?: string
  attempt: number
  updatedAt: string
  // Identity learned from the provider during provisioning. Optional —
  // only antcode validateUserToken populates these today. Used at import
  // finalize to seed .gitconfig in the personal vault so loops don't have
  // to ask the user for git user.name / user.email by hand.
  gitName?: string
  gitEmail?: string
}

export type User = {
  id: string
  salt: string
  hash: string
  role: UserRole
  status: UserStatus
  personalRepo?: string
  managedRepo?: ManagedRepoInfo
  createdAt: string
  activatedAt?: string
}

export type PublicUser = {
  id: string
  role: UserRole
  status: UserStatus
  personalRepo?: string
  managedRepo?: ManagedRepoInfo
  createdAt: string
  activatedAt?: string
}

function toPublic(u: User): PublicUser {
  return {
    id: u.id,
    role: u.role,
    status: u.status,
    personalRepo: u.personalRepo,
    managedRepo: u.managedRepo,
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
  cached = parsed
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
  if (!input.password || input.password.length < 1) throw new Error("password required")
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
    personalRepo: input.personalRepo?.trim() || undefined,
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
  if (!newPassword || newPassword.length < 1) throw new Error("password required")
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
 * Persist a user's personalRepo URL. Used when the user filled it in after
 * registration (via the import dialog). Idempotent — no-op if the value is
 * unchanged.
 */
export async function setPersonalRepo(userId: string, repoUrl: string): Promise<User | null> {
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === userId)
  if (idx < 0) return null
  const updated = { ...f.users[idx], personalRepo: repoUrl.trim() || undefined }
  const users = f.users.slice()
  users[idx] = updated
  await writeUsersFile({ users })
  return updated
}

/**
 * Merge a partial managed-repo state update onto the user record. Caller
 * passes only the fields it wants to change; `updatedAt` is auto-stamped.
 * The single mutation point lets the worker state-machine churn freely
 * without each step having to read-modify-write users.json by hand.
 */
export async function setManagedRepo(
  userId: string,
  patch: Partial<Omit<ManagedRepoInfo, "updatedAt">>,
): Promise<User | null> {
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === userId)
  if (idx < 0) return null
  const prev: ManagedRepoInfo = f.users[idx].managedRepo ?? {
    state: "none",
    attempt: 0,
    updatedAt: new Date().toISOString(),
  }
  const merged: ManagedRepoInfo = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
  }
  const updated: User = { ...f.users[idx], managedRepo: merged }
  const users = f.users.slice()
  users[idx] = updated
  await writeUsersFile({ users })
  return updated
}

/**
 * Drop the managedRepo field entirely so the user falls back to the manual
 * import flow. Used when a user wants to abandon a stuck provisioning
 * attempt (e.g. createRepo failed because the workspace group isn't set up
 * yet) and provide their own repo URL instead. Also clears personalRepo if
 * it was set to a managed URL — we don't want the UI to keep trying to
 * import from a repo that never got created.
 *
 * Idempotent: no-op when the user has no managedRepo.
 */
export async function clearManagedRepo(userId: string): Promise<User | null> {
  const f = await readUsersFile()
  const idx = f.users.findIndex((u) => u.id === userId)
  if (idx < 0) return null
  const cur = f.users[idx]
  if (!cur.managedRepo) return cur
  const managedUrl = cur.managedRepo.url
  const next: User = { ...cur }
  delete next.managedRepo
  if (managedUrl && next.personalRepo === managedUrl) {
    delete next.personalRepo
  }
  const users = f.users.slice()
  users[idx] = next
  await writeUsersFile({ users })
  return next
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
