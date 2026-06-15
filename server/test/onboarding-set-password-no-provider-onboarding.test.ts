/**
 * G-AUTH-02 C1 regression: SSO user can complete set-password via submitOnboarding
 * even when the resolved provider has NO onboarding() method.
 *
 * This is the lockout scenario: the GET path (onboardingView) shows the
 * set-password gate (core-owned, provider-agnostic) but the old POST path
 * (submitOnboarding) bailed early with "no onboarding for this provider" because
 * the provider guard ran BEFORE the gate was processed. That locked out exactly
 * the users this feature must rescue.
 *
 * Isolation pattern: ??= for LOOPAT_HOME; all src/ imports are dynamic (after
 * env assignment); own unique temp dir so it never collides with the sibling
 * onboarding-set-password.test.ts.
 */
import { test, expect, describe } from "bun:test"
import { mkdir, rm } from "node:fs/promises"

// MUST use ??= — a shared LOOPAT_HOME from an earlier test file in a full-suite
// run must not be clobbered.
process.env.LOOPAT_HOME ??= `/tmp/loopat-obpw-noonb-${process.pid}`

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })

// Dynamic imports: execute after the env is set so paths.ts captures the temp dir.
const { createOAuthUser, findUser, verifyPassword } = await import("../src/auth")
const { submitOnboarding, userOnboarding } = await import("../src/loops")
const { setExtensionProvidersForTest, resolveProvider } = await import("../src/providers")

// Replace the extension-provider set with exactly one no-onboarding provider.
// This is deterministic in both isolated and full-suite runs: setExtensionProvidersForTest
// replaces extensionProviderIds in-place and sets extLoaded=true, so no FS rescan
// can clobber the result.
setExtensionProvidersForTest([
  {
    id: "noonb-host",
    label: "No-Onboarding Host",
    gitAuthMode: "https-token" as const,
    async authenticate() { return { login: "noonb-tester" } },
    async ensureRepo() { return { url: "", created: false } },
    async grantAccess() {},
    async listRepos() { return [] },
    // deliberately NO onboarding() method
  },
])

// ── Tests ───────────────────────────────────────────────────────────────────

describe("G-AUTH-02 C1 regression: set-password gate works with no-onboarding provider", () => {
  test("resolved provider has no onboarding method (precondition)", async () => {
    const p = await resolveProvider()
    expect(p?.id).toBe("noonb-host")
    expect(p?.onboarding).toBeUndefined()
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
    // n1 was created above; still has empty hash
    const r = await submitOnboarding("n1", { password: "pw98765" })

    // BEFORE the C1 fix this returns { ok: false, error: "no onboarding for this provider" }
    expect(r.ok).toBe(true)

    const after = await findUser("n1")
    expect(after!.hash).not.toBe("")
    expect(await verifyPassword("pw98765", after!.salt, after!.hash)).toBe(true)
  })
})
