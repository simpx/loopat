/**
 * G-AUTH-02: Provider-agnostic "set-password" gate in onboarding.
 *
 * SSO/OAuth users have empty salt+hash after createOAuthUser(). The gate must
 * force them to set a local password BEFORE provider onboarding runs, so they
 * can later use git-crypt export / personal-repo delete (which need a verifiable
 * password). Local users with a real password must pass through unimpeded.
 *
 * Isolation pattern: only bun:test + node: imports above the env line;
 * all src/ imports are dynamic (after the env assignment) so paths.ts captures
 * the temp LOOPAT_HOME at module-eval time rather than production ~/.loopat.
 */
import { test, expect, describe, beforeAll } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

// MUST use ??= — a shared LOOPAT_HOME from an earlier test file in a full-suite
// run must not be clobbered.
process.env.LOOPAT_HOME ??= `/tmp/loopat-obpw-${process.pid}`

const HOME = process.env.LOOPAT_HOME!
await rm(HOME, { recursive: true, force: true })
await mkdir(HOME, { recursive: true })

// Write a trivial extension provider so resolveProvider() finds a provider
// whose onboarding() reports { done: true }. This makes the non-gated path
// deterministic (no network, no real platform logic).
const providerDir = join(HOME, "extensions", "providers")
await mkdir(providerDir, { recursive: true })
await writeFile(
  join(providerDir, "test-host.mjs"),
  `export default {
  id: "test-host",
  label: "Test Host",
  gitAuthMode: "https-token",
  async authenticate() { return { login: "tester" } },
  async ensureRepo() { return { url: "", created: false } },
  async grantAccess() {},
  async listRepos() { return [] },
  async onboarding() { return { done: true } },
}
`,
)

// Dynamic imports: execute after the env is set so paths.ts captures the temp dir.
const { createOAuthUser, createUser, setInitialPassword } = await import("../src/auth")
const { userOnboarding } = await import("../src/loops")

// ── Tests ───────────────────────────────────────────────────────────────────

describe("G-AUTH-02: set-password gate in onboarding", () => {
  test("SSO user with empty hash gets the set-password form", async () => {
    await createOAuthUser({ id: "g1", oauthProvider: "test-host", oauthId: "x1" })
    const view = await userOnboarding("g1")

    expect(view.gated).toBe(true)
    expect(view.done).toBe(false)

    // Narrow: view.done === false means view.show is present
    if (view.done !== false) throw new Error("expected done===false")
    expect(view.show.kind).toBe("form")

    if (view.show.kind !== "form") throw new Error("expected form")
    const fields = view.show.fields
    expect(fields.some((f) => f.action === "set-password")).toBe(true)
    // The first (and only) field must be a password input
    const pwField = fields.find((f) => f.action === "set-password")!
    expect(pwField.type).toBe("password")
  })

  test("SSO user falls through once a password is set", async () => {
    await createOAuthUser({ id: "g2", oauthProvider: "test-host", oauthId: "x2" })
    await setInitialPassword("g2", "pw")
    const view = await userOnboarding("g2")

    // Gate skipped → provider says done:true → onboarding complete
    expect(view.done).toBe(true)
  })

  test("local (non-SSO) user is not gated behind set-password", async () => {
    await createUser({ id: "g3", password: "pw" })
    const view = await userOnboarding("g3")

    // Must NOT be the set-password gate: either done:true (provider done) or a
    // different form (provider step). Either way, asserting "not the gate".
    const isSetPasswordGate =
      !view.done &&
      view.show.kind === "form" &&
      view.show.fields.some((f) => f.action === "set-password")
    expect(isSetPasswordGate).toBe(false)
  })
})
