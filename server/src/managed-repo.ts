/**
 * Managed personal git repo: provisioning state machine.
 *
 * When the workspace has a `gitProvider` configured (admin set under
 * Settings → Git Provider), a user can opt in at register time to have the
 * platform stand up a personal git repo for them. This module owns the
 * provisioning lifecycle:
 *
 *   queued → provisioning → ready
 *                       ↘ failed → (user/admin retries) → queued
 *
 * Steps inside provisioning (each idempotent against partial prior state):
 *
 *   1. Read gitProvider config (must exist).
 *   2. Read existing deploy keypair from host-secrets/<user>/ (created at
 *      register time by ensurePersonalKeypair); generate if missing.
 *   3. createRepo on the provider — failure here is hard-fail; caller (or
 *      admin) must drop the orphan before retry. Computes managedRepo.url
 *      as git@<sshHost>:<groupPath>/<repoName>.git.
 *   4. addDeployKey with can_push=true. If a prior attempt left a stale key
 *      id on the user, delete it first (best-effort) so retries don't pile
 *      keys up on the provider side.
 *   5. Materialize the key + ssh-config block + known_hosts line under the
 *      user's `default` vault — top-level `.ssh/` dir auto-binds at
 *      $HOME/.ssh/ inside any sandbox they spawn.
 *   6. Persist managedRepo {state:"ready", url, deployKeyId} and copy
 *      personalRepo := url if the user doesn't already have a manual one.
 *
 * No external job queue: an in-process Set guards concurrent provisioning of
 * the same user, and the worker is just `setImmediate(run)`. Crashes mid-
 * flight are recovered by `recoverOnStartup()` (called from index.ts on
 * boot) which re-enqueues anyone left in queued/provisioning.
 */
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { execFile } from "node:child_process"
import { findUser, listUsers, setManagedRepo, setPersonalRepo } from "./auth"
import { loadConfig, type GitProviderConfig } from "./config"
import { getGitProvider, type AntcodeUserKeyProvider } from "./git-providers"
import { ensurePersonalKeypair } from "./personal-keys"
import { hostDeployKeyPath, personalDir } from "./paths"
import { personalVaultMountsHomeDir } from "./paths"
import { DEFAULT_VAULT } from "./vaults"

const execFileP = promisify(execFile)

// Sentinel block markers used to rewrite our slice of ~/.ssh/config and
// known_hosts without disturbing whatever else the user has put in those
// files via the default vault.
const SSH_CONFIG_BEGIN = "# loopat-managed BEGIN"
const SSH_CONFIG_END = "# loopat-managed END"
const KNOWN_HOSTS_TAG = "# loopat-managed"

// In-flight set: prevents two enqueueProvision calls for the same user from
// racing the worker. The actual job is fire-and-forget — completion just
// removes the user from the set.
const inflight = new Set<string>()

// Transient PAT pool for antcode managed-flow. The user-supplied PAT lives
// here only between enqueueProvision() and runProvision()'s addUserKey step.
// Never persisted, never logged. Cleared in `finally` after each run.
const pendingPats = new Map<string, string>()

function defaultRepoName(template: string, userId: string): string {
  return template.replaceAll("{username}", userId)
}

function defaultDeployKeyTitle(template: string, userId: string): string {
  return template.replaceAll("{username}", userId)
}

function computeSshUrl(cfg: GitProviderConfig, repoName: string): string {
  return `${cfg.sshUser}@${cfg.sshHost}:${cfg.groupPath}/${repoName}.git`
}

/**
 * Mark the user as queued and fire the worker. Idempotent: if the user is
 * already in flight or already ready, no-op. Safe to call from anywhere
 * (register, admin trigger, retry endpoint).
 *
 * `antcodePat` is required for managed-antcode provisioning (the worker uses
 * it to register a PERSONAL_KEY on the user's antcode account so push works).
 * Stored in a transient in-memory map for the duration of one worker run
 * only — never persisted. Ignored for non-antcode providers.
 */
export async function enqueueProvision(userId: string, antcodePat?: string): Promise<void> {
  const user = await findUser(userId)
  if (!user) return
  const cur = user.managedRepo?.state
  if (cur === "ready") return
  if (inflight.has(userId)) return
  await setManagedRepo(userId, { state: "queued", error: undefined })
  inflight.add(userId)
  if (antcodePat) pendingPats.set(userId, antcodePat)
  setImmediate(() => {
    runProvision(userId)
      .catch((e) => {
        console.error(`[managed-repo] worker crashed for ${userId}:`, e)
      })
      .finally(() => {
        inflight.delete(userId)
        pendingPats.delete(userId)
      })
  })
}

/**
 * Explicit retry: clears error and re-enqueues. Distinct from enqueueProvision
 * because retry intentionally restarts after a failed state — caller decides
 * whether retry is appropriate. Retry of an antcode provision needs a fresh
 * PAT from the user (we don't persist them); caller must supply it.
 */
export async function requestRetry(userId: string, antcodePat?: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await findUser(userId)
  if (!user) return { ok: false, error: "user not found" }
  if (user.managedRepo?.state === "provisioning" || inflight.has(userId)) {
    return { ok: false, error: "already in progress" }
  }
  const cfg = await loadConfig()
  if (cfg.gitProvider?.kind === "antcode" && !antcodePat) {
    return { ok: false, error: "Aone Code personal access token required to retry" }
  }
  await enqueueProvision(userId, antcodePat)
  return { ok: true }
}

/**
 * Worker entry point — runs each provisioning step in order, recording errors
 * to the user record so the UI can surface them. Never throws; on failure
 * sets state to "failed" with the error message.
 */
async function runProvision(userId: string): Promise<void> {
  const startAttempt = (await findUser(userId))?.managedRepo?.attempt ?? 0
  await setManagedRepo(userId, {
    state: "provisioning",
    attempt: startAttempt + 1,
    error: undefined,
  })

  try {
    const cfg = await loadConfig()
    const gp = cfg.gitProvider
    if (!gp) throw new Error("workspace gitProvider is not configured")
    if (!gp.token) throw new Error("workspace gitProvider has no token configured")
    const provider = getGitProvider(gp)

    const keypair = await ensurePersonalKeypair(userId)
    if (!keypair.publicKey) {
      throw new Error("ssh-keygen unavailable on host — install openssh-client and retry")
    }

    const repoName = defaultRepoName(gp.repoNameTemplate, userId)
    const keyTitle = defaultDeployKeyTitle(gp.deployKeyTitle, userId)

    // Step 1: get-or-create the repo. If a prior attempt succeeded but later
    // steps failed (and deleteRepo rollback also failed), the repo already
    // exists — reuse it instead of erroring on "duplicate name".
    let created: { sshUrl: string }
    try {
      created = await provider.getRepo(repoName) ?? await provider.createRepo(repoName)
    } catch (e: any) {
      throw new Error(`createRepo failed: ${e?.message ?? e}`)
    }
    const sshUrl = created.sshUrl || computeSshUrl(gp, repoName)

    // Step 2: grant push access. Diverges per provider:
    //   - antcode: register the SSH key as a PERSONAL_KEY on the user's own
    //     antcode account (PAT-authenticated), then add the user as a
    //     project Maintainer. Required because v3 project deploy keys are
    //     read-only and can't push.
    //   - github: attach a deploy key with write access. Single API call.
    // On failure we delete the freshly-created repo so retries start clean.
    // (For antcode the PERSONAL_KEY stays on the user's account if addUserKey
    // succeeded but addProjectMember failed — see docs; we don't reverse it.)
    let recordedKeyId: string | undefined
    try {
      if (gp.kind === "antcode") {
        const pat = pendingPats.get(userId)
        if (!pat) throw new Error("Aone Code personal access token missing (not supplied at register/retry)")
        const antcode = provider as AntcodeUserKeyProvider
        const validated = await antcode.validateUserToken(pat)
        if (!validated.ok) throw new Error(`Aone Code token validation failed: ${validated.error}`)
        // Capture the antcode profile identity so finalizeManagedRepoAfterImport
        // can seed .gitconfig. Persisted on ManagedRepoInfo (no PII leaks: the
        // user record already has the loopat userId; email is what the user
        // pushes commits as anyway, so it's their git-public identity).
        const gitEmail = validated.email
        const gitName = validated.name || validated.username || undefined
        if (gitEmail || gitName) {
          await setManagedRepo(userId, { gitName, gitEmail })
        }
        await antcode.addUserKey(pat, keyTitle, keypair.publicKey)
        // 40 = Maintainer (push + protect branches). Owner (50) would also
        // grant repo deletion which we don't want to delegate.
        await antcode.addProjectMember(repoName, validated.userId, 40)
      } else {
        // Clear any prior deploy key from a previous failed attempt so retries
        // don't pile keys on the provider side. Best-effort: deleteDeployKey
        // already treats 404 as success, anything else we swallow with a warning.
        const existing = await findUser(userId)
        const priorKeyId = existing?.managedRepo?.deployKeyId
        if (priorKeyId !== undefined) {
          try {
            await provider.deleteDeployKey(repoName, priorKeyId)
          } catch (e: any) {
            console.warn(`[managed-repo] failed to delete prior deploy key id=${priorKeyId} for ${userId}: ${e?.message ?? e}`)
          }
        }
        const { id } = await provider.addDeployKey(repoName, keyTitle, keypair.publicKey)
        recordedKeyId = id
      }
    } catch (e: any) {
      await provider.deleteRepo(repoName).catch((delErr: any) => {
        console.warn(`[managed-repo] rollback deleteRepo failed for ${userId}/${repoName}: ${delErr?.message ?? delErr}`)
      })
      throw e
    }

    // Step 3: persist success. Overwrite personalRepo with sshUrl — the user
    // has committed to the managed repo, so any prior manual URL (e.g. from a
    // register-time paste they later opted out of via "Use managed setup") is
    // no longer authoritative. Without this overwrite, /api/personal/import
    // with no body falls back to the stale URL and the user sees confusing
    // errors like "this repo already has git-crypt configured" pointing at
    // the abandoned manual repo.
    // NOTE: SSH key + ssh_config drops into the personal vault happen LATER,
    // via finalizeManagedRepoAfterImport (called from /api/personal/import
    // after the user clicks "Finish setup" and we've cloned + git-crypt
    // init'd the repo). Writing them here would create
    // `personal/<user>/.loopat/...` BEFORE the clone, which trips
    // `isPersonalFresh` and makes the UI think the import is already done.
    await setPersonalRepo(userId, sshUrl)
    await setManagedRepo(userId, {
      state: "ready",
      url: sshUrl,
      deployKeyId: recordedKeyId,
      error: undefined,
    })
  } catch (e: any) {
    await setManagedRepo(userId, {
      state: "failed",
      error: e?.message ? String(e.message) : String(e),
    })
  }
}

/**
 * Post-import hook for managed-repo users: now that `personal/<user>/` is a
 * proper git-crypt'd clone (origin set, .gitattributes filtering
 * .loopat/vaults/**), drop the loopat-managed deploy key + ssh_config into
 * the default vault, then commit + push so the encrypted SSH material lives
 * on the remote (recoverable when the user re-imports onto a new host).
 *
 * Idempotent. Safe to call only for users whose managedRepo.state === "ready"
 * AND whose personal/ has already been cloned/init'd (no-ops on a missing
 * .git or missing remote — caller is expected to gate by `imported` status).
 *
 * Failures here are non-fatal to the import itself: the user can still use
 * the cloned repo for git-crypt'd vault content. We surface the error to the
 * caller so it can be logged / shown in the UI.
 */
export async function finalizeManagedRepoAfterImport(
  userId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await findUser(userId)
  if (!user) return { ok: false, error: "user missing" }
  if (user.managedRepo?.state !== "ready") return { ok: true }

  const cfg = await loadConfig()
  const gp = cfg.gitProvider
  if (!gp) return { ok: false, error: "git provider config missing" }

  const priv = hostDeployKeyPath(userId)
  if (!existsSync(priv)) return { ok: false, error: "deploy keypair missing on host" }
  const privateKey = await readFile(priv, "utf8")
  const pub = await readFile(`${priv}.pub`, "utf8").catch(() => "")
  if (!pub) return { ok: false, error: "deploy public key missing on host" }

  try {
    await writeSandboxSshFiles(userId, gp, privateKey, pub)
  } catch (e: any) {
    return { ok: false, error: `writeSandboxSshFiles failed: ${e?.message ?? e}` }
  }

  // Seed .gitconfig in the personal vault so future loops auto-pick up
  // user.name + user.email without the user editing anything. Only writes
  // when we actually captured identity during provisioning (antcode path);
  // github managed users still get `loopat@local` as the loop-side default.
  const recordedName = user.managedRepo?.gitName
  const recordedEmail = user.managedRepo?.gitEmail
  try {
    await writeSandboxGitconfig(userId, gp, recordedName, recordedEmail)
  } catch (e: any) {
    return { ok: false, error: `writeSandboxGitconfig failed: ${e?.message ?? e}` }
  }

  // Commit + push the new (encrypted, via git-crypt filter) SSH material.
  // No-op if the user's personal/ isn't a git repo with origin (e.g. user
  // imported via Recovery onto a host that doesn't have the right setup).
  const dir = personalDir(userId)
  try {
    await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
  } catch {
    return { ok: false, error: "personal/ has no remote configured — import didn't complete" }
  }

  try {
    // Set commit identity — antcode pre-receive hook rejects loopat@local.
    // Prefer the identity we learned from the antcode profile; fall back to
    // the synthesized `<userId>@alibaba-inc.com` for older records (or if
    // /user returned no email).
    if (gp.kind === "antcode") {
      const email = recordedEmail ?? `${userId}@alibaba-inc.com`
      const name = recordedName ?? userId
      await execFileP("git", ["-C", dir, "config", "user.email", email])
      await execFileP("git", ["-C", dir, "config", "user.name", name])
    } else {
      await execFileP("git", ["-C", dir, "config", "user.email", "loopat@local"])
      await execFileP("git", ["-C", dir, "config", "user.name", "loopat"])
    }
    await execFileP("git", ["-C", dir, "add", ".loopat/vaults/default/mounts/home/.ssh", ".loopat/vaults/default/mounts/home/.gitconfig"])
    // Skip the commit if nothing actually changed (idempotent re-runs).
    try {
      await execFileP("git", ["-C", dir, "diff", "--cached", "--quiet"])
      // exit 0 means no staged diff → nothing to commit, nothing to push.
      return { ok: true }
    } catch {
      // exit 1 means there IS a staged diff → proceed to commit + push.
    }
    await execFileP("git", ["-C", dir, "commit", "-m", "loopat: add managed deploy key + ssh config + gitconfig"])
    await execFileP("git", ["-C", dir, "push", "origin", "HEAD"], {
      env: { ...process.env, GIT_SSH_COMMAND: managedSshCommand(userId) },
    })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `commit/push of ssh material failed: ${stderr || e?.message || e}` }
  }
  return { ok: true }
}

function managedSshCommand(userId: string): string {
  const priv = hostDeployKeyPath(userId)
  return `ssh -i ${priv} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null`
}

/**
 * Write the deploy keypair + a minimal ssh_config block + known_hosts entry
 * into the user's default vault. Top-level `.ssh/` in that vault auto-binds
 * at $HOME/.ssh/ in any loop the user spawns. Config + known_hosts updates
 * are idempotent (BEGIN/END markers strip prior blocks before re-writing).
 *
 * Admin is responsible for configuring `gp.sshHost` to match the host antcode
 * actually returns in clone URLs (e.g. `gitlab.alibaba-inc.com`, not the API
 * host `code.alibaba-inc.com`).
 */
async function writeSandboxSshFiles(
  userId: string,
  gp: GitProviderConfig,
  privateKey: string,
  publicKey: string,
): Promise<void> {
  const sshDir = join(personalVaultMountsHomeDir(userId, DEFAULT_VAULT), ".ssh")
  await mkdir(sshDir, { recursive: true })
  await chmod(sshDir, 0o700).catch(() => {})

  const keyPath = join(sshDir, "loopat-personal")
  const pubPath = join(sshDir, "loopat-personal.pub")
  await writeFile(keyPath, privateKey.endsWith("\n") ? privateKey : privateKey + "\n")
  await chmod(keyPath, 0o600).catch(() => {})
  await writeFile(pubPath, publicKey.endsWith("\n") ? publicKey : publicKey + "\n")
  await chmod(pubPath, 0o644).catch(() => {})

  const configPath = join(sshDir, "config")
  const block = [
    SSH_CONFIG_BEGIN,
    `Host ${gp.sshHost}`,
    `  IdentityFile ~/.ssh/loopat-personal`,
    `  IdentitiesOnly yes`,
    `  User ${gp.sshUser}`,
    SSH_CONFIG_END,
    "",
  ].join("\n")
  const existingConfig = await readIfExists(configPath)
  const stripped = stripMarkedBlock(existingConfig, SSH_CONFIG_BEGIN, SSH_CONFIG_END)
  const nextConfig = stripped.length > 0 && !stripped.endsWith("\n") ? stripped + "\n" + block : stripped + block
  await writeFile(configPath, nextConfig)
  await chmod(configPath, 0o600).catch(() => {})

  const hostsPath = join(sshDir, "known_hosts")
  const existingHosts = await readIfExists(hostsPath)
  const knownEntry = (gp.knownHostsEntry ?? "").trim()
  if (knownEntry) {
    // Drop any prior lines matching the same host (managed or not) before
    // appending — keeps repeats from accreting on retries / host re-keying.
    const filtered = existingHosts
      .split("\n")
      .filter((line) => !line.startsWith(`${gp.sshHost} `) && !line.startsWith(KNOWN_HOSTS_TAG))
      .join("\n")
    const tagged = `${KNOWN_HOSTS_TAG}\n${knownEntry}\n`
    const next = filtered.length > 0 && !filtered.endsWith("\n") ? filtered + "\n" + tagged : filtered + tagged
    await writeFile(hostsPath, next)
    await chmod(hostsPath, 0o644).catch(() => {})
  }
}

/**
 * Write `mounts/home/.gitconfig` in the user's default vault with
 * `user.name` + `user.email`. Auto-binds at `$HOME/.gitconfig` in any loop
 * the user spawns, so every nested git operation picks it up without the
 * user editing anything by hand. Marked-block format so the user can append
 * their own [alias] / [core] sections below without losing them on re-runs.
 *
 * For antcode-managed users we use the antcode profile email (falling back
 * to `<userId>@alibaba-inc.com` if /user returned no email so the antcode
 * pre-receive hook is still happy). For other providers we currently do
 * nothing here — they fall through to whatever loop-side default the user
 * has set up.
 */
async function writeSandboxGitconfig(
  userId: string,
  gp: GitProviderConfig,
  name: string | undefined,
  email: string | undefined,
): Promise<void> {
  if (gp.kind !== "antcode") return
  const effectiveEmail = email ?? `${userId}@alibaba-inc.com`
  const effectiveName = name ?? userId
  const homeDir = personalVaultMountsHomeDir(userId, DEFAULT_VAULT)
  await mkdir(homeDir, { recursive: true })
  const path = join(homeDir, ".gitconfig")
  const block = [
    SSH_CONFIG_BEGIN,
    `[user]`,
    `  name = ${effectiveName}`,
    `  email = ${effectiveEmail}`,
    SSH_CONFIG_END,
    "",
  ].join("\n")
  const existing = await readIfExists(path)
  const stripped = stripMarkedBlock(existing, SSH_CONFIG_BEGIN, SSH_CONFIG_END)
  const next = stripped.length > 0 && !stripped.endsWith("\n") ? stripped + "\n" + block : stripped + block
  await writeFile(path, next)
  await chmod(path, 0o644).catch(() => {})
}

async function readIfExists(path: string): Promise<string> {
  if (!existsSync(path)) return ""
  return await readFile(path, "utf8")
}

function stripMarkedBlock(src: string, begin: string, end: string): string {
  if (!src.includes(begin)) return src
  const lines = src.split("\n")
  const out: string[] = []
  let skip = false
  for (const line of lines) {
    if (!skip && line.trim() === begin) { skip = true; continue }
    if (skip && line.trim() === end) { skip = false; continue }
    if (!skip) out.push(line)
  }
  return out.join("\n")
}

/**
 * Re-enqueue anyone left mid-flight from a prior server lifetime. Called
 * once at boot.
 *
 * What we DO resume:
 *   - github + active + state ∈ {queued, provisioning}: worker can run
 *     unattended (deploy keys are server-side).
 *
 * What we DO NOT resume:
 *   - antcode anything: needs a user-supplied PAT we never persist; the
 *     worker would just fail. The user retries from PersonalRepoPanel.
 *   - pending users: state=queued on a pending account is intent only —
 *     the /activate handler fires the worker, not boot recovery.
 */
export async function recoverOnStartup(): Promise<void> {
  try {
    const cfg = await loadConfig()
    if (cfg.gitProvider?.kind !== "github") return
    const users = await listUsers()
    const stuck = users.filter(
      (u) =>
        u.status === "active" &&
        (u.managedRepo?.state === "queued" || u.managedRepo?.state === "provisioning"),
    )
    if (stuck.length === 0) return
    console.log(`[managed-repo] resuming ${stuck.length} provisioning job(s) from prior run`)
    for (const u of stuck) {
      await enqueueProvision(u.id)
    }
  } catch (e: any) {
    console.warn(`[managed-repo] recoverOnStartup failed: ${e?.message ?? e}`)
  }
}

/**
 * Vault-key setup for users who brought their OWN personal repo (non-managed).
 *
 * The managed flow gives users a vault SSH key as a side effect (generate →
 * addUserKey on their antcode account → writeSandboxSshFiles → commit+push).
 * Imported-repo users never get one, so every team-repo clone (knowledge /
 * notes / repos) runs keyless and dies at "Host key verification failed".
 *
 * This runs the same key steps WITHOUT touching the repo provisioning:
 *   1. ensurePersonalKeypair (idempotent — reuses the existing host keypair)
 *   2. addUserKey: register the public key on the USER's antcode account via
 *      their PAT (idempotent by title)
 *   3. writeSandboxSshFiles into the personal vault (+ gitconfig if we learn
 *      the identity from the PAT)
 *   4. commit + push the (git-crypt-encrypted) ssh material to their repo
 */
export async function provisionVaultKeyWithPat(
  userId: string,
  pat: string,
): Promise<{ ok: true; publicKey: string } | { ok: false; error: string }> {
  const cfg = await loadConfig()
  const gp = cfg.gitProvider
  if (!gp) return { ok: false, error: "workspace gitProvider is not configured" }
  if (gp.kind !== "antcode") {
    return { ok: false, error: `vault-key setup via PAT is antcode-only (provider kind is "${gp.kind}")` }
  }
  if (!pat.trim()) return { ok: false, error: "personal access token required" }

  const keypair = await ensurePersonalKeypair(userId)
  if (!keypair.publicKey) {
    return { ok: false, error: "ssh-keygen unavailable on host — install openssh-client and retry" }
  }

  const provider = getGitProvider(gp)
  const antcode = provider as AntcodeUserKeyProvider
  const validated = await antcode.validateUserToken(pat.trim())
  if (!validated.ok) return { ok: false, error: `Aone Code token validation failed: ${validated.error}` }

  const keyTitle = defaultDeployKeyTitle(gp.deployKeyTitle, userId)
  try {
    await antcode.addUserKey(pat.trim(), keyTitle, keypair.publicKey)
  } catch (e: any) {
    // addUserKey is idempotent by TITLE only. If the user registered this same
    // public key earlier under a different title (e.g. by hand), antcode
    // rejects the duplicate with "key已存在". The key being on the account is
    // exactly what we need — treat it as registered and proceed.
    const msg = String(e?.message ?? e)
    if (!/已存在|already exists|duplicate/i.test(msg)) {
      return { ok: false, error: `register account SSH key failed: ${msg}` }
    }
  }

  const priv = hostDeployKeyPath(userId)
  if (!existsSync(priv)) return { ok: false, error: "deploy keypair missing on host" }
  const privateKey = await readFile(priv, "utf8")
  try {
    await writeSandboxSshFiles(userId, gp, privateKey, keypair.publicKey)
  } catch (e: any) {
    return { ok: false, error: `writeSandboxSshFiles failed: ${e?.message ?? e}` }
  }
  try {
    await writeSandboxGitconfig(userId, gp, validated.name || validated.username || undefined, validated.email)
  } catch {} // identity seeding is best-effort

  // Commit + push the new (encrypted, via git-crypt filter) SSH material —
  // same tail as finalizeManagedRepoAfterImport, minus the managed-state gate.
  const dir = personalDir(userId)
  try {
    await execFileP("git", ["-C", dir, "remote", "get-url", "origin"])
  } catch {
    return { ok: false, error: "personal/ has no remote configured — import didn't complete" }
  }
  try {
    const email = validated.email ?? `${userId}@alibaba-inc.com`
    const name = validated.name || validated.username || userId
    await execFileP("git", ["-C", dir, "config", "user.email", email])
    await execFileP("git", ["-C", dir, "config", "user.name", name])
    await execFileP("git", ["-C", dir, "add", ".loopat/vaults/default/mounts/home/.ssh", ".loopat/vaults/default/mounts/home/.gitconfig"])
    try {
      await execFileP("git", ["-C", dir, "diff", "--cached", "--quiet"])
      // no staged diff → key material already committed; registration above
      // still ran, so this is a successful no-op.
      return { ok: true, publicKey: keypair.publicKey }
    } catch { /* staged diff exists → commit + push */ }
    await execFileP("git", ["-C", dir, "commit", "-m", "loopat: add vault SSH key + ssh config (team-repo access)"])
    await execFileP("git", ["-C", dir, "push", "origin", "HEAD"], {
      env: { ...process.env, GIT_SSH_COMMAND: managedSshCommand(userId) },
    })
  } catch (e: any) {
    const stderr = (e?.stderr ?? "").toString().trim()
    return { ok: false, error: `commit/push of ssh material failed: ${stderr || e?.message || e}` }
  }
  return { ok: true, publicKey: keypair.publicKey }
}
