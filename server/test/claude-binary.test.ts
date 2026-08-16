import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("resolveClaudeBinary", () => {
  test("caches a successful resolution for the process lifetime", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "loopat-claude-binary-test-"))
    tempDirs.push(tempDir)
    const commandLog = join(tempDir, "commands.log")
    const fakeLs = join(tempDir, "ls")
    await writeFile(
      fakeLs,
      '#!/bin/sh\nprintf "ls\\n" >> "$LOOPAT_CLAUDE_BINARY_TEST_LOG"\nexec /bin/ls "$@"\n',
      { mode: 0o755 },
    )

    const testDir = dirname(fileURLToPath(import.meta.url))
    const repoRoot = resolve(testDir, "../..")
    const moduleUrl = pathToFileURL(resolve(testDir, "../src/claude-binary.ts")).href
    const childScript = `
      import { readFileSync } from "node:fs";
      import { resolveClaudeBinary } from ${JSON.stringify(moduleUrl)};
      const logPath = process.env.LOOPAT_CLAUDE_BINARY_TEST_LOG;
      const count = () => readFileSync(logPath, "utf8").trim().split("\\n").filter(Boolean).length;
      const first = resolveClaudeBinary();
      const afterFirst = count();
      const second = resolveClaudeBinary();
      const afterSecond = count();
      console.log(JSON.stringify({ first, second, afterFirst, afterSecond }));
    `
    const child = Bun.spawn([process.execPath, "-e", childScript], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PATH: `${tempDir}:${process.env.PATH ?? ""}`,
        LOOPAT_CLAUDE_BINARY_TEST_LOG: commandLog,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])

    expect(exitCode, stderr).toBe(0)
    const result = JSON.parse(stdout.trim()) as {
      first: string
      second: string
      afterFirst: number
      afterSecond: number
    }
    expect(result.first).toBe(result.second)
    expect(result.afterFirst).toBeGreaterThan(0)
    expect(result.afterSecond).toBe(result.afterFirst)
    expect((await readFile(commandLog, "utf8")).trim()).not.toBe("")
  })
})
