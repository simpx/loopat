import { describe, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

async function run(command: string[], env: Record<string, string>) {
  const proc = Bun.spawn(command, {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) throw new Error(`${command.join(" ")} failed (${exitCode})\n${stdout}\n${stderr}`)
}

describe("listLoops cache", () => {
  test("keeps the full result, expires by TTL, and invalidates after metadata writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-list-loops-cache-"))
    const home = join(root, "home")
    const firstLoopDir = join(home, "loops", "loop-1")
    const secondLoopDir = join(home, "loops", "loop-2")
    await mkdir(firstLoopDir, { recursive: true })
    await mkdir(secondLoopDir, { recursive: true })
    await writeFile(join(firstLoopDir, "meta.json"), JSON.stringify({
      id: "loop-1",
      title: "before",
      createdAt: "2026-01-01T00:00:00.000Z",
      createdBy: "alice",
    }))
    await writeFile(join(secondLoopDir, "meta.json"), JSON.stringify({
      id: "loop-2",
      title: "second",
      createdAt: "2026-01-02T00:00:00.000Z",
      createdBy: "alice",
    }))

    const loopsPath = join(import.meta.dir, "loops.ts")
    const script = `
      const { listLoops, patchLoopMeta } = await import(${JSON.stringify(loopsPath)});

      const initial = await Promise.all([listLoops(), listLoops(), listLoops()]);
      if (initial.some((loops) => loops.length !== 2 || loops[0]?.id !== "loop-2")) {
        throw new Error("listLoops did not return the complete sorted snapshot");
      }

      await Bun.write(${JSON.stringify(join(firstLoopDir, "meta.json"))}, JSON.stringify({
        id: "loop-1",
        title: "external",
        createdAt: "2026-01-01T00:00:00.000Z",
        createdBy: "alice",
      }));
      if ((await listLoops()).find((loop) => loop.id === "loop-1")?.title !== "before") {
        throw new Error("expected an unexpired cached snapshot");
      }

      await Bun.sleep(550);
      if ((await listLoops()).find((loop) => loop.id === "loop-1")?.title !== "external") {
        throw new Error("expired cache did not trigger a fresh scan");
      }

      await patchLoopMeta("loop-1", { title: "after" });
      if ((await listLoops()).find((loop) => loop.id === "loop-1")?.title !== "after") {
        throw new Error("metadata patch did not invalidate the cache");
      }
    `

    try {
      await run([process.execPath, "--eval", script], {
        LOOPAT_HOME: home,
        LOOPAT_LIST_LOOPS_TTL_MS: "500",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
