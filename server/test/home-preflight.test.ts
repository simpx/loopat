import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assertLoopatDbHomeWritable, assertLoopatHomeWritable } from "../src/home-preflight"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => {
    await chmod(root, 0o700).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }))
})

async function testRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "loopat-home-preflight-"))
  roots.push(root)
  return root
}

describe("LOOPAT_HOME writable preflight", () => {
  test("creates a missing home and removes its unique probe", async () => {
    const root = await testRoot()
    const home = join(root, "workspace")

    await assertLoopatHomeWritable(home)
    await assertLoopatHomeWritable(home)

    expect(await readdir(home)).toEqual([])
  })

  test("fails with process credentials when permissions reject the probe", async () => {
    const root = await testRoot()
    const home = join(root, "workspace")
    await mkdir(home)
    await chmod(root, 0o755)
    await chmod(home, 0o500)

    const moduleUrl = new URL("../src/home-preflight.ts", import.meta.url).href
    const script = `
      if (typeof process.getuid === "function" && process.getuid() === 0) {
        process.setgroups?.([])
        process.setgid?.(65534)
        process.setuid?.(65534)
      }
      const { assertLoopatHomeWritable } = await import(${JSON.stringify(moduleUrl)})
      await assertLoopatHomeWritable(${JSON.stringify(home)})
    `
    const child = Bun.spawn([process.execPath, "--eval", script], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ])

    expect(exitCode).not.toBe(0)
    expect(stderr).toContain("LOOPAT_HOME preflight failed")
    expect(stderr).toContain("create a probe file")
    expect(stderr).toContain(home)
    expect(stderr).toMatch(/uid=\d+ gid=\d+ groups=\[[\d,]*\]/)
    expect(stderr).toContain("create and delete files")
    expect((await readdir(home)).filter((entry) => entry.startsWith(".loopat-write-probe-"))).toEqual([])
  })
})

describe("LOOPAT_DB_HOME writable preflight", () => {
  test("creates a missing database directory and removes its probe", async () => {
    const root = await testRoot()
    const dbHome = join(root, "db")

    await assertLoopatDbHomeWritable(dbHome)

    expect(await readdir(dbHome)).toEqual([])
  })
})
