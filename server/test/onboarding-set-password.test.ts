/**
 * G-AUTH-02 / G-AUTH-03: Provider-agnostic "set-password" gate in onboarding.
 *
 * SSO/OAuth users have empty salt+hash after createOAuthUser(). The gate must
 * force them to set a local password BEFORE provider onboarding runs, so they
 * can later use git-crypt export / personal-repo delete (which need a verifiable
 * password). Local users with a real password must pass through unimpeded.
 *
 * These tests assert ONLY provider-agnostic behavior — whether the returned view
 * IS / IS NOT the core set-password gate. The gate returns before provider
 * resolution, and the C1 fix lets set-password submit without depending on the
 * provider, so no git-host provider needs to be set up; the tests stay
 * deterministic in both isolated and full `bun test` runs (they fall through to
 * the built-in github provider, whose onboarding() is pure and never yields a
 * set-password form). The no-onboarding-provider edge is covered separately in
 * onboarding-set-password-no-provider-onboarding.test.ts.
 *
 * Isolation pattern: only bun:test + node: imports above the env line; all src/
 * imports are dynamic (after the env assignment) so paths.ts captures the temp
 * LOOPAT_HOME at module-eval time rather than production ~/.loopat.
 */
import { test, expect, describe } from "bun:test"
import { mkdir, rm } from "node:fs/promises"

// MUST use ??= — a shared LOOPAT_HOME from an earlier test file in a full-suite
// run must not be clobbered.
process.env.LOOPAT_HOME ??= `/tmp/loopat-obpw-${process.pid}`

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })

// Dynamic imports: execute after the env is set so paths.ts captures the temp dir.
const { createOAuthUser, createUser, setInitialPassword, findUser, verifyPassword } = await import("../src/auth")
const { userOnboarding, submitOnboarding } = await import("../src/loops")

// The set-password gate is the ONLY onboarding form whose field carries
// action === "set-password" (git-host.ts: "Not used by providers"). Checking for
// it is provider-agnostic.
function isSetPasswordGate(view: Awaited<ReturnType<typeof userOnboarding>>): boolean {
  return (
    !view.done &&
    view.show.kind === "form" &&
    view.show.fields.some((f) => f.action === "set-password")
  )
}

describe("G-AUTH-02: set-password gate in onboarding", () => {
  test("SSO user with empty hash gets the set-password form", async () => {
    await createOAuthUser({ id: "g1", oauthProvider: "ext-sso", oauthId: "x1" })
    const view = await userOnboarding("g1")

    expect(view.gated).toBe(true)
    expect(view.done).toBe(false)

    // Narrow: view.done === false means view.show is present
    if (view.done !== false) throw new Error("expected done===false")
    expect(view.show.kind).toBe("form")

    if (view.show.kind !== "form") throw new Error("expected form")
    const fields = view.show.fields
    expect(fields.some((f) => f.action === "set-password")).toBe(true)
    // The set-password field must be a password input
    const pwField = fields.find((f) => f.action === "set-password")!
    expect(pwField.type).toBe("password")
  })

  test("SSO user is no longer gated once a password is set", async () => {
    await createOAuthUser({ id: "g2", oauthProvider: "ext-sso", oauthId: "x2" })
    await setInitialPassword("g2", "pw")
    const view = await userOnboarding("g2")

    // hash is now non-empty → the step-0 gate condition no longer matches, so
    // onboarding falls through to the provider; it must NOT be the gate anymore.
    expect(isSetPasswordGate(view)).toBe(false)
  })

  test("local (non-SSO) user is not gated behind set-password", async () => {
    await createUser({ id: "g3", password: "pw" })
    const view = await userOnboarding("g3")

    // No oauthProvider → the gate condition never matches.
    expect(isSetPasswordGate(view)).toBe(false)
  })
})

describe("G-AUTH-03: submitOnboarding set-password action", () => {
  test("submitOnboarding set-password sets a verifiable hash and clears the gate", async () => {
    await createOAuthUser({ id: "g4", oauthProvider: "ext-sso", oauthId: "x4" })
    const r = await submitOnboarding("g4", { password: "pw12345" })

    expect(r.ok).toBe(true)

    const after = await findUser("g4")
    expect(after!.hash).not.toBe("")
    // Prove it's stored correctly (usable), not just non-empty.
    expect(await verifyPassword("pw12345", after!.salt, after!.hash)).toBe(true)
    expect(await verifyPassword("wrong", after!.salt, after!.hash)).toBe(false)

    // Gate cleared → the next view is no longer the set-password form.
    if (r.ok) expect(isSetPasswordGate(r.next)).toBe(false)
  })

  test("submitOnboarding rejects a blank password (stays gated)", async () => {
    await createOAuthUser({ id: "g5", oauthProvider: "ext-sso", oauthId: "x5" })
    const r = await submitOnboarding("g5", { password: "   " })

    // Blank value is trimmed to "" and skipped — no password set, user stays gated.
    expect(r.ok).toBe(true)
    if (r.ok) expect(isSetPasswordGate(r.next)).toBe(true)

    const after = await findUser("g5")
    expect(after!.hash).toBe("")
  })
})
