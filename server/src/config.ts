import { existsSync, statSync } from "node:fs"
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join, normalize, isAbsolute } from "node:path"
import {
  personalLoopatConfigPath,
  personalLoopatDir,
  personalTokenUsagePath,
  personalVaultDir,
  personalVaultEnvPath,
  personalVaultEnvsDir,
  personalVaultMountsHomeDir,
  workspaceDir,
  workspaceLoopatRoot,
  personalKnowledgeLoopatRoot,
  personalSettingsPath,
} from "./paths"
import { DEFAULT_VAULT, loadVaultEnvs } from "./vaults"
import type { ResponseRedactionPolicy } from "./a2a-redaction"

/**
 * MCP server config — shape matches Claude Agent SDK `McpServerConfig`.
 * - stdio: spawn a command (binary must be reachable in sandbox PATH)
 * - http/sse: connect to URL (network is shared with host, no extra bind needed)
 */
export type McpServerConfig =
  | { type?: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http"; url: string; headers?: Record<string, string> }
  | { type: "sse"; url: string; headers?: Record<string, string> }

/** CC-native marketplace source. We support local + git + github in step 3. */
export type MarketplaceSource =
  | { source: "local"; path: string }
  | { source: "git"; url: string }
  | { source: "github"; repo: string }

export type WorkspaceClaudeJson = {
  mcpServers?: Record<string, McpServerConfig>
  /** Marketplaces to register. CC-native shape: keyed by marketplace name. */
  extraKnownMarketplaces?: Record<string, { source: MarketplaceSource }>
  /** Plugins to enable. CC-native shape: { "name@market": true }. */
  enabledPlugins?: Record<string, boolean>
}

export type ModelTier = "opus" | "sonnet" | "haiku"

/** Infer tier from an Anthropic model ID. Returns undefined for non-Anthropic models. */
export function inferTier(modelId: string): ModelTier | undefined {
  if (/^claude-opus-/i.test(modelId)) return "opus"
  if (/^claude-sonnet-/i.test(modelId)) return "sonnet"
  if (/^claude-haiku-/i.test(modelId)) return "haiku"
  return undefined
}

/** Resolve tier for a model: explicit tier wins, then infer from ID. */
export function resolveTier(model: ModelEntry): ModelTier | undefined {
  return model.tier ?? inferTier(model.id)
}

/** A model entry within a provider's model list. */
export type ModelEntry = {
  id: string
  /** Per-model enable toggle (enterprise flat-toggle model — default true). */
  enabled?: boolean
  /** Context-window size (tokens). Kept for backward-compat; new configs use
   *  [1m] suffix on id instead. resolveContextWindow checks both paths. */
  maxContextTokens?: number
  tier?: ModelTier
}

/** On-disk models can be a plain string or a structured object. */
export type ModelEntryDisk =
  | string
  | { id: string; enabled?: boolean; maxContextTokens?: number; tier?: ModelTier }

/** Normalize a disk model entry to the canonical ModelEntry shape.
 *  Migrations (transparent, backward-compat):
 *   • maxContextTokens > 200k without [1m] → append [1m] suffix.
 *   • Sync maxContextTokens to match [1m] presence: [1m] → 1M, else → 200k.
 *  This ensures downstream readers (status bar, API) always see the correct value. */
export function normalizeModelEntry(m: ModelEntryDisk): ModelEntry {
  if (typeof m === "string") {
    const ctx = m.endsWith("[1m]") ? 1_000_000 : 200_000
    return { id: m, enabled: true, maxContextTokens: ctx }
  }
  let id = m.id
  // Migration: old configs stored maxContextTokens > 200k without [1m] suffix.
  if (m.maxContextTokens && m.maxContextTokens > 200_000 && !id.endsWith("[1m]")) {
    id = `${id}[1m]`
  }
  // Always sync maxContextTokens with [1m] suffix state.
  const maxContextTokens = id.endsWith("[1m]") ? 1_000_000 : 200_000
  return {
    id,
    enabled: m.enabled !== false,
    maxContextTokens,
    ...(m.tier ? { tier: m.tier } : {}),
  }
}

export type ProviderPreset = {
  name: string
  baseUrl: string
  models: ModelEntryDisk[]
}

export type MiseToolPreset = {
  name: string
  suggestedVersion: string
  description?: string
  backend?: string
}

export type PresetsData = {
  providerPresets: ProviderPreset[]
  miseToolPresets: MiseToolPreset[]
}

/**
 * On-disk shape of a provider. `apiKey` is a plain string that may contain
 * `${VAR}` references resolved against vault envs at load time. Empty / unset
 * means no key (provider effectively disabled).
 */
export type ProviderConfigDisk = {
  model?: string          // legacy single-model; migrated to models[] on read
  models?: ModelEntryDisk[]
  baseUrl: string
  apiKey?: string
  /** Which HTTP auth header the resolved key is sent as. "bearer" →
   *  Authorization: Bearer (ANTHROPIC_AUTH_TOKEN); default/omitted →
   *  x-api-key (ANTHROPIC_API_KEY). Needed for Anthropic-compatible
   *  gateways (e.g. bailian claude-code-proxy) that only accept Bearer. */
  authScheme?: "bearer"
  /** Extra HTTP headers to attach to every model API request, one per line
   *  as `Header-Name: value`. Injected at spawn via ANTHROPIC_CUSTOM_HEADERS
   *  (the only custom-header mechanism claude-agent-sdk exposes) and
   *  name-allowlisted through the per-loop egress gateway. Stored verbatim. */
  customHeaders?: string
  /** Provider-level context-window override. */
  maxContextTokens?: number
  enabled?: boolean       // provider-level toggle, default true
}

/** Runtime/resolved shape — apiKey is the actual string after resolution. */
export type ProviderConfig = {
  models: ModelEntry[]
  baseUrl: string
  /** Resolved at load time: `${VAR}` references in the disk apiKey are
   *  expanded against the active vault's envs/. Empty string if the
   *  referenced env doesn't exist (provider effectively disabled). */
  apiKey: string
  /** See ProviderConfigDisk.authScheme. Selects which auth env var the
   *  resolved apiKey is injected as at spawn time. */
  authScheme?: "bearer"
  /** See ProviderConfigDisk.customHeaders — verbatim multiline
   *  `Header-Name: value` block, forwarded to ANTHROPIC_CUSTOM_HEADERS. */
  customHeaders?: string
  /**
   * Context-window metadata (informational / frontend state).
   *
   * The actual context-window override is handled by the [1m] suffix in model
   * IDs — CC's binary natively recognizes it (NCi path → 1M, DT() strips the
   * suffix before API calls). This field stores the numeric equivalent for
   * display/reference but is NOT injected as an env var at runtime.
   *
   * Models ending with [1m] should have maxContextTokens=1_000_000.
   * Models without the suffix use CC's default 200K.
   */
  maxContextTokens?: number
  enabled: boolean
}

export type RemoteSpec = {
  /** clone URL; empty string or omitted = local-only, don't clone */
  git?: string
  /** Structured repo ref for git-host PR/MR creation (cross-review). Stored
   *  explicitly rather than parsed from `git`: GitLab nested namespaces
   *  (group/subgroup/project) make URL parsing fragile. `owner` is the full
   *  namespace path, `name` the project. Optional — when absent, the cross-
   *  review path falls back to parsing the repo's origin URL. */
  owner?: string
  name?: string
}

/** A repo registered for spawn-loop use, cloned to context/repos/<name>/. */
export type RepoSpec = {
  name: string
  git: string
}

/**
 * Config living INSIDE the knowledge repo at <knowledge>/.loopat/config.json.
 * The knowledge repo is the SoT for the team's notes remote; workspace/personal
 * config only hold the `knowledge` entry pointer. To read it the knowledge repo
 * must already be cloned (its url comes from personal/workspace config), so this
 * is loaded AFTER the knowledge clone. (The repo roster is NO LONGER here — it
 * moved to personal config; see PersonalConfig.repos.)
 */
export type KnowledgeConfig = {
  notes?: RemoteSpec
}

const KNOWLEDGE_CONFIG_TEMPLATE: KnowledgeConfig = { notes: { git: "" } }

/** The .loopat root holding the knowledge config. With a user → that user's
 *  per-user knowledge repo; without → the workspace-default knowledge repo
 *  (used only for the bootstrap banner, never to drive a loop). */
function knowledgeLoopatRoot(user?: string): string {
  return user ? personalKnowledgeLoopatRoot(user) : workspaceLoopatRoot()
}

/** Read the knowledge repo's .loopat/config.json. Missing/malformed → empty.
 *  Pass `user` for the per-user knowledge repo (what a loop uses); omit for the
 *  workspace-default (bootstrap display only). */
export async function loadKnowledgeConfig(user?: string): Promise<KnowledgeConfig> {
  const path = join(knowledgeLoopatRoot(user), "config.json")
  if (!existsSync(path)) return JSON.parse(JSON.stringify(KNOWLEDGE_CONFIG_TEMPLATE))
  try {
    const disk = JSON.parse(await readFile(path, "utf8")) as KnowledgeConfig
    return { notes: disk.notes }
  } catch (e: any) {
    console.warn(`[loopat] knowledge config: ${path} malformed (${e?.message ?? e}), treating as empty`)
    return JSON.parse(JSON.stringify(KNOWLEDGE_CONFIG_TEMPLATE))
  }
}

/** Merge-write a knowledge repo's .loopat/config.json. Caller is responsible
 *  for committing/promoting the change (knowledge is gated). */
export async function saveKnowledgeConfig(user: string | undefined, patch: KnowledgeConfig): Promise<void> {
  const cur = await loadKnowledgeConfig(user)
  const next: KnowledgeConfig = {
    notes: patch.notes !== undefined ? patch.notes : cur.notes,
  }
  const dir = knowledgeLoopatRoot(user)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "config.json"), JSON.stringify(next, null, 2) + "\n")
}

/** Operator-side mount (workspace config). src is always a literal host path.
 *  Operator owns the host, so any path under `~/...`, `$HOME/...`, or `/...`
 *  is allowed (modulo `..` traversal). Used for cross-user shared caches
 *  (e.g. /etc/pki/ca-trust). */
export type OperatorMount = {
  src: string
  dst: string
  rw?: boolean
}

/**
 * Workspace config (~/.loopat/config.json): workspace-shared, no per-user content.
 * Hand this file to a clean machine and bootstrap can reconstruct the
 * workspace: clone knowledge/notes/repos from remotes, seed doctrine.
 *
 * Per-user pieces (sandbox, providers, default provider) live in
 * personal/<user>/.loopat/config.json — see PersonalConfig.
 */
export type WorkspaceConfig = {
  /** Workspace-default entry pointer to the knowledge repo. The notes remote
   *  lives INSIDE the knowledge repo's .loopat/config.json (KnowledgeConfig) —
   *  see loadKnowledgeConfig. The repo roster is per-user (PersonalConfig.repos).
   *  A per-user knowledge override lives in personal config. */
  knowledge?: RemoteSpec
  providers?: Record<string, ProviderConfig>
  default?: string
  /** Workspace-level A2A embedding backend; a personal `embedding` wins. */
  embedding?: EmbeddingConfig
  /** Platform-level git host for personal onboarding. `provider` is a
   *  GitHostProvider id (= the extension filename, e.g. "code"); empty/absent
   *  means GitHub. `baseUrl` is the API host for self-hosted/internal. */
  gitHost?: { provider?: string; baseUrl?: string; defaultRepo?: string }
  /** Operator-level mounts — any host path. Shared across all loops on this
   *  workspace. Only the operator (the host shell user) can edit. */
  mounts?: OperatorMount[]
  /** Domain suffix for workspace serve (e.g. "nip.io"). Defaults to "nip.io". */
  serveDomain?: string
  /** Whether to include port in the share URL. */
  serveWithPort?: boolean
  /** Whether to use HTTPS for share URLs. */
  serveHttps?: boolean
  /** Custom port to show in share URL (does not affect actual server listen port). */
  serveDisplayPort?: number
  /** Enable standard serve (subdomain-based, serve-rs). */
  serveEnabled?: boolean
  /** Enable dynamic port forwarding (port-proxy). */
  serveDynamicEnabled?: boolean
  /** Domain or IP for dynamic port access URLs (empty = auto-detect IP). */
  serveDynamicDomain?: string
  /** Port range for dynamic port forwarding (e.g., "10000-20000"). */
  serveDynamicPortRange?: string
  /** Whether to allow UDP protocol in dynamic port forwarding. */
  serveDynamicUdpEnabled?: boolean
  /** Whether dynamic ports can serve static files from workdir. */
  serveDynamicStaticEnabled?: boolean
  /** Enable ephemeral-port mode: each loop container publishes its share
   *  port via `podman -p :<internal>`, kernel-assigned host port, fresh
   *  every container restart. No port-proxy involved. */
  serveEphemeralEnabled?: boolean
  /** Domain or IP for ephemeral-port access URLs (empty = auto-detect IP). */
  serveEphemeralDomain?: string
  /** Admin-managed presets for quick-add in provider/mise tool configs. */
  presets?: PresetsData
}

/**
 * Per-user onboarding state — tracks whether the first-run onboarding has
 * been started / completed for this user.
 */
export type OnboardingState = {
  status: "started" | "done"
  loopId?: string
  at: string
}

/**
 * Personal config (personal/<user>/.loopat/config.json): per-user, kept in
 * each driver's personal/ tree.
 *
 * On-disk layout:
 *   - `providers` is a heterogeneous map: a special key `"default"` carries
 *     a string (the active provider name); all other keys map to
 *     `ProviderConfigDisk`. We accept the slight type wobble in exchange
 *     for keeping every provider-related field under one section, which
 *     matches how the Settings UI groups them. No provider is allowed to
 *     be literally named "default".
 *   - `apiKey` is a plain string that may contain `${VAR}` references. At
 *     load time, each `${VAR}` is resolved against the active vault's
 *     `envs/<VAR>` file. Unset → empty string (provider effectively off).
 *   - Sandbox env vars and CLI config mounts are conventional, not declared:
 *     anything in `vault/envs/*` is auto-injected, anything in
 *     `vault/mounts/home/<rel>/...` is auto-bound at $HOME/<rel>/...
 *     There is no `envs` or `mounts` field — filesystem layout IS the spec.
 */
/**
 * A2A intent-classifier embedding backend, configured as a TOP-LEVEL field
 * (sibling to `providers`) — deliberately NOT inside `providers`, because
 * `pickProvider` enumerates every provider entry as an LLM candidate and would
 * happily hand an embeddings endpoint to the CC agent.
 *
 * `apiKey` SHOULD be a `${VAR}` reference resolved from the vault: config.json
 * is NOT git-crypt encrypted, so a literal key here lands in git in plaintext.
 */
export type EmbeddingConfig = {
  baseUrl?: string
  apiKey?: string
  model?: string
}

export type PersonalConfigDisk = {
  /** Mixed: "default" key is a string, all other keys are providers. */
  providers: Record<string, ProviderConfigDisk | string>
  /** A2A intent-classifier embedding backend (see EmbeddingConfig). */
  embedding?: EmbeddingConfig
  /** Per-user entry pointer to the knowledge repo (authoritative over the
   *  workspace default). The notes remote lives inside the knowledge repo's
   *  own .loopat/config.json, not here. */
  knowledge?: RemoteSpec
  onboarding?: OnboardingState
  /** Per-user repo roster — clone-on-demand at loop creation. Personal, not
   *  team-shared (moved here from the knowledge repo). Edited via /context/repos. */
  repos?: RepoSpec[]
}

export type PersonalConfig = {
  /** Active provider/model selector. It may reference a personal provider or
   *  a workspace provider. On disk this lives at `providers.default`. */
  default: string
  providers: Record<string, ProviderConfig>
  /**
   * Resolved env vars from the active vault's `envs/` dir. Filename → value.
   * Used to (a) inject into spawn env so spawned binary's `${VAR}` substitution
   * in mcpServers works, and (b) substitute `${VAR}` in provider.apiKey.
   */
  vaultEnvs: Record<string, string>
  /** A2A embedding backend with `${VAR}` in apiKey already expanded. */
  embedding?: EmbeddingConfig
  /** Per-user entry pointer to the knowledge repo (notes lives in the
   *  knowledge repo's own .loopat/config.json). */
  knowledge?: RemoteSpec
  onboarding?: OnboardingState
  /** Per-user repo roster — clone-on-demand at loop creation. */
  repos: RepoSpec[]
}

/** Which config file a provider lives in. A personal and a workspace provider
 *  are allowed to share a name, so this is the only thing that disambiguates. */
export type ProviderSource = "personal" | "workspace"

/**
 * Parse a default selector string. Supports three formats:
 *   - "source:providerName/modelId" (new) → { source, providerName, modelId }
 *   - "providerName/modelId"              → { providerName, modelId }
 *   - "providerName" (legacy)             → { providerName }
 *
 * The `source:` prefix records WHICH config file the starred provider lives in.
 * Without it a name that exists in both personal and workspace configs always
 * resolves to the personal one (see `pickProvider`), so a starred team provider
 * silently loses to a same-named personal provider.
 *
 * Backward-compatible on both axes: the prefix is recognised only when it is
 * exactly "personal" or "workspace", so a provider name containing a colon is
 * still parsed whole; and if no "/" is present the remainder is the provider
 * name. Existing stored selectors therefore parse exactly as they did before
 * and need no migration.
 */
export function parseDefault(raw: string): { providerName: string; modelId?: string; source?: ProviderSource } {
  if (!raw) return { providerName: "" }
  let rest = raw
  let source: ProviderSource | undefined
  const colonIdx = rest.indexOf(":")
  if (colonIdx > 0) {
    const head = rest.slice(0, colonIdx)
    if (head === "personal" || head === "workspace") {
      source = head
      rest = rest.slice(colonIdx + 1)
    }
  }
  const slashIdx = rest.indexOf("/")
  if (slashIdx <= 0) return { providerName: rest, ...(source ? { source } : {}) }
  return {
    providerName: rest.slice(0, slashIdx),
    modelId: rest.slice(slashIdx + 1) || undefined,
    ...(source ? { source } : {}),
  }
}

/** Build a default selector that records its owner. Inverse of `parseDefault`. */
export function formatDefault(source: ProviderSource, providerName: string, modelId?: string): string {
  return modelId ? `${source}:${providerName}/${modelId}` : `${source}:${providerName}`
}

/**
 * Pick a provider from personal + workspace configs given a candidate list,
 * applying the priority order:
 *   1. explicit candidates (caller-supplied: WS override, loop.meta.config)
 *   2. personal config's `default` field
 *   3. workspace config's `default` field
 *   4. enumeration (personal first, then workspace)
 *
 * `requireKey=true` skips providers with empty apiKey and keeps walking.
 * Returns null when no match found.
 */
export function pickProvider(
  pCfg: { default: string; providers: Record<string, ProviderConfig> },
  wCfg: { default?: string; providers?: Record<string, ProviderConfig> },
  candidateNames: (string | null | undefined)[],
  requireKey: boolean,
): { name: string; provider: ProviderConfig } | null {
  const names = [
    ...candidateNames,
    pCfg.default ? parseDefault(pCfg.default).providerName : undefined,
    wCfg.default ? parseDefault(wCfg.default).providerName : undefined,
    ...Object.keys(pCfg.providers),
    ...Object.keys(wCfg.providers ?? {}),
  ].filter(Boolean) as string[]
  const seen = new Set<string>()
  for (const name of names) {
    if (seen.has(name)) continue
    seen.add(name)
    const p = pCfg.providers[name] ?? wCfg.providers?.[name]
    if (p && p.enabled !== false && (!requireKey || p.apiKey)) return { name, provider: p }
  }
  return null
}

/**
 * Exact-address provider lookup that honours a recorded owner.
 *
 * `pickProvider` resolves by name alone and always prefers the personal config
 * (`pCfg.providers[name] ?? wCfg.providers?.[name]`). That is the right default
 * when nothing states an owner, but it makes a starred *workspace* provider
 * unreachable whenever a personal provider shares its name. Callers that DO
 * know the owner — because it was stored alongside the selection — resolve
 * through here first and only fall back to `pickProvider` when this returns
 * null (unknown owner, or that side has no usable provider). Keeping the
 * fallback means an owner that has since been deleted degrades to today's
 * behaviour instead of leaving the loop with no provider at all.
 */
export function pickProviderBySource(
  pCfg: { providers: Record<string, ProviderConfig> },
  wCfg: { providers?: Record<string, ProviderConfig> },
  name: string | null | undefined,
  source: ProviderSource | null | undefined,
  requireKey: boolean,
): { name: string; provider: ProviderConfig } | null {
  if (!name || !source) return null
  const p = source === "personal" ? pCfg.providers[name] : wCfg.providers?.[name]
  if (!p || p.enabled === false || (requireKey && !p.apiKey)) return null
  return { name, provider: p }
}

/**
 * Does the personal `default` selector address the SAME provider that was
 * resolved (name AND owner)? The personal default may point at a WORKSPACE
 * provider, so a name match alone is not enough — a same-named personal
 * provider would donate a modelId the resolved provider never exposes. Owners
 * must agree whenever both are known; an unknown owner on either side keeps
 * today's name-only behaviour.
 */
export function personalDefaultOwnsProvider(
  personalDefaultRaw: string,
  providerName: string,
  resolvedSource?: ProviderSource | null,
): boolean {
  const personalDefault = parseDefault(personalDefaultRaw)
  return personalDefault.providerName === providerName
    && (!personalDefault.source || !resolvedSource || personalDefault.source === resolvedSource)
}

/**
 * Resolve the single model id a provider should use. SINGLE source of truth
 * shared by the CC agent spawn (podman.ts buildLoopEnv) and the A2A intent judge
 * (a2a-intent-loader.ts), so both ALWAYS land on the exact same model.
 *
 * Precedence: explicit loop override -> personal default's modelId (only when
 * that default addresses this exact provider, owner included — see
 * `personalDefaultOwnsProvider`) -> provider's first enabled model -> models[0].
 * The candidate is validated against the provider's model list, so a stale or
 * cross-provider override falls back to the provider's first model.
 */
export function resolveProviderModelId(
  provider: { models: { id: string; enabled?: boolean }[] },
  providerName: string,
  personalDefaultRaw: string,
  loopModelIdOverride?: string,
  resolvedSource?: ProviderSource | null,
): string | undefined {
  const personalDefault = parseDefault(personalDefaultRaw)
  let candidate = loopModelIdOverride
  if (
    !candidate
    && personalDefault.modelId
    && personalDefaultOwnsProvider(personalDefaultRaw, providerName, resolvedSource)
  ) {
    candidate = personalDefault.modelId
  }
  // candidate is an explicit user choice — honor it even if disabled; the
  // no-selection fallback prefers the first enabled model (never a disabled
  // models[0]), mirroring getModelByTier.
  return (candidate ? provider.models.find((m) => m.id === candidate)?.id : undefined)
    ?? provider.models.find((m) => m.enabled !== false)?.id
    ?? provider.models[0]?.id
}

/** Preset providers with Anthropic-compatible endpoints. loopat uses the
 *  Claude Agent SDK which speaks the Anthropic Messages API — only providers
 *  that expose an Anthropic-compatible endpoint work directly.
 *  Each provider is disabled by default; the user supplies an API key. */
import { DEFAULT_PROVIDER_PRESETS } from "./presets"

function buildPresetProviders(): Record<string, ProviderConfig> {
  return Object.fromEntries(
    DEFAULT_PROVIDER_PRESETS.map(p => [
      p.name,
      {
        models: p.models.map(m => normalizeModelEntry(m as ModelEntryDisk)),
        baseUrl: p.baseUrl,
        apiKey: "",
        enabled: false,
      } satisfies ProviderConfig,
    ]),
  )
}

function firstPresetDefault(): string {
  const first = DEFAULT_PROVIDER_PRESETS[0]
  if (!first) return ""
  const firstModel = normalizeModelEntry(first.models[0] as ModelEntryDisk)
  return `${first.name}/${firstModel.id}`
}

const WORKSPACE_TEMPLATE: WorkspaceConfig = {
  knowledge: { git: "" },
  providers: buildPresetProviders(),
}

const PERSONAL_TEMPLATE: PersonalConfig = {
  default: firstPresetDefault(),
  providers: buildPresetProviders(),
  vaultEnvs: {},
  repos: [],
}

/** On-disk shape used when a config.json is missing or malformed. Seeded
 *  with presets so the user has a populated model list immediately. */
const PERSONAL_DISK_TEMPLATE: PersonalConfigDisk = {
  providers: (() => {
    const providers: Record<string, ProviderConfigDisk | string> = {
      default: firstPresetDefault(),
    }
    for (const p of DEFAULT_PROVIDER_PRESETS) {
      providers[p.name] = {
        models: p.models.map(m => normalizeModelEntry(m as ModelEntryDisk)),
        baseUrl: p.baseUrl,
        enabled: false,
      }
    }
    return providers
  })(),
}

export const configPath = () => join(workspaceDir(), "config.json")

let cachedWorkspace: WorkspaceConfig | null = null
let cachedWorkspaceMtimeMs = 0

export async function loadConfig(): Promise<WorkspaceConfig> {
  const path = configPath()
  if (!existsSync(path)) {
    await mkdir(workspaceDir(), { recursive: true })
    await writeFile(path, JSON.stringify(WORKSPACE_TEMPLATE, null, 2) + "\n")
    console.warn(`[loopat] config: created template at ${path}`)
    cachedWorkspace = WORKSPACE_TEMPLATE
    cachedWorkspaceMtimeMs = statSync(path).mtimeMs
    return cachedWorkspace
  }
  // Re-read on mtime change so edits take effect on next attach without a
  // server restart.
  const mtimeMs = statSync(path).mtimeMs
  if (cachedWorkspace && mtimeMs === cachedWorkspaceMtimeMs) return cachedWorkspace
  const raw = await readFile(path, "utf8")
  const parsed = JSON.parse(raw) as WorkspaceConfig
  // Normalize legacy single-model providers to canonical models[] format.
  if (parsed.providers) {
    for (const [, p] of Object.entries(parsed.providers)) {
      const disk = p as any
      if (!disk.models && disk.model) {
        ;(p as any).models = [{ id: disk.model, enabled: true }]
      }
      if (p.enabled === undefined) (p as any).enabled = true
    }
  }
  cachedWorkspace = parsed
  cachedWorkspaceMtimeMs = mtimeMs
  return cachedWorkspace
}

// Cache key = `${user}|${vault}` so per-vault apiKey/env resolutions don't
// clobber each other.
const personalCache = new Map<string, {
  cfg: PersonalConfig
  configMtimeMs: number
  /** Snapshot of the vault envs dir mtime; if the dir changes (file added /
   *  removed / value edited) we re-resolve. We don't track per-file mtimes
   *  because vault envs are small enough to re-walk cheaply on miss. */
  envsDirMtimeMs: number
}>()

export function clearPersonalCache(user: string): void {
  for (const k of personalCache.keys()) {
    if (k === user || k.startsWith(`${user}|`)) personalCache.delete(k)
  }
}

const VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** Substitute every `${VAR}` in a template against the env map. Unknown
 *  vars resolve to empty string. Literal strings (no $) pass through. */
export function expandVars(template: string, envs: Record<string, string>): string {
  if (!template || !template.includes("${")) return template
  return template.replace(VAR_REF_RE, (_, name) => envs[name] ?? "")
}

/** Normalize a disk `embedding` block: trim, drop empties, and expand `${VAR}`
 *  in apiKey against the vault so config.json only ever holds a reference. */
export function resolveEmbeddingConfig(
  raw: EmbeddingConfig,
  vaultEnvs: Record<string, string>,
): EmbeddingConfig {
  const pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)
  const apiKeyRaw = pick(raw.apiKey)
  const apiKey = apiKeyRaw ? expandVars(apiKeyRaw, vaultEnvs) : undefined
  return {
    ...(pick(raw.baseUrl) ? { baseUrl: pick(raw.baseUrl)!.replace(/\/+$/, "") } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(pick(raw.model) ? { model: pick(raw.model) } : {}),
  }
}

/**
 * Load personal config from personal/<user>/.loopat/config.json. Resolves
 * each provider's apiKey + every env entry against the selected vault.
 *
 * Missing config.json → in-memory empty template (do NOT lazy-write it; the
 * vault may have been intentionally deleted).
 */
export async function loadPersonalConfig(
  user: string,
  vault: string = DEFAULT_VAULT,
): Promise<PersonalConfig> {
  const path = personalLoopatConfigPath(user)
  if (!existsSync(path)) {
    return JSON.parse(JSON.stringify(PERSONAL_TEMPLATE)) as PersonalConfig
  }
  const configMtimeMs = statSync(path).mtimeMs
  const envsDir = personalVaultEnvsDir(user, vault)
  const envsDirMtimeMs = existsSync(envsDir) ? statSync(envsDir).mtimeMs : 0
  const cacheKey = `${user}|${vault}`
  const cached = personalCache.get(cacheKey)
  if (
    cached &&
    cached.configMtimeMs === configMtimeMs &&
    cached.envsDirMtimeMs === envsDirMtimeMs
  ) {
    return cached.cfg
  }

  const raw = await readFile(path, "utf8")
  let disk: PersonalConfigDisk
  try {
    disk = JSON.parse(raw) as PersonalConfigDisk
    if (!disk.providers || typeof disk.providers !== "object") {
      throw new Error(`missing providers`)
    }
  } catch (e: any) {
    console.warn(`[loopat] personal config: ${path} is malformed (${e?.message ?? e}), rewriting template`)
    await writeFile(path, JSON.stringify(PERSONAL_DISK_TEMPLATE, null, 2) + "\n")
    disk = JSON.parse(JSON.stringify(PERSONAL_DISK_TEMPLATE)) as PersonalConfigDisk
  }

  // Auto-fix: sync model-level maxContextTokens with [1m] suffix on disk.
  let diskDirty = false
  for (const [name, val] of Object.entries(disk.providers)) {
    if (name === "default" || !val || typeof val !== "object") continue
    const p = val as ProviderConfigDisk
    if (!Array.isArray(p.models)) continue
    for (const m of p.models) {
      if (typeof m === "string") continue
      const expected = m.id.endsWith("[1m]") ? 1_000_000 : 200_000
      if (m.maxContextTokens !== expected) {
        m.maxContextTokens = expected
        diskDirty = true
      }
    }
  }
  if (diskDirty) {
    writeFile(path, JSON.stringify(disk, null, 2) + "\n").catch(() => {})
  }

  // Vault envs feed both the spawn env and ${VAR} substitution in apiKey.
  const vaultEnvs = await loadVaultEnvs(user, vault)

  // Split the heterogeneous providers map: pull out the special "default"
  // string key, leave the rest as provider entries.
  const rawDefault = typeof disk.providers.default === "string" ? disk.providers.default : ""
  const { providerName: defaultProviderName } = parseDefault(rawDefault)
  const providerEntries: Array<[string, ProviderConfigDisk]> = []
  for (const [name, val] of Object.entries(disk.providers)) {
    if (name === "default") continue
    if (val && typeof val === "object") providerEntries.push([name, val as ProviderConfigDisk])
  }
  const providers: Record<string, ProviderConfig> = {}
  for (const [name, p] of providerEntries) {
    let apiKey = ""
    if (typeof p.apiKey === "string") {
      apiKey = expandVars(p.apiKey, vaultEnvs)
    } else if (p.apiKey && typeof (p.apiKey as any).vault === "string") {
      // Resolve { vault: "provider-keys/DeepSeek" } format
      const vaultPath = join(personalVaultDir(user, vault), (p.apiKey as any).vault as string)
      try { apiKey = (await readFile(vaultPath, "utf8")).trim() } catch {}
    }
    // Normalize: mixed string|object → canonical ModelEntry[]; legacy single
    // `model` migrates to a one-element list.
    const models: ModelEntry[] = Array.isArray(p.models) && p.models.length > 0
      ? p.models.map(m => normalizeModelEntry(m as ModelEntryDisk))
      : (p.model ? [normalizeModelEntry(p.model)] : [])
    providers[name] = {
      models,
      baseUrl: typeof p.baseUrl === "string" ? p.baseUrl.trim() : p.baseUrl,
      apiKey,
      enabled: p.enabled !== false,
      ...(p.authScheme === "bearer" ? { authScheme: "bearer" as const } : {}),
      ...(typeof p.customHeaders === "string" && p.customHeaders.trim() ? { customHeaders: p.customHeaders } : {}),
      ...(p.maxContextTokens ? { maxContextTokens: p.maxContextTokens } : {}),
    }
  }

  const cfg: PersonalConfig = {
    // A personal default is also allowed to point at a workspace provider.
    // Resolution happens later, once both configs are available (pickProvider,
    // buildLoopEnv, API model state). Keep the selector even when there is no
    // same-named provider in the personal file.
    default: defaultProviderName ? rawDefault : "",
    providers,
    vaultEnvs,
    repos: Array.isArray(disk.repos) ? disk.repos : [],
    ...(disk.knowledge ? { knowledge: disk.knowledge } : {}),
    ...(disk.onboarding ? { onboarding: disk.onboarding } : {}),
    ...(disk.embedding && typeof disk.embedding === "object"
      ? { embedding: resolveEmbeddingConfig(disk.embedding, vaultEnvs) }
      : {}),
  }
  personalCache.set(cacheKey, { cfg, configMtimeMs, envsDirMtimeMs })
  return cfg
}

// ── Per-user A2A config ───────────────────────────────────────────────────
// The user's A2A agent: editable card fields + which profiles/vault loops
// created by A2A use. No secrets (the credential is the user's API token), so
// it's plain JSON next to config.json. `$LOOPAT_HOME/personal/<user>/.loopat/a2a.json`.
export type A2ASkill = {
  id: string
  name: string
  description: string
  tags?: string[]
  examples?: string[]
  /** Whether this skill advertises SSE streaming (text/event-stream) in its
   *  outputModes — clients (e.g. 研小喵) gate streaming on this. Default true. */
  streaming?: boolean
  /** Override the advertised inputModes. Default ["text/plain","application/json"].
   *  Tool-style skills set ["application/json"] to signal structured JSON input. */
  inputModes?: string[]
  /** Override the advertised outputModes. Default derived from `streaming`
   *  (["text/plain","text/event-stream"] when streaming, else ["text/plain"]). */
  outputModes?: string[]
  /** JSON Schema (A2A AgentSkill.inputJsonSchema) describing the structured
   *  application/json input this skill accepts. Convention: a `userInput`
   *  string field carries the natural-language request; other properties are
   *  typed params. When a caller sends a matching data part, the server folds
   *  these fields into the turn prompt (see a2a.ts parseMessage). */
  inputJsonSchema?: Record<string, unknown>
}
export type A2AUserConfig = {
  // `skills`: custom A2A skills advertised on the agent card. Empty/absent =>
  // the built-in "general development task" skill (see a2a.ts agentCard).
  card?: { name?: string; description?: string; skills?: A2ASkill[] }
  profiles?: string[]
  vault?: string
  /** Optional scene policy prepended only to customer-support A2A answer turns. */
  answerDataBoundary?: string
  /** Optional scene-specific output sanitizer. Generic A2A does not infer fields. */
  answerRedactionPolicy?: ResponseRedactionPolicy
  /** Enable per-turn execution routing for supported Aone AI callers. Omitted
   * settings default to enabled; explicit false remains an opt-out. Ordinary
   * Loop turns and non-Aone A2A callers are never affected. */
  a2aRouterEnabled?: boolean
  /** Percentage of eligible A2A turns routed through the execution router.
   * Defaults to 100 when the router is enabled. */
  a2aRouterRolloutPercent?: number
  /** @deprecated Compatibility with the first SRE-specific router setting. */
  sreRouterEnabled?: boolean
  security?: {
    restrictSlsTools?: boolean
    redactSensitiveOutput?: boolean
    injectDataBoundary?: boolean
  }
  /** Default repo (name from PersonalConfig.repos) for loops created via A2A.
   *  Per-message metadata.repo overrides this. */
  repo?: string
}
function a2aConfigPath(user: string): string {
  return join(personalLoopatDir(user), "a2a.json")
}
export async function loadA2AConfig(user: string): Promise<A2AUserConfig> {
  const p = a2aConfigPath(user)
  if (!existsSync(p)) return {}
  try {
    const j = JSON.parse(await readFile(p, "utf8")) as A2AUserConfig
    return j && typeof j === "object" ? j : {}
  } catch { return {} }
}
/** Clamp rollout percentages to integer buckets.
 *  Floored on purpose: fractional values are treated conservatively so a
 *  setting like 99.9 never routes more than 99 percent of eligible turns. */
export function clampA2ARouterRolloutPercent(value: unknown, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.floor(n)))
}
export async function saveA2AConfig(user: string, patch: A2AUserConfig): Promise<void> {
  const cur = await loadA2AConfig(user)
  const a2aRouterEnabled = patch.a2aRouterEnabled
    ?? patch.sreRouterEnabled
    ?? cur.a2aRouterEnabled
    ?? cur.sreRouterEnabled
  const a2aRouterRolloutPercent = patch.a2aRouterRolloutPercent !== undefined
    ? clampA2ARouterRolloutPercent(patch.a2aRouterRolloutPercent, 100)
    : clampA2ARouterRolloutPercent(cur.a2aRouterRolloutPercent, 100)
  const next: A2AUserConfig = {
    card: patch.card !== undefined ? patch.card : cur.card,
    profiles: patch.profiles !== undefined ? patch.profiles : cur.profiles,
    vault: patch.vault !== undefined ? patch.vault : cur.vault,
    answerDataBoundary: patch.answerDataBoundary !== undefined ? patch.answerDataBoundary : cur.answerDataBoundary,
    answerRedactionPolicy: patch.answerRedactionPolicy !== undefined ? patch.answerRedactionPolicy : cur.answerRedactionPolicy,
    a2aRouterEnabled,
    a2aRouterRolloutPercent,
    security: patch.security !== undefined ? patch.security : cur.security,
    repo: patch.repo !== undefined ? patch.repo : cur.repo,
    // Do not write deprecated sreRouterEnabled back; saving migrates old files
    // to the generalized a2aRouterEnabled field.
  }
  const p = a2aConfigPath(user)
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, JSON.stringify(next, null, 2) + "\n")
}

export function getActiveProvider(cfg: PersonalConfig): { name: string; provider: ProviderConfig } | null {
  const raw = cfg.default
  if (!raw) return null
  const { providerName } = parseDefault(raw)
  if (!providerName || !cfg.providers[providerName]) return null
  return { name: providerName, provider: cfg.providers[providerName] }
}

export function getModelByTier(
  provider: ProviderConfig,
  tier: ModelTier,
): ModelEntry | undefined {
  // Only consider enabled models — a disabled model is unusable, so never hand
  // one back as a tier match. If the provider has no enabled models, fall back
  // to the full list so a misconfigured provider still resolves *something*.
  const enabled = provider.models.filter(m => m.enabled !== false)
  const pool = enabled.length > 0 ? enabled : provider.models
  const exact = pool.find(m => resolveTier(m) === tier)
  if (exact) return exact
  const fallbackOrder: ModelTier[] =
    tier === "haiku"  ? ["sonnet", "opus"] :
    tier === "opus"   ? ["sonnet"] :
                        ["opus", "haiku"]
  for (const fb of fallbackOrder) {
    const m = pool.find(m => resolveTier(m) === fb)
    if (m) return m
  }
  return pool[0]
}

/**
 * Per-user Claude config. Same JSON shape as workspace claude.json. Personal
 * `mcpServers[<name>]` entries shadow workspace entries by name (user-tier
 * wins over admin-tier — consistent with the skill/plugin compose model).
 */
export async function loadPersonalClaudeJson(user: string): Promise<WorkspaceClaudeJson> {
  const p = personalSettingsPath(user)
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(await readFile(p, "utf8")) as WorkspaceClaudeJson
  } catch (e: any) {
    console.warn(`[loopat] personal claude.json malformed at ${p}: ${e?.message ?? e}`)
    return {}
  }
}

// ── token usage ──

export type TokenUsage = Record<string, { inputTokens: number; outputTokens: number }>

export async function loadTokenUsage(user: string): Promise<TokenUsage> {
  const p = personalTokenUsagePath(user)
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(await readFile(p, "utf8")) as TokenUsage
  } catch {
    return {}
  }
}

export async function saveTokenUsage(user: string, usage: TokenUsage): Promise<void> {
  await mkdir(personalLoopatDir(user), { recursive: true })
  await writeFile(personalTokenUsagePath(user), JSON.stringify(usage, null, 2) + "\n")
}

export async function addTokenUsage(user: string, model: string, inputTokens: number, outputTokens: number): Promise<void> {
  if (!model || (inputTokens === 0 && outputTokens === 0)) return
  const usage = await loadTokenUsage(user)
  const entry = usage[model] ?? { inputTokens: 0, outputTokens: 0 }
  entry.inputTokens += inputTokens
  entry.outputTokens += outputTokens
  usage[model] = entry
  await saveTokenUsage(user, usage)
}

// ── config persistence ──

/**
 * Read the raw on-disk shape (without resolving any references). Used by
 * savers that need to preserve existing apiKey/env reference structure.
 */
export async function readPersonalDiskRaw(user: string): Promise<PersonalConfigDisk> {
  return readPersonalDisk(user)
}

/**
 * For an apiKey string that may contain `${VAR}` references, describe the
 * shape so the Settings UI can render "✓ exists / ✗ missing" indicators
 * without leaking the value.
 *
 *   - "literal" : no `${VAR}` ref; value is the literal text (or empty)
 *   - "var"     : exactly one `${VAR}` ref; reports whether the vault env
 *                 file `envs/<VAR>` exists
 *   - "mixed"   : multiple refs or template+text; existence not surfaced
 */
export function describeApiKeyRef(
  apiKey: string | undefined,
  user: string,
  vault: string = DEFAULT_VAULT,
): { kind: "literal" | "var" | "mixed" | "empty"; varName?: string; path?: string; exists: boolean } {
  // Handle { vault: "..." } object format
  if (typeof apiKey !== "string") {
    if (apiKey && typeof (apiKey as any).vault === "string") {
      const vaultPath = join(personalVaultDir(user, vault), (apiKey as any).vault as string)
      return { kind: "var", varName: (apiKey as any).vault, path: vaultPath, exists: existsSync(vaultPath) }
    }
    return { kind: "empty", exists: false }
  }
  if (!apiKey) return { kind: "empty", exists: false }
  const matches = [...apiKey.matchAll(VAR_REF_RE)]
  if (matches.length === 0) return { kind: "literal", exists: true }
  if (matches.length === 1 && matches[0][0] === apiKey) {
    const name = matches[0][1]
    const path = personalVaultEnvPath(user, vault, name)
    return { kind: "var", varName: name, path, exists: existsSync(path) }
  }
  return { kind: "mixed", exists: false }
}

/**
 * Apply a structural patch to personal/<user>/.loopat/config.json. Accepts
 * partial fields from `PersonalConfigDisk`; only fields present on the
 * patch are touched. Does NOT write any secret values — apiKey values
 * referenced as `${VAR}` are managed via `writeVaultEnv()`.
 */
export async function savePersonalDisk(
  user: string,
  patch: Partial<PersonalConfigDisk>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const disk = await readPersonalDisk(user)
  if (patch.providers !== undefined) {
    for (const [name, val] of Object.entries(patch.providers)) {
      if (name === "default") {
        if (typeof val !== "string") return { ok: false, error: `providers.default must be a string` }
        continue
      }
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, error: `provider "${name}" must be an object` }
      }
      const p = val as ProviderConfigDisk
      const hasModels = Array.isArray(p.models) && p.models.length > 0
      const hasModel = typeof p.model === "string"
      if (!hasModels && !hasModel) {
        return { ok: false, error: `provider "${name}" missing models (or legacy model)` }
      }
      if (typeof p.baseUrl !== "string") {
        return { ok: false, error: `provider "${name}" missing baseUrl` }
      }
      if (p.apiKey !== undefined && typeof p.apiKey !== "string" && !(typeof p.apiKey === "object" && typeof (p.apiKey as any).vault === "string")) {
        return { ok: false, error: `provider "${name}" apiKey must be a string or { vault }` }
      }
      if (p.authScheme !== undefined && p.authScheme !== "bearer") {
        return { ok: false, error: `provider "${name}" authScheme must be "bearer" if set` }
      }
      if (p.customHeaders !== undefined && typeof p.customHeaders !== "string") {
        return { ok: false, error: `provider "${name}" customHeaders must be a string if set` }
      }
    }
    const defName = patch.providers.default
    if (typeof defName === "string" && defName) {
      const { providerName, modelId, source } = parseDefault(defName)
      // An explicit "workspace:" prefix must not be satisfied by a same-named
      // personal provider, and "personal:" must not fall through to workspace.
      // Unprefixed selectors keep the original personal-first behaviour.
      const existsInPersonal = source !== "workspace"
        && Object.entries(patch.providers).some(([n, v]) => n !== "default" && n === providerName && typeof v === "object")
      const workspace = (!existsInPersonal && source !== "personal") ? await loadConfig() : null
      const workspaceProvider = workspace?.providers?.[providerName]
      if (!existsInPersonal && !workspaceProvider) {
        return { ok: false, error: `default "${defName}" provider "${providerName}" not in personal or workspace providers` }
      }
      if (workspaceProvider && modelId && !workspaceProvider.models.some((model) => model.id === modelId)) {
        return { ok: false, error: `default "${defName}" model "${modelId}" not in workspace provider "${providerName}"` }
      }
    }
    // Force enabled: false for providers without an apiKey reference.
    for (const [name, val] of Object.entries(patch.providers)) {
      if (name === "default" || !val || typeof val !== "object") continue
      const p = val as ProviderConfigDisk
      if (p.enabled !== false) {
        const hasNewKey = (typeof p.apiKey === "string" && p.apiKey.length > 0) || (p.apiKey && typeof (p.apiKey as any).vault === "string")
        const existingEntry = disk.providers[name]
        const existingKey = (existingEntry && typeof existingEntry === "object") ? (existingEntry as ProviderConfigDisk).apiKey : undefined
        if (!hasNewKey && !existingKey) {
          p.enabled = false
        }
      }
    }
    disk.providers = patch.providers
  }

  if (patch.repos !== undefined) {
    disk.repos = patch.repos
      .filter((r) => r && typeof r.name === "string" && typeof r.git === "string")
      .map((r) => ({ name: r.name.trim(), git: r.git.trim() }))
      .filter((r) => r.name && r.git)
  }

  // ① 新增：支持 knowledge 字段
  if (patch.knowledge !== undefined) {
    disk.knowledge = patch.knowledge
  }

  await mkdir(personalLoopatDir(user), { recursive: true })
  await writeFile(personalLoopatConfigPath(user), JSON.stringify(disk, null, 2) + "\n")
  clearPersonalCache(user)
  return { ok: true }
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Write a value to the vault's `envs/<NAME>` file. Used when the Settings UI
 * stores a fresh apiKey / token value. Caller chooses the variable name; we
 * just validate and write. Re-reading the personal config picks up the value
 * automatically via `${VAR}` substitution.
 */
export async function writeVaultEnv(
  user: string,
  vault: string,
  name: string,
  value: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  if (!ENV_NAME_RE.test(name)) return { ok: false, error: `invalid env name "${name}"` }
  const writeAt = personalVaultEnvPath(user, vault, name)
  await mkdir(dirname(writeAt), { recursive: true })
  await writeFile(writeAt, value.replace(/\r?\n+$/, "") + "\n")
  clearPersonalCache(user)
  return { ok: true, path: writeAt }
}

/** Delete a vault env file. No-op if missing. */
export async function deleteVaultEnv(user: string, vault: string, name: string): Promise<void> {
  if (!ENV_NAME_RE.test(name)) return
  const p = personalVaultEnvPath(user, vault, name)
  if (existsSync(p)) {
    const { rm } = await import("node:fs/promises")
    await rm(p, { force: true })
  }
  clearPersonalCache(user)
}

/**
 * Validate + normalize a $HOME-relative mount path. The path the user types in
 * the Mount tab (e.g. `.npmrc`, `.config/foo/bar.toml`) is bound at
 * `$HOME/<rel>` at spawn time via the `mounts/home/<rel>` convention. We must
 * reject anything that would escape the mounts dir (absolute paths, `..`
 * segments) so a malicious path can't write outside the vault.
 * Returns the cleaned relative path, or null if invalid.
 */
function normalizeMountRel(rel: string): string | null {
  const trimmed = rel.trim().replace(/^\/+/, "")
  if (!trimmed) return null
  if (isAbsolute(trimmed)) return null
  const norm = normalize(trimmed)
  if (norm === ".." || norm.startsWith("../") || norm.includes("/../") || norm.startsWith("/")) return null
  if (norm === "." || norm === "") return null
  return norm
}

/**
 * realpath-based containment guard. `normalizeMountRel` only does string-level
 * checks; it can't see a pre-existing symlink under `mounts/home/` that points
 * outside the vault. If such a symlink exists, a write/delete through it would
 * escape. Resolve both the mounts base and the target's parent dir and assert
 * the parent stays inside the base. If the parent doesn't exist yet (e.g. we
 * just mkdir'd it, or nothing's there to delete) there's no symlink to follow,
 * so we allow it. Defense in depth on top of `normalizeMountRel`.
 */
async function mountParentEscapes(mountsBase: string, target: string): Promise<boolean> {
  try {
    const realBase = await realpath(mountsBase)
    const realParent = await realpath(dirname(target))
    return realParent !== realBase && !realParent.startsWith(realBase + "/")
  } catch {
    // mountsBase or parent doesn't exist yet → no symlink risk → allow.
    return false
  }
}

/**
 * Write a mount file into the vault's `mounts/home/<rel>`. Bound at
 * `$HOME/<rel>` in every loop the user spawns. Content is plain bytes; on
 * commit/push the git-crypt filter (`.gitattributes` covers `.loopat/vaults/**`)
 * encrypts it at rest. Caller must push afterwards to persist to origin.
 */
export async function writeVaultMount(
  user: string,
  vault: string,
  rel: string,
  content: Uint8Array | string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const safe = normalizeMountRel(rel)
  if (!safe) return { ok: false, error: `invalid mount path "${rel}"` }
  const mountsBase = personalVaultMountsHomeDir(user, vault)
  const writeAt = join(mountsBase, safe)
  await mkdir(dirname(writeAt), { recursive: true })
  // realpath escape guard: a pre-existing symlink under mounts/home/ could make
  // the resolved parent land outside the vault. Reject before writing.
  if (await mountParentEscapes(mountsBase, writeAt)) {
    return { ok: false, error: `mount path escapes vault: "${rel}"` }
  }
  await writeFile(writeAt, content)
  clearPersonalCache(user)
  return { ok: true, path: writeAt }
}

/** Delete a mount file. No-op if missing. Returns false on invalid path. */
export async function deleteVaultMount(
  user: string,
  vault: string,
  rel: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const safe = normalizeMountRel(rel)
  if (!safe) return { ok: false, error: `invalid mount path "${rel}"` }
  const mountsBase = personalVaultMountsHomeDir(user, vault)
  const p = join(mountsBase, safe)
  // Same realpath escape guard as writeVaultMount: refuse to delete through a
  // pre-existing symlink that resolves outside the vault.
  if (await mountParentEscapes(mountsBase, p)) {
    return { ok: false, error: `mount path escapes vault: "${rel}"` }
  }
  if (existsSync(p)) {
    await rm(p, { force: true })
  }
  clearPersonalCache(user)
  return { ok: true }
}

/**
 * List mount files in the vault's `mounts/home/`, returned as $HOME-relative
 * paths (POSIX separators). Recurses into subdirs. Used by the onboarding /
 * settings Mount tab to echo already-mounted files.
 */
export async function listVaultMounts(user: string, vault: string): Promise<string[]> {
  const root = personalVaultMountsHomeDir(user, vault)
  if (!existsSync(root)) return []
  const { readdir } = await import("node:fs/promises")
  const out: string[] = []
  async function walk(dir: string, prefix: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) {
        await walk(join(dir, e.name), rel)
      } else if (e.isFile()) {
        out.push(rel)
      }
    }
  }
  await walk(root, "")
  return out.sort()
}

async function readPersonalDisk(user: string): Promise<PersonalConfigDisk> {
  const path = personalLoopatConfigPath(user)
  if (!existsSync(path)) {
    return JSON.parse(JSON.stringify(PERSONAL_DISK_TEMPLATE)) as PersonalConfigDisk
  }
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as PersonalConfigDisk
    if (!parsed.providers || typeof parsed.providers !== "object") parsed.providers = {}
    return parsed
  } catch {
    return JSON.parse(JSON.stringify(PERSONAL_DISK_TEMPLATE)) as PersonalConfigDisk
  }
}

/**
 * Save personal config to disk. Provider apiKey values are stored in vault
 * envs/<NAME>_API_KEY (NAME = uppercase provider name); config.json carries
 * a `${VAR}` reference. `default` lives at `providers.default` inside the
 * providers map.
 */
export async function savePersonalConfig(user: string, cfg: {
  default?: string
  providers?: Record<string, { model?: string; models?: ModelEntryDisk[]; baseUrl: string; apiKey?: string; authScheme?: "bearer"; customHeaders?: string; maxContextTokens?: number; enabled?: boolean }>
}): Promise<void> {
  const disk = await readPersonalDisk(user)
  const existingDefault = typeof disk.providers.default === "string" ? disk.providers.default : ""

  if (cfg.providers !== undefined) {
    const rebuilt: Record<string, ProviderConfigDisk | string> = {}
    const nextDefault = cfg.default !== undefined ? cfg.default : existingDefault
    if (nextDefault) rebuilt.default = nextDefault
    for (const [name, p] of Object.entries(cfg.providers)) {
      if (name === "default") {
        console.warn(`[loopat] savePersonalConfig: ignored provider named "default" (reserved key)`)
        continue
      }
      const existingEntry = disk.providers[name]
      const existingKey = (existingEntry && typeof existingEntry === "object") ? existingEntry.apiKey : undefined
      // Decide the apiKey field for disk:
      //   - If the user passed a new value, derive the env var name and stash
      //     the literal value into vault envs/<VAR>, then write a `${VAR}` ref.
      //   - Else keep whatever was there.
      const defaultVar = providerEnvVarName(name)
      let apiKeyField: string | undefined = existingKey
      const hasNewKey = p.apiKey !== undefined && p.apiKey.trim() !== ""
      if (hasNewKey) {
        // If existing ref is a `${VAR}` template, reuse its var name; otherwise
        // pick a deterministic default like ANTHROPIC_API_KEY for "Anthropic".
        const targetVar = (existingKey && extractSingleVarName(existingKey)) ?? defaultVar
        await writeVaultEnv(user, DEFAULT_VAULT, targetVar, p.apiKey!.trim())
        apiKeyField = `\${${targetVar}}`
      } else if (!apiKeyField) {
        // No new key, no existing key → leave field unset (provider disabled).
        apiKeyField = undefined
      }
      const models: ModelEntry[] = Array.isArray(p.models) && p.models.length > 0
        ? p.models.map(m => normalizeModelEntry(m as ModelEntryDisk))
        : (p.model ? [normalizeModelEntry(p.model)] : [])
      rebuilt[name] = {
        baseUrl: p.baseUrl,
        ...(apiKeyField !== undefined ? { apiKey: apiKeyField } : {}),
        ...(models.length > 0 ? { models } : {}),
        ...(p.authScheme === "bearer" ? { authScheme: "bearer" as const } : {}),
        ...(typeof p.customHeaders === "string" && p.customHeaders.trim() ? { customHeaders: p.customHeaders } : {}),
        ...(p.maxContextTokens ? { maxContextTokens: p.maxContextTokens } : {}),
        ...(p.enabled === false ? { enabled: false } : {}),
      }
    }
    disk.providers = rebuilt
  } else if (cfg.default !== undefined) {
    const rebuilt: Record<string, ProviderConfigDisk | string> = {}
    if (cfg.default) rebuilt.default = cfg.default
    for (const [name, val] of Object.entries(disk.providers)) {
      if (name === "default") continue
      rebuilt[name] = val
    }
    disk.providers = rebuilt
  }

  await mkdir(personalLoopatDir(user), { recursive: true })
  await writeFile(personalLoopatConfigPath(user), JSON.stringify(disk, null, 2) + "\n")
  clearPersonalCache(user)
}

/** Derive a default vault env var name from a provider name.
 *  "Anthropic" → "ANTHROPIC_API_KEY"; "DeepSeek" → "DEEPSEEK_API_KEY". */
export function providerEnvVarName(providerName: string): string {
  const sanitized = providerName.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase()
  return `${sanitized || "PROVIDER"}_API_KEY`
}

/** If `template` is exactly `${X}` (one ref, nothing else), return X. Else null. */
function extractSingleVarName(template: string): string | null {
  const m = template.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/)
  return m ? m[1] : null
}

/** Save workspace config to disk. Only provided fields are overwritten.
 *  Preserves existing apiKeys unless explicitly replaced. */
export async function saveWorkspaceConfig(cfg: Partial<WorkspaceConfig>): Promise<void> {
  const existing = await loadConfig()
  const merged: WorkspaceConfig = { ...existing }
  if (cfg.providers !== undefined) {
    // `cfg.providers` is the AUTHORITATIVE full set (the admin panel always
    // sends every provider it's keeping). Build a fresh map so providers
    // omitted here — i.e. removed in the UI — are actually dropped, instead
    // of surviving via an additive merge (that was the "remove doesn't stick"
    // bug). For each KEPT provider we still fall back to the existing value
    // when a field is absent (notably apiKey, only sent when re-entered).
    const existingProviders = existing.providers ?? {}
    const nextProviders: Record<string, ProviderConfig> = {}
    for (const [name, p] of Object.entries(cfg.providers)) {
      const existingProv = existingProviders[name]
      const incoming = p as any
      // Normalize to canonical models[] format.
      const models: ModelEntry[] = incoming.models?.length > 0
        ? incoming.models.map((m: any) => normalizeModelEntry(m as ModelEntryDisk))
        : existingProv?.models ?? (incoming.model ? [{ id: incoming.model, enabled: true }] : [])
      nextProviders[name] = {
        models,
        baseUrl: incoming.baseUrl ?? existingProv?.baseUrl ?? "",
        ...(incoming.authScheme === "bearer" ? { authScheme: "bearer" as const } : (existingProv?.authScheme ? { authScheme: existingProv.authScheme } : {})),
        ...((typeof incoming.customHeaders === "string" && incoming.customHeaders.trim())
          ? { customHeaders: incoming.customHeaders }
          : (incoming.customHeaders === undefined && existingProv?.customHeaders ? { customHeaders: existingProv.customHeaders } : {})),
        ...(incoming.maxContextTokens ? { maxContextTokens: incoming.maxContextTokens } : (existingProv?.maxContextTokens ? { maxContextTokens: existingProv.maxContextTokens } : {})),
        apiKey: incoming.apiKey || existingProv?.apiKey || "",
        enabled: incoming.enabled !== undefined ? incoming.enabled : (existingProv?.enabled ?? true),
      } as any
    }
    merged.providers = nextProviders
  }
  if (cfg.default !== undefined) merged.default = cfg.default
  if (cfg.knowledge !== undefined) merged.knowledge = cfg.knowledge
  if (cfg.serveDomain !== undefined) merged.serveDomain = cfg.serveDomain
  if (cfg.serveWithPort !== undefined) merged.serveWithPort = cfg.serveWithPort
  if (cfg.serveHttps !== undefined) merged.serveHttps = cfg.serveHttps
  if (cfg.serveDisplayPort !== undefined) merged.serveDisplayPort = cfg.serveDisplayPort
  if (cfg.serveEnabled !== undefined) merged.serveEnabled = cfg.serveEnabled
  if (cfg.serveDynamicEnabled !== undefined) merged.serveDynamicEnabled = cfg.serveDynamicEnabled
  if (cfg.serveDynamicDomain !== undefined) merged.serveDynamicDomain = cfg.serveDynamicDomain
  if (cfg.serveDynamicPortRange !== undefined) merged.serveDynamicPortRange = cfg.serveDynamicPortRange
  if (cfg.serveDynamicUdpEnabled !== undefined) merged.serveDynamicUdpEnabled = cfg.serveDynamicUdpEnabled
  if (cfg.serveDynamicStaticEnabled !== undefined) merged.serveDynamicStaticEnabled = cfg.serveDynamicStaticEnabled
  if (cfg.serveEphemeralEnabled !== undefined) merged.serveEphemeralEnabled = cfg.serveEphemeralEnabled
  if (cfg.serveEphemeralDomain !== undefined) merged.serveEphemeralDomain = cfg.serveEphemeralDomain
  if (cfg.presets !== undefined) merged.presets = cfg.presets
  await writeFile(configPath(), JSON.stringify(merged, null, 2) + "\n")
  cachedWorkspace = null
}
