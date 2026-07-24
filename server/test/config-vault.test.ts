/**
 * L1: pure-function tests for config.ts vault-aware pieces:
 * expandVars / providerEnvVarName / describeApiKeyRef / writeVaultEnv /
 * deleteVaultEnv / loadPersonalConfig (with ${VAR} resolution).
 */
import { test, expect, describe, beforeAll, afterAll, beforeEach } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

process.env.LOOPAT_HOME ??= `/tmp/loopat-config-l1-${process.pid}`

const {
  expandVars,
  providerEnvVarName,
  describeApiKeyRef,
  writeVaultEnv,
  deleteVaultEnv,
  writeVaultMount,
  deleteVaultMount,
  listVaultMounts,
  loadPersonalConfig,
  invalidatePersonalConfigForLoop,
  clearPersonalCache,
} = await import("../src/config")
const {
  LOOPAT_HOME,
  personalLoopatDir,
  personalLoopatConfigPath,
  personalVaultEnvsDir,
  personalVaultEnvPath,
  personalVaultMountsHomeDir,
} = await import("../src/paths")

const USER = "alice"

async function resetUser() {
  await rm(LOOPAT_HOME, { recursive: true, force: true })
  await mkdir(personalLoopatDir(USER), { recursive: true })
  clearPersonalCache(USER)
}

beforeAll(resetUser)
afterAll(async () => { await rm(LOOPAT_HOME, { recursive: true, force: true }) })

describe("expandVars", () => {
  test("substitutes single ${VAR}", () => {
    expect(expandVars("${X}", { X: "hello" })).toBe("hello")
  })
  test("substitutes multiple ${VAR} in one string", () => {
    expect(expandVars("a${X}b${Y}c", { X: "1", Y: "2" })).toBe("a1b2c")
  })
  test("unknown vars resolve to empty string", () => {
    expect(expandVars("${MISSING}", {})).toBe("")
    expect(expandVars("pre${MISSING}post", {})).toBe("prepost")
  })
  test("literal string without $ passes through unchanged", () => {
    expect(expandVars("plain literal", { X: "ignored" })).toBe("plain literal")
  })
  test("empty input → empty output", () => {
    expect(expandVars("", { X: "v" })).toBe("")
  })
  test("does not substitute malformed refs", () => {
    expect(expandVars("$X", { X: "v" })).toBe("$X")          // missing braces
    expect(expandVars("${1BAD}", { "1BAD": "v" })).toBe("${1BAD}")  // var name must start with letter
  })
})

describe("providerEnvVarName", () => {
  test("uppercases simple name + _API_KEY suffix", () => {
    expect(providerEnvVarName("anthropic")).toBe("ANTHROPIC_API_KEY")
    expect(providerEnvVarName("Anthropic")).toBe("ANTHROPIC_API_KEY")
  })
  test("normalizes non-alphanumeric to underscore", () => {
    expect(providerEnvVarName("deep-seek")).toBe("DEEP_SEEK_API_KEY")
    expect(providerEnvVarName("My Provider")).toBe("MY_PROVIDER_API_KEY")
    expect(providerEnvVarName("foo.bar")).toBe("FOO_BAR_API_KEY")
  })
  test("trims leading/trailing underscores from sanitized portion", () => {
    expect(providerEnvVarName("-foo-")).toBe("FOO_API_KEY")
  })
  test("falls back to PROVIDER for all-junk names", () => {
    expect(providerEnvVarName("---")).toBe("PROVIDER_API_KEY")
  })
})

describe("describeApiKeyRef", () => {
  beforeEach(resetUser)

  test("empty / undefined → kind=empty exists=false", () => {
    expect(describeApiKeyRef(undefined, USER).kind).toBe("empty")
    expect(describeApiKeyRef("", USER).kind).toBe("empty")
    expect(describeApiKeyRef(undefined, USER).exists).toBe(false)
  })

  test("literal string (no ${...}) → kind=literal exists=true", () => {
    const d = describeApiKeyRef("sk-literal", USER)
    expect(d.kind).toBe("literal")
    expect(d.exists).toBe(true)
  })

  test("single ${VAR} → kind=var, exists tracks file presence", async () => {
    const d1 = describeApiKeyRef("${MY_KEY}", USER)
    expect(d1.kind).toBe("var")
    expect(d1.varName).toBe("MY_KEY")
    expect(d1.exists).toBe(false)
    expect(d1.path).toContain("envs/MY_KEY")

    // Once the file is written, exists flips true.
    await writeVaultEnv(USER, "default", "MY_KEY", "value")
    const d2 = describeApiKeyRef("${MY_KEY}", USER)
    expect(d2.exists).toBe(true)
  })

  test("mixed template (literal+ref or multi-ref) → kind=mixed", () => {
    expect(describeApiKeyRef("Bearer ${X}", USER).kind).toBe("mixed")
    expect(describeApiKeyRef("${X}${Y}", USER).kind).toBe("mixed")
  })
})

describe("writeVaultEnv / deleteVaultEnv", () => {
  beforeEach(resetUser)

  test("writes value to envs/<name> with trailing newline + creates parent", async () => {
    const r = await writeVaultEnv(USER, "default", "FOO", "bar")
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error("type narrowing")
    expect(existsSync(r.path)).toBe(true)
    const contents = await Bun.file(r.path).text()
    expect(contents).toBe("bar\n")
  })

  test("rejects invalid env name", async () => {
    const r = await writeVaultEnv(USER, "default", "bad-name", "v")
    expect(r.ok).toBe(false)
  })

  test("delete removes the file; deleting missing is a no-op", async () => {
    await writeVaultEnv(USER, "default", "TEMP", "x")
    expect(existsSync(personalVaultEnvPath(USER, "default", "TEMP"))).toBe(true)
    await deleteVaultEnv(USER, "default", "TEMP")
    expect(existsSync(personalVaultEnvPath(USER, "default", "TEMP"))).toBe(false)
    // again — no throw
    await deleteVaultEnv(USER, "default", "TEMP")
  })

  test("ignores invalid names on delete (no-op, no throw)", async () => {
    await deleteVaultEnv(USER, "default", "bad-name")  // must not throw
  })
})

describe("writeVaultMount / deleteVaultMount / listVaultMounts", () => {
  beforeEach(resetUser)

  test("writes file under mounts/home/<rel> and creates parent dirs", async () => {
    const r = await writeVaultMount(USER, "default", ".config/foo/bar.toml", "hello\n")
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error("type narrowing")
    expect(r.path).toBe(join(personalVaultMountsHomeDir(USER, "default"), ".config/foo/bar.toml"))
    expect(existsSync(r.path)).toBe(true)
    expect(await Bun.file(r.path).text()).toBe("hello\n")
  })

  test("writes raw bytes (base64-decoded content) verbatim", async () => {
    const bytes = Buffer.from("secret=abc\n", "utf8")
    const r = await writeVaultMount(USER, "default", ".npmrc", bytes)
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error("type narrowing")
    expect(await Bun.file(r.path).text()).toBe("secret=abc\n")
  })

  test("rejects path traversal (.. segments)", async () => {
    for (const bad of ["../escape", "../../etc/passwd", "a/../../b", "..", "./.."]) {
      const r = await writeVaultMount(USER, "default", bad, "x")
      expect(r.ok).toBe(false)
    }
  })

  test("strips leading slashes to a safe relative path", async () => {
    const r = await writeVaultMount(USER, "default", "/.netrc", "machine x\n")
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error("type narrowing")
    expect(r.path).toBe(join(personalVaultMountsHomeDir(USER, "default"), ".netrc"))
  })

  test("list returns relative paths (recursive, sorted); delete removes", async () => {
    await writeVaultMount(USER, "default", ".npmrc", "a")
    await writeVaultMount(USER, "default", ".config/x.toml", "b")
    const mounts = await listVaultMounts(USER, "default")
    expect(mounts).toEqual([".config/x.toml", ".npmrc"])

    const d = await deleteVaultMount(USER, "default", ".npmrc")
    expect(d.ok).toBe(true)
    expect(await listVaultMounts(USER, "default")).toEqual([".config/x.toml"])

    // deleting missing is a no-op (ok), invalid path rejected
    expect((await deleteVaultMount(USER, "default", ".npmrc")).ok).toBe(true)
    expect((await deleteVaultMount(USER, "default", "../x")).ok).toBe(false)
  })

  test("list on a vault with no mounts dir → empty array", async () => {
    expect(await listVaultMounts(USER, "default")).toEqual([])
  })

  // G-VAULT-02 (path-escape hardening): normalizeMountRel does string-only
  // checks and can't see a pre-existing symlink under mounts/home/ pointing
  // outside the vault. The realpath containment guard must reject writes/deletes
  // that would resolve outside the vault through such a symlink.
  test("rejects write through a symlink that escapes the vault (realpath guard)", async () => {
    const mountsBase = personalVaultMountsHomeDir(USER, "default")
    await mkdir(mountsBase, { recursive: true })
    // An attacker-controlled external dir, and a symlink inside the vault that
    // points at it. A string-level check can't catch this — only realpath can.
    const external = await mkdtemp(join(tmpdir(), "loopat-escape-"))
    try {
      await symlink(external, join(mountsBase, "evil"))

      // Writing "through" the symlink would land at <external>/x outside the vault.
      const w = await writeVaultMount(USER, "default", "evil/x", "pwned")
      expect(w.ok).toBe(false)
      // The file must NOT have been written outside the vault.
      expect(existsSync(join(external, "x"))).toBe(false)

      // Delete through the same symlink is rejected too.
      const d = await deleteVaultMount(USER, "default", "evil/x")
      expect(d.ok).toBe(false)
    } finally {
      await rm(external, { recursive: true, force: true })
    }
  })

  // Positive control: a normal write within the vault still succeeds.
  test("allows a normal write within the vault (realpath guard does not over-block)", async () => {
    const r = await writeVaultMount(USER, "default", ".config/ok.toml", "data")
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error("type narrowing")
    expect(existsSync(r.path)).toBe(true)
  })
})

describe("loadPersonalConfig — ${VAR} resolution in provider.apiKey", () => {
  beforeEach(resetUser)

  async function writeConfig(disk: any) {
    await mkdir(personalLoopatDir(USER), { recursive: true })
    await writeFile(personalLoopatConfigPath(USER), JSON.stringify(disk, null, 2))
  }

  test("provider apiKey ${VAR} resolves from vault envs", async () => {
    await writeVaultEnv(USER, "default", "ANTHROPIC_API_KEY", "sk-secret-xyz")
    await writeConfig({
      providers: {
        default: "anthropic",
        anthropic: {
          baseUrl: "https://anthropic.example.com",
          model: "claude-opus-4-7",
          apiKey: "${ANTHROPIC_API_KEY}",
        },
      },
    })
    const cfg = await loadPersonalConfig(USER, "default")
    expect(cfg.providers.anthropic.apiKey).toBe("sk-secret-xyz")
    expect(cfg.vaultEnvs.ANTHROPIC_API_KEY).toBe("sk-secret-xyz")
  })

  test("direct env edits stay cached until the next loop refresh", async () => {
    await writeVaultEnv(USER, "default", "ANTHROPIC_API_KEY", "sk-old")
    await writeConfig({
      providers: {
        default: "anthropic",
        anthropic: { apiKey: "${ANTHROPIC_API_KEY}" },
      },
    })

    expect((await loadPersonalConfig(USER)).vaultEnvs.ANTHROPIC_API_KEY).toBe("sk-old")

    // Simulate editing an existing env file in the personal repository,
    // bypassing writeVaultEnv() and its explicit cache invalidation.
    await writeFile(personalVaultEnvPath(USER, "default", "ANTHROPIC_API_KEY"), "sk-new\n")

    expect((await loadPersonalConfig(USER)).vaultEnvs.ANTHROPIC_API_KEY).toBe("sk-old")

    invalidatePersonalConfigForLoop(USER)
    const refreshed = await loadPersonalConfig(USER)
    expect(refreshed.vaultEnvs.ANTHROPIC_API_KEY).toBe("sk-new")
    expect(refreshed.providers.anthropic.apiKey).toBe("sk-new")
  })

  test("missing ${VAR} resolves to empty string (provider effectively disabled)", async () => {
    await writeConfig({
      providers: {
        default: "anthropic",
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          model: "x",
          apiKey: "${NOT_SET_ANYWHERE}",
        },
      },
    })
    const cfg = await loadPersonalConfig(USER, "default")
    expect(cfg.providers.anthropic.apiKey).toBe("")
  })

  test("literal apiKey (no ${...}) passes through unchanged", async () => {
    await writeConfig({
      providers: {
        default: "anthropic",
        anthropic: { baseUrl: "x", model: "y", apiKey: "sk-literal-abc" },
      },
    })
    const cfg = await loadPersonalConfig(USER, "default")
    expect(cfg.providers.anthropic.apiKey).toBe("sk-literal-abc")
  })

  test("tier/agent models pass through provider config unchanged", async () => {
    await writeConfig({
      providers: {
        default: "idealab/claude-opus-4-6",
        idealab: {
          baseUrl: "https://idealab.example.com/api/anthropic",
          apiKey: "sk-literal-abc",
          models: [{ id: "claude-opus-4-6", maxContextTokens: 1000000 }],
          sonnet_model: "claude-opus-4-6",
          haiku_model: "claude-opus-4-6",
          agent_model: "claude-opus-4-6",
        },
      },
    })
    const cfg = await loadPersonalConfig(USER, "default")
    expect(cfg.default).toBe("idealab/claude-opus-4-6")
    expect(cfg.providers.idealab.sonnet_model).toBe("claude-opus-4-6")
    expect(cfg.providers.idealab.haiku_model).toBe("claude-opus-4-6")
    expect(cfg.providers.idealab.agent_model).toBe("claude-opus-4-6")
    expect(cfg.providers.idealab.opus_model).toBeUndefined()
  })

  test("vaultEnvs exposes the loaded env map on cfg", async () => {
    await writeVaultEnv(USER, "default", "A_KEY", "av")
    await writeVaultEnv(USER, "default", "B_KEY", "bv")
    await writeConfig({ providers: { default: "x", x: { baseUrl: "u", model: "m" } } })
    const cfg = await loadPersonalConfig(USER, "default")
    expect(cfg.vaultEnvs).toMatchObject({ A_KEY: "av", B_KEY: "bv" })
  })

  test("missing config.json → in-memory template (no write)", async () => {
    await rm(personalLoopatConfigPath(USER), { force: true })
    const cfg = await loadPersonalConfig(USER, "default")
    expect(cfg.providers).toBeDefined()
    expect(existsSync(personalLoopatConfigPath(USER))).toBe(false)
  })
})
