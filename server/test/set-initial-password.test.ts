// G-AUTH-01: SSO (empty-hash) users can set a one-time local password; the
// primitive refuses local users and already-passworded SSO users.
import { test, expect } from "bun:test"

// usersPath() reads LOOPAT_HOME lazily per call, so setting it here (before any
// auth call) is sufficient even though ESM hoists the import below.
process.env.LOOPAT_HOME = `/tmp/loopat-setpw-${process.pid}`

import {
  createOAuthUser,
  createUser,
  setInitialPassword,
  findUser,
  verifyPassword,
} from "../src/auth"

test("G-AUTH-01: sets a usable password for an SSO user with empty hash", async () => {
  const u = await createOAuthUser({ id: "sso1", oauthProvider: "fixture-sso", oauthId: "emp-1", email: "s@x.com" })
  expect(u.hash).toBe("")
  expect(u.salt).toBe("")

  await setInitialPassword("sso1", "hunter2")

  const after = await findUser("sso1")
  expect(after).not.toBeNull()
  expect(after!.hash).not.toBe("")
  expect(after!.salt).not.toBe("")
  expect(after!.oauthProvider).toBe("fixture-sso") // SSO identity preserved
  expect(await verifyPassword("hunter2", after!.salt, after!.hash)).toBe(true)
  expect(await verifyPassword("wrong", after!.salt, after!.hash)).toBe(false)
})

test("G-AUTH-01: rejects a local (password) user", async () => {
  await createUser({ id: "local1", password: "orig" })
  await expect(setInitialPassword("local1", "new")).rejects.toThrow(/already set/)
})

test("G-AUTH-01: rejects an SSO user who already set a password", async () => {
  await createOAuthUser({ id: "sso2", oauthProvider: "fixture-sso", oauthId: "emp-2" })
  await setInitialPassword("sso2", "first")
  await expect(setInitialPassword("sso2", "second")).rejects.toThrow(/already set/)
})

test("G-AUTH-01: rejects an empty password", async () => {
  await createOAuthUser({ id: "sso3", oauthProvider: "fixture-sso", oauthId: "emp-3" })
  await expect(setInitialPassword("sso3", "")).rejects.toThrow(/password required/)
})

test("G-AUTH-01: rejects an unknown user", async () => {
  await expect(setInitialPassword("nope", "x")).rejects.toThrow(/user not found/)
})
