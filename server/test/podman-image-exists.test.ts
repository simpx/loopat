import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const testDir = await mkdtemp(join(tmpdir(), "loopat-podman-image-exists-"))
const fakePodman = join(testDir, "podman")
const commandLog = join(testDir, "commands.log")

process.env.LOOPAT_PODMAN_BIN = fakePodman
process.env.FAKE_PODMAN_LOG = commandLog
process.env.LOOPAT_HOME ??= join(testDir, "loopat-home")

const { ensureSandboxImage } = await import("../src/podman")

beforeAll(async () => {
  await writeFile(fakePodman, `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_PODMAN_LOG"
if [ "$1" = "image" ] && [ "$2" = "exists" ]; then
  printf '%s' "$FAKE_PODMAN_IMAGE_EXISTS_STDERR" >&2
  exit "\${FAKE_PODMAN_IMAGE_EXISTS_EXIT:-0}"
fi
exit 0
`)
  await chmod(fakePodman, 0o755)
})

beforeEach(async () => {
  process.env.FAKE_PODMAN_IMAGE_EXISTS_EXIT = "0"
  delete process.env.FAKE_PODMAN_IMAGE_EXISTS_STDERR
  await writeFile(commandLog, "")
})

afterAll(async () => {
  delete process.env.LOOPAT_PODMAN_BIN
  delete process.env.FAKE_PODMAN_LOG
  delete process.env.FAKE_PODMAN_IMAGE_EXISTS_EXIT
  delete process.env.FAKE_PODMAN_IMAGE_EXISTS_STDERR
  await rm(testDir, { recursive: true, force: true })
})

async function commands(): Promise<string[]> {
  return (await readFile(commandLog, "utf8")).trim().split("\n").filter(Boolean)
}

describe("ensureSandboxImage image-existence handling", () => {
  test("exit 0 uses the cached image", async () => {
    await ensureSandboxImage()

    const logged = await commands()
    expect(logged[0]).toMatch(/^image exists loopat-sandbox-[a-f0-9]{16}:latest$/)
    expect(logged.some((line) => line.startsWith("tag "))).toBe(true)
    expect(logged.some((line) => line.startsWith("pull "))).toBe(false)
    expect(logged.some((line) => line.startsWith("build "))).toBe(false)
  })

  test("exit 1 is the only result treated as a missing image", async () => {
    process.env.FAKE_PODMAN_IMAGE_EXISTS_EXIT = "1"

    await ensureSandboxImage()

    const logged = await commands()
    expect(logged.some((line) => line.startsWith("pull "))).toBe(true)
    expect(logged.some((line) => line.startsWith("build "))).toBe(false)
  })

  test("exit 125 preserves the storage error and adds an actionable hint", async () => {
    const storageError = "Error: invalid internal status, try resetting the pause process with podman system migrate"
    process.env.FAKE_PODMAN_IMAGE_EXISTS_EXIT = "125"
    process.env.FAKE_PODMAN_IMAGE_EXISTS_STDERR = storageError

    const error = await ensureSandboxImage().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(storageError)
    expect((error as Error).message).toContain("After stopping affected containers, run `podman system migrate`, or restart the host")

    const logged = await commands()
    expect(logged).toHaveLength(1)
    expect(logged[0]).toStartWith("image exists ")
  })

  test("other non-zero exits fail fast without entering pull or build", async () => {
    const podmanError = "cannot access local image storage"
    process.env.FAKE_PODMAN_IMAGE_EXISTS_EXIT = "42"
    process.env.FAKE_PODMAN_IMAGE_EXISTS_STDERR = podmanError

    await expect(ensureSandboxImage()).rejects.toThrow(podmanError)

    const logged = await commands()
    expect(logged).toHaveLength(1)
    expect(logged[0]).toStartWith("image exists ")
  })
})
