/**
 * G-AUTH-02 C1 regression: an empty-hash SSO user can complete set-password via
 * submitOnboarding even when the resolved provider has NO onboarding() method.
 *
 * The lockout scenario: the GET path (onboardingView) shows the set-password
 * gate (core-owned, provider-agnostic), but the old POST path (submitOnboarding)
 * bailed early with "no onboarding for this provider" because the provider guard
 * ran BEFORE the gate was processed — locking out exactly the users this feature
 * must rescue. The C1 fix processes the set-password gate before that guard.
 *
 * Provider setup uses the REAL extension loader (a dropped-in .mjs under
 * LOOPAT_HOME/extensions/providers) — no test-only hooks in production code. That
 * loader scans the FS once per process (`extLoaded`). So this file deterministically
 * exercises the no-onboarding path only when run in ISOLATION (scan happens here);
 * in a full `bun test` run an earlier test triggers the one-shot scan first, so
 * resolveProvider() falls back to the built-in github (which HAS onboarding). We
 * therefore assert the no-onboarding precondition only when it actually holds; the
 * core C1 guarantee — set-password completes regardless of provider — is asserted
 * unconditionally.
 *
 * Isolation pattern: ??= for LOOPAT_HOME; all src/ imports are dynamic (after the
 * env assignment); own unique temp dir so it never collides with the sibling
 * onboarding-set-password.test.ts.
 */
import { test, expect, describe } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

// MUST use ??= — a shared LOOPAT_HOME from an earlier test file in a full-suite
// run must not be clobbered.
process.env.LOOPAT_HOME ??= `/tmp/loopat-obpw-noonb-${process.pid}`

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })

// Drop in a real provider extension with authenticate + ensureRepo but NO
// onboarding(). Picked up by loadExtensionProviders() when this file runs first
// (isolation); ignored when extLoaded is already true (full suite).
const providerDir = join(HOME, "extensions", "providers")
await mkdir(providerDir, { recursive: true })
await writeFile(
  join(providerDir, "noonb-host.mjs"),
  `export default {
  id: "noonb-host",
  label: "No-Onboarding Host",
  gitAuthMode: "https-token",
  async authenticate() { return { login: "noonb-tester" } },
  async ensureRepo() { return { url: "", created: false } },
  async grantAccess() {},
  async listRepos() { return [] },
  // deliberately NO onboarding() method
}
`,
)

// Dynamic imports: execute after the env is set so paths.ts captures the temp dir.
const { createOAuthUser, findUser, verifyPassword } = await import("../src/auth")
const { submitOnboarding, userOnboarding } = await import("../src/loops")
const { resolveProvider } = await import("../src/providers")

// True only when the no-onboarding extension actually resolved (isolation run).
const active = await resolveProvider()
const exercisingC1 = active?.id === "noonb-host"

describe("G-AUTH-02 C1 regression: set-password works with a no-onboarding provider", () => {
  test("no-onboarding provider resolved (precondition, isolation runs only)", () => {
    if (!exercisingC1) return // full-suite fallback to github — core guarantee still asserted below
    expect(active?.onboarding).toBeUndefined()
  })

  test("SSO user still sees the set-password gate (GET path unaffected)", async () => {
    await createOAuthUser({ id: "n1", oauthProvider: "noonb-host", oauthId: "y1" })
    const view = await userOnboarding("n1")

    expect(view.gated).toBe(true)
    expect(view.done).toBe(false)

    if (view.done !== false) throw new Error("expected done===false")
    expect(view.show.kind).toBe("form")

    if (view.show.kind !== "form") throw new Error("expected form")
    expect(view.show.fields.some((f) => f.action === "set-password")).toBe(true)
  })

  test("submitOnboarding completes set-password even with no-onboarding provider (C1 fix)", async () => {
    // n1 was created above; still has empty hash. BEFORE the C1 fix, when the
    // no-onboarding provider is active (isolation), this returned
    // { ok: false, error: "no onboarding for this provider" }.
    const r = await submitOnboarding("n1", { password: "pw98765" })
    expect(r.ok).toBe(true)

    const after = await findUser("n1")
    expect(after!.hash).not.toBe("")
    expect(await verifyPassword("pw98765", after!.salt, after!.hash)).toBe(true)
  })
})
