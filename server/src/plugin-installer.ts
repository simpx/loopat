/**
 * Plugin orchestration on the host. Post-wholesale-bind (2026-05): the inner
 * SDK now resolves enabledPlugins natively because bwrap.ts ro-binds
 * ~/.claude/plugins/ wholesale into the sandbox. So loopat's job here is
 * purely host-side preparation:
 *
 *   1. Make sure every marketplace declared in the loop's merged
 *      `extraKnownMarketplaces` is registered with the host CC.
 *   2. Make sure every spec in `enabledPlugins` is installed in the host CC
 *      cache (otherwise SDK would find an enabled-but-uninstalled spec and
 *      fail to load it).
 *
 * That's it — no path resolution, no return value beyond success/failure. The
 * `plugins:` SDK option is reserved for the loopat-shipped builtin (which
 * lives under LOOPAT_INSTALL_DIR, not in CC's plugin cache).
 *
 * `lookupPluginInstallPath` remains a host-side utility for the slash-command
 * pre-seed (session.ts) and the loop-stats preview (loop-stats.ts).
 */
import { existsSync, statSync } from "node:fs"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { join, resolve as resolvePath } from "node:path"
import { promisify } from "node:util"
import { TEMPLATES_DIR, loopClaudeDir } from "./paths"
import { rewriteInstallPathToSandbox } from "./compose"
import { withSpan } from "./tracer"

const execFileP = promisify(execFile)

/** loopat-shipped builtin plugin (not in CC's plugin cache; passed via SDK option). */
export const BUILTIN_LOOPAT_PLUGIN_PATH = join(TEMPLATES_DIR, "plugins", "loopat")

const USER_CLAUDE_DIR = join(homedir(), ".claude")
const USER_INSTALLED_PLUGINS = join(USER_CLAUDE_DIR, "plugins", "installed_plugins.json")
const USER_KNOWN_MARKETPLACES = join(USER_CLAUDE_DIR, "plugins", "known_marketplaces.json")

type InstalledPluginsFile = {
  version: number
  plugins: Record<string, Array<{ installPath: string; version: string; scope?: string }>>
}
type KnownMarketplacesFile = Record<string, { installLocation?: string; source?: any }>
type MarketplaceCatalog = {
  plugins?: Array<{ name: string; source: string | { source: string; [k: string]: any } }>
}

async function readJsonOpt<T>(path: string): Promise<T | null> {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(await readFile(path, "utf8")) as T
  } catch {
    return null
  }
}

async function runClaude(args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const { stdout, stderr } = await execFileP("claude", args)
    return { ok: true, out: stdout, err: stderr }
  } catch (e: any) {
    return {
      ok: false,
      out: e?.stdout?.toString?.() ?? "",
      err: e?.stderr?.toString?.() ?? e?.message ?? String(e),
    }
  }
}

/**
 * Compare two marketplace sources (from settings.json and from CC's
 * known_marketplaces.json). Used to detect URL/path drift — if a team admin
 * changes the marketplace URL, members' host CC needs to re-register.
 */
export function sourcesMatch(declared: any, existing: any): boolean {
  if (declared === existing) return true
  if (!declared || !existing) return false
  if (typeof declared !== "object" || typeof existing !== "object") return false
  if (declared.source !== existing.source) return false
  switch (declared.source) {
    case "git":
    case "url":
      return declared.url === existing.url
    case "github":
      return (declared.repo ?? declared.repository) === (existing.repo ?? existing.repository)
    case "directory":
      return declared.path === existing.path
    default:
      return JSON.stringify(declared) === JSON.stringify(existing)
  }
}

async function ensureMarketplace(
  name: string,
  addPath: string,
  declaredSource: any,
  km: KnownMarketplacesFile | null,
): Promise<void> {
  const existing = (km?.[name] as any)?.source
  if (existing) {
    if (sourcesMatch(declaredSource, existing)) return
    console.warn(
      `[plugins] marketplace "${name}" source drift; re-registering ` +
      `(was ${JSON.stringify(existing)}, want ${JSON.stringify(declaredSource)})`,
    )
    await runClaude(["plugin", "marketplace", "remove", name])
  }
  const add = await runClaude(["plugin", "marketplace", "add", addPath])
  if (!add.ok) {
    console.warn(`[plugins] failed to register marketplace "${name}": ${add.err}`)
  }
}

async function ensureExtraMarketplaces(
  extras: Record<string, { source?: any }> | undefined,
  loopId: string,
  km: KnownMarketplacesFile | null,
): Promise<void> {
  if (!extras) return
  for (const [name, entry] of Object.entries(extras)) {
    const src = entry?.source as any
    let addPath: string | undefined
    let normalized: any = src
    if (typeof src === "string") {
      addPath = src
      normalized = { source: "github", repo: src }
    } else if (src?.source === "directory" && typeof src.path === "string") {
      addPath = resolvePath(loopClaudeDir(loopId), src.path)
      normalized = { source: "directory", path: addPath }
    } else if (src?.source === "github" && typeof src.repo === "string") {
      addPath = src.repo
      normalized = { source: "github", repo: src.repo }
    } else if ((src?.source === "git" || src?.source === "url") && typeof src.url === "string") {
      addPath = src.url
      normalized = { source: src.source, url: src.url }
    }
    if (!addPath) {
      console.warn(`[plugins] extraKnownMarketplaces["${name}"]: unsupported source shape, skip`)
      continue
    }
    await ensureMarketplace(name, addPath, normalized, km)
  }
}

/**
 * Install + version-pin check.
 *
 * `lockedVersions` maps spec → required version label, sourced from the loop's
 * snapshot installed_plugins.json (compose merged it from team/profile/personal
 * tiers). When provided we check the host already has that exact version in
 * its CC cache; if not, run `claude plugin install` and verify the resulting
 * version matches.
 *
 * Mismatch is loud-failure (option a — see docs/composition.md). The recovery
 * is for the user to either restore the pinned version manually (e.g. via
 * marketplace clone checkout dance) or for admin to bump the team lock.
 * Option b (loopat does the checkout dance automatically) is a future add.
 *
 * When `lockedVersions[spec]` is null/undefined: no version pin → fall back to
 * the old "install if missing" behavior.
 */
async function ensurePluginsInstalled(
  specs: string[],
  ip: InstalledPluginsFile | null,
  lockedVersions: Record<string, string | undefined>,
): Promise<void> {
  if (specs.length === 0) return
  const installedKeys = new Set(Object.keys(ip?.plugins ?? {}))
  for (const spec of specs) {
    const wantVersion = lockedVersions[spec]
    const hostEntry = ip?.plugins?.[spec]?.[0]
    const hostVersion = hostEntry?.version

    if (wantVersion && hostVersion === wantVersion) continue  // pinned + matches
    if (!wantVersion && installedKeys.has(spec)) continue     // not pinned + installed

    const r = await runClaude(["plugin", "install", spec, "--scope=user"])
    if (!r.ok) {
      console.warn(`[plugins] install failed for "${spec}": ${r.err.trim().split("\n").slice(-2).join(" | ")}`)
      continue
    }

    // Verify post-install version matches the pin, if there is one.
    if (wantVersion) {
      const ip2 = await readJsonOpt<InstalledPluginsFile>(USER_INSTALLED_PLUGINS)
      const got = ip2?.plugins?.[spec]?.[0]?.version
      if (got !== wantVersion) {
        throw new Error(
          `[plugins] version mismatch for "${spec}": loop pinned "${wantVersion}", ` +
          `host installed "${got ?? "<unknown>"}".  CC's marketplace clone has likely ` +
          `advanced past the pinned version. Options:\n` +
          `  1. Admin: bump the team lock — set this spec's version to "${got ?? "<new>"}" ` +
          `in knowledge/.loopat/.claude/plugins/installed_plugins.json + git push knowledge.\n` +
          `  2. Member: restore the pinned version manually — checkout marketplace at the ` +
          `pinned gitCommitSha, run \`claude plugin install ${spec}\`, then checkout master.`,
        )
      }
    }
  }
}

/**
 * Mtime cache on loops/<id>/.claude/settings.json — we only re-run marketplace
 * registration + install when compose actually rewrote settings.
 */
type EnsureCacheEntry = { mtime: number }
const ensureCache = new Map<string, EnsureCacheEntry>()

/**
 * Fill the per-loop installed_plugins.json with entries for enabled specs that
 * NO tier pinned. compose only emits a per-loop ledger for tiers that ship one
 * (see compose.ts §6): a profile declaring just `enabledPlugins` +
 * `extraKnownMarketplaces` ships no ledger → compose writes nothing → the
 * in-container CC has no entry pointing at the body. Without such an entry,
 * url/aone-source plugins are silently dropped: their marketplace is a single
 * catalog FILE with no clone-fallback, so the body lives ONLY in CC's cache and
 * is reachable only via a re-anchored installPath.
 *
 * Runs AFTER ensurePluginsInstalled, which guarantees every enabled spec is now
 * installed in the HOST cache (~/.claude/plugins/cache/<market>/<name>/<ver>/).
 * We copy that host ledger entry into the per-loop ledger, re-anchoring its
 * installPath from the host prefix (…/.claude/plugins) to the container's
 * RO-bind plugins root (/home/loopat/.claude/plugins — the SAME cache the
 * container sees). Both git and url bodies then resolve uniformly from cache.
 *
 * ADDITIVE ONLY: specs already present in the per-loop ledger (tier-pinned via
 * compose) are left untouched, preserving the creation-time version freeze.
 * Unpinned specs already float on the host version by design (ensurePluginsInstalled
 * has no lock for them), so mirroring the current host version here is consistent.
 */
async function fillPerLoopLedgerFromHostCache(
  loopId: string,
  enabled: string[],
  hostIp: InstalledPluginsFile | null,
): Promise<void> {
  if (enabled.length === 0 || !hostIp?.plugins) return

  const lockPath = join(loopClaudeDir(loopId), "plugins", "installed_plugins.json")
  const existing = await readJsonOpt<InstalledPluginsFile>(lockPath)
  const loopLedger: { version: number; plugins: Record<string, any[]> } = {
    version: existing?.version ?? hostIp.version ?? 1,
    plugins: { ...(existing?.plugins ?? {}) },
  }

  let changed = false
  for (const spec of enabled) {
    if (loopLedger.plugins[spec]) continue // tier already pinned it — don't touch
    const hostEntries = hostIp.plugins[spec]
    if (!hostEntries || hostEntries.length === 0) continue // host cache lacks it (install failed) — skip
    loopLedger.plugins[spec] = hostEntries.map((e) =>
      e && typeof e === "object" && "installPath" in e
        ? { ...e, installPath: rewriteInstallPathToSandbox((e as { installPath: unknown }).installPath) }
        : e,
    )
    changed = true
  }

  if (!changed) return
  await mkdir(join(loopClaudeDir(loopId), "plugins"), { recursive: true })
  await writeFile(lockPath, JSON.stringify(loopLedger, null, 2))
}

/**
 * Idempotently ensure the host CC has every marketplace + enabled plugin
 * installed that the loop's merged settings.json declares. No return value —
 * the inner SDK resolves enabledPlugins natively at spawn time (via the
 * wholesale ~/.claude/plugins/ bind in bwrap.ts).
 */
export async function ensureLoopPluginsInstalled(loopId: string): Promise<void> {
  return withSpan("ensureLoopPluginsInstalled", async (span) => {
  span.setAttribute("loop.id", loopId.slice(0, 8))
  const settingsPath = join(loopClaudeDir(loopId), "settings.json")
  const mtime = existsSync(settingsPath) ? statSync(settingsPath).mtimeMs : 0

  const cached = ensureCache.get(loopId)
  if (cached && cached.mtime === mtime) return

  const settings = await readJsonOpt<{
    enabledPlugins?: Record<string, boolean>
    extraKnownMarketplaces?: Record<string, { source?: any }>
  }>(settingsPath)

  const enabled = Object.entries(settings?.enabledPlugins ?? {})
    .filter(([_, v]) => v)
    .map(([k]) => k)

  if (enabled.length === 0 && !settings?.extraKnownMarketplaces) {
    ensureCache.set(loopId, { mtime })
    return
  }

  const km = await readJsonOpt<KnownMarketplacesFile>(USER_KNOWN_MARKETPLACES)
  const ip = await readJsonOpt<InstalledPluginsFile>(USER_INSTALLED_PLUGINS)

  // Read the loop's plugin version lock (compose's merged installed_plugins.json
  // snapshot). When present, ensurePluginsInstalled enforces the pinned
  // version per spec; otherwise it falls back to "install if missing".
  const lockPath = join(loopClaudeDir(loopId), "plugins", "installed_plugins.json")
  const lock = await readJsonOpt<InstalledPluginsFile>(lockPath)
  const lockedVersions: Record<string, string | undefined> = {}
  for (const [spec, entries] of Object.entries(lock?.plugins ?? {})) {
    lockedVersions[spec] = entries[0]?.version
  }

  await ensureExtraMarketplaces(settings?.extraKnownMarketplaces, loopId, km)
  await ensurePluginsInstalled(enabled, ip, lockedVersions)

  // ensurePluginsInstalled just guaranteed every enabled spec is installed in
  // the HOST cache — re-read the ledger so freshly-installed specs carry their
  // installPath, then fill the per-loop ledger for any spec no tier pinned so
  // the in-container CC can resolve url/aone bodies from cache (git already
  // self-installs via clone, but pointing it at cache too keeps resolution
  // uniform — see fillPerLoopLedgerFromHostCache).
  const ipAfterInstall = await readJsonOpt<InstalledPluginsFile>(USER_INSTALLED_PLUGINS)
  await fillPerLoopLedgerFromHostCache(loopId, enabled, ipAfterInstall)

  ensureCache.set(loopId, { mtime })
  }) // end withSpan
}

/**
 * Resolve a `name@marketplace` spec to a host path (best-effort, no install
 * side-effect). Used by:
 *   - session.ts: pre-seed plugin slash-commands before CC's init payload
 *   - loop-stats.ts: count plugin contributions for the NewLoopDialog preview
 *
 * Prefers the marketplace's local source dir (preserves symlinks); falls back
 * to the CC cache installPath. Returns null if not installed.
 *
 * `loopId` (optional): when provided, also checks the loop's own
 * `known_marketplaces.json` as a fallback. This is needed because
 * `claude plugin marketplace add` for directory-type sources may write
 * the marketplace entry into the loop's .claude/ (via bwrap bind) rather
 * than the host-level ~/.claude/plugins/.
 */
export async function lookupPluginInstallPath(spec: string, loopId?: string): Promise<string | null> {
  const ip = await readJsonOpt<InstalledPluginsFile>(USER_INSTALLED_PLUGINS)
  let km = await readJsonOpt<KnownMarketplacesFile>(USER_KNOWN_MARKETPLACES)

  // Fallback: read the loop's own known_marketplaces.json when host-level is missing
  if (!km && loopId) {
    km = await readJsonOpt<KnownMarketplacesFile>(
      join(loopClaudeDir(loopId), "plugins", "known_marketplaces.json"),
    )
  }

  if (!ip) return null
  const entry = ip.plugins?.[spec]?.[0]
  if (!entry?.installPath) return null

  const atIdx = spec.lastIndexOf("@")
  if (atIdx >= 0) {
    const pluginName = spec.slice(0, atIdx)
    const marketName = spec.slice(atIdx + 1)
    const market = km?.[marketName]
    if (market?.installLocation) {
      // git 源：installLocation 是目录，catalog 在 <dir>/.claude-plugin/marketplace.json，
      //         plugins[].source="./subdir" 指向目录内自带的 plugin 本体（自洽，不依赖 installPath）。
      // url/npm 源：installLocation 是单个 catalog 文件，plugin 本体在 cache/ 下，
      //         catalog 里 source 是 {npm}/{git} 对象而非 "./" 字符串 → 无目录内本体 → 回落 installPath。
      // 注意：本函数返回的都是「宿主原生」路径，仅供宿主侧 slash 命令预置使用（session.ts），
      //       不在容器内运行。容器内插件解析读的是 per-loop installed_plugins.json，其 installPath
      //       已在 compose 阶段重锚到沙箱根（compose.ts rewriteInstallPathToSandbox），两者互不影响。
      const locIsFile = existsSync(market.installLocation) && statSync(market.installLocation).isFile()
      const catalogPath = locIsFile
        ? market.installLocation
        : join(market.installLocation, ".claude-plugin", "marketplace.json")
      const catalog = await readJsonOpt<MarketplaceCatalog>(catalogPath)
      const cat = catalog?.plugins?.find((p) => p.name === pluginName)
      const src = typeof cat?.source === "string" ? cat.source : null
      if (src?.startsWith("./")) {
        // 仅 git 源（相对路径）在市场目录内有本体
        const p = join(market.installLocation, src)
        if (existsSync(p)) return p
      }
    }
  }

  return existsSync(entry.installPath) ? entry.installPath : null
}
