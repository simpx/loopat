/**
 * Podman-based sandbox: one long-lived rootless container per loop. Both SDK
 * CLI and PTY bash run inside the same container via `podman exec`, so they
 * share PID / Mount / IPC namespaces — the terminal can `ps` and see what the
 * AI is running, and vice versa. Idle → `podman stop` → kernel reaps the
 * namespace.
 *
 * Naming note: this module is internal — "podman" is the implementation
 * mechanism. User-facing concept stays "sandbox" (see docs/sandbox.md).
 *
 * Key decisions:
 *   - Base image is `loopat-sandbox:latest`, built locally on first run from
 *     server/templates/sandbox/Containerfile (FROM Aliyun AC2 Ubuntu 24.04 + bash +
 *     coreutils + util-linux + procps + less). Keeps the image small + boring
 *     — every "heavy" tool (claude binary, node, mise, host caches) is bound
 *     in from the host at container-create time via --volume. Glibc inside
 *     the image matches the host (both Ubuntu 24.04 lineage), so host-built
 *     binaries Just Work.
 *   - slirp4netns (default rootless): each container gets a private IP
 *     (10.0.2.x); outbound API calls via NAT, inbound via container IP.
 *   - --userns=keep-id: host uid is mapped to the same uid inside, so files
 *     created by the AI are owned by the user on the host too. Rootless
 *     subuid/subgid mappings (see /etc/subuid) make this work.
 *   - --init: podman auto-injects catatonit (or tini) as PID 1 so zombies
 *     from orphaned background processes get reaped.
 *   - Long-lived container with `sleep infinity` as the main command. Both
 *     SDK and PTY are `podman exec` siblings of this.
 *
 * Two mount-authority tiers (same model as bwrap):
 *   - operator: ~/.dashscope/config.json `mounts` (any host path)
 *   - member:   convention-based via `vaults/<v>/mounts/home/<rel>/...` → $HOME/<rel>/...
 *   - admin:    no mount capability
 *
 * See memory: project_loop_dir_is_sandbox.md
 */
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, statSync, readFileSync, rmSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { promisify } from "node:util"
import {
  WORKSPACE,
  loopWorkdir,
  loopClaudeDir,
  loopsDir,
  loopContextChatDir,
  loopContextKnowledge,
  loopContextNotes,
  personalDir,
  personalKnowledgeDir,
  personalNotesDir,
  personalReposDir,
  personalRepoCacheDir,
  LOOPAT_INSTALL_DIR,
  loopHomeUpper,
  workspaceHomeSkelDir,
  loopDir,
  personalVaultMountsHomeDir,
} from "./paths"
import { loadConfig, loadPersonalConfig, parseDefault, pickProvider, pickProviderBySource, type ProviderSource } from "./config"
import { DEFAULT_VAULT, ensureVaultSshPerms, listVaultHomeMounts } from "./vaults"
import { hostExecDir, writeHostShims } from "./host-exec"
import { resolveSandboxClaudeBinary } from "./claude-binary"
import { parse as tomlParse, stringify as tomlStringify } from "smol-toml"
import { withSpan } from "./tracer"
import { setLoopPhase, getLoopPhase } from "./loop-status"
import {
  A2A_CI_TOOLCHAIN_UNAVAILABLE_CODE,
  ensureManagedModelctlBinary,
  ensureManagedModelctlConfig,
  isManagedModelctlWorkspaceId,
  managedCiTraceRunnerPath,
  managedModelctlBinaryPath,
  managedModelctlConfigPath,
  MANAGED_CI_TRACE_RUNNER_CONTAINER_PATH,
  MANAGED_MODELCTL_CONTAINER_PATH,
} from "./managed-modelctl"

const execFileP = promisify(execFile)

// ── Virtual paths (kept identical to bwrap era so AI doctrine still applies) ──
export const V_LOOP = (id: string) => `/loopat/loop/${id}`
export const V_LOOP_WORKDIR = (id: string) => `/loopat/loop/${id}/workdir`
export const V_LOOP_CLAUDE = (id: string) => `/loopat/loop/${id}/.claude`
export const V_ALL_LOOPS = "/loopat/loops"
export const V_CONTEXT_KNOWLEDGE = "/loopat/context/knowledge"
export const V_CONTEXT_NOTES = "/loopat/context/notes"
export const V_CONTEXT_NOTES_MEMORY = "/loopat/context/notes/memory"
export const V_CONTEXT_PERSONAL = "/loopat/context/personal"
export const V_CONTEXT_PERSONAL_MEMORY = "/loopat/context/personal/memory"
export const V_CONTEXT_REPOS = "/loopat/context/repos"
export const V_CONTEXT_CHAT = "/loopat/context/chat"

// host-cli proxy: the dir holding the host-exec unix socket, mounted in so the
// loop's `loopat-host` forwarder can reach the host. Mount the DIR (not the
// socket file) so a server restart that recreates the socket inode stays
// visible inside running containers.
export const V_HOST_EXEC_DIR = "/loopat/host-exec"
export const V_HOST_EXEC_SOCK = "/loopat/host-exec/host-exec.sock"

// $HOME inside the container. MUST equal the sandbox user's /etc/passwd home,
// otherwise ssh/git resolve `~` (e.g. ~/.ssh) via getpwuid (= passwd home), NOT
// $HOME — so a vault mounted at $HOME/.ssh is invisible to ssh and every
// sandbox-side `git push`/clone fails "Host key verification failed" / can't
// find the key. The image's `loopat` user (uid 2000) has passwd home
// /home/loopat, so we use exactly that.
//
// Still NOT the host's homedir: binding host $HOME at its real path makes podman
// auto-create nested-bind parent dirs owned by a subuid the host can't delete.
// /home/loopat is a CONTAINER-internal path — host-absolute binds sit outside
// it, and it vanishes with the container, so there's no host residue. (Per-user
// distinction is unnecessary: each loop has its own isolated container + home
// overlay; the home path inside need not encode the user.)
export const V_HOME = (_user: string) => `/home/loopat`

// Label keys for podman inspect.
const LABEL_LOOP = "loopat.loop-id"
const LABEL_WORKSPACE = "loopat.workspace"
const LABEL_CONFIG_HASH = "loopat.config-hash"

// Image used as the base for every loop container. Built locally from
// server/templates/sandbox/Containerfile via ensureSandboxImage().
// Per-workspace image name so multiple LOOPAT_HOMEs on one host don't share
// (and can't accidentally delete) each other's images. `uninstall` finds them
// by the loopat.workspace label, not this name — the name only prevents tag
// collisions. Same-Containerfile builds still share overlay layers, so the
// per-workspace tags don't multiply disk usage.
// Image tag is content-addressed (no workspace prefix) so the same image is
// reused across workspaces/LOOPAT_HOMEs instead of rebuilt per workspace. The
// trade-off (deliberate): deleting a workspace no longer prunes its images —
// we'd rather leave a residual image than rebuild on every fresh workspace.
// Containers + their LABEL_WORKSPACE stay workspace-scoped (runtime isolation).
export const SANDBOX_IMAGE = process.env.LOOPAT_SANDBOX_IMAGE || `loopat-sandbox:latest`
// Prebuilt multi-arch base image published to GHCR by CI, tagged by the
// Containerfile content hash. ensureSandboxImage pulls this instead of building
// locally — a pull is faster and far more reliable than apt-installing ~150
// packages over a flaky China mirror. Falls back to a local build when the pull
// fails (ghcr unreachable on this network, or a locally-modified Containerfile
// whose hash was never published). Override the repo via env for forks.
const SANDBOX_IMAGE_REF = process.env.LOOPAT_SANDBOX_IMAGE_REF || "ghcr.io/simpx/loopat-sandbox"

// Container name: prefix with workspace to avoid collisions between loopat
// instances running on the same host with different LOOPAT_HOME. Loop UUIDs
// are already globally unique; the prefix is for human grep.
export function containerName(loopId: string): string {
  return `loopat-${WORKSPACE}-${loopId}`
}

export type ContainerOptions = {
  loopId: string
  createdBy: string
  vaultName?: string
  mountAllLoops?: boolean
  /** Source roster repo for this loop's workdir (meta.repo). The workdir is a
   *  `git worktree add` off this repo's bare mirror (repo-cache/<repo>), so its
   *  .git gitdir points into that mirror. When set, the mirror is bind-mounted
   *  at its host path (src=dst, rw) so the worktree resolves inside the sandbox. */
  repo?: string
  /** Extra env vars to pre-bake into the container at create time. */
  extraEnv?: Record<string, string>
  /** Image to create the container from. Defaults to SANDBOX_IMAGE.
   *  Production callers resolve a per-loop child via ensureLoopImage; tests
   *  may omit this and get the base. */
  image?: string
  /** Ephemeral port publishing: when set, the container is created with
   *  `-p :<internalPort>[/<proto>]` so the kernel assigns a random host
   *  port. Host port is queried via `podman port` after start. Changing
   *  this list shifts the config hash → container recreate. */
  ephemeralPorts?: { internalPort: number; protocol?: "tcp" | "udp" }[]
  /** Override the IP-slot wait timeout for this container. A2A callers
   *  should pass 60_000 (their client times out fast); PTY/SDK callers
   *  leave undefined to use LOOPAT_IP_WAIT_MS (default 30min). See
   *  startContainerResilient + waitForIpSlot. */
  ipWaitMs?: number
  /** Mount Loopat's pinned modelctl binary for a routed CI-report loop only. */
  managedModelctl?: boolean
  /** Raw wid parsed from the routed CI report URL. */
  managedModelctlWorkspaceId?: string
}

/**
 * Resolve a sandbox-side path. `~` / `$HOME` resolve to V_HOME(user) — the
 * sandbox's virtual home, NOT the host's homedir. Absolute paths pass through.
 * Operator src side: `~` resolves to host homedir (since the operator config
 * names host paths).
 */
function expandSandboxPath(p: string, virtualHome: string): string {
  if (p === "~" || p === "$HOME") return virtualHome
  if (p.startsWith("~/")) return virtualHome + p.slice(1)
  if (p.startsWith("$HOME/")) return virtualHome + p.slice("$HOME".length)
  return p
}

function expandHostPath(p: string, hostHome: string): string {
  if (p === "~" || p === "$HOME") return hostHome
  if (p.startsWith("~/")) return hostHome + p.slice(1)
  if (p.startsWith("$HOME/")) return hostHome + p.slice("$HOME".length)
  return p
}

function isValidOperatorMountSrc(s: unknown): s is string {
  if (typeof s !== "string" || !s) return false
  if (!(s === "~" || s === "$HOME" || s.startsWith("~/") || s.startsWith("$HOME/") || s.startsWith("/"))) {
    return false
  }
  return !s.split("/").some((seg) => seg === "..")
}

function isValidMountDst(s: unknown): s is string {
  if (typeof s !== "string" || !s) return false
  return s === "~" || s === "$HOME" || s.startsWith("~/") || s.startsWith("$HOME/") || s.startsWith("/")
}

export type VolumeMount = {
  src: string
  dst: string
  /** true = read-only; false = read-write (default). */
  ro?: boolean
  /**
   * true = this bind is gated on a per-loop *runtime artifact* that gets
   * materialized during normal operation (compose writing
   * installed_plugins.json on first session start; chat snapshots written
   * mid-chat). Such mounts are EXCLUDED from the config hash: their
   * appearance must NOT flip the hash, or the next ensureContainer would
   * "config hash drift — recreate" and SIGKILL the in-flight Claude process
   * that just created the artifact (surfaces to the user as "Unable to
   * connect to API (ConnectionRefused)"). Same class of bug as the env
   * exclusion — see hashCreateArgs. The bind is still emitted into the
   * `podman create` args; it just doesn't participate in drift detection.
   */
  incidental?: boolean
}

/**
 * Build the volume list for `podman create`. Returns the same logical bind
 * set the bwrap era built, just expressed as podman --volume pairs.
 *
 * NOTE: this is async (loads config + checks fs for existence-conditional
 * binds) but does NO container I/O.
 */
export async function buildVolumeMounts(opts: ContainerOptions): Promise<VolumeMount[]> {
  const hostHome = homedir()
  const { loopId, createdBy, vaultName, mountAllLoops, repo } = opts
  const virtualHome = V_HOME(createdBy)
  const mounts: VolumeMount[] = []

  if (opts.managedModelctl) {
    mounts.push({
      src: managedModelctlBinaryPath(),
      dst: MANAGED_MODELCTL_CONTAINER_PATH,
      ro: true,
    })
  }

  // /tmp: shared with host (for socat / mktemp / IPC sockets). Kept enabled
  // for the enterprise PTY path — term.ts builds the inner fish shell's
  // XDG_DATA_HOME / XDG_RUNTIME_DIR under /tmp/loopat-fish-<loopId> host-side
  // and relies on the container seeing them at the same path.
  mounts.push({ src: "/tmp", dst: "/tmp" })

  // $HOME: per-loop upper layer, persistent across container restarts. We
  // place it under /loopat/home/<user> instead of host's actual homedir so
  // nothing nests under it. (See V_HOME comment for why.)
  mounts.push({ src: loopHomeUpper(loopId), dst: virtualHome })

  // Virtual mount points for AI / user:
  mounts.push({ src: loopWorkdir(loopId), dst: V_LOOP_WORKDIR(loopId) })

  // Workdir built from a roster repo is a `git worktree add` off the repo's
  // bare mirror (repo-cache/<repo>); the workdir's .git is a gitdir pointer INTO
  // that mirror. Bind the mirror at its host path (src=dst) so the worktree's
  // objects/refs/worktree-metadata resolve inside the sandbox — otherwise
  // `git status` in the workdir is "fatal: not a git repository". rw because git
  // writes the worktree's index/HEAD/logs under <mirror>/worktrees/<wt>/.
  if (repo) {
    for (const r of repo.split(",").map(s => s.trim()).filter(Boolean)) {
      const cache = personalRepoCacheDir(createdBy, r)
      mounts.push({ src: cache, dst: cache })
    }
  }
  mounts.push({ src: loopClaudeDir(loopId), dst: V_LOOP_CLAUDE(loopId) })
  // Knowledge is mounted rw everywhere; the write gate lives on the promote
  // edge (commit waits on loop/<id> for human review & merge), not the mount.
  mounts.push({ src: loopContextKnowledge(loopId), dst: V_CONTEXT_KNOWLEDGE })
  mounts.push({ src: loopContextNotes(loopId), dst: V_CONTEXT_NOTES })
  mounts.push({ src: personalDir(createdBy), dst: V_CONTEXT_PERSONAL })

  // Re-bind personal at the host-absolute path. compose.ts creates symlinks
  // under loops/<id>/.claude/skills/<name> whose targets are host-absolute
  // paths into personalDir(user); without this re-bind the targets wouldn't
  // resolve inside the container.
  mounts.push({ src: personalDir(createdBy), dst: personalDir(createdBy) })

  // LOOPAT_INSTALL_DIR ro (claude binary + builtin plugins).
  mounts.push({ src: LOOPAT_INSTALL_DIR, dst: LOOPAT_INSTALL_DIR, ro: true })

  // The claude binary may live OUTSIDE LOOPAT_INSTALL_DIR: under npx, loopat is
  // at _npx/<hash>/node_modules/loopat while claude is a sibling at
  // _npx/<hash>/node_modules/@anthropic-ai/claude-agent-sdk-<plat>/. The
  // sandbox exec's it by its host path, so bind that path in (ro) when it isn't
  // already covered by the install-dir mount — otherwise the AI is code 127.
  // LOOPAT_CLAUDE_BIN overrides both spawn (session.ts getClaudeBinary) AND
  // this bind — when the override points at a binary outside the install
  // dir (e.g. running dev from a worktree whose node_modules is a symlink to
  // another checkout), bind the override's dir so the path the SDK spawns
  // matches a path the container can actually see.
  try {
    const claudeBinary = process.env.LOOPAT_CLAUDE_BIN || resolveSandboxClaudeBinary()
    const claudeDir = dirname(claudeBinary)
    if (existsSync(claudeDir) && !claudeDir.startsWith(LOOPAT_INSTALL_DIR)) {
      mounts.push({ src: claudeDir, dst: claudeDir, ro: true })
    }
  } catch {}

  // ~/.claude/plugins/ ro-bind under the sandbox $HOME so the SDK's plugin
  // resolution (which reads from ~/.claude/plugins/) finds the same set the
  // host has. Source path is host's actual ~/.claude/plugins/; dst is the
  // sandbox $HOME's analogue.
  const hostUserPluginsDir = join(hostHome, ".claude", "plugins")
  const sandboxUserPluginsDir = join(virtualHome, ".claude", "plugins")
  if (existsSync(hostUserPluginsDir)) {
    mounts.push({ src: hostUserPluginsDir, dst: sandboxUserPluginsDir, ro: true })
  }

  // Per-loop installed_plugins.json snapshot (if compose wrote one): file-
  // level bind OVER the wholesale dir bind. podman --volume supports file
  // binds.
  const loopInstalledPlugins = join(loopClaudeDir(loopId), "plugins", "installed_plugins.json")
  if (existsSync(loopInstalledPlugins)) {
    mounts.push({
      src: loopInstalledPlugins,
      dst: join(sandboxUserPluginsDir, "installed_plugins.json"),
      ro: true,
      // compose writes this on the FIRST session start (after a PTY may have
      // already created the container). incidental → excluded from the hash
      // so its appearance doesn't trigger a destructive recreate. See VolumeMount.
      incidental: true,
    })
  }

  // Repos: bind at virtual path AND host-absolute path (git worktree internals
  // store absolute gitdir paths). Both RW. PER-USER (the loop's own roster).
  const reposDir = personalReposDir(createdBy)
  if (existsSync(reposDir)) {
    mounts.push({ src: reposDir, dst: V_CONTEXT_REPOS })
    mounts.push({ src: reposDir, dst: reposDir })
  }

  // notes/knowledge main repos: re-bind at host-absolute path so the per-loop
  // worktree `.git` files resolve. PER-USER — the worktrees are derived from
  // personalKnowledgeDir/personalNotesDir(createdBy), so the main repos bound
  // here must match (same as personalDir above).
  const notesRepo = personalNotesDir(createdBy)
  if (existsSync(notesRepo)) {
    mounts.push({ src: notesRepo, dst: notesRepo })
  }
  const knowledgeRepo = personalKnowledgeDir(createdBy)
  if (existsSync(knowledgeRepo)) {
    mounts.push({ src: knowledgeRepo, dst: knowledgeRepo })
  }

  // chat snapshots (per-loop, ro). Only mount if populated. Written mid-chat,
  // so incidental → excluded from the hash (its appearance must not recreate
  // the container and SIGKILL the running chat). See VolumeMount.
  const chatDir = loopContextChatDir(loopId)
  if (existsSync(chatDir)) {
    mounts.push({ src: chatDir, dst: V_CONTEXT_CHAT, ro: true, incidental: true })
  }

  // host-cli proxy: mount the host-exec socket dir so the loop's `loopat-host`
  // forwarder can reach the host. Mounting the socket IS the trust decision —
  // a loop with this mount may run any host cli (see host-exec.ts). The dir is
  // created by serveHostExec at boot; mount if present (bind-try semantics).
  const hostExec = hostExecDir()
  if (existsSync(hostExec)) {
    mounts.push({ src: hostExec, dst: V_HOST_EXEC_DIR })
  }

  // All-loops ro view (admin-gated): expose LOOPAT_HOME/loops/ at /loopat/loops.
  if (mountAllLoops) {
    mounts.push({ src: loopsDir(), dst: V_ALL_LOOPS, ro: true })
  }

  // Operator-tier mounts: from workspace config `mounts`. Any host path is
  // fair game; operator owns the host. src is a host path (expand against
  // host's home), dst is a sandbox path (expand against virtual home).
  const workspaceCfg = await loadConfig()
  for (const m of workspaceCfg.mounts ?? []) {
    if (!isValidOperatorMountSrc(m.src) || !isValidMountDst(m.dst)) {
      console.warn(`[loopat] skipping invalid workspace mount ${JSON.stringify(m)}`)
      continue
    }
    const src = expandHostPath(m.src, hostHome)
    const dst = expandSandboxPath(m.dst, virtualHome)
    if (!existsSync(src)) continue // bind-try semantics
    mounts.push({ src, dst, ro: !m.rw })
  }

  // Member-tier vault mounts: vaults/<v>/mounts/home/<top> → $HOME/<top>.
  const vault = vaultName?.trim() || DEFAULT_VAULT
  await ensureVaultSshPerms(createdBy, vault)
  for (const m of listVaultHomeMounts(createdBy, vault)) {
    if (!existsSync(m.src)) continue
    mounts.push({ src: m.src, dst: join(virtualHome, m.rel) })
  }

  // No mise bind — toolchains are baked into the per-loop image instead
  // (see ensureLoopImage). The image's MISE_DATA_DIR=/opt/loopat-mise lives
  // outside $HOME so the home-upper overlay can't shadow installed tools.

  // The Containerfile's `useradd` sets /home/loopat in /etc/passwd, but the
  // sandbox $HOME is V_HOME (/loopat/home/<user>). Tools that resolve ~
  // via getpwuid(3) — notably openssh-client — read /etc/passwd and ignore
  // $HOME, so they look under /home/loopat/.ssh/ instead of V_HOME/.ssh/.
  // Mirror the home overlay and vault home mounts at the passwd home path
  // so both resolution strategies find the same files.
  const PASSWD_HOME = "/home/loopat"
  if (PASSWD_HOME !== virtualHome) {
    mounts.push({ src: loopHomeUpper(loopId), dst: PASSWD_HOME })
    for (const m of listVaultHomeMounts(createdBy, vault)) {
      if (!existsSync(m.src)) continue
      mounts.push({ src: m.src, dst: join(PASSWD_HOME, m.rel) })
    }
  }

  // Keep the managed config last so a user/operator home mount cannot shadow
  // it. It contains no secret or trusted workspace alias; SPECTRUM_KEY still
  // comes from the selected vault, and every routed command must pass the raw
  // report workspace explicitly.
  if (opts.managedModelctl) {
    if (!isManagedModelctlWorkspaceId(opts.managedModelctlWorkspaceId)) {
      throw new Error("managed modelctl requires a valid report workspace id")
    }
    mounts.push({
      src: managedCiTraceRunnerPath(),
      dst: MANAGED_CI_TRACE_RUNNER_CONTAINER_PATH,
      ro: true,
    })
    mounts.push({
      src: managedModelctlConfigPath(opts.managedModelctlWorkspaceId),
      dst: join(virtualHome, ".modelctl", "config.json"),
      ro: true,
    })
  }

  return mounts
}

/**
 * Build env-var map to bake into the container at create time.
 *
 * mise PATH is set by the IMAGE (ENV directives in base + per-loop child),
 * not here — so the toolchain works for any process inside the container
 * without needing host-side env extraction.
 */
export async function buildContainerEnv(opts: ContainerOptions): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  // Sandbox $HOME is /loopat/home/<user> (see V_HOME comment).
  out.HOME = V_HOME(opts.createdBy)
  // host-cli proxy: tell the loop's `loopat-host` forwarder where the mounted
  // socket is and which loop it speaks for (server uses it for the workdir).
  out.LOOPAT_HOST_SOCK = V_HOST_EXEC_SOCK
  out.LOOPAT_LOOP_ID = opts.loopId
  for (const [k, v] of Object.entries(opts.extraEnv ?? {})) {
    out[k] = v
  }
  return out
}

/**
 * Build the unified env for a loop — used by BOTH SDK (session.ts) and PTY
 * (term.ts). Every process inside the container sees the same env: vault
 * secrets, provider credentials, CC config dir, compact threshold.
 *
 * Callers may layer terminal-only vars (TERM, XDG_*) on top at exec time.
 */
export async function buildLoopEnv(opts: {
  loopId: string
  driver: string
  vault?: string
  providerOverride?: string | null
  /** Which config file `providerOverride` came from. Supplied from the loop's
   *  `meta.config.default_model_source` snapshot. Without it a starred team
   *  provider loses to a same-named personal one — see pickProviderBySource. */
  providerSource?: ProviderSource | null
  modelIdOverride?: string
  runtimeEnv?: Record<string, string>
}): Promise<Record<string, string>> {
  const pCfg = await loadPersonalConfig(opts.driver, opts.vault)
  const wCfg = await loadConfig()
  const owned = pickProviderBySource(pCfg, wCfg, opts.providerOverride, opts.providerSource, true)
  const resolved = owned ?? pickProvider(pCfg, wCfg, [opts.providerOverride], true)
  const resolvedSource: ProviderSource | undefined = owned ? opts.providerSource ?? undefined : undefined

  const env: Record<string, string> = {
    ...pCfg.vaultEnvs,
    CLAUDE_CONFIG_DIR: V_LOOP_CLAUDE(opts.loopId),
  }

  if (resolved) {
    env.ANTHROPIC_API_KEY = resolved.provider.apiKey
    env.ANTHROPIC_BASE_URL = resolved.provider.baseUrl
    const pv = resolved.provider

    // Provider-configured extra request headers. claude-agent-sdk only exposes
    // custom model-request headers via ANTHROPIC_CUSTOM_HEADERS (newline-
    // separated "Name: value"); we store the block verbatim and forward it
    // as-is. The header NAMES must additionally be allowlisted through the
    // per-loop egress gateway (session.ts) or they're stripped upstream.
    // Guard with `=== undefined` so a user-set vault env still wins.
    if (typeof pv.customHeaders === "string" && pv.customHeaders.trim() && env.ANTHROPIC_CUSTOM_HEADERS === undefined) {
      env.ANTHROPIC_CUSTOM_HEADERS = pv.customHeaders
    }

    // Resolve the single model every CC tier should default to. Most gateway
    // providers serve only the picked model, so CC's built-in tier names
    // (sonnet/opus/haiku/fable) and any subagent tier would 400/403 ("model not
    // found" / "access denied"). We pin every tier env var to one resolved model
    // so all CC requests — including background and subagent ones whose
    // frontmatter omits a model — land on a model the provider actually exposes.
    //
    // Resolution mirrors session.ts: explicit loop modelId override → personal
    // default's modelId (when it points at this provider) → provider's first
    // model. The candidate is validated against the provider's model list so a
    // stale or cross-provider override falls back to the provider's first model.
    //
    // Per-tier precedence (highest→lowest):
    //   1. user vault env (ANTHROPIC_DEFAULT_*_MODEL / CLAUDE_CODE_SUBAGENT_MODEL):
    //      seeded into `env` from pCfg.vaultEnvs above and preserved by the
    //      `=== undefined` guard. A user who follows Claude's docs and sets a
    //      tier env var keeps full control — it wins over the selected model.
    //   2. selected model (resolved below): fills every tier the user left unset.
    const personalDefault = parseDefault(pCfg.default)
    // The personal `default` may point at a WORKSPACE provider, so a name match
    // alone is not enough — a same-named personal provider would donate a
    // modelId the resolved provider never exposes. Require the owners to agree
    // whenever both are known.
    const personalDefaultOwnsResolved = personalDefault.providerName === resolved.name
      && (!personalDefault.source || !resolvedSource || personalDefault.source === resolvedSource)
    let candidate = opts.modelIdOverride
    if (!candidate && personalDefault.modelId && personalDefaultOwnsResolved) {
      candidate = personalDefault.modelId
    }
    // candidate is an explicit user choice — honor it even if disabled; the
    // no-selection fallback prefers the first enabled model (never a disabled
    // models[0]), mirroring getModelByTier.
    const selectedModel = (candidate ? pv.models.find(m => m.id === candidate)?.id : undefined)
      ?? pv.models.find(m => m.enabled !== false)?.id
      ?? pv.models[0]?.id

    const tag = opts.loopId.slice(0, 8)
    console.log(
      `[loop:${tag}] model resolution: selected=${opts.modelIdOverride ?? "(none)"} ` +
      `personalDefault=${personalDefaultOwnsResolved && personalDefault.modelId ? personalDefault.modelId : "(n/a)"} ` +
      `provider=${resolved.name}[${resolvedSource ?? "by-name"}] → final=${selectedModel ?? "(provider default)"}`,
    )

    const MODEL_TIER_VARS = [
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ] as const

    // User-set tier env vars take precedence; log them so the override is visible.
    const userConfigured = MODEL_TIER_VARS.filter(k => pCfg.vaultEnvs[k] !== undefined)
    if (userConfigured.length > 0) {
      console.log(
        `[loop:${tag}] user-configured model vars (take precedence over selected): ` +
        userConfigured.map(k => `${k}=${pCfg.vaultEnvs[k]}`).join(" "),
      )
    }

    if (selectedModel) {
      for (const k of MODEL_TIER_VARS) {
        if (env[k] === undefined) env[k] = selectedModel
      }
    }
  }

  return {
    ...env,
    ...(opts.runtimeEnv ?? {}),
  }
}

/**
 * Build the `podman create` argv (after "podman create"). The container is
 * named, labeled with the loop id + a config-hash so we can detect spec
 * drift and recreate when needed.
 *
 * The image name comes from `opts.image` when provided (typically the
 * per-loop child image from ensureLoopImage); otherwise it defaults to
 * the base SANDBOX_IMAGE. Callers in the production path (ensureContainer)
 * always resolve via ensureLoopImage; tests that construct opts directly
 * get the base image without a build step.
 */
export async function buildPodmanCreateArgs(opts: ContainerOptions): Promise<string[]> {
  const mounts = await buildVolumeMounts(opts)
  const env = await buildContainerEnv(opts)
  const home = homedir()

  const args: string[] = [
    "--name", containerName(opts.loopId),
    // Self-heal a stale name collision (orphan with our name from a crash) so a
    // recreate doesn't loop on "name already in use" → 137; we own the name.
    "--replace",
    "--label", `${LABEL_LOOP}=${opts.loopId}`,
    "--label", `${LABEL_WORKSPACE}=${WORKSPACE}`,
    // --userns=keep-id:uid=2000,gid=2000 maps whatever uid is running
    // podman on the host → fixed container uid 2000. The image places
    // the `loopat` user at uid 2000, so `whoami` inside is always
    // "loopat" regardless of which host user owns the rootless daemon.
    //
    // File ownership across the boundary: container loopat ↔ host caller.
    // Files we write through bind mounts are owned by the host user (the
    // person who launched loopat), so they can manage them normally.
    //
    // Why not "USER root" instead: claude CLI refuses to run with
    // --dangerously-skip-permissions when uid == 0. loopat sandboxes use
    // bypassPermissions by default, so container-root is untenable for
    // the SDK driver.
    "--userns", "keep-id:uid=2000,gid=2000",
    // Init reaps zombies from orphaned bg processes.
    "--init",
    // Nested rootless podman: every sandbox can run podman without a
    // per-loop opt-in. --privileged is the only sustainable choice — a
    // precise cap set ends up chasing one new boundary per podman release
    // (NET_RAW for slirp, unmask for ro sysctls, ...). Tradeoff: outer
    // container loses kernel isolation, but the userns + bind-mount
    // boundary (uid 2000 ↔ host caller via keep-id) still constrains
    // host damage. Sandbox doctrine here is "containerized dev env",
    // not "untrusted-code prison". /dev/fuse is for the future switch
    // to fuse-overlayfs storage if vfs ever bites on disk pressure.
    "--privileged",
    "--device", "/dev/fuse",
    // Shared bridge network so the serve container can reach loop
    // containers by name (aardvark-dns). Outbound API calls via NAT.
    "--network", LOOPAT_NETWORK,
    // Reach the host's per-loop egress gateway (ANTHROPIC_BASE_URL) — claude
    // dials host.containers.internal:<port>. host-gateway maps it to the host.
    "--add-host", "host.containers.internal:host-gateway",
    "--hostname", `loop-${opts.loopId.slice(0, 8)}`,
    // Container cwd at creation; per-exec we override with -w.
    "--workdir", V_LOOP_WORKDIR(opts.loopId),
    // No interactive stdin / tty on the main process — it's just a sleeper.
  ]

  // Volumes.
  for (const m of mounts) {
    args.push("--volume", `${m.src}:${m.dst}${m.ro ? ":ro" : ""}`)
  }

  // Env.
  for (const [k, v] of Object.entries(env)) {
    args.push("--env", `${k}=${v}`)
  }

  // Ephemeral port publish. `-p :<inner>` tells podman to ask the kernel
  // for any free host port; query `podman port` after start to learn
  // which one. Different from the port-proxy path (which publishes the
  // whole range up front from a separate container) — here each loop
  // container directly owns its share port mapping.
  for (const ep of opts.ephemeralPorts ?? []) {
    const proto = ep.protocol === "udp" ? "/udp" : ""
    args.push("-p", `:${ep.internalPort}${proto}`)
  }

  const hash = hashCreateArgs(mounts, opts)
  args.push("--label", `${LABEL_CONFIG_HASH}=${hash}`)

  // Image + command tail. The image's CMD already runs `sleep infinity`, but
  // we pass it explicitly so a future image-CMD change can't accidentally
  // break the long-lived semantic.
  const image = opts.image ?? SANDBOX_IMAGE
  args.push(image, "/bin/sleep", "infinity")
  return args
}

/**
 * Config hash: covers mounts + loop-scoped opts. Deliberately EXCLUDES env
 * — env changes take effect on next session restart (podman exec --env),
 * not via container recreation. The container is a long-lived shell; env
 * is injected per-exec, matching CC's behavior where env changes need an
 * explicit restart to take effect.
 */
function hashCreateArgs(
  mounts: VolumeMount[],
  opts: ContainerOptions,
): string {
  const h = createHash("sha256")
  h.update("v1\n")
  h.update(`loop:${opts.loopId}\n`)
  h.update(`createdBy:${opts.createdBy}\n`)
  h.update(`vault:${opts.vaultName ?? ""}\n`)
  h.update(`mountAllLoops:${opts.mountAllLoops ? "1" : "0"}\n`)
  // Skip incidental binds (per-loop runtime artifacts like
  // installed_plugins.json / chat snapshots). They materialize during normal
  // operation; hashing them would flip the hash mid-session and force a
  // recreate that SIGKILLs the in-flight Claude process. Same rationale as
  // excluding env above. See VolumeMount.incidental.
  for (const m of [...mounts].sort((a, b) => a.dst.localeCompare(b.dst))) {
    if (m.incidental) continue
    h.update(`vol\t${m.src}\t${m.dst}\t${m.ro ? "ro" : "rw"}\n`)
  }
  for (const ep of [...(opts.ephemeralPorts ?? [])].sort((a, b) => a.internalPort - b.internalPort)) {
    h.update(`epport\t${ep.internalPort}\t${ep.protocol ?? "tcp"}\n`)
  }
  return h.digest("hex").slice(0, 16)
}

// ── podman binary wrapping ────────────────────────────────────────────────

const PODMAN_BIN = process.env.LOOPAT_PODMAN_BIN || "podman"

async function runPodman(
  args: string[],
  opts: { allowFail?: boolean; onLine?: (line: string) => void } = {},
): Promise<{ stdout: string, stderr: string, code: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(PODMAN_BIN, args, { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    const emit = (s: string) => {
      const trimmed = s.trim()
      if (trimmed) opts.onLine?.(trimmed)
    }
    child.stdout.on("data", (b: Buffer) => {
      const s = b.toString()
      stdout += s
      const lines = s.split("\n")
      for (const line of lines.slice(0, -1)) emit(line)
    })
    child.stderr.on("data", (b: Buffer) => {
      const s = b.toString()
      stderr += s
      const lines = s.split("\n")
      for (const line of lines.slice(0, -1)) emit(line)
    })
    child.on("error", (e: any) => {
      if (e?.code === "ENOENT") {
        reject(new Error(`podman binary not found (looked for "${PODMAN_BIN}"); install with: sudo apt install podman uidmap fuse-overlayfs`))
      } else {
        reject(e)
      }
    })
    child.on("exit", (code) => {
      const result = { stdout, stderr, code: code ?? -1 }
      if (code === 0 || opts.allowFail) {
        resolve(result)
      } else {
        const err: any = new Error(`podman ${args[0]} failed (exit ${code}): ${stderr.trim() || stdout.trim()}`)
        err.result = result
        reject(err)
      }
    })
  })
}

async function imageExists(image: string): Promise<boolean> {
  const result = await runPodman(["image", "exists", image], { allowFail: true })
  if (result.code === 0) return true
  if (result.code === 1) return false

  const detail = result.stderr.trim() || result.stdout.trim() || "no error output"
  let message = `podman image exists failed for ${image} (exit ${result.code}): ${detail}`
  if (/invalid internal status/i.test(detail)) {
    message += "\nPodman local storage may be inconsistent. After stopping affected containers, run `podman system migrate`, or restart the host. Loopat will not run recovery automatically."
  }
  throw new Error(message)
}

export type PodmanProbeResult = {
  ok: boolean
  version?: string
  hint?: string
}

export async function probePodman(): Promise<PodmanProbeResult> {
  try {
    const { stdout } = await runPodman(["--version"])
    const version = stdout.trim()
    return { ok: true, version }
  } catch (e: any) {
    return {
      ok: false,
      hint: e?.message?.includes("not found")
        ? "install with: sudo apt install podman uidmap fuse-overlayfs"
        : `podman probe failed: ${e?.message ?? e}`,
    }
  }
}

/**
 * Ensure the loopat-sandbox base image exists in podman's local store. If
 * missing, build it from server/templates/sandbox/Containerfile. The
 * Containerfile is FROM Aliyun AC2 Ubuntu 24.04 + apt-installs basic shell
 * tools; the first build pulls the base (~104MB) from the AC2 registry
 * (anonymous, China-reachable — docker.io is not), subsequent
 * `ensureContainer` calls reuse the cached image.
 *
 * Concurrency: build is idempotent at podman's layer cache, but we still
 * guard with a per-process Promise so two simultaneous ensureContainer
 * calls don't fire two builds.
 */
/** Hash the base Containerfile content. Used both as the tag suffix for
 *  the base image itself and mixed into per-loop child image tags so that
 *  base-image changes (e.g. apt installs added to the Containerfile) cascade
 *  through and invalidate stale child images.
 */
export async function baseContainerfileHash(): Promise<string> {
  const dir = join(LOOPAT_INSTALL_DIR, "server", "templates", "sandbox")
  const containerfile = join(dir, "Containerfile")
  if (!existsSync(containerfile)) {
    throw new Error(`Containerfile not found at ${containerfile}`)
  }
  const h = createHash("sha256").update(await readFile(containerfile, "utf8"))
  // Files COPY'd by the Containerfile also affect the image — hash them too so
  // editing the forwarder rebuilds the base image.
  const forwarder = join(dir, "loopat-host")
  if (existsSync(forwarder)) h.update(await readFile(forwarder, "utf8"))
  return h.digest("hex").slice(0, 16)
}

let _imageBuildInFlight: Promise<void> | null = null
export async function ensureSandboxImage(opts?: { onProgress?: (msg: string) => void }): Promise<void> {
  if (_imageBuildInFlight) return _imageBuildInFlight
  _imageBuildInFlight = withSpan("ensureSandboxImage", async (span) => {
    const containerfile = join(LOOPAT_INSTALL_DIR, "server", "templates", "sandbox", "Containerfile")
    if (!existsSync(containerfile)) {
      throw new Error(`Cannot build sandbox image: Containerfile not found at ${containerfile}`)
    }

    // Hash the Containerfile so the base image auto-rebuilds when it changes.
    const hash = await baseContainerfileHash()
    const hashTag = `loopat-sandbox-${hash}:latest`

    if (await imageExists(hashTag)) {
      // Re-tag so the unversioned SANDBOX_IMAGE name always points at the
      // latest built version.
      await runPodman(["tag", hashTag, SANDBOX_IMAGE], { allowFail: true })
      span.setAttribute("sandbox.image.source", "cached")
      return
    }

    // Fast path: pull the prebuilt image CI published for this exact
    // Containerfile (content-hash tag). On success, tag it as both the hashTag
    // (so the next boot's existence check above short-circuits) and the
    // unversioned SANDBOX_IMAGE. Only fall back to a local build if the pull
    // fails — ghcr unreachable on this network, or a modified Containerfile
    // whose hash was never published.
    const remoteRef = `${SANDBOX_IMAGE_REF}:${hash}`
    console.log(`[podman] pulling prebuilt sandbox image ${remoteRef}`)
    opts?.onProgress?.("Pulling prebuilt sandbox image…")
    const pulled = await runPodman(["pull", remoteRef], { allowFail: true })
    if (pulled.code === 0) {
      await runPodman(["tag", remoteRef, hashTag], { allowFail: true })
      await runPodman(["tag", remoteRef, SANDBOX_IMAGE], { allowFail: true })
      span.setAttribute("sandbox.image.source", "pulled")
      console.log(`[podman] sandbox image ready (pulled ${remoteRef})`)
      return
    }
    console.log(`[podman] prebuilt image unavailable — building sandbox image ${SANDBOX_IMAGE} locally (may take a few minutes)`)
    opts?.onProgress?.("Building sandbox environment…")

    // Stream build output, parsing STEP lines into progress messages.
    const buildDir = join(LOOPAT_INSTALL_DIR, "server", "templates", "sandbox")
    let lastStep = ""
    const r = await runPodman(
      ["build", "-t", SANDBOX_IMAGE, "-t", hashTag, "--label", `${LABEL_WORKSPACE}=${WORKSPACE}`, "-f", containerfile, buildDir],
      {
        onLine: (line) => {
          const m = line.match(/^STEP\s+(\d+)\/(\d+):\s+(.+)/)
          if (m) {
            lastStep = descStep(m[3])
            opts?.onProgress?.(`Building sandbox: ${lastStep} (step ${m[1]}/${m[2]})`)
          }
        },
      },
    )
    if (r.code !== 0) {
      throw new Error(`sandbox image build failed: ${r.stderr || r.stdout}`)
    }
    span.setAttribute("sandbox.image.source", "built")
    console.log(`[podman] sandbox image ready`)
  })
  try {
    await _imageBuildInFlight
  } finally {
    _imageBuildInFlight = null
  }
}

/** Translate a podman build STEP instruction into a short human label. */
function descStep(instruction: string): string {
  const lower = instruction.toLowerCase()
  if (lower.startsWith("from ")) return "base image"
  if (lower.includes("apt-get")) return "system packages"
  if (lower.includes("userdel") || lower.includes("useradd") || lower.includes("groupadd")) return "user setup"
  if (lower.includes("curl") && lower.includes("mise")) return "mise tool manager"
  if (lower.includes("mkdir") && lower.includes("loopat-mise")) return "mise directories"
  if (lower.startsWith("env ")) return "environment"
  if (lower.startsWith("user ")) return "user"
  if (lower.startsWith("copy ")) return "copying config"
  if (lower.startsWith("run ")) return "running setup"
  if (lower.startsWith("cmd ")) return "entrypoint"
  return "building"
}

/**
 * Per-loop warning state set by ensureLoopImage when toolchain baking
 * fails. Read by attachTerm (term.ts) to surface a yellow banner in the
 * PTY so the user knows their mise.toml is broken — without losing the
 * loop entirely (we fall back to the base image and keep going).
 */
const _loopWarnings = new Map<string, string>()
export function getLoopWarning(loopId: string): string | undefined {
  return _loopWarnings.get(loopId)
}

/**
 * Ensure a per-loop image exists for this loop's composed mise.toml,
 * returning its tag. Behavior:
 *   - no mise.toml (or empty) → base SANDBOX_IMAGE
 *   - mise.toml present, build OK → loopat-sandbox-<hash>:latest, clear any
 *     prior warning for this loop
 *   - mise.toml present, build FAILS → log error, stash a per-loop warning,
 *     fall back to base SANDBOX_IMAGE so the loop still starts. The PTY
 *     surfaces the warning on attach; the user can fix mise.toml and
 *     restart the loop to re-attempt.
 *
 * The tag is `loopat-sandbox-<sha256-of-mise.toml-content>:latest`, so two
 * loops with the same toolchain spec share an image (and the build's mise
 * install layer caches via podman layer cache). Concurrent builds of the
 * same tag are coalesced via _loopImageInFlight.
 */
const _loopImageInFlight = new Map<string, Promise<string>>()
export async function ensureLoopImage(loopId: string, opts?: { onProgress?: (msg: string) => void }): Promise<string> {
  await ensureSandboxImage(opts)

  const miseTomlPath = join(loopClaudeDir(loopId), "mise.toml")
  if (!existsSync(miseTomlPath)) {
    _loopWarnings.delete(loopId)
    return SANDBOX_IMAGE
  }
  const content = await readFile(miseTomlPath, "utf8")
  if (!content.trim()) {
    _loopWarnings.delete(loopId)
    return SANDBOX_IMAGE
  }

  // Hash both mise.toml AND the base Containerfile so that base-image
  // changes (apt installs added, configs changed) cascade into a fresh
  // child build. Without the base part, child images stay frozen against
  // an old base layer set even after `loopat-sandbox:latest` is rebuilt
  // — silent skew that has bitten us (e.g. podman missing from loops
  // after the nested-podman base change shipped).
  const baseHash = await baseContainerfileHash()
  const hash = createHash("sha256").update(`base:${baseHash}\n`).update(content).digest("hex").slice(0, 16)
  const tag = `loopat-sandbox-${hash}:latest`

  const existing = _loopImageInFlight.get(tag)
  if (existing) return existing

  const built = withSpan("ensureLoopImage", async (span) => {
    span.setAttribute("loop.id", loopId.slice(0, 8))
    if (await imageExists(tag)) {
      span.setAttribute("loop.image.source", "cached")
      _loopWarnings.delete(loopId)
      return tag
    }

    console.log(`[podman] building loop image ${tag} for loop ${loopId.slice(0, 8)}`)
    opts?.onProgress?.("Installing tools from mise.toml…")
    const buildDir = await mkdtemp(join(tmpdir(), "loopat-img-"))
    try {
      // A loopat-native `[host]` table declares host-only clis (macOS /
      // machine-bound) the sandbox can't run natively. We bake a forwarding
      // shim per cli into the image's mise shims dir (already first on PATH),
      // and strip the table before mise sees it — mise would reject the
      // unknown table. The shim just hands off to `loopat-host` (in the base
      // image) → mounted socket → host execFile. See host-exec.ts.
      let hostClis: string[] = []
      let miseConfig = content
      try {
        const parsed: any = tomlParse(content)
        if (parsed && Array.isArray(parsed.host?.clis)) {
          hostClis = parsed.host.clis.filter((x: unknown): x is string => typeof x === "string" && !!x)
        }
        if (parsed && "host" in parsed) {
          const { host: _host, ...rest } = parsed
          miseConfig = tomlStringify(rest)
        }
      } catch {}
      await writeFile(join(buildDir, "mise.toml"), miseConfig)
      // Override `mise trust` interactively by marking the config path
      // trusted via env. `mise install -y` installs everything in
      // mise.toml; `mise reshim` ensures /opt/loopat-mise/shims/ has a
      // shim for every tool.
      const lines = [
        `FROM ${SANDBOX_IMAGE}`,
        `COPY mise.toml /opt/loopat-mise/config/config.toml`,
        `RUN MISE_TRUSTED_CONFIG_PATHS=/opt/loopat-mise/config/config.toml \\`,
        `    mise install -y \\`,
        ` && MISE_TRUSTED_CONFIG_PATHS=/opt/loopat-mise/config/config.toml \\`,
        `    mise reshim`,
      ]
      if (hostClis.length) {
        // Generate the shims into the build context, then COPY them in AFTER
        // reshim so mise's own reshim can't clobber them.
        await writeHostShims(join(buildDir, "host-bin"), hostClis)
        lines.push(`COPY host-bin/ /opt/loopat-mise/shims/`)
      }
      const childContainerfile = lines.join("\n") + "\n"
      await writeFile(join(buildDir, "Containerfile"), childContainerfile)

      const r = await runPodman(
        ["build", "-t", tag, "--label", `${LABEL_WORKSPACE}=${WORKSPACE}`, "-f", join(buildDir, "Containerfile"), buildDir],
        {
          allowFail: true,
          onLine: (line) => {
            const m = line.match(/^STEP\s+(\d+)\/(\d+):\s+(.+)/)
            if (m) {
              opts?.onProgress?.(`Installing tools: ${descStep(m[3])} (step ${m[1]}/${m[2]})`)
            }
          },
        },
      )
      if (r.code !== 0) {
        // Don't throw — fall back to base so the loop still starts. The
        // user can inspect via terminal, fix mise.toml, and restart.
        const detail = (r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" | ").slice(0, 400)
        const msg = `toolchain build failed — sandbox started without baked tools. mise install rejected ${miseTomlPath}: ${detail}`
        console.error(`[podman] ${msg}`)
        _loopWarnings.set(loopId, msg)
        return SANDBOX_IMAGE
      }
      span.setAttribute("loop.image.source", "built")
      console.log(`[podman] loop image ${tag} ready`)
      _loopWarnings.delete(loopId)
    } finally {
      await rm(buildDir, { recursive: true, force: true }).catch(() => {})
    }
    return tag
  })
  _loopImageInFlight.set(tag, built)
  try {
    return await built
  } finally {
    _loopImageInFlight.delete(tag)
  }
}

type ContainerInspectRow = {
  exists: boolean
  running: boolean
  configHash?: string
  imageId?: string
}

async function inspectContainer(loopId: string): Promise<ContainerInspectRow> {
  const name = containerName(loopId)
  const r = await runPodman(
    ["inspect", "--format", "{{.State.Running}}|{{index .Config.Labels \"" + LABEL_CONFIG_HASH + "\"}}|{{.Image}}", name],
    { allowFail: true },
  )
  if (r.code !== 0) return { exists: false, running: false }
  const [running, configHash, imageId] = r.stdout.trim().split("|")
  return {
    exists: true,
    running: running === "true",
    configHash: configHash === "<no value>" || configHash === "" ? undefined : configHash,
    imageId: imageId === "<no value>" || imageId === "" ? undefined : imageId,
  }
}

export async function containerExists(loopId: string): Promise<boolean> {
  return (await inspectContainer(loopId)).exists
}

export async function containerRunning(loopId: string): Promise<boolean> {
  return (await inspectContainer(loopId)).running
}

/** Return the container's bridge network IP, or null if not running. */
export async function getContainerIP(loopId: string): Promise<string | null> {
  const name = containerName(loopId)
  const r = await runPodman(
    ["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name],
    { allowFail: true },
  )
  if (r.code !== 0) return null
  const ip = r.stdout.trim()
  if (!ip || ip === "<no value>") return null
  return ip
}

/** Look up the actual host port for an ephemeral `-p :<inner>` mapping.
 *
 * `podman port <ct> <inner>/<proto>` prints lines like `0.0.0.0:44513`.
 * Returns the first numeric port, or null if the container isn't running
 * or doesn't have a mapping for that internal port. Cheap (~ms), so we
 * call it on demand from the API rather than caching aggressively — the
 * mapping changes only when the container is recreated.
 */
export async function getEphemeralHostPort(
  loopId: string,
  internalPort: number,
  protocol: "tcp" | "udp" = "tcp",
): Promise<number | null> {
  const name = containerName(loopId)
  const r = await runPodman(
    ["port", name, `${internalPort}/${protocol}`],
    { allowFail: true },
  )
  if (r.code !== 0) return null
  // First line is the v4 binding (e.g. "0.0.0.0:44513"); take it.
  const first = r.stdout.split("\n").find((l) => l.trim().length > 0) ?? ""
  const m = first.trim().match(/:(\d+)$/)
  if (!m) return null
  const port = Number(m[1])
  return Number.isFinite(port) && port > 0 ? port : null
}

// Per-workspace network (+ loopat.workspace label) so parallel LOOPAT_HOMEs
// stay isolated and `uninstall` removes only its own.
const LOOPAT_NETWORK = `loopat-${WORKSPACE}`
const SERVE_CONTAINER = `loopat-${WORKSPACE}-serve`

let _networkReady = false
let _serveReady: Promise<void> | null = null

/** Ensure the shared bridge network exists so containers can reach each other. */
export async function ensureLoopatNetwork(): Promise<void> {
  if (_networkReady) return
  const r = await runPodman(["network", "exists", LOOPAT_NETWORK], { allowFail: true })
  if (r.code !== 0) {
    console.log(`[podman] creating network ${LOOPAT_NETWORK}`)
    const create = await runPodman(["network", "create", "--label", `${LABEL_WORKSPACE}=${WORKSPACE}`, LOOPAT_NETWORK])
    if (create.code !== 0) {
      throw new Error(`Failed to create podman network ${LOOPAT_NETWORK}: ${create.stderr}`)
    }
  }
  _networkReady = true
}

/** Ensure the workspace serve container is running on the shared network. */
export async function ensureServeContainer(): Promise<void> {
  if (_serveReady) return _serveReady
  _serveReady = (async () => {
    const cfg = await loadConfig()
    const enabled = cfg.serveEnabled ?? true // default on for backward compat

    // Check current container state
    const cur = await runPodman(
      ["inspect", "--format", "{{.State.Running}}", SERVE_CONTAINER],
      { allowFail: true },
    )

    if (!enabled) {
      // Disabled — stop and remove if exists
      if (cur.code === 0) {
        console.log(`[podman] serve disabled, removing serve container`)
        await runPodman(["stop", "--time", "5", SERVE_CONTAINER], { allowFail: true })
        await runPodman(["rm", "--force", SERVE_CONTAINER], { allowFail: true })
      }
      _serveReady = null
      return
    }

    await ensureLoopatNetwork()
    await ensureSandboxImage()

    if (cur.code === 0 && cur.stdout.trim() === "true") {
      _serveReady = null
      return
    }

    if (cur.code === 0) {
      // Exists but not running — start it
      console.log(`[podman] starting serve container`)
      await runPodman(["start", SERVE_CONTAINER])
      _serveReady = null
      return
    }

    // Create the serve container
    console.log(`[podman] creating serve container on network ${LOOPAT_NETWORK}`)
    const serveBinary = join(LOOPAT_INSTALL_DIR, "server", "src", "serve-rs", "target", "release", "loopat-serve")
    if (!existsSync(serveBinary)) {
      _serveReady = null
      throw new Error(`serve binary not found at ${serveBinary}. Run: cd server/src/serve-rs && cargo build --release`)
    }

    const createArgs = [
      "--name", SERVE_CONTAINER,
      "--network", LOOPAT_NETWORK,
      "--hostname", "loopat-serve",
      "--volume", `${loopsDir()}:/loopat/loops:ro`,
      "--volume", `${serveBinary}:/usr/local/bin/loopat-serve:ro`,
      "-p", `${SERVE_HOST}:${SERVE_PORT}:7788`,
      "-e", `LOOPAT_WORKSPACE=${WORKSPACE}`,
      "-e", `LOOPAT_LOOPS_DIR=/loopat/loops`,
      "--init",
      SANDBOX_IMAGE,
      "/usr/local/bin/loopat-serve",
    ]
    const r = await runPodman(["create", ...createArgs])
    if (r.code !== 0) {
      _serveReady = null
      throw new Error(`serve container create failed: ${r.stderr}`)
    }
    await runPodman(["start", SERVE_CONTAINER])
    console.log(`[podman] serve container ready on port ${SERVE_PORT}`)
  })()
  try {
    await _serveReady
  } finally {
    _serveReady = null
  }
}

const PORT_PROXY_CONTAINER = `loopat-${WORKSPACE}-port-proxy`

let _portProxyReady: Promise<void> | null = null

/** Find occupied TCP ports in a range.
 *
 * Uses `ss` instead of `lsof`: unprivileged `lsof` only sees sockets owned
 * by the current user, so cross-user services (ollama, system dashboards,
 * other devs on a shared box) get missed and the port-proxy container
 * fails to start with `bind: address already in use`. `ss` reads from
 * /proc/net/tcp directly and shows every listening socket on the host,
 * which is what we actually need to know when picking host ports to
 * publish.
 */
function findOccupiedPorts(lo: number, hi: number): Set<number> {
  const ports = new Set<number>()
  const { execFileSync } = require("node:child_process")
  const add = (port: number) => { if (port >= lo && port <= hi) ports.add(port) }
  // Linux: ss reads /proc/net/tcp (every listening socket).
  try {
    const out = execFileSync("ss", ["-tlnH"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }) as string
    for (const line of out.split("\n")) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 4) continue
      const addr = parts[3] // "0.0.0.0:8080" | "[::]:8080" | "127.0.0.1:8080"
      const colonIdx = addr.lastIndexOf(":")
      if (colonIdx !== -1) add(Number(addr.slice(colonIdx + 1)))
    }
    return ports
  } catch {}
  // macOS (no ss): lsof. NAME column looks like "*:8080" or "127.0.0.1:8080 (LISTEN)".
  try {
    const out = execFileSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }) as string
    for (const line of out.split("\n")) {
      const m = line.match(/:(\d+)\s*\(LISTEN\)/)
      if (m) add(Number(m[1]))
    }
  } catch {}
  return ports
}

/** Build port-proxy create args, excluding occupiedPorts from the -p range. */
function buildPortProxyCreateArgs(binary: string, portRange: string, occupiedPorts: Set<number>): string[] {
  const [lo, hi] = portRange.split("-").map(Number)
  const publishArgs: string[] = []
  for (let p = lo; p <= hi; p++) {
    if (!occupiedPorts.has(p)) {
      publishArgs.push("-p", `0.0.0.0:${p}:${p}`)
    }
  }
  return [
    "--name", PORT_PROXY_CONTAINER,
    "--network", LOOPAT_NETWORK,
    "--hostname", "loopat-port-proxy",
    "--volume", `${loopsDir()}:/loopat/loops:ro`,
    "--volume", `${binary}:/usr/local/bin/loopat-port-proxy:ro`,
    ...publishArgs,
    "-e", `LOOPAT_WORKSPACE=${WORKSPACE}`,
    "-e", `LOOPAT_LOOPS_DIR=/loopat/loops`,
    "--init",
    SANDBOX_IMAGE,
    "/usr/local/bin/loopat-port-proxy",
  ]
}

/** Ensure the port-proxy container is running for direct TCP/UDP forwarding. */
export async function ensurePortProxyContainer(): Promise<void> {
  if (_portProxyReady) return _portProxyReady
  _portProxyReady = (async () => {
    const cfg = await loadConfig()
    const enabled = cfg.serveDynamicEnabled ?? false
    const portRange = cfg.serveDynamicPortRange || (process.env.LOOPAT_EXTERNAL_PORT_RANGE ?? "10000-20000")

    const cur = await runPodman(
      ["inspect", "--format", "{{.State.Running}}", PORT_PROXY_CONTAINER],
      { allowFail: true },
    )

    if (!enabled) {
      if (cur.code === 0) {
        console.log(`[podman] dynamic port disabled, removing port-proxy container`)
        await runPodman(["stop", "--time", "5", PORT_PROXY_CONTAINER], { allowFail: true })
        await runPodman(["rm", "--force", PORT_PROXY_CONTAINER], { allowFail: true })
      }
      _portProxyReady = null
      return
    }

    await ensureLoopatNetwork()
    await ensureSandboxImage()

    if (cur.code === 0 && cur.stdout.trim() === "true") {
      _portProxyReady = null
      return
    }

    if (cur.code === 0) {
      // Exists but not running. Try start first, but if it fails with a
      // port conflict, fall through to recreate without occupied ports.
      const startR = await runPodman(["start", PORT_PROXY_CONTAINER], { allowFail: true })
      if (startR.code === 0) {
        _portProxyReady = null
        return
      }
      if (/(bind|address already in use|rootlessport)/i.test(startR.stderr + startR.stdout)) {
        console.log(`[podman] existing port-proxy container has port conflicts — recreating`)
        await runPodman(["rm", "--force", PORT_PROXY_CONTAINER], { allowFail: true })
      } else {
        _portProxyReady = null
        throw new Error(`port-proxy start failed: ${startR.stderr || startR.stdout}`)
      }
    }

    const binary = join(LOOPAT_INSTALL_DIR, "server", "src", "port-proxy-rs", "target", "release", "loopat-port-proxy")
    if (!existsSync(binary)) {
      _portProxyReady = null
      throw new Error(`port-proxy binary not found at ${binary}. Run: cd server/src/port-proxy-rs && cargo build --release`)
    }

    // Use lsof to find ports already in use, then exclude them from -p.
    // The port-proxy inside uses inotify for dynamic listener lifecycle —
    // no container restart needed when shareExternalPort configs change.
    const [lo, hi] = portRange.split("-").map(Number)
    if (!lo || !hi || lo >= hi) {
      _portProxyReady = null
      throw new Error(`invalid port range: ${portRange}`)
    }
    const occupied = findOccupiedPorts(lo, hi)
    if (occupied.size > 0) console.log(`[podman] ${occupied.size} port(s) in ${portRange} already in use — skipping`)

    const args = buildPortProxyCreateArgs(binary, portRange, occupied)
    const createR = await runPodman(["create", ...args])
    if (createR.code !== 0) {
      _portProxyReady = null
      throw new Error(`port-proxy container create failed: ${createR.stderr}`)
    }
    const startR = await runPodman(["start", PORT_PROXY_CONTAINER])
    if (startR.code !== 0) {
      _portProxyReady = null
      throw new Error(`port-proxy start failed: ${startR.stderr}`)
    }
    const mapped = (hi - lo + 1) - occupied.size
    console.log(`[podman] port-proxy container ready (${mapped} ports in ${portRange})`)
  })()
  try {
    await _portProxyReady
  } finally {
    _portProxyReady = null
  }
}

const SERVE_HOST = process.env.LOOPAT_SERVE_HOST ?? "127.0.0.1"
const SERVE_PORT = Number(process.env.LOOPAT_SERVE_PORT ?? 7788)

/**
 * Lock down the vault `.ssh` perms RIGHT BEFORE the container that bind-mounts
 * it starts. The vault's `.ssh` is git-crypt-decrypted / git-checked-out, so its
 * private key lands at the umask default (0664) and the dir at 0775 — and git
 * can't carry 0600 (it only tracks the exec bit). loops.ts chmods the key 0600
 * "at point of use" host-side, but that only runs when a HOST git op goes through
 * sshCommandForUser; a container that's created/recreated on a path that didn't
 * (server restart → first attach, config/image-drift recreate) would bind-mount
 * a stale-perms key. ssh then ignores the key (or rejects it under StrictModes)
 * and the FIRST sandbox ssh fails `Permission denied (publickey)`; a later op
 * that re-chmods host-side makes the retry succeed — exactly the intermittent
 * we saw. Do it here, in the one chokepoint every container start passes
 * through, so the perms are correct the instant the bind goes live. Cheap +
 * idempotent; best-effort (a missing vault is fine — the mount just won't exist).
 */
export async function ensureSandboxSshPerms(user: string, vault: string): Promise<void> {
  const sshDir = join(personalVaultMountsHomeDir(user, vault), ".ssh")
  if (!existsSync(sshDir)) return
  try {
    await chmod(sshDir, 0o700).catch(() => {})
    for (const name of readdirSync(sshDir)) {
      const p = join(sshDir, name)
      try {
        if (!statSync(p).isFile()) continue
      } catch { continue }
      // Private keys MUST be 0600 (id_*, *_rsa/_ed25519/_ecdsa with no .pub) and
      // `config` MUST NOT be group/world-writable or ssh silently ignores it.
      // .pub / known_hosts are fine readable; clamp them to 0644 to be safe.
      const isPub = name.endsWith(".pub")
      const isPrivKey = !isPub && /^id_|_rsa$|_ed25519$|_ecdsa$|_dsa$|^identity$/.test(name)
      if (name === "config" || isPrivKey) {
        await chmod(p, 0o600).catch(() => {})
      } else {
        await chmod(p, 0o644).catch(() => {})
      }
    }
  } catch {}
}

async function ensureHomeMountTargets(user: string, vault: string, loopId: string): Promise<void> {
  const home = loopHomeUpper(loopId)
  await mkdir(home, { recursive: true })
  for (const m of listVaultHomeMounts(user, vault)) {
    if (!existsSync(m.src)) continue
    const dst = join(home, m.rel)
    await mkdir(dirname(dst), { recursive: true })
    try {
      const st = statSync(m.src)
      if (st.isDirectory()) {
        await mkdir(dst, { recursive: true })
      } else if (st.isFile() && !existsSync(dst)) {
        await writeFile(dst, "")
      }
    } catch {}
  }
}

// ── CNI orphan-lease GC (rootless podman 4 / host-local IPAM) ───────────────
//
// isStaleNetworkLeaseError + startContainerResilient (below) recover a SINGLE
// container whose own lease is wedged. But `podman container cleanup` /
// recreate only release THIS container's allocation — when the /24 is exhausted
// by OTHER dead containers' orphan leases (observed on pre: 110 stale leases),
// no start can get a free IP. These helpers reclaim those orphans: a periodic
// sweep (startCniLeaseGc) plus an on-demand prune wired into the start retry.
// On netavark there are no per-IP lease files, so the lease dir doesn't exist
// and every path here is a safe no-op.

const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

let _cniLeaseDir: string | null = null
/** Best-effort locate the host-local IPAM lease dir for LOOPAT_NETWORK.
 *  Override with LOOPAT_CNI_LEASE_DIR. Returns null when not found (netavark,
 *  or the rootless netns isn't mounted yet) so all GC paths become safe no-ops.
 *  Caches only a positive hit — a null is re-resolved each call because the
 *  rootless-netns dir appears lazily once the first container brings the netns
 *  up. */
export function cniLeaseDir(): string | null {
  if (_cniLeaseDir && existsSync(_cniLeaseDir)) return _cniLeaseDir
  const runtimeDir = process.env.XDG_RUNTIME_DIR
    || (typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : "")
  const candidates: string[] = []
  if (process.env.LOOPAT_CNI_LEASE_DIR) candidates.push(process.env.LOOPAT_CNI_LEASE_DIR)
  for (const confDir of [join(homedir(), ".config", "cni", "net.d"), "/etc/cni/net.d"]) {
    try {
      const conf = join(confDir, `${LOOPAT_NETWORK}.conflist`)
      if (!existsSync(conf)) continue
      const j = JSON.parse(readFileSync(conf, "utf8"))
      for (const p of j.plugins ?? []) {
        const dd = p?.ipam?.dataDir
        if (typeof dd === "string" && dd) candidates.push(join(dd, LOOPAT_NETWORK))
      }
    } catch {}
  }
  // Rootless podman mounts host-local's /var/lib/cni inside the rootless netns —
  // this is where leases actually live (verified on podman 4.9):
  //   /run/user/<uid>/libpod/tmp/rootless-netns/var/lib/cni/networks/<net>/
  if (runtimeDir) {
    candidates.push(join(runtimeDir, "libpod", "tmp", "rootless-netns", "var", "lib", "cni", "networks", LOOPAT_NETWORK))
  }
  candidates.push(join(homedir(), ".local", "share", "cni", "networks", LOOPAT_NETWORK))
  candidates.push(join("/var", "lib", "cni", "networks", LOOPAT_NETWORK))
  _cniLeaseDir = candidates.find((d) => existsSync(d)) ?? null
  return _cniLeaseDir
}

/** Container IDs podman currently knows about (any state), or null if the query
 *  failed — callers MUST treat null as "unknown" and skip pruning, so we never
 *  delete a lease when we can't confirm what's live. */
async function livePodmanContainerIds(): Promise<Set<string> | null> {
  try {
    const r = await runPodman(["ps", "-aq", "--no-trunc"], { allowFail: true })
    if (r.code !== 0) return null
    return new Set(r.stdout.split("\n").map((s) => s.trim()).filter(Boolean))
  } catch { return null }
}

/** Remove lease files whose owning container is no longer known to podman.
 *  Safe: only touches files named like an IPv4 (never `lock` /
 *  `last_reserved_ip.0`) and bails out entirely if the live-set is unknown.
 *  Returns the freed IPs. */
export async function pruneOrphanCniLeases(
  opts: { dir?: string | null; liveIds?: Set<string> | null } = {},
): Promise<string[]> {
  const dir = opts.dir !== undefined ? opts.dir : cniLeaseDir()
  if (!dir || !existsSync(dir)) return []
  const live = opts.liveIds !== undefined ? opts.liveIds : await livePodmanContainerIds()
  if (live === null) return [] // unknown live-set → never prune
  let names: string[]
  try { names = readdirSync(dir).filter((n) => IPV4_RE.test(n)) } catch { return [] }
  const removed: string[] = []
  for (const ip of names) {
    let owner = ""
    try { owner = readFileSync(join(dir, ip), "utf8").split(/\s|\n/)[0]?.trim() ?? "" } catch {}
    if (owner && live.has(owner)) continue
    try { rmSync(join(dir, ip), { force: true }); removed.push(ip) } catch {}
  }
  return removed
}

let _cniGcTimer: ReturnType<typeof setInterval> | null = null
const CNI_GC_INTERVAL_MS = Number(process.env.LOOPAT_CNI_GC_INTERVAL_MS) || 5 * 60_000
/** Start the periodic orphan-lease sweep. Idempotent. Each tick resolves the
 *  lease dir lazily (the rootless-netns dir appears only once a container
 *  brings the netns up) and no-ops when there's nothing to GC, so it's safe to
 *  start unconditionally. Runs once immediately to clear pre-existing buildup. */
export function startCniLeaseGc(): void {
  if (_cniGcTimer) return
  const tick = async () => {
    try {
      const removed = await pruneOrphanCniLeases()
      if (removed.length) console.log(`[podman] CNI GC: reclaimed ${removed.length} orphan IP lease(s)`)
    } catch (e: any) { console.warn(`[podman] CNI GC failed: ${e?.message ?? e}`) }
  }
  _cniGcTimer = setInterval(tick, CNI_GC_INTERVAL_MS)
  if (typeof (_cniGcTimer as any).unref === "function") (_cniGcTimer as any).unref()
  void tick()
}

/**
 * Detect the CNI host-local IPAM "stale lease" failure on `podman start`.
 *
 * host-local records every allocated IP as an on-disk lease file and only
 * releases it on the CNI DEL that runs during `podman stop`. If the previous
 * shutdown was unclean (server SIGKILL/OOM, podman or host reboot), DEL never
 * ran and the lease for this exact container ID survives. The next start then
 * fails with "<ip> has been allocated to <id>, duplicate allocation is not
 * allowed". netavark surfaces equivalent "failed to allocate" wording.
 */
function isStaleNetworkLeaseError(stderr: string): boolean {
  return /duplicate allocation is not allowed|has been allocated to|failed to allocate for range|no IP addresses available/i.test(stderr)
}

/**
 * Start an already-created container, self-healing against stale CNI/netavark
 * IP leases left by an unclean prior shutdown (see isStaleNetworkLeaseError).
 *
 * Escalation: plain start → `podman container cleanup` (re-runs the teardown
 * that releases the lease) + retry → as a last resort tear the container down
 * and recreate it from createArgs to get a fresh IP. The container itself is
 * disposable (all loop state lives in bind mounts), so recreation is cheap and
 * safe. Throws if the failure is anything other than a recoverable lease clash.
 */
async function startContainerResilient(
  loopId: string,
  tag: string,
  createArgs: string[],
  progress?: { onProgress?: (msg: string) => void },
  ipWaitMs?: number,
): Promise<void> {
  const name = containerName(loopId)
  let r = await runPodmanImpl(["start", name], { allowFail: true })
  if (r.code === 0) return
  if (!isStaleNetworkLeaseError(r.stderr)) {
    throw new Error(`podman start ${name} failed (exit ${r.code}): ${r.stderr.trim()}`)
  }

  // Stale lease: ask podman to release the wedged network allocation, retry.
  console.warn(`[podman:${tag}] stale CNI/netavark IP lease on start — running container cleanup + retry`)
  await runPodmanImpl(["container", "cleanup", name], { allowFail: true })
  r = await runPodmanImpl(["start", name], { allowFail: true })
  if (r.code === 0) return
  if (!isStaleNetworkLeaseError(r.stderr)) {
    throw new Error(`podman start ${name} failed after cleanup (exit ${r.code}): ${r.stderr.trim()}`)
  }

  // cleanup didn't clear it. The range may be exhausted by OTHER dead
  // containers' orphan leases — `podman container cleanup` only releases THIS
  // container's allocation, so neither the retry above nor a recreate below can
  // obtain a free IP while the range is full. Reclaim orphan leases (owner no
  // longer a live container), reload, and retry before falling back to recreate.
  const freed = await pruneOrphanCniLeasesImpl()
  if (freed.length) {
    console.warn(`[podman:${tag}] reclaimed ${freed.length} orphan CNI IP lease(s) — retrying start`)
    await runPodmanImpl(["network", "reload", "--all"], { allowFail: true })
    r = await runPodmanImpl(["start", name], { allowFail: true })
    if (r.code === 0) return
    if (!isStaleNetworkLeaseError(r.stderr)) {
      throw new Error(`podman start ${name} failed after lease GC (exit ${r.code}): ${r.stderr.trim()}`)
    }
  }

  // Last resort: tear the container down and recreate it for a fresh IP.
  console.warn(`[podman:${tag}] recreating container to obtain a fresh IP`)
  await runPodmanImpl(["rm", "--force", name], { allowFail: true })
  await runPodmanImpl(["create", ...createArgs])
  r = await runPodmanImpl(["start", name], { allowFail: true })
  if (r.code === 0) return
  if (!isStaleNetworkLeaseError(r.stderr)) {
    // Non-IP failure — nothing the GC path can help with.
    throw new Error(`podman start ${name} failed after recreate (exit ${r.code}): ${r.stderr.trim()}`)
  }

  // Recreate still failed with an IP-allocation error. The /24 is exhausted
  // by RUNNING containers (not orphan leases — pruneOrphanCniLeases already
  // tried). Stop an idle one (lastActivityAt > GC_IDLE_THRESHOLD_MS) to free
  // a slot, then retry once. If no idle victim exists, fall through to the
  // wait queue — do NOT just throw, or the UI hangs on "Starting sandbox
  // container…" with no feedback.
  const GC_THRESHOLD_MS = readMsEnv("LOOPAT_GC_IDLE_MS", GC_IDLE_THRESHOLD_MS)
  const stopped = await gcIdleContainersImpl(GC_THRESHOLD_MS, loopId)
  if (stopped > 0) {
    console.warn(`[podman:${tag}] GC reclaimed ${stopped} idle container(s) — retrying start`)
    r = await runPodmanImpl(["start", name], { allowFail: true })
    if (r.code === 0) return
    if (!isStaleNetworkLeaseError(r.stderr)) {
      throw new Error(`podman start ${name} failed after GC (exit ${r.code}): ${r.stderr.trim()}`)
    }
  }

  // No idle container to GC (or GC succeeded but the IP still didn't free —
  // e.g. stop-time CNI DEL failed and pruneOrphanCniLeases couldn't clean it
  // either). Park in the wait queue: poll GC + retry until a slot opens or
  // the deadline expires. The deadline comes from ContainerOptions.ipWaitMs
  // (A2A callers pass 60s; PTY/SDK callers leave undefined → DEFAULT_IP_WAIT_MS
  // = 30min, or LOOPAT_IP_WAIT_MS env override).
  const WAIT_TIMEOUT_MS = ipWaitMs ?? DEFAULT_IP_WAIT_MS
  // Phase management: flip to "waiting" on entry (unless we're mid-build —
  // "preparing" must stay up so the build overlay isn't hidden). On exit,
  // restore the prior phase: success → "ready"; failure (timeout return false
  // OR non-IP throw from inside waitForIpSlot) → prior phase, so the UI
  // doesn't get stuck showing "ready" for a container that never came up.
  // Using try/finally around the wait call so a throw still restores phase.
  const prevPhase = getLoopPhase(loopId)
  if (prevPhase !== "preparing") setLoopPhase(loopId, "waiting")
  let ok = false
  try {
    ok = await waitForIpSlotImpl(loopId, name, WAIT_TIMEOUT_MS, progress)
  } finally {
    if (prevPhase !== "preparing") setLoopPhase(loopId, ok ? "ready" : (prevPhase ?? "ready"))
  }
  if (!ok) {
    throw new Error(
      `sandbox start timed out after ${Math.round(WAIT_TIMEOUT_MS / 60_000)}min — ` +
      `IP pool exhausted and no idle container (>${Math.round(GC_THRESHOLD_MS / 60_000)}min inactivity) ` +
      `available to reclaim. Options: raise LOOPAT_GC_IDLE_MS, expand the CNI subnet to /22, ` +
      `or investigate why running containers aren't being idle-stopped.`,
    )
  }
}

/**
 * Idempotent: bring the container to "running with current config".
 *   - missing       → podman create + start
 *   - stopped, hash matches → start
 *   - stopped, hash drift   → rm + create + start
 *   - running, hash matches → no-op
 *   - running, hash drift   → stop + rm + create + start
 *
 * All start steps go through startContainerResilient, which self-heals stale
 * CNI/netavark IP leases left behind by an unclean prior shutdown.
 */
export async function ensureContainer(opts: ContainerOptions, progress?: { onProgress?: (msg: string) => void }): Promise<void> {
  return withSpan("ensureContainer", async (span) => {
  span.setAttribute("loop.id", opts.loopId.slice(0, 8))
  if (opts.managedModelctl) {
    progress?.onProgress?.("Preparing CI diagnosis tools…")
    try {
      if (!isManagedModelctlWorkspaceId(opts.managedModelctlWorkspaceId)) {
        throw new Error("missing report workspace id")
      }
      await Promise.all([
        ensureManagedModelctlBinary(),
        ensureManagedModelctlConfig(opts.managedModelctlWorkspaceId),
      ])
    } catch (error: any) {
      console.error(`[podman:${opts.loopId.slice(0, 8)}] managed modelctl preparation failed: ${error?.message ?? error}`)
      throw new Error(`${A2A_CI_TOOLCHAIN_UNAVAILABLE_CODE}:reason=modelctl_prepare_failed`)
    }
  }
  await ensureLoopatNetwork()
  // Deterministically fix the vault ssh-key perms BEFORE the container that
  // bind-mounts them starts, so the first in-sandbox ssh authenticates reliably
  // regardless of how/when the key was git-checked-out (see ensureSandboxSshPerms).
  await ensureSandboxSshPerms(opts.createdBy, opts.vaultName?.trim() || DEFAULT_VAULT)
  // Resolve the image first — for loops with a composed mise.toml this
  // builds (or reuses) a per-loop child image with toolchains baked in.
  // For loops without mise.toml, this returns the base SANDBOX_IMAGE.
  const image = opts.image ?? (await ensureLoopImage(opts.loopId, progress))
  const resolvedOpts: ContainerOptions = { ...opts, image }

  // Pre-create every bind-destination's parent dir on the host. Otherwise
  // podman auto-creates them at container start as root-in-userns, which
  // maps to subuid 100000 outside — and then the host user can't delete
  // them. The bind targets under V_HOME (e.g. .claude/plugins/) and the
  // host-upper itself are the typical culprits.
  await mkdir(loopHomeUpper(opts.loopId), { recursive: true })
  if (opts.managedModelctl) {
    // Podman file binds require the destination to be a file. This placeholder
    // lives in the per-loop home upper but is hidden by the read-only managed
    // bind for the lifetime of the CI container.
    const modelctlDir = join(loopHomeUpper(opts.loopId), ".modelctl")
    const modelctlConfig = join(modelctlDir, "config.json")
    await mkdir(modelctlDir, { recursive: true })
    if (!existsSync(modelctlConfig)) await writeFile(modelctlConfig, "", { mode: 0o600 })
  }
  await mkdir(join(loopHomeUpper(opts.loopId), ".claude", "plugins"), { recursive: true })
  await mkdir(join(loopHomeUpper(opts.loopId), ".local", "share"), { recursive: true })
  await ensureHomeMountTargets(opts.createdBy, opts.vaultName?.trim() || DEFAULT_VAULT, opts.loopId)
  await mkdir(loopDir(opts.loopId), { recursive: true })

  const createArgs = await buildPodmanCreateArgs(resolvedOpts)
  // Extract hash from the args we just built.
  const hashIdx = createArgs.findIndex((a, i) =>
    createArgs[i - 1] === "--label" && a.startsWith(`${LABEL_CONFIG_HASH}=`),
  )
  const desiredHash = hashIdx >= 0 ? createArgs[hashIdx].split("=")[1] : ""

  // Include image ID in the drift check so a rebuilt image (mise tools
  // added, base layer changed, etc.) triggers container recreation even
  // when the config hash hasn't changed.
  const curImageId = (await runPodman(["image", "inspect", "--format", "{{.Id}}", image])).stdout.trim()

  const cur = await inspectContainer(opts.loopId)
  if (cur.running && cur.configHash === desiredHash && cur.imageId === curImageId) {
    span.setAttribute("container.action", "noop")
    return
  }
  const tag = opts.loopId.slice(0, 8)
  if (cur.exists) {
    if (cur.configHash !== desiredHash || cur.imageId !== curImageId) {
      // Spec or image drift — container has to be torn down and recreated.
      // This kills any process exec'd into the old container (PTY shells, an
      // active claude CLI). Log loudly so the cause is obvious if the user
      // reports "my terminal disconnected when I sent a chat".
      const reason = cur.configHash !== desiredHash ? "config hash drift" : "image drift (rebuilt)"
      console.warn(`[podman:${tag}] ${reason} — recreating container; any in-flight exec'd processes will be killed`)
      if (cur.running) await runPodman(["stop", "--time", "5", containerName(opts.loopId)])
      await runPodman(["rm", "--force", containerName(opts.loopId)])
    } else {
      // Hash matches; just (re)start (self-healing against stale IP leases).
      console.log(`[podman:${tag}] restarting stopped container`)
      await startContainerResilient(opts.loopId, tag, createArgs, progress, opts.ipWaitMs)
      return
    }
  }
  console.log(`[podman:${tag}] creating + starting container (hash=${desiredHash})`)
  progress?.onProgress?.("Creating sandbox container…")
  await runPodman(["create", ...createArgs])
  progress?.onProgress?.("Starting sandbox container…")
  await startContainerResilient(opts.loopId, tag, createArgs, progress, opts.ipWaitMs)
  }) // end withSpan("ensureContainer")
}

export async function stopContainer(loopId: string): Promise<boolean> {
  const r = await runPodmanImpl(["stop", "--time", "5", containerName(loopId)], { allowFail: true })
  if (r.code !== 0 && r.stderr.includes("no such container")) return true
  if (r.code !== 0 && !r.stderr.includes("no such container")) {
    throw new Error(`podman stop ${loopId} failed (exit ${r.code}): ${r.stderr.trim()}`)
  }
  return true
}

export async function removeContainer(loopId: string): Promise<void> {
  await runPodman(["rm", "--force", containerName(loopId)], { allowFail: true })
}

/**
 * Stop ALL loopat containers for this workspace. Called on server shutdown
 * so the host isn't left with hundreds of idle sandbox containers.
 */
export async function stopAllWorkspaceContainers(): Promise<void> {
  const r = await runPodman(
    ["ps", "--all", "--filter", `label=${LABEL_WORKSPACE}=${WORKSPACE}`, "--format", "{{.Names}}"],
    { allowFail: true },
  )
  if (r.code !== 0) return
  const names = r.stdout.split("\n").map((s) => s.trim()).filter(Boolean)
  await Promise.all(names.map((n) => runPodman(["stop", "--time", "5", n], { allowFail: true })))
}

// ── idle stop scheduler ───────────────────────────────────────────────────
// Each loop can have multiple activity "sources" — e.g. "sdk" (active SDK
// session) and "pty" (active terminal subscribers). The container stays up
// as long as ANY source is active. When the last source goes inactive, we
// arm an idle timer; if no source re-activates within the window, we
// `podman stop` the container so the namespace + overlay get released.
// User-launched background daemons (e.g. nohup server.py &) that linger
// past all SDK/PTY sources WILL be killed when idle stop fires — this is
// the explicit v1 trade-off (consistent with "idle = sandbox dies").

function containerIdleMs(): number {
  // Read env each call so tests can override per-spec (paths.ts captures
  // its env at module load, but lifecycle timing is OK to re-read).
  return Number(process.env.LOOPAT_CONTAINER_IDLE_MS) || 30 * 60 * 1000
}

type ActivityRegistry = {
  /** Per-loop set of active source ids. Empty / missing = nothing active. */
  active: Map<string, Set<string>>
  /** Per-loop idle timer; clears when any source becomes active again. */
  idleTimers: Map<string, ReturnType<typeof setTimeout>>
  /** Last time any user-driven activity touched this loop (markActive,
   *  writeTerm, sendUserText, A2A request, SDK message). Used by
   *  gcIdleContainers to pick victims that are genuinely idle — not just
   *  ones whose idle-stop timer failed to arm (WS onClose not firing,
   *  SDK process orphaned, etc). 0 = never active (skip GC, the loop may
   *  be brand new or pre-date the field). */
  lastActivityAt: Map<string, number>
}

const registry: ActivityRegistry = {
  active: new Map(),
  idleTimers: new Map(),
  lastActivityAt: new Map(),
}

/** Record user-driven activity on a loop. Distinct from markActive (which
 *  marks a *source* as held) — this is a timestamp for LRU/GC decisions,
 *  safe to call frequently (every keystroke, every SSE chunk). Idempotent. */
export function touchActivity(loopId: string): void {
  registry.lastActivityAt.set(loopId, Date.now())
}

/** Drop the lastActivityAt entry for a loop. Called when a loop is
 *  archived / session destroyed — otherwise the map accumulates entries for
 *  deleted loops forever (gcIdleContainers only iterates running containers,
 *  so stale entries never get cleaned by the GC path). */
export function clearLastActivity(loopId: string): void {
  registry.lastActivityAt.delete(loopId)
}

export function markActive(loopId: string, source: string): void {
  registry.lastActivityAt.set(loopId, Date.now())
  let set = registry.active.get(loopId)
  if (!set) {
    set = new Set()
    registry.active.set(loopId, set)
  }
  set.add(source)
  const t = registry.idleTimers.get(loopId)
  if (t) {
    clearTimeout(t)
    registry.idleTimers.delete(loopId)
  }
}

export function markInactive(loopId: string, source: string): void {
  const set = registry.active.get(loopId)
  if (set) {
    set.delete(source)
    if (set.size === 0) registry.active.delete(loopId)
  }
  // If anything else is still active, no idle timer needed.
  if ((registry.active.get(loopId)?.size ?? 0) > 0) return
  scheduleIdleStop(loopId)
}

/** Force-release every activity source for a loop WITHOUT scheduling an
 *  idle-stop timer. Used by gcIdleContainers right before `podman stop` —
 *  the container is being stopped *now*, so a 30min idle-timer would be
 *  redundant at best and actively harmful if it fires later (after a user
 *  has re-attached and restarted the container, the stale timer would stop
 *  it out from under them). Clears the source set + any pending idle-timer
 *  in one shot. */
function forceReleaseAllSources(loopId: string): void {
  const set = registry.active.get(loopId)
  if (set) {
    set.clear()
    registry.active.delete(loopId)
  }
  const t = registry.idleTimers.get(loopId)
  if (t) {
    clearTimeout(t)
    registry.idleTimers.delete(loopId)
  }
}

function scheduleIdleStop(loopId: string): void {
  const existing = registry.idleTimers.get(loopId)
  if (existing) clearTimeout(existing)
  const t = setTimeout(async () => {
    registry.idleTimers.delete(loopId)
    // Re-check: someone may have grabbed activity between scheduling and firing.
    if ((registry.active.get(loopId)?.size ?? 0) > 0) return
    try {
      await stopContainer(loopId)
      console.log(`[podman] idle-stopped container for loop ${loopId.slice(0, 8)}`)
    } catch (e: any) {
      console.warn(`[podman] idle stop failed for loop ${loopId.slice(0, 8)}: ${e?.message ?? e}`)
    }
  }, containerIdleMs())
  registry.idleTimers.set(loopId, t)
}

/** Test-only helper: clear all activity state + timers. */
export function _resetActivityRegistryForTests(): void {
  for (const t of registry.idleTimers.values()) clearTimeout(t)
  registry.idleTimers.clear()
  registry.active.clear()
  registry.lastActivityAt.clear()
  activityLivenessChecks.clear()
  // Don't clear busyCheckers here — they're registered once at module load
  // by session.ts (via registerBusyChecker) and clearing them would break
  // subsequent tests that rely on the session busyness predicate. Only
  // _resetBusyCheckersForTests explicitly clears them.
}

/** Test-only: read current active sources for a loop. */
export function _getActiveSourcesForTests(loopId: string): string[] {
  return [...(registry.active.get(loopId) ?? [])]
}

/** Test-only: whether a loop currently has an idle-stop timer armed. */
export function _hasIdleTimerForTests(loopId: string): boolean {
  return registry.idleTimers.has(loopId)
}

/** Test-only: read the last-activity timestamp for a loop (undefined = never
 *  touched). Used by sandbox-gc.test.ts to verify touchActivity/markActive
 *  side effects without exposing the registry publicly. */
export function _getLastActivityAtForTests(loopId: string): number | undefined {
  return registry.lastActivityAt.get(loopId)
}

/** Test-only: backdate the last-activity timestamp for a loop, simulating
 *  "this loop has been idle for a long time" without waiting in real time. */
export function _setLastActivityAtForTests(loopId: string, ts: number): void {
  registry.lastActivityAt.set(loopId, ts)
}

/** Test-only: clear all registered busy checkers (so a test can register its
 *  own without interference from session.ts's module-load registration). */
export function _resetBusyCheckersForTests(): void {
  busyCheckers.length = 0
}

/** Test-only: invoke the real isLoopBusy predicate (AND of all registered
 *  busyCheckers via some()). Used by sandbox-gc.test.ts to verify the
 *  registerBusyChecker contract — multiple checkers, any true = busy. */
export function _isLoopBusyForTests(loopId: string): boolean {
  return isLoopBusy(loopId)
}

type RunPodmanFn = (
  args: string[],
  opts?: { allowFail?: boolean },
) => Promise<{ stdout: string; stderr: string; code: number }>
type GcIdleContainersFn = (thresholdMs: number, excludeLoopId?: string) => Promise<number>
type WaitForIpSlotFn = (
  loopId: string,
  name: string,
  deadlineMs: number,
  progress?: { onProgress?: (msg: string) => void },
) => Promise<boolean>

let runPodmanImpl: RunPodmanFn = runPodman

/** Test-only: install a fake runPodman. Pass null to restore the real one. */
export function _setRunPodmanForTests(fn: RunPodmanFn | null): void {
  runPodmanImpl = fn ?? runPodman
}

// Test-only: override gcIdleContainers + pruneOrphanCniLeases so waitForIpSlot
// tests can drive the retry loop deterministically without hitting real podman.
// Both default to the real functions; pass null to restore.
let gcIdleContainersImpl: GcIdleContainersFn = gcIdleContainers
let pruneOrphanCniLeasesImpl: () => Promise<string[]> = pruneOrphanCniLeases
let waitForIpSlotImpl: WaitForIpSlotFn = waitForIpSlot

/** Test-only: install fake gcIdleContainers / pruneOrphanCniLeases. */
export function _setWaitDepsForTests(opts: {
  gcIdle?: GcIdleContainersFn
  prune?: () => Promise<string[]>
  waitForIpSlot?: WaitForIpSlotFn
}): void {
  gcIdleContainersImpl = opts.gcIdle ?? gcIdleContainers
  pruneOrphanCniLeasesImpl = opts.prune ?? pruneOrphanCniLeases
  waitForIpSlotImpl = opts.waitForIpSlot ?? waitForIpSlot
}

export async function _startContainerResilientForTests(
  loopId: string,
  createArgs: string[],
  progress?: { onProgress?: (msg: string) => void },
  ipWaitMs?: number,
): Promise<void> {
  return startContainerResilient(loopId, loopId.slice(0, 8), createArgs, progress, ipWaitMs)
}

// ── idle container reaper (backstop) ──────────────────────────────────────
// The per-source idle-stop above is only correct if every teardown path
// faithfully calls markInactive. A single missed release ("stale source")
// keeps a loop marked active forever, so its container never idle-stops and
// its RSS accumulates until the process exits — the deploy-host memory leak.
// The reaper is defense-in-depth: it periodically reconciles podman reality
// against the registry, releasing sources whose real owner is gone and arming
// idle-stop for orphaned containers. It NEVER stops a container outright — it
// only schedules the existing idle-stop, which re-checks activity at fire time.

type ActivityLivenessCheck = (loopId: string) => boolean
const activityLivenessChecks = new Map<string, ActivityLivenessCheck>()

/**
 * Register a predicate reporting whether an activity `source` is still
 * genuinely held for a loop — e.g. "pty" ⇔ a live terminal exists, "sdk" ⇔ a
 * live session exists. The reaper uses these to detect and release STALE
 * sources (registry lists the source, but its owner is gone). Owners register
 * once at module load; last registration for a source wins.
 */
export function registerActivityLivenessCheck(source: string, check: ActivityLivenessCheck): void {
  activityLivenessChecks.set(source, check)
}

// ── Busy checker (for gcIdleContainers) ─────────────────────────────────────
// podman.ts cannot import session.ts (cycle), so session registers a predicate
// here that reports whether a loop's SDK is mid-generation. gcIdleContainers
// MUST skip busy loops — killing a running query loses user work (chat has no
// result, tool dies mid-flight). Same registration pattern as
// registerActivityLivenessCheck: owners register once at module load.
type BusyChecker = (loopId: string) => boolean
const busyCheckers: BusyChecker[] = []

/** Register a predicate reporting whether a loop is currently too busy to be
 *  GC'd (e.g. SDK generating, A2A turn in flight). Returns true = "do not
 *  stop this container". Idempotent; multiple checkers are ORed / unioned
 *  (any true = busy — a loop is protected if ANY registered source considers
 *  it busy, so default-safe checkers should return true on uncertainty). */
export function registerBusyChecker(check: BusyChecker): void {
  if (!busyCheckers.includes(check)) busyCheckers.push(check)
}

/** True iff any registered busy checker says the loop is busy. */
function isLoopBusy(loopId: string): boolean {
  return busyCheckers.some((fn) => {
    try { return fn(loopId) } catch { return false }
  })
}

/** Loop IDs of containers podman currently reports RUNNING for this workspace,
 *  or null if the query failed (callers MUST treat null as "unknown" and skip
 *  reaping — never act on an unconfirmed state). Only loop sandbox containers
 *  carry LABEL_WORKSPACE, so serve/port-proxy are already excluded; their
 *  reserved names are also filtered defensively. */
async function runningWorkspaceLoopIds(): Promise<string[] | null> {
  const r = await runPodmanImpl(
    ["ps", "--filter", `label=${LABEL_WORKSPACE}=${WORKSPACE}`, "--format", "{{.Names}}"],
    { allowFail: true },
  )
  if (r.code !== 0) return null
  const prefix = `loopat-${WORKSPACE}-`
  const reserved = new Set(["serve", "port-proxy"])
  return r.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((n) => n.startsWith(prefix))
    .map((n) => n.slice(prefix.length))
    .filter((id) => id.length > 0 && !reserved.has(id))
}

/** Pure reconciliation step (no podman I/O) — exported for tests. Given the
 *  loop IDs whose containers are currently running, release stale sources and
 *  arm idle-stop for orphans. Returns the number of orphan containers newly
 *  scheduled for idle-stop. */
export function reconcileRunningContainers(running: string[]): number {
  let scheduled = 0
  for (const loopId of running) {
    // 1) Release STALE sources: registry says active, but the owner is gone.
    //    markInactive arms idle-stop itself if this empties the set.
    const sources = registry.active.get(loopId)
    if (sources) {
      for (const src of [...sources]) {
        const check = activityLivenessChecks.get(src)
        if (check && !check(loopId)) {
          console.warn(`[podman] reaper: releasing stale '${src}' source for loop ${loopId.slice(0, 8)}`)
          markInactive(loopId, src)
        }
      }
    }
    // 2) Orphan container with no active source and no pending idle-stop
    //    (leftover from an unclean shutdown or a failed stop): arm idle-stop,
    //    which re-checks at fire time so a re-activated loop is spared.
    if ((registry.active.get(loopId)?.size ?? 0) > 0) continue
    if (registry.idleTimers.has(loopId)) continue
    scheduleIdleStop(loopId)
    scheduled++
  }
  return scheduled
}

/** One reaper pass over live podman state. Returns orphans newly scheduled, or
 *  0 when the podman query failed (never act on an unknown state). */
export async function reapOrphanContainersOnce(): Promise<number> {
  const running = await runningWorkspaceLoopIds()
  if (running === null) return 0
  return reconcileRunningContainers(running)
}

let _idleReaperTimer: ReturnType<typeof setInterval> | null = null
const REAPER_INTERVAL_MS = Number(process.env.LOOPAT_CONTAINER_REAPER_INTERVAL_MS) || 5 * 60_000

/** Start the periodic orphan/stale-source container reaper. Idempotent; runs
 *  once immediately to clear pre-existing buildup (e.g. after an unclean
 *  restart). */
export function startIdleContainerReaper(): void {
  if (_idleReaperTimer) return
  const tick = async () => {
    try {
      const n = await reapOrphanContainersOnce()
      if (n) console.log(`[podman] reaper: scheduled idle-stop for ${n} idle container(s)`)
    } catch (e: any) { console.warn(`[podman] reaper failed: ${e?.message ?? e}`) }
  }
  _idleReaperTimer = setInterval(tick, REAPER_INTERVAL_MS)
  if (typeof (_idleReaperTimer as any).unref === "function") (_idleReaperTimer as any).unref()
  void tick()
}

// ── idle-container GC (LRU by lastActivityAt) ──────────────────────────────
//
// When the CNI IP pool is exhausted and idle-stop hasn't fired (WS onClose
// unreliable, SDK process orphaned, etc), this is the backstop: stop containers
// whose lastActivityAt is older than a threshold, freeing their IP for the
// requesting loop. Distinct from the reaper above: the reaper arms idle-stop
// (a 30min *timer* that re-checks at fire time); GC stops the container
// outright on demand. Uses `podman stop` (not rm) so the container is
// restartable on next attach — ensureContainer's "restarting stopped
// container" branch handles the revival, history preserved via bind mounts.

/** Read a non-negative millisecond env var. Returns defaultMs when unset or
 *  empty; returns 0 only when the user explicitly sets "0" (so "0 disables"
 *  semantics work — `Number(env) || default` would silently fall back to
 *  default on "0"). Warns + falls back on NaN / negative / malformed input
 *  so a typo doesn't quietly flip a threshold to 0 or Infinity. */
function readMsEnv(name: string, defaultMs: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return defaultMs
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) {
    console.warn(`[podman] invalid ${name}=${raw!}, using default ${defaultMs}ms`)
    return defaultMs
  }
  return n
}

/** Default GC threshold: 2h of no user-driven activity. Conservative on
 *  purpose — the goal is "user is clearly gone", not LRU churn. Tunable via
 *  LOOPAT_GC_IDLE_MS. 0 = never GC (defensive — pickGcVictims short-circuits
 *  on thresholdMs <= 0). */
const GC_IDLE_THRESHOLD_MS = readMsEnv("LOOPAT_GC_IDLE_MS", 2 * 60 * 60 * 1000)

/** IP-slot wait retry interval. 5s feels responsive without hammering
 *  podman (a `podman start` call is ~ms when the IP is free). Tunable via
 *  LOOPAT_IP_WAIT_RETRY_MS. */
const IP_WAIT_RETRY_MS = readMsEnv("LOOPAT_IP_WAIT_RETRY_MS", 5_000)

/** Default IP-slot wait timeout when the caller doesn't pass ipWaitMs
 *  explicitly. 30min is for PTY/SDK users (a human is staring at the UI);
 *  A2A callers should pass a shorter ipWaitMs via ContainerOptions. */
const DEFAULT_IP_WAIT_MS = readMsEnv("LOOPAT_IP_WAIT_MS", 30 * 60 * 1000)

/** Pure victim-selection step (no podman I/O). Given the running loop IDs,
 *  the lastActivityAt map, and a busy predicate, returns the loop IDs that
 *  should be GC'd — oldest-first. Excludes:
 *  - the requesting loop (never GC the loop we're starting)
 *  - loops with no lastActivityAt entry (brand-new or pre-field; unknown)
 *  - loops still within the threshold (active recently)
 *  - busy loops (SDK generating — killing loses user work)
 *  Exported for tests; runtime callers go through gcIdleContainers. */
export function pickGcVictims(
  running: string[],
  lastActivityAt: Map<string, number>,
  isBusy: (loopId: string) => boolean,
  thresholdMs: number,
  now: number = Date.now(),
  excludeLoopId?: string,
): string[] {
  if (thresholdMs <= 0) return []
  const candidates: Array<{ loopId: string; lastActive: number }> = []
  for (const id of running) {
    if (id === excludeLoopId) continue
    const last = lastActivityAt.get(id)
    if (last === undefined) continue // never touched — unknown, leave alone
    if (now - last < thresholdMs) continue
    if (isBusy(id)) continue
    candidates.push({ loopId: id, lastActive: last })
  }
  candidates.sort((a, b) => a.lastActive - b.lastActive)
  return candidates.map((c) => c.loopId)
}

/** Stop containers whose lastActivityAt is older than thresholdMs. Skips:
 *  - the requesting loop (never GC the loop we're starting)
 *  - loops with no lastActivityAt entry (brand-new or pre-field; unknown)
 *  - busy loops (SDK generating — killing loses user work)
 *  Calls pruneOrphanCniLeases after to reclaim leases from any container
 *  whose stop-time CNI DEL failed (iptables busy, etc).
 *  Returns the count of containers stopped. */
export async function gcIdleContainers(
  thresholdMs: number = GC_IDLE_THRESHOLD_MS,
  excludeLoopId?: string,
): Promise<number> {
  if (thresholdMs <= 0) return 0
  const running = await runningWorkspaceLoopIds()
  if (!running) return 0
  const victims = pickGcVictims(
    running,
    registry.lastActivityAt,
    isLoopBusy,
    thresholdMs,
    Date.now(),
    excludeLoopId,
  )
  let stopped = 0
  for (const loopId of victims) {
    const last = registry.lastActivityAt.get(loopId) ?? 0
    const idleMin = Math.round((Date.now() - last) / 60_000)
    console.warn(
      `[podman] GC stop ${loopId.slice(0, 8)}: idle ${idleMin}min >= ${Math.round(thresholdMs / 60_000)}min`,
    )
    try {
      await stopContainer(loopId)
      stopped++
      // Force-release every activity source WITHOUT scheduling an idle-stop
      // timer. Do this only after podman confirms the container stopped; a
      // failed stop still holds its IP and must remain eligible for later GC.
      forceReleaseAllSources(loopId)
      // Clear the lastActivityAt entry: the container is stopped now, and
      // if the user re-attaches (ensureContainer's "restarting stopped
      // container" branch), markActive will set a fresh timestamp. Leaving
      // the stale value risks the next GC picking this loop again
      // immediately (its old timestamp is still hours ago).
      registry.lastActivityAt.delete(loopId)
    } catch (e: any) {
      console.warn(`[podman] GC stop ${loopId.slice(0, 8)} failed: ${e?.message ?? e}`)
    }
  }
  if (stopped > 0) {
    // Belt-and-suspenders: podman stop runs CNI DEL, but if that failed
    // (iptables: Device or resource busy, etc), the lease file survives
    // and the IP is still "taken". pruneOrphanCniLeases now sees these
    // containers as not-running (we just stopped them) and frees the
    // lease files.
    try { await pruneOrphanCniLeases() } catch {}
  }
  return stopped
}

/** Wait for an IP slot to free up so `name` can start. Polls GC + retries
 *  `podman start` every IP_WAIT_RETRY_MS until success or deadline. Reports
 *  progress via onProgress so the UI shows "waiting" instead of hanging on
 *  "Starting sandbox container…". Returns true on success, throws on non-IP
 *  failure (so the caller surfaces the real error instead of misreporting
 *  "timeout"), returns false on IP-timeout.
 *
 *  Every tick retries `podman start` UNCONDITIONALLY — not just when GC
 *  reclaimed something. Other paths free IPs too: another loop's natural
 *  exit, user-initiated stop, idle-stop timer firing, manual `podman stop`
 *  by an admin. Only retrying on GC>0 would miss all of those and burn the
 *  whole deadline.
 *
 *  Public so tests can drive it with a fake clock / mocked runPodman. */
export async function waitForIpSlot(
  loopId: string,
  name: string,
  deadlineMs: number,
  progress?: { onProgress?: (msg: string) => void },
): Promise<boolean> {
  const deadline = Date.now() + deadlineMs
  // Phase management is deliberately NOT done here — see startContainerResilient
  // which wraps this call and sets "waiting" on entry, restores the prior phase
  // on exit (success → ready, failure → prior phase so the UI doesn't show
  // "ready" for a container that never came up). Keeping phase transitions in
  // the caller avoids the bug where `finally { setLoopPhase("ready") }` would
  // mark a timed-out / thrown wait as "ready", hiding the failure from the UI.
  progress?.onProgress?.("IP 池耗尽,排队等待(IP 释放后将自动启动)…")
  while (Date.now() < deadline) {
    // GC is best-effort acceleration — it reclaims the most-idle victims
    // so the next `podman start` has a chance. Don't gate the retry on it
    // (see function doc): other paths free IPs too.
    try {
      await gcIdleContainersImpl(GC_IDLE_THRESHOLD_MS, loopId)
    } catch {}
      // pruneOrphanCniLeases covers stop-time CNI DEL failures (iptables
      // busy, etc) — a container that exited cleanly may still hold a lease
      // file, and that's exactly the case where `podman start` would say
      // "duplicate allocation" but GC finds nothing to stop.
      try {
        await pruneOrphanCniLeasesImpl()
      } catch {}
      const r = await runPodmanImpl(["start", name], { allowFail: true })
      if (r.code === 0) {
        progress?.onProgress?.("Sandbox 已启动")
        return true
      }
      if (!isStaleNetworkLeaseError(r.stderr)) {
        // Non-IP failure (image gone, bind mount failed, OOMKilled, etc):
        // throw the original stderr so the caller surfaces the real cause
        // instead of misreporting "IP pool exhausted, timed out". The
        // caller (startContainerResilient) lets this propagate.
        throw new Error(
          `podman start ${name} failed during IP-wait (non-IP error, exit ${r.code}): ${r.stderr.trim()}`,
        )
      }
      // Still IP-exhausted. Log the idle distribution so an operator watching
      // journald can see WHY no victim is being reclaimed (e.g. "all 250
      // running loops have activity within the last 5min" — a hint that the
      // 2h threshold is too conservative for this deployment).
      logIdleDistribution(loopId, 5)
      const remaining = Math.max(0, deadline - Date.now())
      const remainingSec = Math.max(1, Math.round(remaining / 1000))
      progress?.onProgress?.(`等待 IP 资源(剩余 ${remainingSec}s,每 ${Math.round(IP_WAIT_RETRY_MS / 1000)}s 重试)…`)
      // Cap the sleep at the remaining deadline so a tight deadline exits
      // promptly (otherwise a 200ms deadline would still wait 5s on the
      // default retry interval). Never sleep less than 1ms.
      const sleepMs = Math.min(IP_WAIT_RETRY_MS, Math.max(1, deadline - Date.now()))
      await new Promise((r) => setTimeout(r, sleepMs))
    }
    return false
}

/** Log the idle distribution of running loops to help operators diagnose
 *  why GC isn't reclaiming enough IPs. Prints the top-N oldest loops' idle
 *  minutes, plus the count of loops under each threshold bucket. No-op if
 *  podman query fails (never block the wait path on diagnostics). */
async function logIdleDistribution(_requesterLoopId: string, topN: number): Promise<void> {
  // Diagnostics only — never let this throw into the wait path. A test
  // environment without podman installed, or a transient podman failure,
  // would otherwise abort the retry loop.
  try {
    const running = await runningWorkspaceLoopIds()
    if (!running || running.length === 0) return
    const now = Date.now()
    const idles: Array<{ id: string; idleMin: number }> = []
  for (const id of running) {
    const last = registry.lastActivityAt.get(id)
    if (last === undefined) continue
    idles.push({ id, idleMin: Math.round((now - last) / 60_000) })
  }
  if (idles.length === 0) return
  idles.sort((a, b) => b.idleMin - a.idleMin)
  const top = idles.slice(0, topN).map((x) => `${x.id.slice(0, 8)}=${x.idleMin}min`).join(", ")
  // Buckets: how many loops are idle <5min, 5-30min, 30min-2h, >2h. Tells
  // the operator if the issue is "everything is genuinely active" (<5min)
  // vs "idle-stop is broken" (lots in 30min-2h, none >2h because GC ate them
  // — or vice versa).
  const b = { under5: 0, "5to30": 0, "30to120": 0, over120: 0 }
  for (const x of idles) {
    if (x.idleMin < 5) b.under5++
    else if (x.idleMin < 30) b["5to30"]++
    else if (x.idleMin < 120) b["30to120"]++
    else b.over120++
  }
  console.warn(
    `[podman] IP-wait idle distribution: ${idles.length} running loops, ` +
    `buckets <5min=${b.under5} 5-30min=${b["5to30"]} 30-120min=${b["30to120"]} >120min=${b.over120}; ` +
    `top${topN} oldest: ${top}`,
  )
  } catch (e: any) {
    // Swallow — see comment at top of function.
  }
}

// ── exec into the container ───────────────────────────────────────────────

export type ExecOptions = {
  loopId: string
  command: string
  args: string[]
  env?: Record<string, string>
  tty?: boolean
  interactive?: boolean
  workdir?: string
}

/**
 * Build the `podman exec` argv (after "podman exec"). Pure: no I/O. Caller
 * spawns "podman" with the returned args.
 *
 * Note: when both `interactive` and `tty` are set, callers typically use
 * bun-pty to provide a real PTY master; podman exec passes through.
 */
export function buildPodmanExecArgs(opts: ExecOptions): string[] {
  const args: string[] = ["exec"]
  if (opts.interactive) args.push("--interactive")
  if (opts.tty) args.push("--tty")
  if (opts.workdir) args.push("--workdir", opts.workdir)
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    args.push("--env", `${k}=${v}`)
  }
  args.push(containerName(opts.loopId), opts.command, ...opts.args)
  return args
}

// ---------------------------------------------------------------------------
// SDK claude process lifecycle inside the container.
//
// `podman exec` never forwards host-side signals to the process it started in
// the container: the SDK's turn-end teardown (SIGTERM → 5s grace → SIGKILL)
// and session destroy()'s SIGKILL only ever hit the host-side wrapper, so the
// in-container claude survived, got reparented to the container init, and
// every turn leaked one process (~240MiB each). The helpers below translate
// host-side kill semantics into explicit in-container kills, plus a sweep
// that reaps anything the precise path missed (server crash/restart orphans).

/** Base path for the in-container pidfile where the SDK-spawned claude
 *  records its own PID (written by the sh wrapper from
 *  buildSdkClaudeCommand). Callers pass a per-spawn suffixed path
 *  (`<base>.<nonce>`) so a delayed kill aimed at one spawn can never read a
 *  successor spawn's PID; the shim removes prior suffixed files on each
 *  spawn so they don't accumulate. */
export const SDK_CLAUDE_PIDFILE = "/tmp/loopat-sdk-claude.pid"

/** Cmdline marker unique to the SDK-spawned claude (`--output-format
 *  stream-json`; interactive PTY claude never carries it). Bracket-escaped
 *  so a shell grepping /proc for it can't match its own cmdline. */
const SDK_CLAUDE_CMDLINE_MARKER = "[-]-output-format stream-json"

/** Both script builders below interpolate `pidfile` into a `sh -c` string,
 *  so each validates it itself — exported helpers must be injection-safe
 *  standalone, not rely on callers pre-validating. */
const SAFE_PIDFILE_RE = /^[A-Za-z0-9/._-]+$/
const SAFE_PID_TOKEN_RE = /^[A-Za-z0-9_-]+$/

function assertSafePidToken(label: string, value: string): void {
  if (!SAFE_PID_TOKEN_RE.test(value)) throw new Error(`invalid SDK claude ${label}: ${value}`)
}

/** Shared-/tmp pidfile prefix scoped to one loop container. */
export function sdkClaudePidfilePrefix(loopId: string): string {
  assertSafePidToken("loop id", loopId)
  return `${SDK_CLAUDE_PIDFILE}.${loopId}`
}

/** Exact pidfile for one SDK spawn within a loop container. */
export function sdkClaudePidfile(loopId: string, nonce: string): string {
  assertSafePidToken("spawn nonce", nonce)
  return `${sdkClaudePidfilePrefix(loopId)}.${nonce}`
}

/** Wrap the SDK-provided claude invocation in a sh shim that records the
 *  in-container PID to `pidfile`. `exec "$0" "$@"` replaces the shell in
 *  place, so the recorded PID is claude's own, and argv passes through
 *  untouched. Also clears pidfiles left by prior spawns (production naming
 *  scheme only) so a late kill can't act on a stale file. Pure — feed the
 *  result into buildPodmanExecArgs. */
export function buildSdkClaudeCommand(
  command: string,
  args: string[],
  pidfile: string = SDK_CLAUDE_PIDFILE,
  pidfilePrefix?: string,
): { command: string, args: string[] } {
  if (!SAFE_PIDFILE_RE.test(pidfile)) throw new Error(`invalid pidfile path: ${pidfile}`)
  if (pidfile !== SDK_CLAUDE_PIDFILE && pidfilePrefix === undefined) {
    throw new Error("custom pidfile requires an explicit cleanup prefix")
  }
  const cleanupPrefix = pidfilePrefix ?? SDK_CLAUDE_PIDFILE
  if (!SAFE_PIDFILE_RE.test(cleanupPrefix)) throw new Error(`invalid pidfile prefix: ${cleanupPrefix}`)
  if (pidfile !== cleanupPrefix && !pidfile.startsWith(`${cleanupPrefix}.`)) {
    throw new Error(`pidfile ${pidfile} is outside cleanup prefix ${cleanupPrefix}`)
  }
  return {
    command: "/bin/sh",
    args: ["-c", `rm -f ${cleanupPrefix}.* 2>/dev/null; echo $$ > ${pidfile}; exec "$0" "$@"`, command, ...args],
  }
}

/** Pure: sh script that signals the pidfile PID only after verifying the
 *  PID's cmdline carries the SDK claude marker. The pidfile PID may be
 *  stale — recycled by an unrelated in-container process — so a blind
 *  `kill $(cat pidfile)` could hit the wrong target; the /proc check makes
 *  the kill a no-op unless the PID is really an SDK claude. */
export function buildSdkClaudeKillScript(sig: string, pidfile: string = SDK_CLAUDE_PIDFILE): string {
  if (!/^[A-Z0-9]+$/.test(sig)) throw new Error(`invalid signal token: ${sig}`)
  if (!SAFE_PIDFILE_RE.test(pidfile)) throw new Error(`invalid pidfile path: ${pidfile}`)
  // Keep the pidfile after TERM: the SDK may escalate to KILL after its grace
  // period and needs the same exact spawn target. KILL is terminal, so a
  // successfully delivered signal can safely remove the now-consumed file.
  const cleanup = sig === "KILL" ? ` && rm -f ${pidfile}` : ""
  return `pid="$(cat ${pidfile} 2>/dev/null)"; [ -n "$pid" ] && tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null | grep -q -- "${SDK_CLAUDE_CMDLINE_MARKER}" && kill -${sig} "$pid" 2>/dev/null${cleanup}`
}

/** Best-effort: send `sig` to the in-container claude recorded in `pidfile`.
 *  Never throws — the container may already be stopped, the pidfile missing,
 *  or the process already gone. Pass the spawn's own pidfile so the kill is
 *  scoped to that spawn and can't land on a successor's process. */
export async function killSdkClaudeInContainer(loopId: string, sig: NodeJS.Signals | number | undefined, pidfile: string = SDK_CLAUDE_PIDFILE): Promise<void> {
  // Normalize "SIGTERM" → TERM, 9 → KILL; reject anything that isn't a
  // plain signal token, and any pidfile with shell-active characters —
  // early-return rather than let the script builder throw, preserving this
  // function's never-throws best-effort contract.
  const s = typeof sig === "number" ? (sig === 9 ? "KILL" : "TERM") : String(sig ?? "SIGTERM").replace(/^SIG/, "")
  if (!/^[A-Z0-9]+$/.test(s)) return
  if (!SAFE_PIDFILE_RE.test(pidfile)) return
  await runPodman([
    "exec", containerName(loopId), "sh", "-c",
    buildSdkClaudeKillScript(s, pidfile),
  ], { allowFail: true }).catch(() => {})
}

/** /proc-scan sweep: SIGKILL every process whose argv carries the
 *  `--output-format stream-json` marker — only SDK-spawned claude does
 *  (interactive PTY claude has no such flag). The `[-]` bracket keeps the
 *  script's own cmdline from matching itself. No pgrep/pkill dependency:
 *  plain sh + tr + grep, which the sandbox image is guaranteed to have. */
export const SDK_CLAUDE_SWEEP_SCRIPT =
  'n=0; for d in /proc/[0-9]*; do ' +
  'tr "\\0" " " < "$d/cmdline" 2>/dev/null | grep -q -- "[-]-output-format stream-json" ' +
  '&& kill -9 "${d#/proc/}" 2>/dev/null && n=$((n+1)); ' +
  'done; echo "$n"'

/** SIGKILL every stale SDK claude inside the loop's container; returns the
 *  count killed (0 on any failure — best-effort, must never block a turn).
 *  Called before each spawn, when no SDK claude is supposed to be alive:
 *  anything matching is a leak from a prior turn that outlived the host-side
 *  teardown, a respawn via restartOnNextMessage(), or an orphan left by a
 *  server crash/restart. */
export async function killStaleSdkClaude(loopId: string): Promise<number> {
  try {
    const { stdout, code } = await runPodman(
      ["exec", containerName(loopId), "sh", "-c", SDK_CLAUDE_SWEEP_SCRIPT],
      { allowFail: true },
    )
    if (code !== 0) return 0
    return Number.parseInt(stdout.trim(), 10) || 0
  } catch {
    return 0
  }
}
