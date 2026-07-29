import { afterAll, expect, test } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"

const home = `/tmp/loopat-personal-delete-onboarding-${process.pid}`
process.env.LOOPAT_HOME = home

await rm(home, { recursive: true, force: true })
await mkdir(home, { recursive: true })

const { deletePersonalVault, dismissOnboarding } = await import("../src/loops")

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

test("repeated personal deletion clears the onboarding dismissal marker", async () => {
  const user = "delete-onboarding-user"
  const marker = join(home, "host-secrets", user, "onboarding-dismissed")

  for (let attempt = 0; attempt < 2; attempt++) {
    await dismissOnboarding(user)
    expect(existsSync(marker)).toBe(true)

    const result = await deletePersonalVault(user)
    expect(result.ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
  }
})
