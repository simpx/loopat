/**
 * Profile resolver — CC-native model (post-2026-05 refactor).
 *
 * A "profile" in loopat is a directory under `.loopat/profiles/<name>/`
 * that contains a `.claude/` subdir (the same shape CC's project-tier uses:
 * settings.json + CLAUDE.md + skills/ + agents/). No loopat-invented schema.
 *
 * Profiles can live in two locations (both per-user, never shared between
 * users):
 *   - workspace tier: `<personalKnowledge>/.loopat/profiles/<name>/`
 *     (the user's knowledge repo — typically synced from a team source)
 *   - personal tier:  `personal/<user>/.loopat/profiles/<name>/`
 *     (private to this user; not synced anywhere)
 *
 * When the same name exists in both tiers, the personal tier wins (the user
 * has explicitly overridden the workspace version).
 *
 * On loop spawn, loopat:
 *   1. Determines active profiles (user defaults + CLI flags)
 *   2. Resolves each profile name → tier + .claude/ dir (personal first)
 *   3. Merges team's `.loopat/.claude/` + each active profile's `.claude/`
 *      + personal layer into loop's `.claude/` (handled by compose.ts)
 *   4. Reads merged settings.json's `enabledPlugins` + `extraKnownMarketplaces`
 *      to drive plugin installation (handled by plugin-installer.ts)
 *
 * Merge order in claudeSources: team → workspace-tier profiles (in active
 * order) → personal-tier profiles (in active order) → personal-global → repo.
 *
 * See docs/composition.md.
 */

import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import {
  personalClaudeDir,
  personalLoopatConfigPath,
  personalProfileClaudeDir,
  personalProfilesDir,
  personalVaultDir,
  personalKnowledgeProfileClaudeDir,
  personalKnowledgeProfilesDir,
  personalKnowledgeTeamClaudeDir,
} from "./paths"

/** Which tier a profile was resolved from. */
export type ProfileTier = "workspace" | "personal"

/** One entry in the merged profile list. */
export type ProfileListEntry = { name: string; tier: ProfileTier }

/** personal/<u>/.loopat/config.json fields relevant to profile resolution. */
export type PersonalProfileConfig = {
  default_profiles?: string[]
  default_vault?: string
  prefs?: Record<string, unknown>
}

/** Output of resolveLoopPlan — describes the materialization sources. */
export type LoopPlan = {
  user: string
  /** `.claude/` dirs to merge into the loop's .claude/, in load order
   *  (later sources win on conflicts; team first, profiles in declared order,
   *  personal last). Profile entries also record their resolved tier. */
  claudeSources: Array<{ source: string; dir: string; tier?: ProfileTier }>
  /** Active profile names with their resolved tier (excludes team & personal). */
  profiles: ProfileListEntry[]
  /** Vault selection (from personal config or override). */
  vault?: string
  /** Resolved vault dir on host (if exists). */
  vaultDir?: string
}

export type ResolveInput = {
  user: string
  /** Profiles added via CLI (+name). */
  cliAdded?: string[]
  /** Profiles removed via CLI (-name). */
  cliRemoved?: string[]
  /** Hard override — replaces default_profiles. */
  overrideProfiles?: string[]
  /** Override vault selection. */
  vaultOverride?: string
  /** @deprecated Workdir is the SDK's project tier, read directly via
   *  settingSources='project'. It is NOT merged into the user tier any more
   *  (otherwise edits to workdir/.claude/ would change a frozen loop's
   *  user-tier snapshot, violating principle 1). The field is kept for the
   *  loopat CLI which still bundles workdir into a one-shot compose; remove
   *  once that path is gone. */
  workdir?: string
}

async function readPersonalConfig(user: string): Promise<PersonalProfileConfig> {
  const path = personalLoopatConfigPath(user)
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(await readFile(path, "utf8")) as PersonalProfileConfig
  } catch {
    return {}
  }
}

/**
 * Compute active profile set: (default_profiles ∪ cliAdded) − cliRemoved,
 * with overrideProfiles replacing default_profiles when set. Order preserved:
 * defaults first, then cliAdded. Team-tier is always implicit (handled by
 * compose); no need to include it here.
 */
function computeActiveProfiles(
  cfg: PersonalProfileConfig,
  cliAdded: string[],
  cliRemoved: string[],
  overrideProfiles?: string[],
): string[] {
  const base = overrideProfiles ?? cfg.default_profiles ?? []
  const removed = new Set(cliRemoved)
  const all = [...base, ...cliAdded]
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of all) {
    if (removed.has(p) || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

/**
 * Resolve a profile name to its `.claude/` source dir. Checks the personal
 * tier first so a personal-tier profile with the same name as a workspace
 * one always wins. Returns null when neither tier has a matching `.claude/`.
 */
export function resolveProfileSource(
  user: string,
  name: string,
): { dir: string; tier: ProfileTier } | null {
  const personalCdir = personalProfileClaudeDir(user, name)
  if (existsSync(personalCdir)) return { dir: personalCdir, tier: "personal" }
  const wsCdir = personalKnowledgeProfileClaudeDir(user, name)
  if (existsSync(wsCdir)) return { dir: wsCdir, tier: "workspace" }
  return null
}

/**
 * Main entry: produce a LoopPlan from inputs. Pure / no side effects.
 * Validates that named profiles actually have `.claude/` subdirs in either
 * tier (otherwise they'd be silently invisible).
 */
export async function resolveLoopPlan(input: ResolveInput): Promise<LoopPlan> {
  const { user, cliAdded = [], cliRemoved = [], overrideProfiles, vaultOverride, workdir } = input

  const cfg = await readPersonalConfig(user)
  const activeNames = computeActiveProfiles(cfg, cliAdded, cliRemoved, overrideProfiles)

  // Resolve each active profile to its tier + dir. Throw on miss so a typo
  // in default_profiles surfaces immediately instead of silently dropping.
  const resolvedProfiles: Array<{ name: string; tier: ProfileTier; dir: string }> = []
  for (const name of activeNames) {
    const r = resolveProfileSource(user, name)
    if (!r) {
      throw new Error(
        `profile "${name}" not found in either tier ` +
          `(checked personal: ${personalProfileClaudeDir(user, name)}, ` +
          `workspace: ${personalKnowledgeProfileClaudeDir(user, name)})`,
      )
    }
    resolvedProfiles.push({ name, tier: r.tier, dir: r.dir })
  }

  // Build claudeSources in merge order: team → workspace-tier profiles (in
  // active order) → personal-tier profiles (in active order) → personal-global
  // → repo. Splitting by tier lets a personal-tier profile override settings
  // declared by an earlier workspace-tier profile even when both are listed
  // before each other in default_profiles (per design point B).
  const claudeSources: LoopPlan["claudeSources"] = []
  const teamDir = personalKnowledgeTeamClaudeDir(user)
  if (existsSync(teamDir)) {
    claudeSources.push({ source: "team", dir: teamDir })
  }
  for (const p of resolvedProfiles) {
    if (p.tier === "workspace") {
      claudeSources.push({ source: `profile:${p.name}`, dir: p.dir, tier: "workspace" })
    }
  }
  for (const p of resolvedProfiles) {
    if (p.tier === "personal") {
      claudeSources.push({ source: `profile:${p.name}`, dir: p.dir, tier: "personal" })
    }
  }
  // Personal `.claude/` — global personal layer, after personal-tier profiles.
  // Same CC-native shape as workspace + profile.
  const personalCdir = personalClaudeDir(user)
  if (existsSync(personalCdir)) {
    claudeSources.push({ source: `personal:${user}`, dir: personalCdir })
  }

  // Repo `.claude/` — highest layer. CC project-tier from workdir.
  // Optional; only if workdir is set AND has a .claude/ subdir.
  if (workdir) {
    const repoCdir = join(workdir, ".claude")
    if (existsSync(repoCdir)) {
      claudeSources.push({ source: `repo:${workdir}`, dir: repoCdir })
    }
  }

  const vault = vaultOverride ?? cfg.default_vault
  const vaultDir = vault ? personalVaultDir(user, vault) : undefined

  return {
    user,
    claudeSources,
    profiles: resolvedProfiles.map((p) => ({ name: p.name, tier: p.tier })),
    vault,
    vaultDir: vaultDir && existsSync(vaultDir) ? vaultDir : undefined,
  }
}

/**
 * List a user's available profiles across both tiers, deduped by name with
 * personal winning over workspace on collisions. Each entry carries its
 * resolved tier so callers can render a badge / route to the right edit UI.
 * Sorted by name.
 */
export async function listProfiles(user: string): Promise<ProfileListEntry[]> {
  const byName = new Map<string, ProfileTier>()

  const wsRoot = personalKnowledgeProfilesDir(user)
  if (existsSync(wsRoot)) {
    for (const e of await readdir(wsRoot, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue
      if (!existsSync(personalKnowledgeProfileClaudeDir(user, e.name))) continue
      byName.set(e.name, "workspace")
    }
  }

  // Personal scan runs second; .set() overwrites workspace entries with the
  // same name, implementing the personal-wins rule (design point A).
  const personalRoot = personalProfilesDir(user)
  if (existsSync(personalRoot)) {
    for (const e of await readdir(personalRoot, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue
      if (!existsSync(personalProfileClaudeDir(user, e.name))) continue
      byName.set(e.name, "personal")
    }
  }

  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, tier]) => ({ name, tier }))
}
