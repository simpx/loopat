import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

async function readPaths(overrides: Record<string, string | undefined>): Promise<Record<string, string>> {
  const moduleUrl = new URL("../src/paths.ts", import.meta.url).href
  const script = `
    const paths = await import(${JSON.stringify(moduleUrl)})
    console.log(JSON.stringify({
      dbHome: paths.LOOPAT_DB_HOME,
      chat: paths.chatDbPath(),
      usage: paths.usageDbPath(),
      toolEvents: paths.toolEventsDbPath(),
    }))
  `
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) throw new Error(stderr)
  return JSON.parse(stdout)
}

describe("LOOPAT_DB_HOME", () => {
  test("defaults SQLite files to LOOPAT_HOME", async () => {
    const home = `/tmp/loopat-db-home-default-${process.pid}`
    const paths = await readPaths({ LOOPAT_HOME: home, LOOPAT_DB_HOME: undefined })

    expect(paths).toEqual({
      dbHome: home,
      chat: join(home, "chat.db"),
      usage: join(home, "usage.db"),
      toolEvents: join(home, "tool-events.db"),
    })
  })

  test("places every SQLite file in LOOPAT_DB_HOME", async () => {
    const home = `/mnt/nas/loopat-${process.pid}`
    const dbHome = `/tmp/loopat-db-${process.pid}`
    const paths = await readPaths({ LOOPAT_HOME: home, LOOPAT_DB_HOME: dbHome })

    expect(paths).toEqual({
      dbHome,
      chat: join(dbHome, "chat.db"),
      usage: join(dbHome, "usage.db"),
      toolEvents: join(dbHome, "tool-events.db"),
    })
  })

  test("production stores create all SQLite files outside LOOPAT_HOME", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-db-home-stores-"))
    const home = join(root, "workspace")
    const dbHome = join(root, "db")
    const preflightUrl = new URL("../src/home-preflight.ts", import.meta.url).href
    const chatUrl = new URL("../src/chat.ts", import.meta.url).href
    const usageUrl = new URL("../src/usage.ts", import.meta.url).href
    const toolEventsUrl = new URL("../src/tool-events.ts", import.meta.url).href
    const script = `
      const { assertLoopatHomeWritable, assertLoopatDbHomeWritable } = await import(${JSON.stringify(preflightUrl)})
      await assertLoopatHomeWritable()
      await assertLoopatDbHomeWritable()
      const { initChat } = await import(${JSON.stringify(chatUrl)})
      const { insertUsageDb } = await import(${JSON.stringify(usageUrl)})
      const { recordEvent, flushToolEvents } = await import(${JSON.stringify(toolEventsUrl)})
      initChat("")
      insertUsageDb([{
        ts: new Date().toISOString(), loopId: "loop-1", user: "alice", model: "test",
        input: 1, output: 1, cacheRead: 0, cacheCreate: 0, session: 1,
      }])
      recordEvent({ loopId: "loop-1", user: "alice", turnId: "turn-1", seq: 0, type: "turn_start" })
      flushToolEvents()
    `
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      env: { ...process.env, LOOPAT_HOME: home, LOOPAT_DB_HOME: dbHome },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (exitCode !== 0) throw new Error(stderr)

    expect((await readdir(dbHome)).sort()).toEqual([
      "chat.db", "chat.db-shm", "chat.db-wal",
      "tool-events.db", "tool-events.db-shm", "tool-events.db-wal",
      "usage.db", "usage.db-shm", "usage.db-wal",
    ])
    expect(await readdir(home)).toEqual([])
  })
})
