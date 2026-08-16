import { join, dirname, resolve } from "node:path"
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, writeFile, stat, symlink, lstat, rm } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { existsSync, chmodSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import {
  loopsDir,
  loopDir,
  loopWorkdir,
  loopClaudeDir,
  loopContextDir,
  loopContextKnowledge,
  loopContextNotes,
  loopContextPersonal,
  loopContextRepos,
  loopMetaPath,
  workspaceDir,
  workspaceKnowledgeDir,
  workspaceNotesDir,
  workspaceReposDir,
  workspaceRepoDir,
  workspaceOriginsDir,
  workspaceOriginPath,
  workspaceContextKeyPath,
  personalDir,
  personalKnowledgeDir,
  personalNotesDir,
  personalReposDir,
  personalRepoDir,
  personalRepoCacheDir,
  personalRepoCacheRoot,
  personalVaultDir,
  uiNotesDir,
  personalMemoryDir,
  workspaceMemoryDir,
  hostDeployKeyPath,
  personalGitCryptKeyPath,
  onboardingDismissedPath,
  loopHistoryPath,
  loopChatHistoryPath,
  loopKindClaudePath,
} from "./paths"
import type { PersonalConfigDisk, RepoSpec } from "./config"
import { existsSync as existsSyncBase } from "node:fs"
import { clearPersonalCache, loadConfig, loadPersonalConfig, loadKnowledgeConfig, parseDefault, pickProvider, pickProviderBySource, readPersonalDiskRaw, savePersonalDisk, writeVaultEnv } from "./config"
import { findUser, setInitialPassword } from "./auth"
import { ensurePersonalKeypair } from "./personal-keys"
import { composeLoopClaudeConfig, writeLoopSettings } from "./compose"
import { getProvider, gitHostErrorMessage, type OnboardingView } from "./git-host"
import { loadExtensionProviders, resolveProviderId, resolveProvider } from "./providers" // also registers built-in providers
import { loadVaultEnvs } from "./vaults"
import { withSpan } from "./tracer"
import type { LoopCallerIdentityBinding } from "./caller-identity"

const execFileP = promisify(execFile)

/**
 * Stamp a commit identity into a repo for server-side commits into
 * personal/<user>/ — but only when the repo has none. We PRESERVE any existing
 * repo-local user.email/name: a repo's .git/config may already carry a
 * host-valid committer identity (e.g. an intranet email a git host's
 * pre-receive hook requires), persisted by an earlier sync or seeded at
 * onboarding. Overwriting it would break that user's pushes. When unset, fall
 * back to `loopat <loopat@local>` — fine for hosts that don't validate the
 * committer email (and for new repos created with that check relaxed). The
 * provider-specific identity/key wiring now lives in the git-host extension,
 * not here. Mirrors commitLocalChanges' preserve-author pattern.
 */
async function setCommitIdentity(repoDir: string): Promise<void> {
  try { await execFileP("git", ["-C", repoDir, "config", "user.email"]) }
  catch { await execFileP("git", ["-C", repoDir, "config", "user.email", "loopat@local"]) }
  try { await execFileP("git", ["-C", repoDir, "config", "user.name"]) }
  catch { await execFileP("git", ["-C", repoDir, "config", "user.name", "loopat"]) }
}

// Serialize async work by key. A loop's create + attach + close all touch the
// same per-user context dirs and worktrees nearly simultaneously; without this
// their git clone / worktree-add race and trip "destination already exists" /
// "'ui/<user>' is already checked out". Calls with the same key run strictly in
// sequence (a later caller sees the dir/worktree the earlier one created and
// takes the idempotent fast-path instead of re-cloning). Keys are bounded (per
// user, per worktree path), so the map doesn't grow unbounded.
const _keyedLocks = new Map<string, Promise<unknown>>()
function runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = _keyedLocks.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn) // run fn regardless of the previous call's outcome
  _keyedLocks.set(key, next.then(() => {}, () => {}))
  return next
}

export function withPersonalRepoLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return runExclusive(`personal:${userId}`, fn)
}

export type LoopMeta = {
  id: string
  title: string
  /**
   * Set true on the auto-name path; cleared (set false) the moment a user
   * renames the loop themselves. `maybeAutoName()` will only ever overwrite
   * a title when it sees `titleAuto !== false` AND `title === "untitled"`.
   * Three-state semantics: undefined = never auto-named; true = auto-named
   * (still rewritable if user hasn't touched it); false = user owns the title.
   */
  titleAuto?: boolean
  createdAt: string
  createdBy: string
  /**
   * Active driver. New loops set this to `createdBy` on creation. Legacy
   * loops created before drivers existed may omit it; callers should use
   * `effectiveDriver()` rather than reading this field directly.
   *
   * The driver is the user whose personal config (apiKey, vault, env) the
   * sandbox runs under, and the only user permitted to write (send messages,
   * change provider, write terminal, etc.). Non-driver users are read-only —
   * same set of writes blocked by `archived`. See request-for-drive flow.
   */
  driver?: string
  /**
   * Chronological log of driver assignments. First entry is creation time
   * (driver = createdBy). Each subsequent entry is a successful handoff via
   * POST /api/loops/:id/drive. Used by the chat UI to splice "driving by X
   * since <ts>" markers into the message timeline. Legacy loops may omit
   * this; on the next handoff a fresh history starts from there.
   */
  driverHistory?: Array<{ driver: string; since: string }>
  /**
   * RFD ("Request For Drive") state. When set, the current driver has
   * released control: the sandbox is torn down, and any authenticated user
   * may take over via POST /api/loops/:id/drive. Cleared when someone drives.
   */
  rfdRequestedAt?: string
  rfdRequestedBy?: string
  /**
   * One-shot flag written by POST /api/loops/:id/drive, consumed by the next
   * sendUserText. While set, the next user message is prefixed with a
   * handoff preamble so the model knows the user it's talking to has just
   * changed. Cleared atomically when consumed.
   */
  pendingDriverNote?: { from: string; to: string; at: string }
  /**
   * Immutable employee identity for a single-user loop. It is written only by
   * trusted server-side A2A/SSO paths and is reused by later Web or A2A turns.
   * A different asserted identity must create a different loop.
   */
  callerIdentity?: LoopCallerIdentityBinding
  repo?: string
  branch?: string
  /**
   * Context-setup problems captured at loop creation (e.g. the per-user
   * knowledge/notes clone failed — bad/again-missing key, no access). Surfaced
   * as a banner in the loop UI so the user isn't left with a silently-empty
   * context. Empty/absent = context set up cleanly.
   */
  contextWarnings?: string[]
  /** Commit each context component was materialized at — pass back to reproduce. */
  versions?: { personal: string | null; knowledge: string | null; notes: string | null }
  config?: {
    /**
     * Provider/model snapshot captured when the loop is created. Changing a
     * user's default later only affects subsequently-created loops; an
     * existing loop keeps this selection until it is explicitly changed via
     * the per-loop model picker.
     */
    default_model?: string
    default_model_source?: "personal" | "workspace"
    default_model_id?: string
    permission_mode?: string
    /**
     * Active profiles for this loop (post-2026-05 composition model).
     * Profiles live in `<LOOPAT_HOME>/context/profiles/<name>/`; each has a
     * profile.json (lists plugin specs) + sibling CLAUDE.md + optional
     * knowledge/. On spawn, loopat orchestrates `claude plugin install` for
     * the union of plugins, concats CLAUDE.mds, mounts knowledge.
     *
     * Order matters: CLAUDE.md fragments concat in declared order (later
     * shadows earlier). "base" profile is always implicit if present, even
     * when this list is empty. Personal CLAUDE.md appends last.
     *
     * Empty / undefined = no profile-driven plugins, base CLAUDE.md only
     * (if it exists), personal CLAUDE.md only. CC still runs.
     *
     * See docs/composition.md.
     */
    profiles?: string[]
    /**
     * Vault selected for this loop. The named vault under
     * `personal/<user>/.loopat/vaults/<vault>/` provides this loop's
     * credentials at runtime. Default: "default". The act of choosing here
     * is the security boundary — other vaults are not exposed inside the
     * sandbox. Set to null only by very old loops created before vaults
     * existed; bwrap treats absent/null as "default" for backward compat.
     */
    vault?: string
    /**
     * Admin-only flag: bind the entire LOOPAT_HOME/loops/ tree read-only
     * at /loopat/loops/ so this loop can read every other loop's chat
     * history, workdir, meta, etc. — for cross-loop distill. Granted only
     * to admins at create time; cannot be toggled later.
     *
     * Privacy note: this exposes other users' chats and workdirs to the
     * driver of this loop. Don't ship a UI that lets non-admins flip it.
     */
    mount_all_loops?: boolean
    /**
     * Per-loop runtime environment supplied by the v1 create-loop API.
     * Values are injected into SDK and terminal `podman exec` processes for
     * this loop only. They are intentionally separate from top-level
     * metadata, which is caller-visible bookkeeping and not exposed to the
     * sandbox.
     */
    runtime_env?: Record<string, string>
    /** Session-scoped goal set via /goal. Displayed in UI and injected into the system prompt. */
    goal?: string
    goalSetAt?: string
    goalStatus?: "active" | "completed"
  }
  /**
   * Archive = "hide + read-only". Hidden from default list, all writes
   * (sendUserText / clear / setProvider / writeTerm / answerQuestions /
   * vault writes) reject. Reads stay open (attach, history, files, term
   * view). Lossless — `unarchive` flips back. See docs/design notes.
   */
  archived?: boolean
  archivedAt?: string
  /**
   * Free-form key/value metadata attached by the caller of the v1 Loop API.
   * Not interpreted by loopat; not exposed to the sandbox. Used by external
   * integrations (e.g. a bot framework storing "slack_thread: C123:1234").
   * Capped at 16 KB JSON-serialized.
   */
  metadata?: Record<string, unknown>
  /**
    * If true, this loop's chat (and only the chat) is readable by anonymous
    * visitors at `/share/:id`. Everything else (workspace, files, kanban, ...)
    * still requires auth. Only the loop's `createdBy` may toggle it.
    */
  public?: boolean
  publicAt?: string
  /**
   * Workspace serve config. When shareEnabled, the loop's workdir is accessible
   * via one of three modes:
   *
   *  - "static"    — serve container streams workdir files via subdomain
   *  - "port"      — serve container HTTP-proxies to sharePort via subdomain
   *  - "direct"    — port-proxy container TCP/UDP-relays a fixed external
   *                  port (shareExternalPort) to sharePort
   *  - "ephemeral" — the loop container itself publishes sharePort via
   *                  `-p :<sharePort>`, kernel-assigned host port that
   *                  changes on every container restart. No port-proxy.
   *                  Read the current host port via `podman port`.
   */
  shareEnabled?: boolean
  shareMode?: "static" | "port" | "ephemeral"
  shareAlias?: string
  sharePort?: number
  /** External port for direct TCP/UDP access (see port-proxy). */
  shareExternalPort?: number
  /** Protocol for shareExternalPort: "tcp" (default), "udp", or "static". */
  shareProtocol?: "tcp" | "udp" | "static"
  /**
   * Set when the loop was spawned from a chat conversation. The snapshot of
   * the chat history is at loops/<id>/context/chat/<convId>.jsonl (mounted as
   * /loopat/context/chat/<convId>.jsonl inside the sandbox).
   */
  seededFrom?: {
    kind: "chat"
    convId: string
    messageCount: number
    snapshotAt: string
  }
  /**
   * Last metadata received from the external runtime gateway. Written by
   * `recordExternalMeta` on each turn so the UI / admin can see which
   * external platform and user this loop serves. Only present on loops
   * created via the gateway SSE API.
   */
  lastExternalMeta?: {
    source: string | null
    userId: string | null
    metadata: Record<string, unknown> | null
    traceId: string | null
    at: string
  }
}

const PERSONAL_MEMORY_INDEX_STUB = `# Personal memory index

Each line points at a memory file in this directory. Maintained by Claude.

`

const TEAM_MEMORY_INDEX_STUB = `# Team memory index

Cross-loop, cross-user memory shared via the notes git repo. One line per entry.
Promote here only when the insight is workspace-wide (a convention, an
operational fact, a non-obvious gotcha). Routine observations belong in
\`/loopat/context/personal/memory/\` instead.

`

/**
 * Who is currently driving this loop — `meta.driver` if set, else the
 * creator. Use this everywhere "whose credentials/permissions" matters.
 * Reserve direct `meta.createdBy` reads for "who owns this loop forever"
 * (archive, public toggle).
 */
export function effectiveDriver(meta: { createdBy: string; driver?: string }): string {
  return meta.driver ?? meta.createdBy
}

export function isDriver(meta: { createdBy: string; driver?: string }, userId: string): boolean {
  return effectiveDriver(meta) === userId
}

/**
 * Derive the ephemeral `-p` set to pass into the loop's container at create
 * time. Returns an empty list unless the loop is in "ephemeral" share mode
 * with a valid internal port. Static mode and the legacy "port"/"direct"
 * modes don't touch the loop container's own port mappings (they go via
 * the serve / port-proxy containers instead).
 */
export function loopEphemeralPorts(
  meta: Pick<LoopMeta, "shareEnabled" | "shareMode" | "sharePort" | "shareProtocol">,
): { internalPort: number; protocol?: "tcp" | "udp" }[] {
  if (!meta.shareEnabled || meta.shareMode !== "ephemeral" || !meta.sharePort) return []
  const proto = meta.shareProtocol === "udp" ? "udp" : "tcp"
  return [{ internalPort: meta.sharePort, protocol: proto }]
}

async function gitInitIfMissing(dir: string) {
  if (existsSyncBase(join(dir, ".git"))) return
  try {
    await execFileP("git", ["-C", dir, "init", "-q", "-b", "main"])
  } catch (e: any) {
    console.warn(`[loopat] git init failed for ${dir}: ${e?.message ?? e}`)
  }
}

async function isEmptyOrMissing(dir: string): Promise<boolean> {
  if (!existsSyncBase(dir)) return true
  try {
    const names = await readdir(dir)
    return names.length === 0
  } catch {
    return true
  }
}

/**
 * Materialize a context repo (knowledge / notes) with an `origin` to pull/push.
 * Remote backend: clone the configured git url. Local backend (no url): loopat
 * hosts the remote itself — a bare repo at origins/<name>.git becomes `origin`
 * (docs/context-flow.md "solo"). Either way the working dir ends up a git repo
 * with `origin` set, so the symmetric pull/push model just works.
 */
async function ensureContextRepo(dir: string, name: string, url?: string): Promise<void> {
  if (url && (await isEmptyOrMissing(dir))) {
    try {
      try { await rm(dir, { recursive: true, force: true }) } catch {}
      await mkdir(join(dir, ".."), { recursive: true })
      await execFileP("git", ["clone", "--", url, dir])
      console.log(`[loopat] cloned ${url} → ${dir}`)
      return
    } catch (e: any) {
      // The WORKSPACE-DEFAULT context clone uses the host's bare ssh — it has
      // no per-user vault key, so a private ssh:// URL here is EXPECTED to fail
      // `Permission denied (publickey)`. This is a bootstrap display mirror only
      // (loops use the per-user path with the vault key, see ensureUserContext),
      // so we fall back to a local origin. Log at info, and DON'T echo the raw
      // "Permission denied (publickey)" — it gets mistaken for a loop-auth bug.
      console.log(`[loopat] workspace-default ${name} not cloned over ssh (no host credential for ${url}) — using local origin (loops use the per-user vault key, unaffected)`)
    }
  }
  // Local backend: loopat-hosted bare origin.
  const bare = workspaceOriginPath(name)
  if (!existsSyncBase(join(bare, "HEAD"))) {
    await mkdir(workspaceOriginsDir(), { recursive: true })
    try {
      await execFileP("git", ["init", "--bare", "-b", "main", bare])
    } catch (e: any) {
      console.warn(`[loopat] bare init failed (${bare}): ${e?.message ?? e}`)
    }
  }
  if (await isEmptyOrMissing(dir)) {
    try { await rm(dir, { recursive: true, force: true }) } catch {}
    await mkdir(join(dir, ".."), { recursive: true })
    try {
      await execFileP("git", ["clone", "--", bare, dir])
    } catch {
      await mkdir(dir, { recursive: true })
      await execFileP("git", ["-C", dir, "init", "-q", "-b", "main"]).catch(() => {})
      await execFileP("git", ["-C", dir, "remote", "add", "origin", bare]).catch(() => {})
    }
  } else if (existsSyncBase(join(dir, ".git"))) {
    const hasOrigin = await execFileP("git", ["-C", dir, "remote", "get-url", "origin"]).then(() => true).catch(() => false)
    if (!hasOrigin) await execFileP("git", ["-C", dir, "remote", "add", "origin", bare]).catch(() => {})
  } else {
    // non-empty dir that isn't a git repo yet (e.g. a freshly-scaffolded
    // personal/) → init in place and point it at the local bare origin.
    await execFileP("git", ["-C", dir, "init", "-q", "-b", "main"]).catch(() => {})
    await execFileP("git", ["-C", dir, "remote", "add", "origin", bare]).catch(() => {})
  }
}

/**
 * The personal repo is self-describing: its `.loopat/config.json` declares the
 * authoritative kn/notes remotes, and a loop connects to them with the user's
 * OWN key from the selected vault (`vaults/<vault>/mounts/home/.ssh/id_ed25519`), not
 * the host's ssh. Called at loop creation, which has the user + vault in hand.
 *
 * The startup clone (driven by host config.json) stays as a display mirror;
 * here the personal-declared url wins and becomes the context repo's origin.
 *
 * It sets the origin, fetches with the vault key (host-side), AND persists a
 * `core.sshCommand` pointing at the vault key's SANDBOX path so the AI's
 * promote (git push from inside the sandbox) authenticates as the user with no
 * interactive host-key prompt. Host-side git overrides that config via
 * GIT_SSH_COMMAND (env beats config), so the sandbox path is never used here.
 */
/** Per-component git ref controlling context freshness. "HEAD" = local cache
 *  (no fetch, fast); "origin/HEAD" = remote default (fetch); sha/tag = snapshot. */
export type ContextRefs = { personal?: string; knowledge?: string; notes?: string }

export function ensureUserContext(user: string, vault: string = "default", refs?: ContextRefs): Promise<string[]> {
  // Serialize per (user, vault) so concurrent loop create/attach/close don't
  // race on the same clone targets (see runExclusive).
  return runExclusive(`ctx:${user}:${vault}`, () => _ensureUserContext(user, vault, refs))
}
// Keyless users fall back to the workspace team-context key (if ops installed
// one) for the SHARED context repos. Read-only by convention; never used for
// user repos or pushes — those still require the user's own vault key.
function teamContextSshCommand(): string | null {
  const key = workspaceContextKeyPath()
  if (!existsSyncBase(key)) return null
  try { chmodSync(key, 0o600) } catch {}
  return `ssh -F /dev/null -i ${key} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null`
}

// ── Git URL normalization for repo identity comparison ──
function normalizeGitUrl(u: string): string {
  return u
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/\.git$/, "")
    .toLowerCase()
}

function isDifferentRepo(a: string, b: string): boolean {
  return normalizeGitUrl(a) !== normalizeGitUrl(b)
}

async function _ensureUserContext(user: string, vault: string, refs?: ContextRefs): Promise<string[]> {
  return withSpan("_ensureUserContext", async (span) => {
  span.setAttribute("user", user)
  const errors: string[] = []
  const cfg = await loadPersonalConfig(user, vault)
  // knowledge/notes clone with the user's vault key; if the vault has no key
  // (clone would run keyless and die at host-key verification), fall back to
  // the workspace team-context key so the shared knowledge base still works.
  const userSshCmd = userHasSshKey(user, vault) ? sshCommandForUser(user, vault) : (teamContextSshCommand() ?? sshCommandForUser(user, vault))
  const sshEnv = { ...process.env, GIT_SSH_COMMAND: userSshCmd }
  // Clone-or-sync a PER-USER context main repo from `url` with the vault key.
  // STRICT for most repos: personal wins even when empty — an empty url means
  // the dir is REMOVED so the loop sees nothing. Exception: knowledge.git falls
  // back to workspace config when personal config has no knowledge field at all
  // (legacy upgrade path). Returns whether the repo exists afterwards.
  const ensurePerUserRepo = async (dir: string, url: string | undefined, label: string, ref?: string): Promise<boolean> => {
    if (!url) {
      try { await rm(dir, { recursive: true, force: true }) } catch {}
      return false
    }
    if (existsSyncBase(join(dir, ".git"))) {
      // ① 获取当前 remote URL
      const currentUrl = await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
        .then(r => r.stdout.trim())
        .catch(() => "")

      // ② 对比配置的 URL
      if (currentUrl && url && isDifferentRepo(currentUrl, url)) {
        // 不同仓库 → rm + clone
        try { await rm(dir, { recursive: true, force: true }) } catch {}
        await mkdir(join(dir, ".."), { recursive: true })
        try {
          await execFileP("git", ["clone", "--", url, dir], { env: sshEnv, timeout: 60_000 })
          console.log(`[loopat] re-cloned ${label}: ${currentUrl} → ${url}`)
        } catch (e: any) {
          const lines = (e?.stderr ?? e?.message ?? String(e)).toString().split("\n").map((s: string) => s.trim()).filter(Boolean)
          const reason = lines.find((l: string) => /permission denied|fatal:|not found|could not read|access denied|authentication failed|host key/i.test(l)) ?? lines.pop() ?? "clone failed"
          console.warn(`[loopat] per-user context re-clone failed (${url}): ${e?.stderr ?? e?.message ?? e}`)
          errors.push(`${label}: couldn't re-clone ${url} — ${reason}`)
          return false
        }
      } else {
        // 同仓库或 URL 未变 → set-url
        const has = await execFileP("git", ["-C", dir, "remote", "get-url", "origin"]).then(() => true).catch(() => false)
        await execFileP("git", ["-C", dir, "remote", has ? "set-url" : "add", "origin", url]).catch(() => {})
      }
    } else {
      try { await rm(dir, { recursive: true, force: true }) } catch {}
      await mkdir(join(dir, ".."), { recursive: true })
      try {
        await execFileP("git", ["clone", "--", url, dir], { env: sshEnv, timeout: 60_000 })
        console.log(`[loopat] cloned per-user context ${url} → ${dir}`)
      } catch (e: any) {
        // Concise reason for the UI warning: prefer the meaningful failure line
        // (e.g. "Permission denied (publickey)") over git's trailing boilerplate
        // ("…and the repository exists."), which reads as a false all-clear.
        const lines = (e?.stderr ?? e?.message ?? String(e)).toString().split("\n").map((s: string) => s.trim()).filter(Boolean)
        const reason = lines.find((l: string) => /permission denied|fatal:|not found|could not read|access denied|authentication failed|host key/i.test(l)) ?? lines.pop() ?? "clone failed"
        console.warn(`[loopat] per-user context clone failed (${url}): ${e?.stderr ?? e?.message ?? e}`)
        errors.push(`${label}: couldn't clone ${url} — ${reason}`)
        return false
      }
    }
    // No core.sshCommand override: inside the sandbox the vault's .ssh is mounted
    // at $HOME/.ssh, so the AI's `git push` resolves the standard-named key +
    // config on its own (follow ssh standard, don't special-case). Host-side ops
    // here use GIT_SSH_COMMAND (sshEnv).
    // Fetch only when this component wants newer than local (origin/HEAD or a
    // pinned ref absent locally). "HEAD" = use the cache as-is → skip the 1-2s.
    if (ref && ref !== "HEAD") {
      await execFileP("git", ["-C", dir, "fetch", "--quiet", "origin"], { env: sshEnv, timeout: 30_000 }).catch(() => {})
    }
    return true
  }
  // knowledge is the entry pointer (personal-declared url); clone it first, then
  // read ITS .loopat/config.json for the notes remote. The repo roster is
  // personal (cfg.repos), no longer inside the knowledge repo.
  // Legacy upgrade path: if personal config has no knowledge field at all,
  // fall back to workspace config. An explicit empty string (knowledge.git: "")
  // means the user opted out — do NOT fall back in that case.
  let knowledgeGit = cfg.knowledge?.git
  if (cfg.knowledge === undefined) {
    const wsCfg = await loadConfig()
    knowledgeGit = wsCfg.knowledge?.git || undefined
  }
  const hasKnowledge = await ensurePerUserRepo(personalKnowledgeDir(user), knowledgeGit, "knowledge", refs?.knowledge)
  const kcfg = hasKnowledge ? await loadKnowledgeConfig(user) : { notes: undefined }
  await ensurePerUserRepo(personalNotesDir(user), kcfg.notes?.git, "notes", refs?.notes)
  await writeReposManifest(personalReposDir(user), cfg.repos ?? [])
  if (errors.length) span.setAttribute("context.errors", errors.length)
  return errors
  }) // end withSpan
}

/**
 * Repos are clone-on-demand — they can be large, so we don't pre-clone the
 * whole set. Instead write a manifest (REPOS.md) listing the full roster, and
 * clone a repo only when it's actually needed. Per docs/context-flow.md the AI
 * can also clone any listed repo by hand into context/repos/<name>.
 */
async function writeReposManifest(reposDir: string, specs: RepoSpec[]) {
  await mkdir(reposDir, { recursive: true })
  const body = [
    "# repos — clone on demand",
    "",
    "Full roster below. Only already-cloned repos exist as subdirectories;",
    "clone any other on demand: `git clone <git> /loopat/context/repos/<name>`.",
    "",
    ...specs.filter((r) => r?.name && r?.git).map((r) => `- **${r.name}** — \`${r.git}\``),
    "",
  ].join("\n")
  await writeFile(join(reposDir, "REPOS.md"), body)
}

/**
 * Clone a single registered repo if it isn't present yet. Returns whether the
 * repo dir exists afterwards. Used by loop creation and any on-demand path.
 */
async function ensureRepoMirror(user: string, name: string, sshCommand?: string): Promise<string | null> {
  return withSpan("ensureRepoMirror", async (span) => {
  span.setAttribute("repo.name", name)
  const pcfg = await loadPersonalConfig(user)
  const spec = pcfg.repos?.find((r) => r.name === name)
  if (!spec?.git) return null
  const dir = personalRepoCacheDir(user, name)
  const env = sshCommand ? { ...process.env, GIT_SSH_COMMAND: sshCommand } : process.env
  // Pin the STANDARD fetch refspec (default branch → refs/remotes/origin/<def>)
  // so worktrees off this mirror get an ordinary `origin/<def>` tracking ref —
  // `git rebase origin/<def>`, `git status` ahead/behind, `git log origin/<def>`
  // all work as in any normal clone. Self-healing: re-assert it on EVERY ensure
  // (incl. caches pinned by the old non-standard `+…:refs/heads/<def>` refspec),
  // then fetch so the standard ref materializes.
  const assertStandardRefspec = async () => {
    const def = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
      .then((r) => r.stdout.trim()).catch(() => "")
    if (def) {
      await execFileP("git", ["-C", dir, "config", "remote.origin.fetch", `+refs/heads/${def}:refs/remotes/origin/${def}`]).catch(() => {})
    }
  }
  // Already mirrored → re-assert the standard refspec, then fetch (incremental,
  // fast). HEAD presence == bare repo.
  if (existsSyncBase(join(dir, "HEAD"))) {
    span.setAttribute("repo.mirror.action", "fetch")
    await assertStandardRefspec()
    await execFileP("git", ["-C", dir, "fetch", "--quiet", "origin"], { env, timeout: 60_000 }).catch(() => {})
    return dir
  }
  try {
    await mkdir(personalRepoCacheRoot(user), { recursive: true })
    // Bare mirror (depth 1): smallest transfer, no working tree. Loop workdirs
    // are `git worktree add`'d off this; their pushes go straight to origin; this
    // mirror only ever fetches. So the FIRST loop on a repo clones once (seconds
    // with depth=1) and every later loop is just fetch + worktree (instant).
    // --depth=1 implies --single-branch, so this mirrors ONLY the default branch
    // at depth 1 (small + fast: ~tens of MB, not the whole history of every branch).
    try {
      await execFileP("git", ["clone", "--bare", "--depth=1", "--", spec.git, dir], { env, timeout: 180_000 })
    } catch {
      // Fall back to a non-shallow bare clone if depth=1 is rejected.
      try { await rm(dir, { recursive: true, force: true }) } catch {}
      await execFileP("git", ["clone", "--bare", "--single-branch", "--", spec.git, dir], { env, timeout: 300_000 })
    }
    // A bare clone sets NO fetch refspec, so `git fetch origin` wouldn't advance
    // any ref. Pin the STANDARD one for JUST the default branch
    // (+refs/heads/<def>:refs/remotes/origin/<def>) so worktrees off this mirror
    // get an ordinary `origin/<def>` tracking ref — and the mirror stays small.
    await assertStandardRefspec()
    // Materialize refs/remotes/origin/<def> now (the clone only wrote
    // refs/heads/<def>), so the very first worktree already tracks origin.
    await execFileP("git", ["-C", dir, "fetch", "--quiet", "origin"], { env, timeout: 60_000 }).catch(() => {})
    span.setAttribute("repo.mirror.action", "cloned")
    console.log(`[loopat] mirrored ${spec.git} → ${dir}`)
    return dir
  } catch (e: any) {
    console.warn(`[loopat] repo mirror failed (${spec.git}): ${e?.stderr ?? e?.message ?? e}`)
    return null
  }
  }) // end withSpan
}

function repoNotFoundError(names: string[]): Error {
  const formattedNames = names.map((name) => JSON.stringify(name)).join(", ")
  return new Error(`repo ${formattedNames} not found / clone failed`)
}

export async function ensureWorkspaceDirs() {
  await mkdir(workspaceDir(), { recursive: true })
  await mkdir(loopsDir(), { recursive: true })
  await mkdir(workspaceReposDir(), { recursive: true })

  // WORKSPACE-DEFAULT clone (bootstrap display + seed source only — loops use the
  // per-user knowledge/notes, see ensureUserContext). knowledge is the entry
  // pointer; clone it, then read its .loopat/config.json for notes + repo roster.
  const cfg = await loadConfig()
  await ensureContextRepo(workspaceKnowledgeDir(), "knowledge", cfg.knowledge?.git || undefined)
  const kcfg = await loadKnowledgeConfig()
  await ensureContextRepo(workspaceNotesDir(), "notes", kcfg.notes?.git || undefined)
  // The repo roster is per-user (PersonalConfig.repos); there is no
  // workspace-default roster, so the workspace repos manifest is empty.
  await writeReposManifest(workspaceReposDir(), [])

  // workspace memory dir + stub
  const tm = workspaceMemoryDir()
  await mkdir(tm, { recursive: true })
  const tmIdx = `${tm}/MEMORY.md`
  if (!existsSyncBase(tmIdx)) await writeFile(tmIdx, TEAM_MEMORY_INDEX_STUB)

  // knowledge / notes are already git repos with `origin` (ensureContextRepo).

}

/**
 * Settings "refresh": pull the workspace knowledge MIRROR up to its origin so
 * getTiers (/api/tiers, which reads the workspace knowledge worktree) reflects
 * profiles added elsewhere — another instance, a loop promote, or a direct push
 * to the knowledge repo. The mirror is otherwise only cloned once at bootstrap
 * (ensureContextRepo) and never re-fetched, so /api/tiers goes stale.
 *
 * Best-effort and dirty-tree-safe. Profiles are written straight into the
 * worktree and NOT committed by the app (createProfile/updateProfile just write
 * files), so an admin may have uncommitted edits in flight. We fetch (with the
 * team-context key when present, else host default) and ff-only merge; if ff
 * can't apply (local commits, or a dirty worktree git would overwrite) we hold
 * back rather than reset/rebase, never destroying unsaved edits. A missing
 * origin / non-git mirror (local-only backend) is a no-op success.
 */
export async function refreshWorkspaceKnowledge(): Promise<{
  ok: boolean
  updated: boolean
  behind: number
  note?: string
}> {
  const dir = workspaceKnowledgeDir()
  if (!existsSyncBase(join(dir, ".git"))) return { ok: true, updated: false, behind: 0, note: "not a git repo" }
  const hasOrigin = await execFileP("git", ["-C", dir, "remote", "get-url", "origin"]).then(() => true).catch(() => false)
  if (!hasOrigin) return { ok: true, updated: false, behind: 0, note: "no origin" }

  const branch = await remoteDefaultBranch(dir)
  const teamSsh = teamContextSshCommand()
  const fetchEnv: Record<string, string> = { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  if (teamSsh) fetchEnv.GIT_SSH_COMMAND = teamSsh
  try {
    await execFileP("git", ["-C", dir, "fetch", "--quiet", "origin"], { env: fetchEnv, timeout: 30_000 })
  } catch (e: any) {
    return { ok: false, updated: false, behind: 0, note: `fetch failed: ${e?.stderr ?? e?.message ?? e}` }
  }

  // No upstream branch yet → nothing to pull.
  const hasUpstream = await execFileP("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `origin/${branch}`])
    .then(() => true).catch(() => false)
  if (!hasUpstream) return { ok: true, updated: false, behind: 0 }

  let behind = 0
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "rev-list", "--count", `HEAD..origin/${branch}`])
    behind = parseInt(stdout.trim(), 10) || 0
  } catch {}
  if (behind === 0) return { ok: true, updated: false, behind: 0 }

  // ff-only only: the mirror should track origin linearly. If it can't fast-
  // forward (local commits, or a dirty worktree git would overwrite), hold back
  // — we must never reset/rebase away an admin's uncommitted profile edits.
  try {
    await execFileP("git", ["-C", dir, "merge", "--ff-only", `origin/${branch}`], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    })
    return { ok: true, updated: true, behind }
  } catch {
    return { ok: true, updated: false, behind, note: "local edits held back — ff-only skipped" }
  }
}

/**
 * Provision a freshly-registered user's personal/ tree. NEVER clones the
 * user's remote repo here — the server has no credentials for private repos
 * at register time. We:
 *   1. mkdir + `git init` an empty personal/<user>/
 *   2. seed `memory/MEMORY.md` so SDK auto-recall sees something
 *   3. generate a loopat-managed ed25519 keypair under
 *      `host-secrets/<user>/deploy-key` (deploy-key flow, host-only)
 *
 * If `personalRepo` was given at register, the user goes through a separate
 * confirm step (see `importPersonalFromRepo`) AFTER they paste the public key
 * as a deploy key on the remote.
 *
 * Returns the public key so the UI can show it.
 */
export async function provisionUserPersonal(userId: string): Promise<{ publicKey: string | null }> {
  const dir = personalDir(userId)
  await mkdir(dir, { recursive: true })

  const pm = personalMemoryDir(userId)
  await mkdir(pm, { recursive: true })
  const pmIdx = `${pm}/MEMORY.md`
  if (!existsSyncBase(pmIdx)) await writeFile(pmIdx, PERSONAL_MEMORY_INDEX_STUB)

  // personal gets a loopat-hosted bare origin too (local backend), so its
  // promote is `push origin` like every other context repo. A later import of
  // the user's own remote repo (importPersonalFromRepo) replaces this origin.
  await ensureContextRepo(dir, `personal-${userId}`, undefined)

  const { publicKey } = await ensurePersonalKeypair(userId)
  return { publicKey }
}

/**
 * Provider-agnostic personal onboarding (docs/identity.md integration contract).
 * Uses a host-side credential (token, never enters a sandbox) via the selected
 * GitHostProvider to create the personal repo + register the deploy key, then
 * reuses importPersonalFromRepo to clone + handle git-crypt (empty repo →
 * auto-init and return the generated key; existing → needsCryptKey).
 *
 * The token only *sets things up*; runtime git uses the deploy key / vault.
 * `provider` selects the git platform (default "github"); add platforms by
 * implementing GitHostProvider (see git-host.ts / providers.ts).
 */
export async function setupPersonalViaProvider(opts: {
  userId: string
  provider?: string
  token: string
  baseUrl?: string
  repoName: string
  cryptKey?: string
}): Promise<
  | { ok: true; repo: string; repoUrl: string; created: boolean; autoInitialized?: boolean; cryptKey?: string }
  | { ok: false; error: string; needsCryptKey?: boolean }
> {
  await loadExtensionProviders() // ensure external (internal-platform) providers are registered
  const provider = getProvider(await resolveProviderId(opts.provider))
  if (!provider) return { ok: false, error: `unknown git host provider: ${opts.provider}` }
  const cred = { token: opts.token, baseUrl: opts.baseUrl }

  let login: string
  let email: string | undefined
  try {
    const auth = await provider.authenticate(cred)
    login = auth.login
    email = auth.email
  } catch (e: any) {
    return { ok: false, error: `${provider.id} auth failed: ${e?.message ?? e}` }
  }

  let repo: { url: string; created: boolean }
  try {
    repo = await provider.ensureRepo(cred, opts.repoName, { private: true })
  } catch (e: any) {
    return { ok: false, error: gitHostErrorMessage(e, "ensure repo failed") }
  }

  // Set up git auth per the provider's mode.
  let cloneUrl = repo.url
  if (provider.gitAuthMode === "ssh-deploy-key") {
    // GitHub-style: register a loopat-generated deploy key; git clones via ssh.
    const { publicKey } = await ensurePersonalKeypair(opts.userId)
    if (publicKey && provider.registerDeployKey) {
      try {
        await provider.registerDeployKey(cred, { owner: login, name: opts.repoName }, `loopat:${opts.userId}`, publicKey, false)
      } catch (e: any) {
        return { ok: false, error: `register deploy key failed: ${e?.message ?? e}` }
      }
    }
  } else {
    // https-token git: https://<login>:<token>@host/path — GitLab/Code use the
    // username + private_token as basic auth (GitHub PAT works the same way).
    // Normalize http→https. (MVP: the token lands in the worktree's .git/config —
    // fine for a private, user-owned personal repo; a credential-helper pass can
    // harden it later.)
    cloneUrl = repo.url.replace(
      /^https?:\/\//,
      `https://${encodeURIComponent(login)}:${encodeURIComponent(opts.token)}@`,
    )
  }

  // Clone + git-crypt via the existing import path (commit author from the
  // platform identity — some hosts reject non-corporate emails).
  // Internal-setup hook (optional): the provider may seed default files into
  // the fresh repo (provider configs, ssh keys, …). Only fires on auto-init.
  const seed = provider.seedDefaults
    ? (repoDir: string) =>
        provider.seedDefaults!({
          repoDir,
          vaultDir: join(repoDir, ".loopat", "vaults", "default"),
          userId: opts.userId,
          login,
          // A5: pass the provisioning token so the provider can do host-side
          // registration (e.g. register an ssh public key). loopat does not
          // interpret the token — it just threads it through.
          token: opts.token,
        })
    : undefined
  const imp = await importPersonalFromRepo(opts.userId, cloneUrl, opts.cryptKey, { name: login, email }, seed)
  if (!imp.ok) return { ok: false, error: imp.error, needsCryptKey: imp.needsCryptKey }
  return {
    ok: true,
    repo: `${login}/${opts.repoName}`,
    repoUrl: repo.url,
    created: repo.created,
    autoInitialized: imp.autoInitialized,
    cryptKey: imp.cryptKey,
  }
}

/** Back-compat thin wrapper — GitHub is just the default provider. */
export async function setupPersonalViaGithub(opts: {
  userId: string
  token: string
  repoName: string
  baseUrl?: string
  cryptKey?: string
}) {
  return setupPersonalViaProvider({ ...opts, provider: "github" })
}

/** List the user's repos via a provider (onboarding picker), "personal"-named
 *  first. Empty when the provider can't list or the call fails. */
export async function listPersonalReposViaProvider(opts: {
  provider?: string
  token: string
  baseUrl?: string
}): Promise<{ name: string; path: string }[]> {
  await loadExtensionProviders()
  const provider = getProvider(await resolveProviderId(opts.provider))
  if (!provider?.listRepos) return []
  let repos: { name: string; path: string }[]
  try {
    repos = await provider.listRepos({ token: opts.token, baseUrl: opts.baseUrl })
  } catch {
    return []
  }
  return repos.sort((a, b) => (b.name.includes("personal") ? 1 : 0) - (a.name.includes("personal") ? 1 : 0))
}

/** Validate a token by authenticating it against the provider. The onboarding
 *  picker calls this to fail fast on a bad token instead of silently showing
 *  an empty repo list. */
export async function authenticateViaProvider(opts: {
  provider?: string
  token: string
  baseUrl?: string
}): Promise<{ ok: true; login: string } | { ok: false; error: string }> {
  await loadExtensionProviders()
  const provider = getProvider(await resolveProviderId(opts.provider))
  if (!provider) return { ok: false, error: `unknown git host provider: ${opts.provider}` }
  try {
    const auth = await provider.authenticate({ token: opts.token, baseUrl: opts.baseUrl })
    return { ok: true, login: auth.login }
  } catch (e: any) {
    return { ok: false, error: `${provider.id} auth failed: ${e?.message ?? e}` }
  }
}

/** The provider's optional token-help hint (URL/text), for the onboarding UI. */
export async function providerTokenHelp(providerId?: string): Promise<string | null> {
  await loadExtensionProviders()
  return getProvider(await resolveProviderId(providerId))?.tokenHelp ?? null
}

export type OnboardingStatus = {
  /** Does the active provider implement onboarding at all? (false → no gate) */
  gated: boolean
} & OnboardingView

/** Resolve the active provider's current onboarding view (done, or next form).
 *  The provider owns the whole flow; loopat just feeds it context. */
async function onboardingView(userId: string, vault: string): Promise<OnboardingStatus> {
  // Step 0 (provider-agnostic, core-owned): SSO accounts are created with empty
  // salt/hash (createOAuthUser), so verifyPassword always fails — locking them
  // out of git-crypt export / personal-repo delete. Force a one-time password
  // setup as the FIRST onboarding step. Placed before the dismissed-marker
  // short-circuit so a stale dismiss can't bypass it, and before provider
  // resolution since this gate has nothing to do with the git host.
  const account = await findUser(userId)
  if (account?.oauthProvider && account.hash === "") {
    return {
      gated: true,
      done: false,
      show: {
        kind: "form",
        title: "设置账户密码",
        description:
          `你通过 ${account.oauthProvider} 登录，账户还没有密码。请设置一个 —— ` +
          `它用于导出 git-crypt 密钥、删除个人仓库等敏感操作` +
          `（你的用户名是 ${userId}，设置后也可用「用户名+密码」登录）。`,
        submitLabel: "保存密码",
        fields: [
          { name: "password", label: "新密码", type: "password", action: "set-password" },
        ],
      },
    }
  }
  // User dismissed the onboarding gate → skip all provider checks.
  if (existsSync(onboardingDismissedPath(userId))) return { gated: false, done: true }
  const provider = await resolveProvider()
  if (!provider?.onboarding) return { gated: false, done: true }
  const personalRepoImported = !(await isPersonalFresh(userId))
  // Vault env (where api keys live) only exists once the repo is imported.
  const vaultEnvs = personalRepoImported ? await loadVaultEnvs(userId, vault) : {}
  const config = personalRepoImported ? ((await loadPersonalConfig(userId, vault)) as Record<string, unknown>) : {}
  const repoDir = personalRepoImported ? personalDir(userId) : null
  // Also load workspace config so the provider can skip the "enter an API key"
  // step when the workspace already has provider keys configured.
  let workspaceConfig: Record<string, unknown> | null = null
  try { workspaceConfig = (await loadConfig()) as unknown as Record<string, unknown> } catch { /* leave null */ }
  // login/email let the provider seed git identity + show who's onboarding.
  // login is the loopat username (single-workspace = the git-host login); email
  // is known for SSO users (set at createOAuthUser) and absent otherwise.
  const me = await findUser(userId)
  try {
    const view = await provider.onboarding({ userId, login: userId, email: me?.email, vaultEnvs, config, personalRepoImported, repoDir, workspaceConfig })
    return { gated: true, ...view }
  } catch (e: any) {
    // Fail OPEN: a broken onboarding impl must not lock the user out.
    console.warn(`[loopat] provider.onboarding(${provider.id}) failed: ${e?.message ?? e}`)
    return { gated: false, done: true }
  }
}

export async function userOnboarding(userId: string, vault: string = "default"): Promise<OnboardingStatus> {
  return onboardingView(userId, vault)
}

/** Dismiss the onboarding gate — write a marker that `onboardingView` checks
 *  before running any provider logic. Idempotent; the gate stays cleared. */
export async function dismissOnboarding(userId: string): Promise<void> {
  const p = onboardingDismissedPath(userId)
  try { await mkdir(dirname(p), { recursive: true }) } catch {}
  await writeFile(p, `${new Date().toISOString()}\n`)
}

/**
 * Run one onboarding form submission. Fetches the provider's CURRENT form (to
 * learn each field's action), then executes the submitted values:
 *  - "vault-env":           write the value to the vault under the field name.
 *  - "personal-repo-token": provision + import the personal repo with the token.
 * Returns the next onboarding view. loopat provides exactly these two
 * primitives; the provider composes them into whatever flow it wants.
 */
export async function submitOnboarding(
  userId: string,
  values: Record<string, string>,
  vault: string = "default",
): Promise<{ ok: true; next: OnboardingStatus } | { ok: false; error: string }> {
  // Compute the current gate BEFORE the provider.onboarding guard: the core
  // set-password gate is provider-agnostic and must be processable even when
  // the active provider has no onboarding() method. Doing this first also
  // short-circuits on done/non-form before any provider resolution.
  const cur = await onboardingView(userId, vault)
  if (cur.done) return { ok: true, next: cur }
  // Only "form" remediations have values to run; "route" ones are handled by the
  // user acting on the real page, then onboarding() re-checks.
  if (cur.show.kind !== "form") return { ok: true, next: cur }
  // Is the current form the core set-password gate (provider-agnostic)?
  // Provider-driven forms (vault-env / provider-field / personal-repo-token)
  // only ever appear because the provider produced them via onboarding(), so for
  // those the provider necessarily exists and implements onboarding().
  const isSetPasswordGate = cur.show.fields.some((f) => f.action === "set-password")
  const provider = await resolveProvider()
  if (!isSetPasswordGate && !provider?.onboarding)
    return { ok: false, error: "no onboarding for this provider" }
  let wroteVaultEnv = false
  const providerFields: Record<string, string> = {}
  for (const field of cur.show.fields) {
    const raw = values[field.name]
    const value = typeof raw === "string" ? raw.trim() : ""
    if (!value) continue // skip blanks (the provider's `require` rule is enforced UI-side)
    if (field.action === "vault-env") {
      const r = await writeVaultEnv(userId, vault, field.name, value)
      if (!r.ok) return { ok: false, error: `couldn't save ${field.label}: ${r.error}` }
      wroteVaultEnv = true
    } else if (field.action === "provider-field") {
      providerFields[field.name] = value
    } else if (field.action === "personal-repo-token") {
      // provider is always defined here: personal-repo-token fields are only
      // produced by onboarding() which requires provider.onboarding to be set,
      // so the !isSetPasswordGate guard above ensures provider is not undefined.
      if (!provider) return { ok: false, error: "no onboarding for this provider" }
      const r = await setupPersonalViaProvider({
        userId,
        provider: provider.id,
        token: value,
        baseUrl: provider.baseUrl,
        repoName: provider.defaultRepo ?? "loopat-personal",
      })
      if (!r.ok) return { ok: false, error: r.error }
    } else if (field.action === "set-password") {
      try {
        await setInitialPassword(userId, value)
      } catch (e: any) {
        return { ok: false, error: e?.message ?? "couldn't set password" }
      }
    }
  }
  // Write provider-field edits (baseUrl / model) into the default provider.
  if (Object.keys(providerFields).length > 0) {
    const disk = await readPersonalDiskRaw(userId)
    const def = (disk.providers?.default as string) || "anthropic"
    const p = { ...(disk.providers?.[def] as any) }
    if (providerFields.baseUrl) p.baseUrl = providerFields.baseUrl
    if (providerFields.model) { p.model = providerFields.model; p.models = [{ id: providerFields.model, enabled: true }] }
    await savePersonalDisk(userId, { providers: { ...disk.providers, [def]: p } as any })
    wroteVaultEnv = true // ensure the config change is pushed below
  }
  // Persist vault edits (e.g. an api key) to the personal remote — committed but
  // unpushed secrets are lost on re-import / another machine.
  if (wroteVaultEnv) {
    try {
      const r = await pushPersonalToRemote(userId)
      if (!r.ok) console.warn(`[loopat] personal push after onboarding key (${userId}): ${r.error}`)
    } catch (e: any) {
      console.warn(`[loopat] personal push after onboarding key (${userId}): ${e?.message ?? e}`)
    }
  }
  return { ok: true, next: await onboardingView(userId, vault) }
}

/** Start a GitHub device-flow login: returns the code to show + poll interval. */
export async function deviceFlowStart(): Promise<{ device_code: string; user_code: string; verification_uri: string; interval: number }> {
  const { requestDeviceCode } = await import("./github")
  const d = await requestDeviceCode()
  return { device_code: d.device_code, user_code: d.user_code, verification_uri: d.verification_uri, interval: d.interval }
}

/** Poll once. While the user hasn't approved, report pending. On approval, hand
 *  the token back so the picker (existing repo + git-crypt flow) takes over — we
 *  do NOT auto-create a repo. */
export async function deviceFlowPoll(
  deviceCode: string,
): Promise<{ status: "pending" | "slow_down" } | { status: "error"; error: string } | { status: "ok"; token: string }> {
  const { pollDeviceToken } = await import("./github")
  return pollDeviceToken(deviceCode)
}

/**
 * Detect whether `personal/<user>/` is "fresh" — i.e. only has the
 * scaffolding we put there (`.git`, `memory/`). If yes, it's safe to wipe +
 * clone over the top. Anything else means we refuse to overwrite.
 *
 * Note: host-secrets/<user>/ lives OUTSIDE personal/<user>/ so it's not
 * part of this check and survives import without preservation logic.
 */
export async function isPersonalFresh(userId: string): Promise<boolean> {
  const dir = personalDir(userId)
  try {
    const entries = await readdir(dir)
    const SCAFFOLD = new Set([".git", "memory"])
    return entries.every((e) => SCAFFOLD.has(e))
  } catch {
    return true
  }
}

/**
 * One-shot clone using the user's loopat-managed deploy key. Replaces the
 * fresh-scaffolded `personal/<user>/` with the cloned repo.
 *
 * Two paths:
 *
 * 1. Default (auto-init). User provides a *clean* repo URL (no git-crypt
 *    config and no tracked `.loopat/vaults/**`). Server clones, runs
 *    `git-crypt init`, writes `.gitattributes` + `.gitignore`, commits the
 *    scaffold, and pushes. The newly-generated symmetric key is saved under
 *    `host-secrets/<user>/git-crypt.key` AND returned to the caller exactly
 *    once so the UI can show it for backup.
 *
 * 2. Recovery (BYOK). User pastes a base64-encoded git-crypt key in
 *    `cryptKey`. Repo must already be a git-crypt'd loopat repo (typical
 *    case: same user, new host). Server runs `git-crypt unlock`, stores the
 *    key under host-secrets/, swaps personal/ in.
 *
 * Anything in between (partially set-up repo, leftover plaintext secrets,
 * git-crypt configured but no key supplied, etc.) is refused with a precise
 * error so the user knows what to fix.
 *
 * Returns { ok: false, error } on any failure; on failure personal/<user>/
 * is left untouched (we clone into a temp dir first).
 */
export async function importPersonalFromRepo(
  userId: string,
  repoUrl: string,
  cryptKey?: string,
  author?: { name?: string; email?: string },
  seed?: (repoDir: string) => Promise<void>,
): Promise<
  | { ok: true; autoInitialized?: boolean; cryptKey?: string }
  | {
      ok: false
      error: string
      needsCryptKey?: boolean
      notClean?: boolean
      secretsExposed?: boolean
      exposedFiles?: string[]
    }
> {
  if (!repoUrl?.trim()) return { ok: false, error: "repoUrl required" }

  // Refuse if the user has already populated personal/. We don't want to nuke
  // their work. They can `rm -rf` manually and retry if that's really intended.
  if (!(await isPersonalFresh(userId))) {
    return { ok: false, error: "personal/ is not empty — refusing to overwrite" }
  }

  // https-token urls carry their own auth (https://user:token@…) and need no
  // ssh deploy key; ssh urls require the loopat-managed deploy key.
  const isHttps = /^https?:\/\//.test(repoUrl)
  const priv = hostDeployKeyPath(userId)
  if (!isHttps && !existsSyncBase(priv)) {
    return { ok: false, error: "deploy keypair missing — re-register" }
  }

  // Clone into a tmp dir. ssh uses the deploy key (StrictHostKeyChecking=
  // accept-new, no pre-populated known_hosts on first run); https auths via url.
  const tmp = await mkdtemp(join(tmpdir(), `loopat-import-${userId}-`))
  // Bootstrap: first clone of the personal repo uses the host deploy-key (no
  // vault key exists yet). Every later op uses the user's vault key.
  const cloneEnv = isHttps ? { ...process.env } : { ...process.env, GIT_SSH_COMMAND: personalSshCommand(userId) }
  try {
    await execFileP("git", ["clone", "--", repoUrl, tmp], { env: cloneEnv })
  } catch (e: any) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    const msg = (e?.stderr || e?.message || String(e)).toString().trim().split("\n").slice(-3).join(" ")
    return { ok: false, error: `clone failed: ${msg}` }
  }

  // Exposure check (always, regardless of path): refuse to adopt a repo whose
  // .loopat/vaults/** are plaintext in git. Even with BYOK this is bad —
  // if any single secret blob is plaintext, those secrets are already burned.
  const exposed = await detectExposedSecrets(tmp)
  if (exposed.length > 0) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    return {
      ok: false,
      error: "secrets are exposed (plaintext) in this repo's git history",
      secretsExposed: true,
      exposedFiles: exposed.slice(0, 20),
    }
  }

  const hasGitCrypt = await detectGitCryptEnabled(tmp)
  const trackedSecrets = await listTrackedSecretFiles(tmp)

  if (cryptKey?.trim()) {
    // ── BYOK / recovery path ──
    if (!hasGitCrypt) {
      await rm(tmp, { recursive: true, force: true }).catch(() => {})
      return {
        ok: false,
        error:
          "you provided a crypt key but this repo has no git-crypt config — leave the key field empty to let loopat initialize the repo, or point at the right repo",
      }
    }
    const unlockResult = await unlockWithCryptKey(tmp, userId, cryptKey)
    if (!unlockResult.ok) {
      await rm(tmp, { recursive: true, force: true }).catch(() => {})
      // Wrong/invalid key — keep the "paste the key" field open for a retry.
      return { ok: false, error: unlockResult.error, needsCryptKey: true }
    }
    return await swapPersonalDir(userId, tmp)
  }

  // ── Default / auto-init path ──
  // Require a strictly clean repo: no git-crypt config, no tracked secrets.
  if (hasGitCrypt) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    return {
      ok: false,
      // needsCryptKey drives the inline "paste the key" field in BOTH flows
      // (provider wizard + direct import); notClean keeps the direct flow's
      // Recovery hint working.
      needsCryptKey: true,
      notClean: true,
      error:
        "this repo already has git-crypt configured — either point at a fresh empty repo, or paste your existing crypt key to import it",
    }
  }
  if (trackedSecrets.length > 0) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    return {
      ok: false,
      notClean: true,
      error: `\`.loopat/vaults/\` in this repo isn't empty (${trackedSecrets.length} file(s) tracked) — use a fresh repo`,
    }
  }

  const init = await autoInitGitCrypt(tmp, userId, author, seed)
  if (!init.ok) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    return { ok: false, error: init.error }
  }

  const swap = await swapPersonalDir(userId, tmp)
  if (!swap.ok) return swap
  return { ok: true, autoInitialized: true, cryptKey: init.cryptKey }
}

/**
 * TEAM key: the ssh command a host-side git op uses to reach SHARED context —
 * knowledge / notes / repos — as the user, with their OWN vault key(s).
 *
 * The vault's `.ssh/config` is designed for sandbox use (IdentityFile paths
 * use `~` which resolves to the sandbox home, not the host home). We can't
 * load it via `-F` on the host — that would resolve `~/.ssh/foo` to
 * `/home/admin/.ssh/foo` (doesn't exist) instead of the vault path. Instead
 * we parse the config to extract IdentityFile entries, rewrite `~` to the
 * vault home absolute path, and pass them via `-i`. As a fallback for vaults
 * without a config, we also glob `id_*` (the SSH standard default names).
 *
 * If no key is found the op fails: we deliberately do NOT fall back to the
 * host deploy-key, so a loop never borrows access it wasn't granted
 * (see behavior/02-personal-permissions.md).
 */
// Discover usable SSH private keys in the user's vault .ssh/ — config
// IdentityFile entries + id_* defaults — filtered to files that exist (chmod
// 0600 since git can't persist it).
function availableVaultKeys(userId: string, vault: string = "default"): string[] {
  const vaultHome = join(personalVaultDir(userId, vault), "mounts", "home")
  const sshDir = join(vaultHome, ".ssh")

  const candidates = new Set<string>()

  // Source 1: parse IdentityFile from vault config, rewrite ~ → vault home
  const configPath = join(sshDir, "config")
  if (existsSyncBase(configPath)) {
    try {
      const lines = readFileSync(configPath, "utf8").split("\n")
      for (const line of lines) {
        const m = line.match(/^\s*IdentityFile\s+(.+)/)
        if (!m) continue
        const raw = m[1].trim()
        if (raw.startsWith("~/")) candidates.add(join(vaultHome, raw.slice(2)))
        else if (raw.startsWith("/")) candidates.add(raw)
        else candidates.add(join(sshDir, raw))
      }
    } catch {}
  }

  // Source 2: glob id_* in vault .ssh/ (SSH standard defaults, covers vaults
  // without a config or with a config that doesn't list every key)
  try {
    for (const f of readdirSync(sshDir)) {
      if (f.startsWith("id_") && !f.endsWith(".pub")) candidates.add(join(sshDir, f))
    }
  } catch {}

  // Filter to files that actually exist, chmod 0600 (git can't persist it)
  const available: string[] = []
  for (const k of candidates) {
    if (!existsSyncBase(k)) continue
    try { chmodSync(k, 0o600) } catch {}
    available.push(k)
  }
  return available
}

/** Whether the user's vault holds at least one usable SSH private key. Used to
 *  give a clear "no SSH key configured" error instead of a confusing
 *  "Host key verification failed" when a keyless clone is attempted. */
function userHasSshKey(userId: string, vault: string = "default"): boolean {
  return availableVaultKeys(userId, vault).length > 0
}

function sshCommandForUser(userId: string, vault: string = "default"): string {
  const available = availableVaultKeys(userId, vault)

  if (available.length === 0) {
    return `ssh -F /dev/null -o IdentitiesOnly=yes`
  }

  const identity = available.map(k => `-i ${k}`).join(" ")
  return `ssh -F /dev/null ${identity} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null`
}

/**
 * PERSONAL key: reaching the user's OWN personal repo (clone / pull / push) uses
 * the host-managed per-user deploy-key — permanently, not just at bootstrap.
 * personal access is a separate concern from the vault key (which reaches the
 * team): the deploy-key + git-crypt key are the two external credentials that
 * unlock a personal repo, both held in host-secrets/<user>; the vault key lives
 * INSIDE the (now-unlocked) personal repo and only reaches the team. This avoids
 * the recursion of "use a key stored in the repo to reach the repo itself".
 */
function personalSshCommand(userId: string): string {
  return `ssh -i ${hostDeployKeyPath(userId)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null`
}

async function swapPersonalDir(
  userId: string,
  tmp: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const dir = personalDir(userId)
  try {
    await mkdir(join(dir, ".."), { recursive: true })
    await rm(dir, { recursive: true, force: true })
    await rename(tmp, dir)
    const pm = personalMemoryDir(userId)
    await mkdir(pm, { recursive: true })
    const pmIdx = `${pm}/MEMORY.md`
    if (!existsSyncBase(pmIdx)) await writeFile(pmIdx, PERSONAL_MEMORY_INDEX_STUB)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: `swap failed: ${e?.message ?? e}` }
  }
}

/**
 * Server-side bootstrap for a clean personal repo: git-crypt init, write the
 * scaffold (`.gitattributes`, `.gitignore`, `.loopat/vaults/default/.gitkeep`),
 * commit, push, and stash the freshly-generated symmetric key under
 * host-secrets/<user>/. Returns the key base64-encoded so the UI can show it
 * to the user exactly once for backup.
 *
 * On any failure (clone tampered, push permission missing, git-crypt missing)
 * the saved host-secrets key is rolled back so a retry starts from scratch.
 */
async function autoInitGitCrypt(
  repoDir: string,
  userId: string,
  author?: { name?: string; email?: string },
  seed?: (repoDir: string) => Promise<void>,
): Promise<{ ok: true; cryptKey: string } | { ok: false; error: string }> {
  // git-crypt must be on the host; check early with a useful error
  try {
    await execFileP("git-crypt", ["--version"])
  } catch {
    return {
      ok: false,
      error: "git-crypt not installed on host (sudo apt install git-crypt / brew install git-crypt)",
    }
  }

  // Local-only commit author so this doesn't depend on global git config
  try {
    await execFileP("git", ["-C", repoDir, "config", "user.email", author?.email ?? "loopat@local"])
    await execFileP("git", ["-C", repoDir, "config", "user.name", author?.name ?? "loopat"])
  } catch (e: any) {
    return { ok: false, error: `git config failed: ${e?.message ?? e}` }
  }

  try {
    await execFileP("git-crypt", ["init"], { cwd: repoDir })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `git-crypt init failed: ${stderr || e?.message || e}` }
  }

  // Merge .gitattributes (preserve any existing lines, e.g. LFS / line endings).
  await appendLineIfMissing(
    join(repoDir, ".gitattributes"),
    ".loopat/vaults/** filter=git-crypt diff=git-crypt",
    (existing, line) => existing.includes(line),
  )

  // Merge .gitignore so host-only state under .loopat/host/ never gets pushed
  await appendLineIfMissing(
    join(repoDir, ".gitignore"),
    "/.loopat/host/",
    (existing, line) =>
      existing.split("\n").some((l) => l.trim() === line || l.trim() === ".loopat/host/"),
  )

  // Scaffold vaults/default/ so future writes land in a tracked directory.
  // New imports start in the new layout; legacy `secrets/` is only consulted
  // for users who imported before vaults existed.
  await mkdir(join(repoDir, ".loopat/vaults/default"), { recursive: true })
  await writeFile(join(repoDir, ".loopat/vaults/default/.gitkeep"), "")

  // Ship the memory index in the scaffold commit so cloning onto a second
  // host doesn't depend on swapPersonalDir's late top-up.
  await mkdir(join(repoDir, "memory"), { recursive: true })
  if (!existsSyncBase(join(repoDir, "memory/MEMORY.md"))) {
    await writeFile(join(repoDir, "memory/MEMORY.md"), PERSONAL_MEMORY_INDEX_STUB)
  }

  // Internal-setup hook: let the provider seed default files (provider configs,
  // ssh keys, …) into the working tree now. git-crypt is initialized, so
  // anything written under .loopat/vaults/** is encrypted, and the scaffold
  // commit below picks it up via `git add .loopat`. Non-fatal.
  if (seed) {
    try {
      await seed(repoDir)
    } catch (e: any) {
      console.warn(`[loopat] seedDefaults hook failed: ${e?.message ?? e}`)
    }
  }

  // Export the key BEFORE pushing so a push failure rolls back to a state
  // that knows whether we had the key at all
  let cryptKeyB64: string
  let keyBuf: Buffer
  try {
    const exportPath = join(repoDir, ".git", "git-crypt-export.key")
    await execFileP("git-crypt", ["export-key", exportPath], { cwd: repoDir })
    keyBuf = await readFile(exportPath)
    cryptKeyB64 = keyBuf.toString("base64")
    await rm(exportPath, { force: true })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `git-crypt export-key failed: ${stderr || e?.message || e}` }
  }

  // Persist to host-secrets BEFORE push so loop start-up code can find it
  // even if push partially succeeded. We undo on push failure below.
  const { saveGitCryptKey } = await import("./git-crypt-key")
  try {
    await saveGitCryptKey(userId, keyBuf)
  } catch (e: any) {
    return { ok: false, error: `failed to save git-crypt key: ${e?.message ?? e}` }
  }

  // Stage + commit
  try {
    await execFileP("git", [
      "-C",
      repoDir,
      "add",
      ".gitattributes",
      ".gitignore",
      ".loopat",
      "memory",
    ])
    await execFileP("git", [
      "-C",
      repoDir,
      "commit",
      "-m",
      "loopat: initialize personal vault (git-crypt enabled)",
    ])
  } catch (e: any) {
    await rollbackSavedKey(userId)
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `commit failed: ${stderr || e?.message || e}` }
  }

  // Determine target branch: prefer existing local HEAD (carries remote's
  // default); fall back to "main" for the empty-repo case where there's no
  // symbolic ref to follow.
  let branch = "main"
  try {
    const { stdout } = await execFileP("git", ["-C", repoDir, "symbolic-ref", "--short", "HEAD"])
    const v = stdout.trim()
    if (v) branch = v
  } catch {}

  try {
    await execFileP("git", ["-C", repoDir, "push", "origin", `HEAD:${branch}`], {
      env: { ...process.env, GIT_SSH_COMMAND: personalSshCommand(userId) },
    })
  } catch (e: any) {
    await rollbackSavedKey(userId)
    const stderr = (e?.stderr ?? "").toString().trim()
    const hint = /denied|read.only|permission/i.test(stderr)
      ? " (does the deploy key have write access?)"
      : ""
    return { ok: false, error: `push failed${hint}: ${stderr || e?.message || e}` }
  }

  return { ok: true, cryptKey: cryptKeyB64 }
}

async function rollbackSavedKey(userId: string) {
  const { rm: rmFile } = await import("node:fs/promises")
  await rmFile(personalGitCryptKeyPath(userId), { force: true }).catch(() => {})
}

async function appendLineIfMissing(
  path: string,
  line: string,
  alreadyPresent: (existing: string, line: string) => boolean,
) {
  let existing = ""
  try {
    existing = await readFile(path, "utf8")
  } catch {}
  if (alreadyPresent(existing, line)) return
  const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n"
  await writeFile(path, existing + sep + line + "\n")
}

async function listTrackedSecretFiles(repoDir: string): Promise<string[]> {
  try {
    const { stdout } = await execFileP("git", [
      "-C",
      repoDir,
      "ls-files",
      "-z",
      ".loopat/vaults",
    ])
    return stdout
      .split("\0")
      .filter(Boolean)
      // Scaffold marker files are not real content; ignore them.
      .filter((f) => !f.endsWith("/.gitkeep"))
  } catch {
    return []
  }
}

export type PersonalDirtyStatus = {
  uncommitted: number
  unpushed: number
  isGitRepo: boolean
  hasRemote: boolean
}

/**
 * Inspect personal/<user>/: how many uncommitted worktree changes, how many
 * commits not reachable from any remote-tracking branch. Used as the
 * pre-flight before a destructive delete.
 *
 * Returns counts only; the caller decides what "dirty" means (we treat
 * uncommitted > 0 || unpushed > 0 as dirty).
 */
export async function inspectPersonalDirty(userId: string): Promise<PersonalDirtyStatus> {
  const dir = personalDir(userId)
  if (!existsSyncBase(dir) || !existsSyncBase(join(dir, ".git"))) {
    return { uncommitted: 0, unpushed: 0, isGitRepo: false, hasRemote: false }
  }
  let hasRemote = false
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "remote"])
    hasRemote = stdout.trim().length > 0
  } catch {}

  // Refresh remote-tracking refs so "unpushed" reflects current remote state.
  // Best-effort — offline / no network is fine, we'll just over-report.
  if (hasRemote) {
    try {
      await execFileP("git", ["-C", dir, "fetch", "--quiet", "origin"], {
        env: { ...process.env, GIT_SSH_COMMAND: personalSshCommand(userId) },
        timeout: 15_000,
      })
    } catch {}
  }

  let uncommitted = 0
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "status", "--porcelain"])
    uncommitted = stdout.split("\n").filter((l) => l.trim().length > 0).length
  } catch {}

  let unpushed = 0
  try {
    // Commits on HEAD not reachable from any remote-tracking branch.
    const { stdout } = await execFileP("git", [
      "-C",
      dir,
      "rev-list",
      "--count",
      "HEAD",
      "--not",
      "--remotes",
    ])
    unpushed = parseInt(stdout.trim(), 10) || 0
  } catch {
    // No commits at all on HEAD → rev-list errors; treat as 0
  }

  return { uncommitted, unpushed, isGitRepo: true, hasRemote }
}

/**
 * Stage + commit + push everything in personal/<user>/. Best-effort. If
 * there's nothing to commit but there are unpushed commits, just push.
 */
async function syncPersonalToRemoteUnlocked(
  userId: string,
): Promise<{ ok: true } | { ok: false, error: string }> {
  const dir = personalDir(userId)
  if (!existsSyncBase(join(dir, ".git"))) {
    return { ok: false, error: "personal/ is not a git repo — nothing to sync to" }
  }

  // Author must be set for the commit step. Set locally so we don't rely on
  // the host's global git config — but preserve any existing repo-local
  // identity (legacy users carry a host-valid committer email there).
  try {
    await setCommitIdentity(dir)
  } catch (e: any) {
    return { ok: false, error: `git config failed: ${e?.message ?? e}` }
  }

  // Stage everything
  try {
    await execFileP("git", ["-C", dir, "add", "-A"])
  } catch (e: any) {
    return { ok: false, error: `git add failed: ${e?.stderr ?? e?.message ?? e}` }
  }

  // Commit if there's anything staged. `git diff --cached --quiet` exits
  // non-zero when there are staged changes, so we invert the check.
  let hadStaged = false
  try {
    await execFileP("git", ["-C", dir, "diff", "--cached", "--quiet"])
  } catch {
    hadStaged = true
  }
  if (hadStaged) {
    try {
      await execFileP("git", [
        "-C",
        dir,
        "commit",
        "-m",
        "loopat: sync personal vault before delete",
      ])
    } catch (e: any) {
      return { ok: false, error: `commit failed: ${e?.stderr ?? e?.message ?? e}` }
    }
  }

  // Determine target branch
  let branch = "main"
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    const v = stdout.trim()
    if (v) branch = v
  } catch {}

  // Need an origin to push to. If there's no remote (e.g. the user never
  // imported, personal/ is the local-only scaffold), refuse — sync is
  // impossible. Caller can still force-delete.
  let hasOrigin = false
  try {
    await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
    hasOrigin = true
  } catch {}
  if (!hasOrigin) {
    return { ok: false, error: "no remote configured — nothing to sync to" }
  }

  try {
    await execFileP("git", ["-C", dir, "push", "origin", `HEAD:${branch}`], {
      env: { ...process.env, GIT_SSH_COMMAND: personalSshCommand(userId) },
    })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `push failed: ${stderr || e?.message || e}` }
  }
  return { ok: true }
}

export async function syncPersonalToRemote(
  userId: string,
): Promise<{ ok: true } | { ok: false, error: string }> {
  return withPersonalRepoLock(userId, () => syncPersonalToRemoteUnlocked(userId))
}

/**
 * ff-only sync core — the loop-outside (no-AI) rule from docs/context-flow.md:
 * rebase a checkout's local commits onto origin/<branch>. A clean rebase means
 * local is now origin + local commits, linear, ready to ff-push. A real
 * same-spot conflict is *held back*: we abort (local commits preserved —
 * nothing is lost) and report the files so the caller can surface the choice
 * (discard local / take remote / resolve in a loop). Never a blind merge.
 */
async function rebaseOntoOrigin(
  dir: string,
  branch: string,
  sshCommand?: string,
): Promise<{ ok: true } | { ok: false; error: string } | { ok: false; conflict: true; files: string[] }> {
  const fetchEnv: Record<string, string> = { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  if (sshCommand) fetchEnv.GIT_SSH_COMMAND = sshCommand
  try {
    await execFileP("git", ["-C", dir, "fetch", "origin"], { env: fetchEnv, timeout: 30_000 })
  } catch (e: any) {
    return { ok: false, error: `fetch failed: ${e?.stderr ?? e?.message ?? e}` }
  }
  // No upstream branch yet (empty remote) → nothing to rebase onto.
  try {
    await execFileP("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `origin/${branch}`])
  } catch {
    return { ok: true }
  }
  try { await execFileP("git", ["-C", dir, "rebase", "--abort"]) } catch {}
  try {
    await execFileP("git", ["-C", dir, "rebase", `origin/${branch}`], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    })
    return { ok: true }
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString()
    let files: string[] = []
    try {
      const { stdout } = await execFileP("git", ["-C", dir, "diff", "--name-only", "--diff-filter=U"])
      files = stdout.split("\n").filter((l) => l.trim())
    } catch {}
    try { await execFileP("git", ["-C", dir, "rebase", "--abort"]) } catch {}
    if (files.length > 0 || /CONFLICT/.test(stderr)) return { ok: false, conflict: true, files }
    return { ok: false, error: `rebase failed: ${stderr || e?.message || e}` }
  }
}

/**
 * Stage + commit local changes. Preserves the repo's existing author (set at
 * import from the platform identity — some hosts reject non-corporate emails);
 * only falls back to a local identity if none is configured.
 */
async function commitLocalChanges(
  dir: string,
  message: string,
): Promise<{ ok: true; committed: boolean } | { ok: false; error: string }> {
  try {
    try { await execFileP("git", ["-C", dir, "config", "user.email"]) }
    catch { await execFileP("git", ["-C", dir, "config", "user.email", "loopat@local"]) }
    try { await execFileP("git", ["-C", dir, "config", "user.name"]) }
    catch { await execFileP("git", ["-C", dir, "config", "user.name", "loopat"]) }
    await execFileP("git", ["-C", dir, "add", "-A"])
  } catch (e: any) {
    return { ok: false, error: `git add failed: ${e?.stderr ?? e?.message ?? e}` }
  }
  let staged = false
  try { await execFileP("git", ["-C", dir, "diff", "--cached", "--quiet"]) } catch { staged = true }
  if (!staged) return { ok: true, committed: false }
  try {
    await execFileP("git", ["-C", dir, "commit", "-m", message])
  } catch (e: any) {
    return { ok: false, error: `commit failed: ${e?.stderr ?? e?.message ?? e}` }
  }
  return { ok: true, committed: true }
}

/**
 * config.json is remote-authoritative once a personal remote exists. Older
 * Loopat processes can retain an uncommitted settings file even after another
 * process pushed newer settings; generic pull/rebase deliberately preserves
 * that working-tree edit and can therefore keep returning stale config.
 *
 * Align only config.json to origin and record the correction locally. Other
 * personal files remain preserved by the normal commit/rebase flow.
 */
async function alignPersonalConfigToOrigin(
  dir: string,
  branch: string,
): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  const remoteRef = `origin/${branch}`
  const configPath = ".loopat/config.json"
  try {
    await execFileP("git", ["-C", dir, "cat-file", "-e", `${remoteRef}:${configPath}`])
  } catch {
    return { ok: true, changed: false }
  }

  try {
    await execFileP("git", ["-C", dir, "restore", "--source", remoteRef, "--worktree", "--", configPath])
    const { stdout } = await execFileP("git", ["-C", dir, "status", "--porcelain", "--", configPath])
    if (!stdout.trim()) return { ok: true, changed: false }
    const committed = await commitLocalChanges(dir, "loopat: align personal config to remote")
    if (!committed.ok) return committed
    return { ok: true, changed: committed.committed }
  } catch (e: any) {
    return { ok: false, error: `config alignment failed: ${e?.stderr ?? e?.message ?? e}` }
  }
}

type PersonalConfigRemotePreparation =
  | { ok: true; hasRemote: false }
  | { ok: true; hasRemote: true; branch: string }
  | { ok: false; error: string }

/** Fetch origin and discard only a stale local config.json before generic
 * personal pull/rebase gets a chance to preserve it as a new local commit. */
async function preparePersonalConfigFromRemote(
  userId: string,
): Promise<PersonalConfigRemotePreparation> {
  const dir = personalDir(userId)
  if (!existsSyncBase(join(dir, ".git"))) return { ok: true, hasRemote: false }
  try {
    await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
  } catch {
    return { ok: true, hasRemote: false }
  }

  let branch = "main"
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    if (stdout.trim()) branch = stdout.trim()
  } catch {}

  try {
    await execFileP("git", ["-C", dir, "fetch", "--quiet", "origin"], {
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GIT_SSH_COMMAND: personalSshCommand(userId),
      },
      timeout: 30_000,
    })
  } catch (e: any) {
    return { ok: false, error: `fetch failed: ${e?.stderr ?? e?.message ?? e}` }
  }

  const aligned = await alignPersonalConfigToOrigin(dir, branch)
  if (!aligned.ok) return aligned
  clearPersonalCache(userId)
  return { ok: true, hasRemote: true, branch }
}

/**
 * Pull = align this checkout to origin (the SoT). Commits local edits, rebases
 * them onto origin/<branch> (held back on real conflict). With `force`, discards
 * local entirely and takes the remote — the "take remote" escape hatch.
 */
export type PersonalPullResult =
  | { ok: true; message: string }
  | { ok: false; error: string; conflict?: boolean; files?: string[]; needsStash?: boolean }

async function pullPersonalFromRemoteUnlocked(
  userId: string,
  opts?: { force?: boolean },
): Promise<PersonalPullResult> {
  const force = opts?.force ?? false
  const dir = personalDir(userId)
  if (!existsSyncBase(join(dir, ".git"))) {
    return { ok: false, error: "personal/ is not a git repo" }
  }
  let hasOrigin = false
  try { await execFileP("git", ["-C", dir, "remote", "get-url", "origin"]); hasOrigin = true } catch {}
  if (!hasOrigin) return { ok: false, error: "no remote configured" }

  let branch = "main"
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    if (stdout.trim()) branch = stdout.trim()
  } catch {}

  if (force) {
    // "Take the remote": discard ALL local state, re-align to origin. Doubles as
    // the escape hatch for a wedged repo (stuck rebase/merge, dirty index).
    const silent = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }
    try {
      try { await execFileP("git", ["-C", dir, "rebase", "--abort"], { env: silent }) } catch {}
      try { await execFileP("git", ["-C", dir, "merge", "--abort"], { env: silent }) } catch {}
      await execFileP("git", ["-C", dir, "fetch", "origin"], {
        env: { ...silent, GIT_SSH_COMMAND: personalSshCommand(userId) }, timeout: 30_000,
      })
      await execFileP("git", ["-C", dir, "reset", "--hard", `origin/${branch}`], { env: silent })
      await execFileP("git", ["-C", dir, "clean", "-fd"], { env: silent })
      return { ok: true, message: `reset to origin/${branch}` }
    } catch (e: any) {
      return { ok: false, error: `force pull failed: ${e?.stderr ?? e?.message ?? e}` }
    }
  }

  // Normal pull: commit local edits so the tree is clean, then rebase onto origin.
  const c = await commitLocalChanges(dir, "loopat: local personal edits")
  if (!c.ok) return { ok: false, error: c.error }
  const reb = await rebaseOntoOrigin(dir, branch, personalSshCommand(userId))
  if (!reb.ok) {
    if ("conflict" in reb) return { ok: false, error: "conflict with remote", conflict: true, files: reb.files }
    return { ok: false, error: reb.error }
  }
  return { ok: true, message: `aligned to origin/${branch}` }
}

export async function pullPersonalFromRemote(
  userId: string,
  opts?: { force?: boolean },
): Promise<PersonalPullResult> {
  return withPersonalRepoLock(userId, async () => {
    const result = await pullPersonalFromRemoteUnlocked(userId, opts)
    if (result.ok) clearPersonalCache(userId)
    return result
  })
}

/**
 * Refresh the unlocked personal checkout before creating a loop.
 *
 * Settings writes are pushed to the personal remote, but a different Loopat
 * process may still have an older checkout and an older in-memory config.
 * Clean checkouts fast-forward. Dirty checkouts preserve their edits in a
 * local commit and rebase onto the remote; real conflicts remain untouched.
 */
const personalRefreshInFlight = new Map<string, Promise<string | null>>()

async function refreshPersonalForLoop(userId: string): Promise<string | null> {
  const inFlight = personalRefreshInFlight.get(userId)
  if (inFlight) return withPersonalRepoLock(userId, () => inFlight)

  const refresh = withPersonalRepoLock(userId, async () => {
    try {
      const prepared = await preparePersonalConfigFromRemote(userId)
      if (!prepared.ok) return `personal refresh failed: ${prepared.error}`
      if (!prepared.hasRemote) return null

      const pulled = await pullPersonalFromRemoteUnlocked(userId)
      if (!pulled.ok) {
        if (pulled.conflict) {
          const detail = pulled.files?.length ? `: ${pulled.files.join(", ")}` : ""
          return `personal refresh conflicts with remote${detail}`
        }
        return `personal refresh failed: ${pulled.error}`
      }

      const aligned = await alignPersonalConfigToOrigin(personalDir(userId), prepared.branch)
      return aligned.ok ? null : `personal refresh failed: ${aligned.error}`
    } finally {
      clearPersonalCache(userId)
    }
  })
  personalRefreshInFlight.set(userId, refresh)
  try {
    return await refresh
  } finally {
    if (personalRefreshInFlight.get(userId) === refresh) personalRefreshInFlight.delete(userId)
  }
}

/**
 * Push = land this checkout on origin (the SoT). Commits local edits, rebases
 * onto origin/<branch> (held back on a real conflict — never a blind merge),
 * then ff-pushes. Outside a loop there's no AI, so a conflict is surfaced
 * (`conflict` + `files`), not swallowed.
 */
export type PersonalPushResult =
  | { ok: true; message: string }
  | { ok: false; error: string; conflict?: boolean; files?: string[]; needsPull?: boolean }

async function pushPersonalToRemoteUnlocked(
  userId: string,
): Promise<PersonalPushResult> {
  const dir = personalDir(userId)
  if (!existsSyncBase(join(dir, ".git"))) {
    return { ok: false, error: "personal/ is not a git repo" }
  }
  let hasOrigin = false
  try { await execFileP("git", ["-C", dir, "remote", "get-url", "origin"]); hasOrigin = true } catch {}
  if (!hasOrigin) return { ok: false, error: "no remote configured" }

  let branch = "main"
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    if (stdout.trim()) branch = stdout.trim()
  } catch {}

  const c = await commitLocalChanges(dir, "loopat: sync personal vault")
  if (!c.ok) return { ok: false, error: c.error }
  const reb = await rebaseOntoOrigin(dir, branch, personalSshCommand(userId))
  if (!reb.ok) {
    if ("conflict" in reb) return { ok: false, error: "conflict with remote", conflict: true, files: reb.files }
    return { ok: false, error: reb.error }
  }
  try {
    await execFileP("git", ["-C", dir, "push", "origin", `HEAD:${branch}`], {
      env: { ...process.env, GIT_SSH_COMMAND: personalSshCommand(userId) },
    })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    // We just rebased onto origin, so a rejection means the remote moved again
    // between rebase and push (rare) — caller can simply retry.
    return { ok: false, error: `push failed: ${stderr || e?.message || e}`, needsPull: true }
  }
  return { ok: true, message: c.committed ? "committed and pushed" : "pushed" }
}

export type PersonalDiskRefreshResult = {
  disk: PersonalConfigDisk
  synced: boolean
  syncError?: string
  conflict?: boolean
  files?: string[]
}

/**
 * Pull the personal remote and read config.json in one process-local critical
 * section. In a multi-process deployment, a separate pull request followed by
 * a GET can hit two different checkouts and return stale settings.
 *
 * Sync is best-effort for reads: local-only installs still receive their local
 * disk, while callers can surface syncError when a configured remote failed.
 */
export async function refreshPersonalDiskFromRemote(
  userId: string,
): Promise<PersonalDiskRefreshResult> {
  return withPersonalRepoLock(userId, async () => {
    const prepared = await preparePersonalConfigFromRemote(userId)
    const hasRemote = prepared.ok && prepared.hasRemote
    let syncError: string | undefined
    let conflict: boolean | undefined
    let files: string[] | undefined

    if (!prepared.ok) {
      syncError = prepared.error
    } else if (prepared.hasRemote) {
      const pulled = await pullPersonalFromRemoteUnlocked(userId)
      if (pulled.ok) {
        const aligned = await alignPersonalConfigToOrigin(personalDir(userId), prepared.branch)
        if (!aligned.ok) syncError = aligned.error
        clearPersonalCache(userId)
      } else {
        syncError = pulled.error
        conflict = pulled.conflict
        files = pulled.files
      }
    }

    const disk = await readPersonalDiskRaw(userId)
    return {
      disk,
      synced: hasRemote && !syncError,
      ...(syncError ? { syncError } : {}),
      ...(conflict ? { conflict: true } : {}),
      ...(files?.length ? { files } : {}),
    }
  })
}

export type PersonalDiskSaveResult =
  | { ok: true; disk: PersonalConfigDisk; synced: boolean; message: string }
  | { ok: false; error: string; conflict?: boolean; files?: string[]; needsPull?: boolean }

/**
 * Persist a structural personal-config patch and its git commit as one backend
 * operation. Pulling first preserves unrelated changes made by another Loopat
 * process; keeping pull + save + push under the same local lock prevents a
 * request on this process from interleaving another personal-repo mutation.
 */
export async function savePersonalDiskAndPush(
  userId: string,
  patch: Partial<PersonalConfigDisk>,
): Promise<PersonalDiskSaveResult> {
  return withPersonalRepoLock(userId, async () => {
    const prepared = await preparePersonalConfigFromRemote(userId)
    if (!prepared.ok) return { ok: false, error: prepared.error }
    const hasRemote = prepared.hasRemote
    if (prepared.hasRemote) {
      const pulled = await pullPersonalFromRemoteUnlocked(userId)
      if (!pulled.ok) {
        return {
          ok: false,
          error: pulled.error,
          ...(pulled.conflict ? { conflict: true } : {}),
          ...(pulled.files?.length ? { files: pulled.files } : {}),
        }
      }
      clearPersonalCache(userId)
      const aligned = await alignPersonalConfigToOrigin(personalDir(userId), prepared.branch)
      if (!aligned.ok) return { ok: false, error: aligned.error }
    }

    // Freeze legacy loops against the pre-write default only after this
    // process has caught up with the personal remote.
    await pinUnpinnedLoopDefaults(userId)
    const saved = await savePersonalDisk(userId, patch)
    if (!saved.ok) return saved

    if (!hasRemote) {
      return {
        ok: true,
        disk: await readPersonalDiskRaw(userId),
        synced: false,
        message: "saved locally (no personal remote configured)",
      }
    }

    const pushed = await pushPersonalToRemoteUnlocked(userId)
    if (!pushed.ok) return pushed
    return {
      ok: true,
      disk: await readPersonalDiskRaw(userId),
      synced: true,
      message: pushed.message,
    }
  })
}

export async function pushPersonalToRemote(
  userId: string,
): Promise<PersonalPushResult> {
  return withPersonalRepoLock(userId, () => pushPersonalToRemoteUnlocked(userId))
}

/**
 * UI-loop notes worktree: a per-user checkout of notes, opened from origin/main,
 * for editing team notes outside any AI loop (the no-AI "UI loop"). Disposable —
 * rebuilt from origin if missing.
 */
export async function ensureUiNotesWorktree(user: string): Promise<void> {
  const wt = uiNotesDir(user)
  const notesDir = personalNotesDir(user)

  // Read notes URL from knowledge config (local file read, no git fetch)
  const kcfg = await loadKnowledgeConfig(user)
  const expectedUrl = kcfg.notes?.git ?? ""

  // Compare with current notes repo's remote URL
  if (existsSyncBase(join(notesDir, ".git")) && expectedUrl) {
    const currentRemote = await execFileP("git", ["-C", notesDir, "remote", "get-url", "origin"])
      .then(r => r.stdout.trim()).catch(() => "")

    if (currentRemote && isDifferentRepo(currentRemote, expectedUrl)) {
      // URL changed → rm notes repo + worktree, re-clone
      await rm(notesDir, { recursive: true, force: true })
      await rm(wt, { recursive: true, force: true })
      await mkdir(join(notesDir, ".."), { recursive: true })
      const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: sshCommandForUser(user) }
      await execFileP("git", ["clone", "--", expectedUrl, notesDir], { env })
    }
  }

  // Build worktree if missing or was cleared above
  if (existsSyncBase(join(wt, ".git"))) {
    try {
      await execFileP("git", ["-C", wt, "rev-parse", "--git-dir"])
      return
    } catch {
      try { await rm(wt, { recursive: true, force: true }) } catch {}
    }
  }
  await ensurePerUserContextWorktree(notesDir, wt, `ui/${user}`)
}

/**
 * Save = land this user's notes edits on origin/main (the SoT). Commits, rebases
 * onto origin/main (held back on a real conflict), ff-pushes HEAD:main. notes
 * uses the host's default git auth (team origin), not a personal deploy key.
 */
export async function syncUiNotes(user: string): Promise<PersonalPushResult> {
  const dir = uiNotesDir(user)
  await ensureUiNotesWorktree(user)
  const branch = await remoteDefaultBranch(dir)
  const c = await commitLocalChanges(dir, "loopat: edit notes")
  if (!c.ok) return { ok: false, error: c.error }
  const userSsh = sshCommandForUser(user)
  const reb = await rebaseOntoOrigin(dir, branch, userSsh)
  if (!reb.ok) {
    if ("conflict" in reb) return { ok: false, error: "conflict with remote", conflict: true, files: reb.files }
    return { ok: false, error: reb.error }
  }
  try {
    await execFileP("git", ["-C", dir, "push", "origin", `HEAD:${branch}`], {
      env: { ...process.env, GIT_SSH_COMMAND: userSsh },
    })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `push failed: ${stderr || e?.message || e}`, needsPull: true }
  }
  return { ok: true, message: c.committed ? "saved & pushed" : "pushed" }
}

/**
 * Refresh = the pull half of the notes UI loop: fetch + ff-only merge
 * origin/main into the user's worktree. Skips silently if the worktree has
 * diverged (committed-but-unpushed local edits) — those reconcile on save.
 */
export async function ffUpdateUiNotes(
  user: string,
): Promise<{ ok: true } | { ok: false; diverged?: boolean; error: string }> {
  const dir = uiNotesDir(user)
  await ensureUiNotesWorktree(user)
  const branch = await remoteDefaultBranch(dir)
  try {
    await execFileP("git", ["-C", dir, "fetch", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: sshCommandForUser(user) }, timeout: 30_000,
    })
  } catch (e: any) {
    return { ok: false, error: `fetch failed: ${e?.stderr ?? e?.message ?? e}` }
  }
  // No upstream yet → nothing to pull.
  try {
    await execFileP("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `origin/${branch}`])
  } catch {
    return { ok: true }
  }
  try {
    await execFileP("git", ["-C", dir, "merge", "--ff-only", `origin/${branch}`], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    })
    return { ok: true }
  } catch {
    // Not ff (local unpushed commits). Leave it; the next save rebases.
    return { ok: false, diverged: true, error: "diverged — save your edits first" }
  }
}

/**
 * Take-remote: discard the user's held-back notes edits and reset hard to
 * origin. The escape hatch from a same-spot conflict the rebase can't clear —
 * "drop this edit, take the remote" (the other half is keep-mine via a loop AI
 * merge). Destructive by design; the UI confirms first.
 */
export async function discardUiNotes(
  user: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const dir = uiNotesDir(user)
  await ensureUiNotesWorktree(user)
  const branch = await remoteDefaultBranch(dir)
  try {
    await execFileP("git", ["-C", dir, "fetch", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: sshCommandForUser(user) }, timeout: 30_000,
    })
    await execFileP("git", ["-C", dir, "reset", "--hard", `origin/${branch}`])
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: `discard failed: ${e?.stderr ?? e?.message ?? e}` }
  }
}

/**
 * How many commits the user's notes worktree is behind origin/main (after a
 * fetch). Drives the "remote updated" hint. 0 = up to date.
 */
export async function notesBehind(user: string): Promise<number> {
  const dir = uiNotesDir(user)
  await ensureUiNotesWorktree(user)
  const branch = await remoteDefaultBranch(dir)
  try {
    await execFileP("git", ["-C", dir, "fetch", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: sshCommandForUser(user) }, timeout: 30_000,
    })
  } catch {
    return 0
  }
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "rev-list", "--count", `HEAD..origin/${branch}`])
    return parseInt(stdout.trim(), 10) || 0
  } catch {
    return 0
  }
}

// ── Generic repo sync (knowledge / notes / repos) ─────────────────────
//
// Distinct from personal sync above: these workspace-level repos use the
// host's default SSH config (whatever the server clone used at boot), NOT
// a per-user deploy key. Strict ff-only on both directions — by design no
// one edits these outside of loopat, so divergence is treated as an error
// to investigate, not auto-resolved.

export type RepoSyncStatus = {
  isGitRepo: boolean
  hasRemote: boolean
  branch: string
  ahead: number
  behind: number
  uncommitted: number
}

export type RepoSyncResult =
  | { ok: true; message: string }
  | { ok: false; error: string }

/**
 * Best-effort fetch then count ahead/behind vs origin/<branch>. Fetch
 * failures are tolerated (offline / auth glitch) — status still reflects
 * last-known remote state.
 */
export async function inspectRepoSync(dir: string, user?: string): Promise<RepoSyncStatus> {
  if (!existsSyncBase(dir) || !existsSyncBase(join(dir, ".git"))) {
    return { isGitRepo: false, hasRemote: false, branch: "", ahead: 0, behind: 0, uncommitted: 0 }
  }

  let branch = ""
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    branch = stdout.trim()
  } catch {}

  let hasRemote = false
  try {
    await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
    hasRemote = true
  } catch {}

  if (hasRemote) {
    try {
      const env = user ? { ...process.env, GIT_SSH_COMMAND: sshCommandForUser(user) } : process.env
      await execFileP("git", ["-C", dir, "fetch", "--quiet", "origin"], { env, timeout: 15_000 })
    } catch {}
  }

  let uncommitted = 0
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "status", "--porcelain"])
    uncommitted = stdout.split("\n").filter((l) => l.trim().length > 0).length
  } catch {}

  let ahead = 0
  let behind = 0
  if (hasRemote && branch) {
    try {
      const { stdout } = await execFileP("git", [
        "-C", dir, "rev-list", "--left-right", "--count", `origin/${branch}...${branch}`,
      ])
      const m = stdout.trim().match(/^(\d+)\s+(\d+)$/)
      if (m) { behind = parseInt(m[1], 10); ahead = parseInt(m[2], 10) }
    } catch {}
  }

  return { isGitRepo: true, hasRemote, branch, ahead, behind, uncommitted }
}

/**
 * Fetch + ff-only merge into the current HEAD. Aborts on uncommitted
 * changes (we don't auto-stash workspace repos — caller decides) and on
 * any non-ff condition.
 */
export async function pullRepoFromRemote(dir: string, user?: string): Promise<RepoSyncResult> {
  if (!existsSyncBase(join(dir, ".git"))) {
    return { ok: false, error: "not a git repo" }
  }

  let hasRemote = false
  try {
    await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
    hasRemote = true
  } catch {}
  if (!hasRemote) return { ok: false, error: "no remote configured" }

  let branch = ""
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    branch = stdout.trim()
  } catch {}
  if (!branch) return { ok: false, error: "HEAD is detached" }

  let uncommitted = 0
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "status", "--porcelain"])
    uncommitted = stdout.split("\n").filter((l) => l.trim().length > 0).length
  } catch {}
  if (uncommitted > 0) {
    return { ok: false, error: `aborted: ${uncommitted} uncommitted change(s) in primary` }
  }

  try {
    const env = user ? { ...process.env, GIT_SSH_COMMAND: sshCommandForUser(user) } : process.env
    await execFileP("git", ["-C", dir, "fetch", "origin"], { env, timeout: 30_000 })
  } catch (e: any) {
    return { ok: false, error: `fetch failed: ${e?.stderr ?? e?.message ?? e}` }
  }

  // Nothing new on origin → report "already up to date" so callers (e.g. the
  // background sync on entering a vault) can skip a needless refetch/redraw.
  let behind = 0
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "rev-list", "--count", `HEAD..origin/${branch}`])
    behind = parseInt(stdout.trim(), 10) || 0
  } catch {}
  if (behind === 0) return { ok: true, message: "already up to date" }

  try {
    await execFileP("git", ["-C", dir, "merge", "--ff-only", `origin/${branch}`])
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `merge --ff-only failed (diverged from origin/${branch}?): ${stderr || e?.message || e}` }
  }

  return { ok: true, message: `pulled origin/${branch} (${behind} commit${behind > 1 ? "s" : ""})` }
}

/**
 * Push current HEAD branch to origin. Plain `git push` — git refuses
 * non-ff by default, which is exactly the abort-on-conflict behavior we
 * want. Caller pulls first if rejected.
 */
export async function pushRepoToRemote(dir: string, user?: string): Promise<RepoSyncResult> {
  if (!existsSyncBase(join(dir, ".git"))) {
    return { ok: false, error: "not a git repo" }
  }

  let hasRemote = false
  try {
    await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
    hasRemote = true
  } catch {}
  if (!hasRemote) return { ok: false, error: "no remote configured" }

  let branch = ""
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    branch = stdout.trim()
  } catch {}
  if (!branch) return { ok: false, error: "HEAD is detached" }

  try {
    const env = user ? { ...process.env, GIT_SSH_COMMAND: sshCommandForUser(user) } : process.env
    await execFileP("git", ["-C", dir, "push", "origin", `HEAD:${branch}`], { env })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `push failed: ${stderr || e?.message || e}` }
  }

  return { ok: true, message: `pushed to origin/${branch}` }
}

/**
 * The user's per-vault SSH public keys — the keys a loop authenticates to TEAM
 * repos with (knowledge / notes / repos), one per vault. This is what the user
 * must register on the team git host. Distinct from the deploy key (host-
 * secrets, personal-repo only). Reads vaults/<v>/mounts/home/.ssh/id_ed25519.pub, or
 * derives it from the private key.
 */
export async function listVaultPublicKeys(user: string): Promise<{ vault: string; publicKey: string }[]> {
  const { listVaults } = await import("./vaults")
  const out: { vault: string; publicKey: string }[] = []
  for (const vault of listVaults(user)) {
    const sshDir = join(personalVaultDir(user, vault), "mounts", "home", ".ssh")
    const pubPath = join(sshDir, "id_ed25519.pub")
    const keyPath = join(sshDir, "id_ed25519")
    let pub = ""
    if (existsSyncBase(pubPath)) {
      pub = (await readFile(pubPath, "utf8")).trim()
    } else if (existsSyncBase(keyPath)) {
      try { const { stdout } = await execFileP("ssh-keygen", ["-y", "-f", keyPath]); pub = stdout.trim() } catch {}
    }
    if (pub) out.push({ vault, publicKey: pub })
  }
  return out
}

/**
 * Wipe personal/<user>/ AND the saved git-crypt key. Deploy keypair stays
 * (it's the SSH identity, reusable for the next import). The onboarding
 * dismissal marker is cleared because deleting the repo starts a new
 * onboarding lifecycle. Re-scaffolds an empty git-init'd personal/<user>/ so
 * workspace bind paths still resolve.
 */
export async function deletePersonalVault(userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const dir = personalDir(userId)
  try {
    await rm(dir, { recursive: true, force: true })
  } catch (e: any) {
    return { ok: false, error: `rm personal/ failed: ${e?.message ?? e}` }
  }
  const { rm: rmFile } = await import("node:fs/promises")
  await rmFile(personalGitCryptKeyPath(userId), { force: true }).catch(() => {})

  // Re-scaffold empty so the workspace doesn't have a hole. Mirrors
  // provisionUserPersonal but without re-running deploy-key gen.
  try {
    await mkdir(dir, { recursive: true })
    const pm = personalMemoryDir(userId)
    await mkdir(pm, { recursive: true })
    const pmIdx = `${pm}/MEMORY.md`
    if (!existsSyncBase(pmIdx)) await writeFile(pmIdx, PERSONAL_MEMORY_INDEX_STUB)
    await gitInitIfMissing(dir)
  } catch (e: any) {
    return { ok: false, error: `re-scaffold failed: ${e?.message ?? e}` }
  }

  try {
    await rmFile(onboardingDismissedPath(userId), { force: true })
  } catch (e: any) {
    return { ok: false, error: `reset onboarding failed: ${e?.message ?? e}` }
  }
  clearPersonalCache(userId)
  return { ok: true }
}

// git-crypt's per-file magic header (10 bytes): \x00 G I T C R Y P T \x00
const GIT_CRYPT_MAGIC = Buffer.from([0x00, 0x47, 0x49, 0x54, 0x43, 0x52, 0x59, 0x50, 0x54, 0x00])

/**
 * Returns tracked files under `.loopat/vaults/**` that are stored as
 * plaintext (i.e., the worktree blob doesn't start with the git-crypt magic
 * header). Reads the worktree directly: in a fresh clone where git-crypt
 * isn't unlocked, the worktree contents ARE the raw blobs, so non-encrypted
 * files are visibly plaintext here.
 */
async function detectExposedSecrets(repoDir: string): Promise<string[]> {
  // Anything under `.loopat/vaults/` stored as plaintext is an exposure and
  // refuses import.
  //
  // Symlinks are skipped: git stores a symlink's target as the blob, and
  // git-crypt's filter doesn't (and can't) encrypt that. The target path
  // itself isn't a secret value — and walkVaultFiles refuses to bind any
  // symlink whose realpath escapes personal/<user>/.
  const exposed: string[] = []
  let stdout = ""
  try {
    const r = await execFileP("git", ["-C", repoDir, "ls-files", "-z", ".loopat/vaults"])
    stdout = r.stdout
  } catch {
    return exposed
  }
  const files = stdout.split("\0").filter(Boolean)
  for (const f of files) {
    if (f.endsWith("/.gitkeep")) continue
    try {
      const lst = await lstat(join(repoDir, f))
      if (lst.isSymbolicLink()) continue
      const buf = await readFile(join(repoDir, f))
      if (buf.length === 0) continue
      if (!buf.subarray(0, GIT_CRYPT_MAGIC.length).equals(GIT_CRYPT_MAGIC)) {
        exposed.push(f)
      }
    } catch {
      // unreadable — skip
    }
  }
  return exposed
}

async function detectGitCryptEnabled(repoDir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileP("git", ["-C", repoDir, "ls-files", "-z"])
    const files = stdout.split("\0").filter((f) => f.endsWith(".gitattributes"))
    for (const f of files) {
      try {
        const content = await readFile(join(repoDir, f), "utf8")
        if (/filter=git-crypt/.test(content)) return true
      } catch {}
    }
    return false
  } catch {
    return false
  }
}

/**
 * Persist cryptKey (base64) to host-secrets/<user>/git-crypt.key and run
 * `git-crypt unlock` against the cloned repo. On failure, removes the saved
 * keyfile so a retry can paste a different key.
 */
async function unlockWithCryptKey(
  repoDir: string,
  userId: string,
  cryptKeyB64: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { saveGitCryptKey, gitCryptKeyExists } = await import("./git-crypt-key")
  try {
    const keyBuf = Buffer.from(cryptKeyB64.trim(), "base64")
    if (keyBuf.length < 32) {
      return { ok: false, error: "invalid git-crypt key (too short — must be base64-encoded export-key output)" }
    }
    await saveGitCryptKey(userId, keyBuf)
  } catch (e: any) {
    return { ok: false, error: `failed to save git-crypt key: ${e?.message ?? e}` }
  }
  const keyPath = personalGitCryptKeyPath(userId)
  try {
    await execFileP("git-crypt", ["unlock", keyPath], { cwd: repoDir })
    // The just-decrypted vault ssh key lands at the umask default (often 0664);
    // git can't carry 0600, so lock it down now — before the sandbox bind-mounts
    // it into $HOME — so both host git ops and in-container ssh accept it.
    await chmod(join(repoDir, ".loopat", "vaults", "default", "mounts", "home", ".ssh", "id_ed25519"), 0o600).catch(() => {})
    return { ok: true }
  } catch (e: any) {
    if (await gitCryptKeyExists(userId)) {
      const { rm: rmFile } = await import("node:fs/promises")
      await rmFile(keyPath, { force: true }).catch(() => {})
    }
    const stderr = (e?.stderr ?? "").toString().trim()
    if (/not the file you generated/i.test(stderr) || /Invalid key file/i.test(stderr)) {
      return { ok: false, error: "git-crypt unlock failed: wrong key (HMAC mismatch)" }
    }
    if (/command not found/i.test(stderr) || e?.code === "ENOENT") {
      return { ok: false, error: "git-crypt not installed on host (apt install git-crypt)" }
    }
    return { ok: false, error: `git-crypt unlock failed: ${stderr || e?.message || e}` }
  }
}

async function ensureSymlink(link: string, target: string) {
  try {
    await lstat(link)
  } catch {
    await symlink(target, link, "dir")
  }
}

/**
 * Idempotently materialize a per-loop git worktree of `repo` at `path` on
 * branch `branchName`. If the path already holds a worktree, no-op. If the
 * source isn't a git repo (e.g., knowledge without a remote), fall back to
 * a symlink so the path still resolves — those loops can't publish, but
 * read access still works.
 */
function ensureContextWorktree(repo: string, path: string, branchName: string, startRef?: string): Promise<void> {
  // Serialize per MAIN repo (not per path): `git worktree add` takes a lock on
  // the main repo, so two concurrent adds from the same repo — even to
  // different paths — can collide. Same-path races still hit the early-return
  // idempotency inside (see runExclusive).
  return runExclusive(`wt:${repo}`, () => _ensureContextWorktree(repo, path, branchName, startRef))
}
async function _ensureContextWorktree(repo: string, path: string, branchName: string, startRef?: string) {
  let stats: Awaited<ReturnType<typeof lstat>> | null = null
  try { stats = await lstat(path) } catch {}
  // Real dir with .git → already a worktree, leave it alone.
  if (stats?.isDirectory() && existsSyncBase(join(path, ".git"))) return

  // Source isn't a git repo — fall back to symlink (legacy shape).
  if (!existsSyncBase(join(repo, ".git"))) {
    try { await rm(path, { recursive: true, force: true }) } catch {}
    await ensureSymlink(path, repo)
    return
  }

  // Stale state (old symlink, empty dir, leftover from manual cleanup) → wipe + create.
  try { await rm(path, { recursive: true, force: true }) } catch {}
  try { await execFileP("git", ["-C", repo, "worktree", "prune"]) } catch {}
  // Start point honors the requested context ref:
  //   "HEAD" / undefined → local clone as-is, no fetch (fast, maybe stale)
  //   "origin/HEAD"      → fetch + origin's default branch (latest consensus)
  //   <sha>/tag/origin/* → fetch if missing, pin exactly (snapshot)
  const start = await resolveContextStart(repo, startRef)
  // -B (not -b): reset the branch if it lingers from a removed worktree, so a
  // rebuild always re-opens cleanly from the start point.
  // No start point → `worktree add -B <branch> <path>` tries to seed the new
  // branch from the main repo's HEAD. For an EMPTY context remote (e.g. a notes
  // repo with no commits) the clone's HEAD is an unborn ref (`ref: main`); once
  // the repo later gains an unrelated branch (master, pushed by another loop)
  // git no longer infers `--orphan` and dies with `fatal: invalid reference:
  // HEAD`. Pass `--orphan` ourselves so a startless worktree never depends on a
  // resolvable HEAD — it opens an empty branch the loop can commit onto.
  const tail = start ? ["-B", branchName, path, start] : ["--orphan", "-B", branchName, path]

  // git-crypt + worktree: the git-crypt key lives in the MAIN repo's
  // `.git/git-crypt`, but a worktree's gitdir is separate and has no key — so a
  // normal `worktree add` checkout runs the smudge filter, can't find the key,
  // and fails ("Unable to open key file"). For a git-crypt repo, add WITHOUT
  // checkout, then `git-crypt unlock` the worktree with the host key: that
  // installs the key into the worktree's gitdir AND decrypts the working tree.
  try {
    if (existsSyncBase(join(repo, ".git", "git-crypt"))) {
      // git-crypt + worktree: a worktree's gitdir has no git-crypt key, so the
      // checkout's smudge filter crashes ("Unable to open key file") — and
      // git-crypt doesn't support worktrees anyway (it wants a `.git` dir). We
      // don't NEED the worktree's vaults decrypted: the sandbox's vault mounts
      // read the MAIN repo's already-unlocked `personal/.loopat/vaults`. So
      // neutralize the smudge filter (`smudge=cat`, `required=false`) — the
      // git-crypt'd files (vaults/**) land encrypted-as-is, everything else
      // (memory, etc.) checks out plainly.
      await execFileP("git", ["-C", repo, "-c", "filter.git-crypt.smudge=cat", "-c", "filter.git-crypt.required=false", "worktree", "add", ...tail])
    } else {
      await execFileP("git", ["-C", repo, "worktree", "add", ...tail])
    }
  } catch (e: any) {
    // Idempotent recovery: if a concurrent builder already produced the
    // worktree (despite serialization, e.g. across process restarts), accept
    // it instead of dumping a raw stack trace.
    if (existsSyncBase(join(path, ".git"))) return
    throw e
  }
}

/**
 * ① pull, per docs/context-flow.md: a loop starts from consensus. Best-effort
 * fetch origin, then return `origin/main` as the worktree start-point so the
 * loop opens from the latest shared state. Returns null to fall back to local
 * HEAD (solo / offline / no remote / no origin/main yet).
 */
/** The remote's default branch (origin/HEAD) — e.g. main or master. Falls back
 *  to "main". loopat must NOT assume "main": team repos are often on "master". */
async function remoteDefaultBranch(dir: string): Promise<string> {
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    const b = stdout.trim().replace(/^origin\//, "")
    if (b) return b
  } catch {}
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "ls-remote", "--symref", "origin", "HEAD"])
    const m = stdout.match(/ref:\s+refs\/heads\/(\S+)\s+HEAD/)
    if (m?.[1]) return m[1]
  } catch {}
  // Bare mirrors don't carry a refs/remotes/origin/HEAD, but their own HEAD
  // symbolic-ref names the default branch the clone tracked — cheaper than (and
  // a fallback for) ls-remote, and correct for `ensureRepoMirror`'s mirrors.
  try {
    const { stdout } = await execFileP("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"])
    const b = stdout.trim().replace(/^origin\//, "")
    if (b) return b
  } catch {}
  return "main"
}

/**
 * Resolve a worktree start point from a context ref. Pure git, no reserved
 * words. "HEAD"/undefined → local HEAD (no fetch). "origin/HEAD" → remote
 * default (fetch). Anything else (sha/tag/origin/<branch>) → pin it, fetching
 * once if it isn't present locally. Returns null when nothing resolves (→ orphan).
 */
async function resolveContextStart(repo: string, ref?: string, sshCommand?: string): Promise<string | null> {
  const r = (ref ?? "HEAD").trim()
  if (r === "origin/HEAD") return remoteStartPoint(repo, sshCommand)
  if (r === "HEAD" || r === "") {
    return execFileP("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).then(() => "HEAD").catch(() => null)
  }
  const verify = () => execFileP("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${r}^{commit}`]).then(() => true).catch(() => false)
  if (await verify()) return r
  const env = sshCommand ? { ...process.env, GIT_SSH_COMMAND: sshCommand } : process.env
  await execFileP("git", ["-C", repo, "fetch", "--quiet", "origin"], { env, timeout: 30_000 }).catch(() => {})
  return (await verify()) ? r : null
}

async function remoteStartPoint(repo: string, sshCommand?: string): Promise<string | null> {
  try {
    await execFileP("git", ["-C", repo, "remote", "get-url", "origin"])
  } catch {
    return null
  }
  try {
    const env = sshCommand ? { ...process.env, GIT_SSH_COMMAND: sshCommand } : process.env
    await execFileP("git", ["-C", repo, "fetch", "--quiet", "origin"], { env, timeout: 15_000 })
  } catch {}
  const branch = await remoteDefaultBranch(repo)
  try {
    await execFileP("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `origin/${branch}^{commit}`])
    return `origin/${branch}`
  } catch {
    return null
  }
}

/**
 * Worktree from a PER-USER context main repo. When the main repo is absent (the
 * user declared no remote for this context — see ensureUserContext's strict
 * rule), the loop gets an EMPTY dir, never a fallback to a workspace default.
 */
async function ensurePerUserContextWorktree(repo: string, path: string, branch: string, startRef?: string) {
  if (!existsSyncBase(join(repo, ".git"))) {
    try { await rm(path, { recursive: true, force: true }) } catch {}
    await mkdir(path, { recursive: true })
    return
  }
  await ensureContextWorktree(repo, path, branch, startRef)
}

export async function ensureContextMounts(id: string, createdBy: string, refs?: ContextRefs) {
  return withSpan("ensureContextMounts", async () => {
  await mkdir(loopContextDir(id), { recursive: true })
  // knowledge / notes are per-user (cloned by ensureUserContext from the user's
  // personal-declared remotes). Each worktree opens from origin/main — a fresh
  // pull of consensus; the local main repo is just the fetch cache + worktree
  // host (docs/context-flow.md). Empty when the user declared no remote.
  await ensurePerUserContextWorktree(personalKnowledgeDir(createdBy), loopContextKnowledge(id), `loop/${id}`, refs?.knowledge)
  await ensurePerUserContextWorktree(personalNotesDir(createdBy), loopContextNotes(id), `loop/${id}`, refs?.notes)
  // personal is also a per-loop worktree — same shape, wired to the user's
  // private remote. ensureContextWorktree falls back to a symlink when
  // personal/ isn't a git repo yet.
  await ensureContextWorktree(personalDir(createdBy), loopContextPersonal(id), `loop/${id}`, refs?.personal)
  await mkdir(personalReposDir(createdBy), { recursive: true })
  await ensureSymlink(loopContextRepos(id), personalReposDir(createdBy))
  }) // end withSpan
}

const LIST_LOOPS_CACHE_TTL_MS = (() => {
  const configured = Number(process.env.LOOPAT_LIST_LOOPS_TTL_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : 5_000
})()

let listLoopsCache: { data: LoopMeta[]; expiresAt: number } | null = null
let listLoopsInFlight: { version: number; promise: Promise<LoopMeta[]> } | null = null
let listLoopsCacheVersion = 0

/**
 * Drop the cached snapshot and advance its generation. The active scan keeps
 * ownership of the single-flight handle; callers that start after this
 * invalidation wait for the next scan generation.
 */
export function invalidateLoopsCache(): void {
  listLoopsCache = null
  listLoopsCacheVersion++
}

async function scanLoops(): Promise<LoopMeta[]> {
  try {
    const ids = await readdir(loopsDir())
    const metas = await Promise.all(
      ids.map(async (id) => {
        try {
          const raw = await readFile(loopMetaPath(id), "utf8")
          return JSON.parse(raw) as LoopMeta
        } catch {
          return null
        }
      })
    )
    return metas.filter((m): m is LoopMeta => m !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  } catch (e: any) {
    if (e?.code === "ENOENT") return []
    throw e
  }
}

/**
 * Return the complete loop list. This deliberately keeps the existing
 * no-pagination contract while avoiding a full directory scan and meta.json
 * parse for every poller. Concurrent cold callers share one scan.
 */
export async function listLoops(): Promise<LoopMeta[]> {
  const requiredVersion = listLoopsCacheVersion

  while (true) {
    const now = Date.now()
    if (listLoopsCache && now < listLoopsCache.expiresAt) {
      return listLoopsCache.data.slice()
    }

    let scan = listLoopsInFlight
    if (!scan) {
      const version = listLoopsCacheVersion
      const promise = scanLoops().then((data) => {
        if (version === listLoopsCacheVersion) {
          listLoopsCache = { data, expiresAt: Date.now() + LIST_LOOPS_CACHE_TTL_MS }
        }
        return data
      })
      scan = { version, promise }
      listLoopsInFlight = scan
    }

    let data: LoopMeta[]
    try {
      data = await scan.promise
    } finally {
      if (listLoopsInFlight === scan) listLoopsInFlight = null
    }

    // A read only needs to include writes completed before it started. Later
    // invalidations are handed to callers that capture a newer generation.
    if (scan.version >= requiredVersion) return data.slice()
  }
}

// refreshLoopSandbox removed entirely — profile model re-composes every spawn.

async function shortBranchSlug(title: string): Promise<string> {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  return base || "loop"
}

async function initSubmodules(wd: string, repoName: string, userSsh: string) {
  try {
    const sshEnv = userSsh ? { ...process.env, GIT_SSH_COMMAND: userSsh } : process.env
    if (!existsSyncBase(join(wd, ".gitmodules"))) return
    await execFileP(
      "git", ["-C", wd, "submodule", "update", "--init", "--recursive"],
      { env: sshEnv, timeout: 120_000 },
    )
    try {
      const fixSubmodulePaths = (subDir: string) => {
        const gitFile = join(subDir, ".git")
        if (!existsSyncBase(gitFile)) return
        const content = readFileSync(gitFile, "utf8").trim()
        if (!content.startsWith("gitdir:")) return
        const gitdirRel = content.slice("gitdir:".length).trim()
        const gitdirAbs = resolve(subDir, gitdirRel)
        if (!existsSyncBase(gitdirAbs)) return
        writeFileSync(gitFile, `gitdir: ${gitdirAbs}\n`)
        const configPath = join(gitdirAbs, "config")
        if (existsSyncBase(configPath)) {
          let config = readFileSync(configPath, "utf8")
          config = config.replace(/\s*worktree\s*=\s*.+\n?/, "\n")
          writeFileSync(configPath, config)
        }
        try {
          for (const entry of readdirSync(subDir)) {
            const nested = join(subDir, entry)
            if (existsSyncBase(join(nested, ".git"))) fixSubmodulePaths(nested)
          }
        } catch {}
      }
      const { stdout: finalSubOut } = await execFileP("git", ["-C", wd, "submodule", "status", "--cached"])
      const topSubs = finalSubOut.trim().split("\n")
        .filter(Boolean)
        .map((l: string) => l.trim().split(/\s+/)[1])
        .filter(Boolean)
      for (const sub of topSubs) fixSubmodulePaths(join(wd, sub))
    } catch (e: any) {
      console.warn(`[loopat] submodule path fix failed for repo=${repoName}: ${e?.stderr ?? e?.message}`)
    }
  } catch (e: any) {
    console.warn(`[loopat] submodule init failed for repo=${repoName}: ${e?.stderr ?? e?.message}`)
  }
}

type DefaultModelSnapshot = Pick<
  NonNullable<LoopMeta["config"]>,
  "default_model" | "default_model_source" | "default_model_id"
>

async function resolveDefaultModelSnapshot(userId: string, vault: string): Promise<DefaultModelSnapshot> {
  const personalConfig = await loadPersonalConfig(userId, vault)
  const workspaceConfig = await loadConfig()

  // Fast path: the starred selector states its owner ("personal:" / "workspace:").
  // Resolve into that config file only. Going through pickProvider here would
  // hand a same-named personal provider the win no matter which star the user
  // clicked, and would then hunt for the chosen model in the wrong model list.
  const starred = parseDefault(personalConfig.default)
  const owned = pickProviderBySource(personalConfig, workspaceConfig, starred.providerName, starred.source, true)
  if (owned && starred.source) {
    const starredModel = (starred.modelId
      ? owned.provider.models.find((model) => model.id === starred.modelId)?.id
      : undefined)
      ?? owned.provider.models.find((model) => model.enabled !== false)?.id
      ?? owned.provider.models[0]?.id
    return {
      default_model: owned.name,
      default_model_source: starred.source,
      ...(starredModel ? { default_model_id: starredModel } : {}),
    }
  }

  // No star, a legacy unprefixed star, or the starred side is gone/disabled/keyless:
  // fall back to the name-only walk, which also implements "nothing chosen →
  // first usable provider (personal, then workspace)".
  const resolvedDefault = pickProvider(personalConfig, workspaceConfig, [], true)
  if (!resolvedDefault) return {}

  const personalDefault = parseDefault(personalConfig.default)
  const workspaceDefault = parseDefault(workspaceConfig.default ?? "")
  const selectedDefault = personalDefault.providerName === resolvedDefault.name
    ? personalDefault
    : workspaceDefault.providerName === resolvedDefault.name
      ? workspaceDefault
      : { providerName: resolvedDefault.name }
  const selectedModel = (selectedDefault.modelId
    ? resolvedDefault.provider.models.find((model) => model.id === selectedDefault.modelId)?.id
    : undefined)
    ?? resolvedDefault.provider.models.find((model) => model.enabled !== false)?.id
    ?? resolvedDefault.provider.models[0]?.id

  return {
    default_model: resolvedDefault.name,
    default_model_source: Object.prototype.hasOwnProperty.call(personalConfig.providers, resolvedDefault.name)
      ? "personal"
      : "workspace",
    ...(selectedModel ? { default_model_id: selectedModel } : {}),
  }
}

/**
 * Upgrade unfinished pre-snapshot loops before a personal settings write.
 * This preserves the default that was in effect immediately before the write,
 * so legacy loops get the same stable semantics as newly-created loops.
 */
export async function pinUnpinnedLoopDefaults(userId: string): Promise<number> {
  const unpinned = (await listLoops()).filter((meta) =>
    !meta.archived
    && effectiveDriver(meta) === userId
    && !meta.config?.default_model,
  )
  let pinned = 0
  for (const meta of unpinned) {
    const snapshot = await resolveDefaultModelSnapshot(userId, meta.config?.vault ?? "default")
    if (!snapshot.default_model) continue
    const updated = await patchLoopMeta(meta.id, { config: snapshot })
    if (updated) pinned++
  }
  return pinned
}

export async function createLoop(opts: {
  title: string
  repo?: string
  createdBy: string
  metadata?: Record<string, unknown>
  profiles?: string[]
  vault?: string
  runtimeEnv?: Record<string, string>
  mountAllLoops?: boolean
  /** Per-component git ref for context freshness; default "HEAD" (cached, fast). */
  context?: ContextRefs
}): Promise<LoopMeta> {
  const refs: ContextRefs = {
    personal: opts.context?.personal ?? "HEAD",
    knowledge: opts.context?.knowledge ?? "HEAD",
    notes: opts.context?.notes ?? "HEAD",
  }
  await ensureWorkspaceDirs()
  const personalRefreshWarning = await refreshPersonalForLoop(opts.createdBy).catch(
    (e: any) => `personal refresh failed: ${e?.message ?? e}`,
  )
  // A default is a creation-time preference, not a live reference. Persist the
  // exact resolved provider/model so an unfinished loop does not silently move
  // to a different model when the user later changes Settings. If no usable
  // provider exists yet (notably during onboarding), leave the fields absent;
  // the normal runtime fallback can resolve one after setup is complete.
  const defaultModelSnapshot = await resolveDefaultModelSnapshot(opts.createdBy, opts.vault ?? "default")
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  const meta: LoopMeta = {
    id,
    title: opts.title.trim() || "untitled",
    createdAt,
    createdBy: opts.createdBy,
    driver: opts.createdBy,
    driverHistory: [{ driver: opts.createdBy, since: createdAt }],
  }
  if (defaultModelSnapshot.default_model) {
    meta.config = { ...defaultModelSnapshot }
  }
  if (opts.metadata && Object.keys(opts.metadata).length > 0) {
    meta.metadata = opts.metadata
  }
  if (opts.profiles && opts.profiles.length > 0) {
    meta.config = { ...(meta.config ?? {}), profiles: opts.profiles }
  }
  if (opts.vault && opts.vault !== "default") {
    meta.config = { ...(meta.config ?? {}), vault: opts.vault }
  }
  if (opts.mountAllLoops) {
    meta.config = { ...(meta.config ?? {}), mount_all_loops: true }
  }
  if (opts.runtimeEnv && Object.keys(opts.runtimeEnv).length > 0) {
    meta.config = { ...(meta.config ?? {}), runtime_env: opts.runtimeEnv }
  }
  return withSpan("createLoop", async (rootSpan) => {
    rootSpan.setAttribute("loop.repo", opts.repo ?? "none")
    await mkdir(loopDir(id), { recursive: true })
    await mkdir(loopClaudeDir(id), { recursive: true })

    // Pull the per-user knowledge/notes FIRST: clones the user's knowledge repo
    // and reads its .loopat/config.json for the notes remote + repo roster.
    // This must happen before composing loop/.claude: team/profile MCP config
    // lives in the per-user knowledge worktree, and compose is a frozen
    // snapshot for this loop.
    const ctxWarnings = await ensureUserContext(opts.createdBy, opts.vault ?? "default", refs).catch(
      (e: any) => { console.warn(`[loopat] ensureUserContext(${opts.createdBy}): ${e?.message ?? e}`); return [`context init failed: ${e?.message ?? e}`] },
    )
    if (personalRefreshWarning) ctxWarnings.unshift(personalRefreshWarning)
    if (ctxWarnings.length) meta.contextWarnings = ctxWarnings

    await composeLoopClaudeConfig(id, opts.createdBy, opts.profiles)
    await writeLoopSettings(id)

    const repoList = opts.repo
      ? [...new Set(opts.repo.split(",").map(s => s.trim()).filter(Boolean))]
      : []

    // Resolve every requested repo before creating any worktree so single- and
    // multi-repo requests fail consistently when one or more repos are invalid.
    const repoMirrors = new Map<string, string>()
    let userSsh = ""
    if (repoList.length > 0) {
      const pcfg = await loadPersonalConfig(opts.createdBy)
      const rosterRepoNames = new Set(
        (pcfg.repos ?? [])
          .filter((spec) => spec?.name && spec?.git)
          .map((spec) => spec.name),
      )
      const missingRepoNames = repoList.filter((name) => !rosterRepoNames.has(name))
      if (missingRepoNames.length > 0) throw repoNotFoundError(missingRepoNames)

      userSsh = sshCommandForUser(opts.createdBy, opts.vault ?? "default")
      const failedRepoNames: string[] = []
      for (const repoName of repoList) {
        const repoPath = await ensureRepoMirror(opts.createdBy, repoName, userSsh)
        if (repoPath) repoMirrors.set(repoName, repoPath)
        else failedRepoNames.push(repoName)
      }
      if (failedRepoNames.length > 0) throw repoNotFoundError(failedRepoNames)
    }

    if (repoList.length === 1) {
      const repoName = repoList[0]
      const repoPath = repoMirrors.get(repoName)!
      const branch = `loop/${(await shortBranchSlug(meta.title))}-${id.slice(0, 6)}`
      try {
        const start = await remoteStartPoint(repoPath, userSsh)
        const addArgs = start
          ? ["-C", repoPath, "worktree", "add", "-b", branch, loopWorkdir(id), start]
          : ["-C", repoPath, "worktree", "add", "-b", branch, loopWorkdir(id)]
        await execFileP("git", addArgs)
        await initSubmodules(loopWorkdir(id), repoName, userSsh)
        meta.repo = repoName
        meta.branch = branch
      } catch (e: any) {
        console.warn(`[loopat] git worktree add failed for repo=${repoName}: ${e?.stderr ?? e?.message}`)
        await mkdir(loopWorkdir(id), { recursive: true })
      }
    } else if (repoList.length > 1) {
      await mkdir(loopWorkdir(id), { recursive: true })
      const branches: string[] = []
      const succeeded: string[] = []
      for (const repoName of repoList) {
        const repoPath = repoMirrors.get(repoName)!
        const branch = `loop/${(await shortBranchSlug(meta.title))}-${id.slice(0, 6)}-${await shortBranchSlug(repoName)}`
        const checkoutDir = join(loopWorkdir(id), repoName)
        try {
          const start = await remoteStartPoint(repoPath, userSsh)
          const addArgs = start
            ? ["-C", repoPath, "worktree", "add", "-b", branch, checkoutDir, start]
            : ["-C", repoPath, "worktree", "add", "-b", branch, checkoutDir]
          await execFileP("git", addArgs)
          await initSubmodules(checkoutDir, repoName, userSsh)
          succeeded.push(repoName)
          branches.push(branch)
        } catch (e: any) {
          console.warn(`[loopat] git worktree add failed for repo=${repoName}: ${e?.stderr ?? e?.message}`)
        }
      }
      if (succeeded.length > 0) {
        meta.repo = succeeded.join(",")
        meta.branch = branches.join(",")
      }
    } else {
      await mkdir(loopWorkdir(id), { recursive: true })
    }

    await ensureContextMounts(id, effectiveDriver(meta), refs)

    // Record the exact commit each context worktree landed on, so a snapshot
    // loop can be reproduced by passing these shas back as context refs.
    meta.versions = {
      personal: await worktreeHead(loopContextPersonal(id)),
      knowledge: await worktreeHead(loopContextKnowledge(id)),
      notes: await worktreeHead(loopContextNotes(id)),
    }

    await writeFile(loopMetaPath(id), JSON.stringify(meta, null, 2))
    invalidateLoopsCache()
    return meta
  })
}

/** Short HEAD sha of a context worktree, or null when empty/absent. */
async function worktreeHead(dir: string): Promise<string | null> {
  return execFileP("git", ["-C", dir, "rev-parse", "--short", "HEAD"]).then((r) => r.stdout.trim()).catch(() => null)
}

// ── knowledge proposals (gated promote, docs/context-flow.md "Gates") ────
//
// A loop's knowledge commits wait on its local `loop/<id>` ref. These helpers
// are the review&merge side: list proposals (branches ahead of origin's
// default), merge one into main (an ordinary UI loop: fetch → merge → push
// with the user's key), or discard one. All against the per-user knowledge
// main clone — proposals stay local until someone else must see them.

// A proposal can live as a local `loop/<id>` branch (this machine's loop) or,
// after cross-review push, as `origin/loop/<id>` (visible on every machine).
export type KnowledgeProposal = { branch: string; ahead: number; subjects: string[]; remote?: boolean }

const PROPOSAL_BRANCH_RE = /^loop\/[a-zA-Z0-9_-]+$/

async function refShortNames(repo: string, prefix: string): Promise<string[]> {
  const { stdout } = await execFileP("git", ["-C", repo, "for-each-ref", prefix, "--format=%(refname:short)"]).catch(() => ({ stdout: "" }))
  return stdout.split("\n").map((s) => s.trim()).filter(Boolean)
}

async function proposalSubjects(repo: string, ref: string, base: string): Promise<string[]> {
  const log = await execFileP("git", ["-C", repo, "log", "--format=%s", `${base}..${ref}`]).catch(() => null)
  return log ? log.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : []
}

/** Resolve a `loop/<id>` proposal to a real ref: a local branch wins; else the
 *  fetched remote-tracking ref `origin/loop/<id>`. Null if neither exists. */
async function resolveProposalRef(repo: string, branch: string): Promise<string | null> {
  for (const ref of [branch, `origin/${branch}`]) {
    const ok = await execFileP("git", ["-C", repo, "rev-parse", "--verify", "--quiet", ref]).then(() => true).catch(() => false)
    if (ok) return ref
  }
  return null
}

/** Fetch every machine's proposal branches so they surface here too. Best-effort. */
async function fetchProposalRefs(repo: string, sshEnv: NodeJS.ProcessEnv): Promise<void> {
  await execFileP("git", ["-C", repo, "fetch", "--quiet", "origin", "+refs/heads/loop/*:refs/remotes/origin/loop/*"], { env: sshEnv, timeout: 30_000 }).catch(() => {})
}

/** Parse owner/name from a git URL — ssh (`git@host:owner/name.git`) or https
 *  (`https://host/owner/name`). owner keeps slashes (GitLab nested namespaces). */
export function parseRepoRef(gitUrl: string): { owner: string; name: string } | null {
  if (!gitUrl) return null
  const s = gitUrl.trim().replace(/\.git$/, "")
  const https = s.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i)
  const ssh = s.match(/^[^@/]+@[^:]+:(.+)$/)
  const path = https ? https[1] : ssh ? ssh[1] : s
  const idx = path.lastIndexOf("/")
  if (idx <= 0) return null
  return { owner: path.slice(0, idx), name: path.slice(idx + 1) }
}

/** The knowledge repo's git-host ref for PR/MR creation. Prefers the structured
 *  `{owner,name}` in personal config (D8 — robust for nested namespaces); falls
 *  back to parsing the cloned knowledge repo's origin URL. */
async function knowledgeRepoRef(user: string): Promise<{ owner: string; name: string } | null> {
  const pcfg = (await loadPersonalConfig(user).catch(() => null)) as any
  const k = pcfg?.knowledge
  if (k?.owner && k?.name) return { owner: String(k.owner), name: String(k.name) }
  const repo = personalKnowledgeDir(user)
  const url = await execFileP("git", ["-C", repo, "remote", "get-url", "origin"]).then((r) => r.stdout.trim()).catch(() => "")
  return parseRepoRef(url)
}

/** Extract the persisted https credential (PAT/OAuth token) from a repo's origin
 *  URL (`https://login:token@host`). The personal repo carries it (git-https);
 *  team repos are ssh, so this only ever reads the user's own personal clone. */
async function extractGitToken(repoDir: string): Promise<string | null> {
  if (!existsSyncBase(join(repoDir, ".git"))) return null
  const url = await execFileP("git", ["-C", repoDir, "remote", "get-url", "origin"]).then((r) => r.stdout.trim()).catch(() => "")
  const m = url.match(/^https?:\/\/[^:/@]+:([^@]+)@/)
  return m ? decodeURIComponent(m[1]) : null
}

/** Is this proposal present as a LOCAL branch (vs remote-only)? Used to gate
 *  discard of cross-machine proposals (D5: remote → author/admin only). */
export async function isLocalProposal(user: string, branch: string): Promise<boolean> {
  if (!PROPOSAL_BRANCH_RE.test(branch)) return false
  const repo = personalKnowledgeDir(user)
  return execFileP("git", ["-C", repo, "rev-parse", "--verify", "--quiet", branch]).then(() => true).catch(() => false)
}

export async function listKnowledgeProposals(user: string, vault = "default"): Promise<KnowledgeProposal[]> {
  const repo = personalKnowledgeDir(user)
  if (!existsSyncBase(join(repo, ".git"))) return []
  const sshEnv = { ...process.env, GIT_SSH_COMMAND: sshCommandForUser(user, vault) }
  await fetchProposalRefs(repo, sshEnv)
  const def = await remoteDefaultBranch(repo)
  const base = `origin/${def}`
  const localNames = await refShortNames(repo, "refs/heads/loop/")          // "loop/<id>"
  const remoteFull = await refShortNames(repo, "refs/remotes/origin/loop/") // "origin/loop/<id>"
  const localSet = new Set(localNames)
  const out: KnowledgeProposal[] = []
  for (const branch of localNames) {
    const subjects = await proposalSubjects(repo, branch, base)
    if (subjects.length > 0) out.push({ branch, ahead: subjects.length, subjects: subjects.slice(0, 10) })
  }
  for (const full of remoteFull) {
    const branch = full.replace(/^origin\//, "")
    if (localSet.has(branch)) continue // local copy already listed
    const subjects = await proposalSubjects(repo, full, base)
    if (subjects.length > 0) out.push({ branch, ahead: subjects.length, subjects: subjects.slice(0, 10), remote: true })
  }
  return out
}

export async function knowledgeProposalDiff(user: string, branch: string): Promise<string> {
  const repo = personalKnowledgeDir(user)
  if (!PROPOSAL_BRANCH_RE.test(branch)) throw new Error("invalid branch")
  const def = await remoteDefaultBranch(repo)
  const ref = (await resolveProposalRef(repo, branch)) ?? branch
  const { stdout } = await execFileP("git", ["-C", repo, "diff", `origin/${def}...${ref}`], { maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

/**
 * Self-review merge of a proposal into origin's default branch — fetch → merge
 * → push with the user's vault key (the no-AI UI loop). A real conflict is held
 * back. A permission/branch-protection rejection (no write access) is reported
 * as `needsReview` so the UI can steer to the cross-review (request-review) path
 * instead of showing a raw git error. Works on local OR remote-only proposals.
 */
export async function mergeKnowledgeProposal(user: string, branch: string, vault = "default"): Promise<{ ok: true } | { ok: false; conflict?: boolean; needsReview?: boolean; error: string }> {
  const repo = personalKnowledgeDir(user)
  if (!PROPOSAL_BRANCH_RE.test(branch)) return { ok: false, error: "invalid branch" }
  const sshEnv = { ...process.env, GIT_SSH_COMMAND: sshCommandForUser(user, vault) }
  const def = await remoteDefaultBranch(repo)
  const tmp = join(repo, ".git", `proposal-merge-${Date.now()}`)
  try {
    await fetchProposalRefs(repo, sshEnv)
    await execFileP("git", ["-C", repo, "fetch", "--quiet", "origin"], { env: sshEnv, timeout: 30_000 })
    const mergeRef = await resolveProposalRef(repo, branch)
    if (!mergeRef) return { ok: false, error: "proposal not found" }
    // Merge in a throwaway worktree so the user's clone HEAD is never touched.
    await execFileP("git", ["-C", repo, "worktree", "add", "--detach", tmp, `origin/${def}`])
    try {
      await execFileP("git", ["-C", tmp, "-c", "user.email=loopat@local", "-c", "user.name=loopat", "merge", "--no-ff", "-m", `merge proposal ${branch}`, mergeRef])
    } catch {
      await execFileP("git", ["-C", tmp, "merge", "--abort"]).catch(() => {})
      return { ok: false, conflict: true, error: "merge conflict — resolve in a loop, the proposal is kept" }
    }
    await execFileP("git", ["-C", tmp, "push", "origin", `HEAD:${def}`], { env: sshEnv, timeout: 30_000 })
    // Merged — drop the branch locally and (best-effort) remotely.
    await execFileP("git", ["-C", repo, "branch", "-D", branch]).catch(() => {})
    await execFileP("git", ["-C", repo, "push", "origin", "--delete", branch], { env: sshEnv, timeout: 30_000 }).catch(() => {})
    return { ok: true }
  } catch (e: any) {
    const raw = (e?.stderr ?? e?.message ?? String(e)).toString()
    const firstLine = raw.split("\n").map((s: string) => s.trim()).filter(Boolean).pop() ?? "merge failed"
    if (/permission|denied|rejected|pre-receive|protected|forbidden|\b403\b/i.test(raw)) {
      return { ok: false, needsReview: true, error: firstLine }
    }
    return { ok: false, error: firstLine }
  } finally {
    await execFileP("git", ["-C", repo, "worktree", "remove", "--force", tmp]).catch(() => {})
  }
}

export async function discardKnowledgeProposal(user: string, branch: string, vault = "default"): Promise<boolean> {
  const repo = personalKnowledgeDir(user)
  if (!PROPOSAL_BRANCH_RE.test(branch)) return false
  const local = await execFileP("git", ["-C", repo, "branch", "-D", branch]).then(() => true).catch(() => false)
  const sshEnv = { ...process.env, GIT_SSH_COMMAND: sshCommandForUser(user, vault) }
  const remote = await execFileP("git", ["-C", repo, "push", "origin", "--delete", branch], { env: sshEnv, timeout: 30_000 }).then(() => true).catch(() => false)
  return local || remote
}

/**
 * Cross-review: a contributor without merge-to-main access publishes a proposal
 * for human review. Push `loop/<id>` to origin with the vault SSH key, then open
 * a PR/MR via the provider (token pulled from the personal repo's persisted
 * https credential — knowledge git is ssh, so it carries none). Degrades to a
 * plain push ("open the PR by hand") when the provider can't open reviews or no
 * token is available. A fully read-only user (can't even push the branch) gets
 * `needsAuth` so the UI can tell them which access to request.
 */
export async function pushKnowledgeProposal(
  user: string,
  branch: string,
  vault = "default",
): Promise<
  | { ok: true; pushed: true; url: string | null; manual?: boolean }
  | { ok: false; pushed: boolean; error: string; needsAuth?: boolean }
> {
  const repo = personalKnowledgeDir(user)
  if (!PROPOSAL_BRANCH_RE.test(branch)) return { ok: false, pushed: false, error: "invalid branch" }
  if (!existsSyncBase(join(repo, ".git"))) return { ok: false, pushed: false, error: "knowledge repo not cloned" }
  const ref = await resolveProposalRef(repo, branch)
  if (!ref) return { ok: false, pushed: false, error: "proposal not found" }
  const sshEnv = { ...process.env, GIT_SSH_COMMAND: sshCommandForUser(user, vault) }
  try {
    await execFileP("git", ["-C", repo, "push", "origin", `${ref}:refs/heads/${branch}`], { env: sshEnv, timeout: 30_000 })
  } catch (e: any) {
    const raw = (e?.stderr ?? e?.message ?? String(e)).toString()
    const lines = raw.split("\n").map((s: string) => s.trim()).filter(Boolean)
    const remoteLines = lines.filter((l: string) => /^remote:\s/.test(l)).map((l: string) => l.replace(/^remote:\s*/, ""))
    const error = remoteLines.join("; ") || lines.pop() || "push failed"
    const isAuthFailure = /permission denied|authentication failed|could not read from remote|access denied|host key|no such identity/i.test(raw)
    return { ok: false, pushed: false, error, ...(isAuthFailure && { needsAuth: true }) }
  }
  const provider = await resolveProvider()
  const repoRef = await knowledgeRepoRef(user)
  const token = await extractGitToken(personalDir(user))
  if (!provider?.createReview || !repoRef || !token) {
    return { ok: true, pushed: true, url: null, manual: true } // branch is up; open the PR/MR by hand
  }
  const def = await remoteDefaultBranch(repo)
  const subjects = await proposalSubjects(repo, ref, `origin/${def}`)
  const title = subjects[0] ?? `knowledge proposal ${branch}`
  const body = subjects.length > 1 ? subjects.map((s) => `- ${s}`).join("\n") : ""
  try {
    const review = await provider.createReview({ token, baseUrl: provider.baseUrl }, repoRef, { head: branch, base: def, title, body })
    return { ok: true, pushed: true, url: review.url }
  } catch (e: any) {
    return { ok: false, pushed: true, error: (e?.message ?? "create review failed").toString(), needsAuth: true }
  }
}

/**
 * Spawn a child "distill loop" from a source loop. The child's workdir gets
 * a point-in-time snapshot of the source's conversation files plus a
 * project-tier CLAUDE.md telling the AI it's a distill loop. Distill is a
 * workflow, not a permission — knowledge is rw everywhere; what makes this
 * loop special is its prompt + snapshot, and its knowledge commits wait on
 * `loop/<id>` for review&merge like any other loop's. The source is not
 * touched. Any authenticated user may distill any loop — distill is a
 * read-only relationship.
 */
export async function distillLoop(
  sourceId: string,
  byUser: string,
  metadata?: Record<string, unknown>,
): Promise<LoopMeta> {
  const source = await getLoop(sourceId)
  if (!source) throw new Error(`source loop ${sourceId} not found`)

  const shortId = source.id.slice(0, 6)
  // Distill is a workflow, not a permission: what makes this loop special is
  // its prompt + source snapshot. knowledge is rw everywhere; its gate is on
  // the promote edge (commit waits on loop/<id> for review&merge).
  const child = await createLoop({
    title: `distill: ${shortId} ${source.title}`,
    createdBy: byUser,
    metadata: {
      loop_kind: "distill",
      source_loop_id: sourceId,
      ...metadata,
    },
  })

  // Snapshot the source's conversation into the child's workdir.
  const sourceDir = join(loopWorkdir(child.id), "source")
  await mkdir(sourceDir, { recursive: true })
  for (const [from, to] of [
    [loopHistoryPath(sourceId), join(sourceDir, "messages.jsonl")],
    [loopChatHistoryPath(sourceId), join(sourceDir, "chat_history.jsonl")],
  ]) {
    if (existsSyncBase(from)) {
      await copyFile(from, to)
    }
  }

  // Drop the distill kind's project-tier CLAUDE.md into the workdir. Claude
  // Code auto-loads <workdir>/CLAUDE.md (settingSources includes "project").
  const tmpl = loopKindClaudePath("distill")
  if (existsSyncBase(tmpl)) {
    await copyFile(tmpl, join(loopWorkdir(child.id), "CLAUDE.md"))
  }

  return child
}

export async function getLoop(id: string): Promise<LoopMeta | null> {
  try {
    const raw = await readFile(loopMetaPath(id), "utf8")
    return JSON.parse(raw) as LoopMeta
  } catch {
    return null
  }
}

export async function patchLoopMeta(id: string, patch: Partial<LoopMeta>): Promise<LoopMeta | null> {
  const meta = await getLoop(id)
  if (!meta) return null
  const updated = { ...meta, ...patch }
  // `config` is a nested object that many callers patch field-by-field
  // (default_model/provider, permission_mode, goal, vault, profiles, …). The
  // top-level spread above REPLACES it wholesale, so a partial write like
  // `{config:{permission_mode}}` would silently wipe sibling keys such as
  // default_model — that's how a user's UI-selected provider got lost after an
  // idle-timeout respawn (the persisted default_model was clobbered by a later
  // permission_mode patch, so resolveProvider fell back to the personal
  // default). Deep-merge config so each patch only touches the keys it sets.
  if (patch.config) updated.config = { ...(meta.config ?? {}), ...patch.config }
  await writeFile(loopMetaPath(id), JSON.stringify(updated, null, 2))
  invalidateLoopsCache()
  return updated
}

export async function loopExists(id: string): Promise<boolean> {
  try {
    const s = await stat(loopDir(id))
    return s.isDirectory()
  } catch {
    return false
  }
}

export async function backfillAllMounts(): Promise<number> {
  let count = 0
  try {
    const ids = await readdir(loopsDir())
    for (const id of ids) {
      try {
        const meta = await getLoop(id)
        if (!meta?.createdBy) {
          console.warn(`[loopat] loop ${id}: meta missing createdBy — skipping mount backfill`)
          continue
        }
        await ensureContextMounts(id, effectiveDriver(meta))
        count++
      } catch {}
    }
  } catch {}
  return count
}
