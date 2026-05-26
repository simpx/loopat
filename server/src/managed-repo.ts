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
import { findUser, listUsers, setManagedRepo, setPersonalRepo } from "./auth"
import { loadConfig, type GitProviderConfig } from "./config"
import { getGitProvider } from "./git-providers"
import { ensurePersonalKeypair } from "./personal-keys"
import { hostDeployKeyPath } from "./paths"
import { personalVaultMountsHomeDir } from "./paths"
import { DEFAULT_VAULT } from "./vaults"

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
 */
export async function enqueueProvision(userId: string): Promise<void> {
  const user = await findUser(userId)
  if (!user) return
  const cur = user.managedRepo?.state
  if (cur === "ready") return
  if (inflight.has(userId)) return
  await setManagedRepo(userId, { state: "queued", error: undefined })
  inflight.add(userId)
  setImmediate(() => {
    runProvision(userId)
      .catch((e) => {
        console.error(`[managed-repo] worker crashed for ${userId}:`, e)
      })
      .finally(() => {
        inflight.delete(userId)
      })
  })
}

/**
 * Explicit retry: clears error and re-enqueues. Distinct from enqueueProvision
 * because retry intentionally restarts after a failed state — caller decides
 * whether retry is appropriate.
 */
export async function requestRetry(userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await findUser(userId)
  if (!user) return { ok: false, error: "user not found" }
  if (user.managedRepo?.state === "provisioning" || inflight.has(userId)) {
    return { ok: false, error: "already in progress" }
  }
  await enqueueProvision(userId)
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

    // Step 1: createRepo. Fails hard on duplicate — admin must clean up the
    // orphan before retry. We don't auto-fetch existing because we'd need a
    // provider.getRepo method we haven't built; instead we deterministically
    // compute the URL after a fresh create.
    let created: { sshUrl: string }
    try {
      created = await provider.createRepo(repoName)
    } catch (e: any) {
      throw new Error(`createRepo failed: ${e?.message ?? e}`)
    }
    const sshUrl = created.sshUrl || computeSshUrl(gp, repoName)

    // Step 2: clear any prior deploy key from a previous failed attempt so
    // retries don't pile keys on the provider side. Best-effort: deleteDeployKey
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

    const { id: keyId } = await provider.addDeployKey(repoName, keyTitle, keypair.publicKey)

    // Step 3: drop key + config + known_hosts into the user's default vault.
    // top-level .ssh/ in that vault auto-binds to $HOME/.ssh/ in every loop
    // the user spawns (see bwrap.ts listVaultHomeMounts loop).
    await writeSandboxSshFiles(userId, gp, await readFile(hostDeployKeyPath(userId), "utf8"), keypair.publicKey)

    // Step 4: persist success. Set personalRepo := sshUrl unless the user
    // has a manual URL on file (managed users won't, but the field is
    // shared so we respect a pre-existing value defensively).
    const u = await findUser(userId)
    if (u && !u.personalRepo) {
      await setPersonalRepo(userId, sshUrl)
    }
    await setManagedRepo(userId, {
      state: "ready",
      url: sshUrl,
      deployKeyId: keyId,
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
 * Write the deploy keypair + a minimal ssh_config block + known_hosts entry
 * into the user's default vault. Top-level `.ssh/` in that vault auto-binds
 * at $HOME/.ssh/ in any loop the user spawns. Config + known_hosts updates
 * are idempotent (BEGIN/END markers strip prior blocks before re-writing).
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
 * once at boot. `provisioning` means the previous process crashed during
 * the worker; `queued` means register fired enqueue but the process died
 * before the worker could pick it up. Either way: same recovery path.
 */
export async function recoverOnStartup(): Promise<void> {
  try {
    const users = await listUsers()
    const stuck = users.filter((u) => u.managedRepo?.state === "queued" || u.managedRepo?.state === "provisioning")
    if (stuck.length === 0) return
    console.log(`[managed-repo] resuming ${stuck.length} provisioning job(s) from prior run`)
    for (const u of stuck) {
      await enqueueProvision(u.id)
    }
  } catch (e: any) {
    console.warn(`[managed-repo] recoverOnStartup failed: ${e?.message ?? e}`)
  }
}
