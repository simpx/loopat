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

  test("hands off to the next generation without chasing later invalidations", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-list-loops-rescan-"))
    const home = join(root, "home")
    const firstLoopDir = join(home, "loops", "loop-1")
    const secondLoopDir = join(home, "loops", "loop-2")
    const thirdLoopDir = join(home, "loops", "loop-3")
    const firstMeta = join(firstLoopDir, "meta.json")
    const firstScanOpened = join(root, "first-scan-opened")
    const firstScanRelease = join(root, "first-scan-release")
    const secondScanOpened = join(root, "second-scan-opened")
    const secondScanRelease = join(root, "second-scan-release")
    await mkdir(firstLoopDir, { recursive: true })
    await run(["mkfifo", firstMeta], {})
    const firstMetaJson = JSON.stringify({
      id: "loop-1",
      title: "first",
      createdAt: "2026-01-01T00:00:00.000Z",
      createdBy: "alice",
    })

    const fifoWriter = Bun.spawn(["sh", "-c", `
      exec 3>"$LOOPAT_TEST_FIFO"
      : > "$LOOPAT_TEST_FIRST_SCAN_OPENED"
      while [ ! -e "$LOOPAT_TEST_FIRST_SCAN_RELEASE" ]; do sleep 0.01; done
      printf '%s' "$LOOPAT_TEST_META" >&3
      exec 3>&-

      exec 3>"$LOOPAT_TEST_FIFO"
      : > "$LOOPAT_TEST_SECOND_SCAN_OPENED"
      while [ ! -e "$LOOPAT_TEST_SECOND_SCAN_RELEASE" ]; do sleep 0.01; done
      printf '%s' "$LOOPAT_TEST_META" >&3
      exec 3>&-
    `], {
      env: {
        ...process.env,
        LOOPAT_TEST_FIFO: firstMeta,
        LOOPAT_TEST_FIRST_SCAN_OPENED: firstScanOpened,
        LOOPAT_TEST_FIRST_SCAN_RELEASE: firstScanRelease,
        LOOPAT_TEST_SECOND_SCAN_OPENED: secondScanOpened,
        LOOPAT_TEST_SECOND_SCAN_RELEASE: secondScanRelease,
        LOOPAT_TEST_META: firstMetaJson,
      },
      stdout: "ignore",
      stderr: "pipe",
    })

    const loopsPath = join(import.meta.dir, "loops.ts")
    const script = `
      const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
      const { invalidateLoopsCache, listLoops } = await import(${JSON.stringify(loopsPath)});

      const first = listLoops();
      while (!existsSync(${JSON.stringify(firstScanOpened)})) await Bun.sleep(5);
      mkdirSync(${JSON.stringify(secondLoopDir)}, { recursive: true });
      writeFileSync(${JSON.stringify(join(secondLoopDir, "meta.json"))}, JSON.stringify({
        id: "loop-2",
        title: "second",
        createdAt: "2026-01-02T00:00:00.000Z",
        createdBy: "alice",
      }));
      invalidateLoopsCache();
      const second = listLoops();
      writeFileSync(${JSON.stringify(firstScanRelease)}, "release");

      while (!existsSync(${JSON.stringify(secondScanOpened)})) await Bun.sleep(5);
      mkdirSync(${JSON.stringify(thirdLoopDir)}, { recursive: true });
      writeFileSync(${JSON.stringify(join(thirdLoopDir, "meta.json"))}, JSON.stringify({
        id: "loop-3",
        title: "third",
        createdAt: "2026-01-03T00:00:00.000Z",
        createdBy: "alice",
      }));
      invalidateLoopsCache();
      writeFileSync(${JSON.stringify(secondScanRelease)}, "release");

      const [beforeInvalidation, afterInvalidation] = await Promise.race([
        Promise.all([first, second]),
        Bun.sleep(1_000).then(() => { throw new Error("listLoops chased invalidations indefinitely"); }),
      ]);
      if (beforeInvalidation.length !== 1 || beforeInvalidation[0]?.id !== "loop-1") {
        throw new Error("caller that started before invalidation received the wrong generation");
      }
      if (afterInvalidation.length !== 2 || afterInvalidation[0]?.id !== "loop-2") {
        throw new Error("caller did not hand off to the generation current when it started");
      }
    `

    try {
      await run([process.execPath, "--eval", script], { LOOPAT_HOME: home })
      const fifoExitCode = await fifoWriter.exited
      if (fifoExitCode !== 0) {
        const stderr = await new Response(fifoWriter.stderr).text()
        throw new Error(`fifo writer failed (${fifoExitCode})\n${stderr}`)
      }
    } finally {
      fifoWriter.kill()
      await rm(root, { recursive: true, force: true })
    }
  })
})
