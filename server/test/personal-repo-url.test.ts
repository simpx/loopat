import { afterAll, describe, expect, it } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

const home = await mkdtemp(join(tmpdir(), "loopat-personal-url-"))
process.env.LOOPAT_HOME = home

const legacyToken = "legacy-secret-pat"
await writeFile(
  join(home, "users.json"),
  JSON.stringify({
    users: [
      {
        id: "alice",
        salt: "salt",
        hash: "hash",
        role: "admin",
        status: "active",
        personalRepo:
          `https://alice:${legacyToken}@code.example.com/team/personal.git`,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  }),
)

const {
  createUser,
  findUser,
  sanitizePersonalRepoUrl,
  setPersonalRepo,
} = await import("../src/auth")

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

describe("personal repository URL sanitization", () => {
  it("removes HTTP credentials and preserves SSH repository syntax", () => {
    expect(
      sanitizePersonalRepoUrl(
        "https://alice:secret@code.example.com/team/personal.git",
      ),
    ).toBe("https://code.example.com/team/personal.git")
    expect(
      sanitizePersonalRepoUrl("git@code.example.com:team/personal.git"),
    ).toBe("git@code.example.com:team/personal.git")
  })

  it("migrates a legacy credential-bearing users.json record on read", async () => {
    const user = await findUser("alice")
    expect(user?.personalRepo).toBe(
      "https://code.example.com/team/personal.git",
    )

    const disk = await readFile(join(home, "users.json"), "utf8")
    expect(disk).not.toContain(legacyToken)
    expect(disk).not.toContain("alice:")
  })

  it("sanitizes every subsequent personalRepo write", async () => {
    await setPersonalRepo(
      "alice",
      "https://bob:new-secret@code.example.com/other/personal.git",
    )
    const user = await findUser("alice")
    expect(user?.personalRepo).toBe(
      "https://code.example.com/other/personal.git",
    )

    const disk = await readFile(join(home, "users.json"), "utf8")
    expect(disk).not.toContain("new-secret")
    expect(disk).not.toContain("bob:")
  })

  it("sanitizes personalRepo during registration", async () => {
    const user = await createUser({
      id: "bob",
      password: "test1234",
      personalRepo:
        "https://bob:registration-secret@code.example.com/bob/personal.git",
    })
    expect(user.personalRepo).toBe(
      "https://code.example.com/bob/personal.git",
    )

    const disk = await readFile(join(home, "users.json"), "utf8")
    expect(disk).not.toContain("registration-secret")
    expect(disk).not.toContain("bob:")
  })
})
