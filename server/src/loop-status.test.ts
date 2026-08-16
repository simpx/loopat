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

describe("loop status delta batching", () => {
  test("flushes all loop previews once and does not overwrite an immediate final state", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-status-delta-"))
    const home = join(root, "home")
    await mkdir(home, { recursive: true })

    const loopStatusPath = join(import.meta.dir, "loop-status.ts")
    const statusFile = join(home, "loop-status.json")
    await writeFile(statusFile, "{}")
    const script = `
      const {
        flushLoopStatusDeltas,
        getLoopStatus,
        queueLoopStatusDelta,
        updateLoopStatus,
        watchStatusFile,
      } = await import(${JSON.stringify(loopStatusPath)});

      const notificationIds = [];
      const unwatch = watchStatusFile((_curr, changedIds) => {
        notificationIds.push([...changedIds].sort());
      });

      queueLoopStatusDelta("loop-1", "hello");
      queueLoopStatusDelta("loop-1", " world");
      queueLoopStatusDelta("loop-2", "second loop");
      if (Object.keys(getLoopStatus()).length !== 0) {
        throw new Error("delta updates were not buffered");
      }
      if (flushLoopStatusDeltas() !== 2) {
        throw new Error("expected two loop previews in one flush");
      }
      if (notificationIds.length !== 1 || notificationIds[0].join(",") !== "loop-1,loop-2") {
        throw new Error(\`unexpected batch notifications: \${JSON.stringify(notificationIds)}\`);
      }

      // The write performed by the batch also produces an fs.watch event. It
      // must not notify the same in-process update a second time.
      await Bun.sleep(250);
      if (notificationIds.length !== 1) {
        throw new Error(\`self-write produced duplicate notifications: \${JSON.stringify(notificationIds)}\`);
      }

      const first = JSON.parse(await Bun.file(${JSON.stringify(statusFile)}).text());
      if (first["loop-1"]?.status !== "hello world" || first["loop-2"]?.status !== "second loop") {
        throw new Error(JSON.stringify(first));
      }

      queueLoopStatusDelta("loop-1", "stale trailing text");
      updateLoopStatus("loop-1", "Done");
      if (flushLoopStatusDeltas() !== 0) {
        throw new Error("an immediate state did not cancel its stale delta");
      }
      if (getLoopStatus()["loop-1"]?.status !== "Done") {
        throw new Error("stale delta overwrote Done");
      }
      await Bun.sleep(250);
      if (notificationIds.length !== 2 || notificationIds[1].join(",") !== "loop-1") {
        throw new Error(\`unexpected immediate notifications: \${JSON.stringify(notificationIds)}\`);
      }
      unwatch();
    `

    try {
      await run([process.execPath, "--eval", script], {
        LOOPAT_HOME: home,
        LOOPAT_STATUS_DELTA_FLUSH_INTERVAL_MS: "60000",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("publishes a real external file change once", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-status-external-"))
    const home = join(root, "home")
    await mkdir(home, { recursive: true })

    const loopStatusPath = join(import.meta.dir, "loop-status.ts")
    const statusFile = join(home, "loop-status.json")
    await writeFile(statusFile, JSON.stringify({
      "loop-1": { status: "Ready", updated: "before" },
    }, null, 2))
    const script = `
      const { getLoopStatus, watchStatusFile } = await import(${JSON.stringify(loopStatusPath)});
      const notifications = [];
      const unwatch = watchStatusFile((curr, changedIds) => {
        notifications.push({ ids: [...changedIds].sort(), status: curr["loop-2"]?.status });
      });

      const external = {
        "loop-1": { status: "Ready", updated: "before" },
        "loop-2": { status: "Done", updated: "external" },
      };
      await Bun.write(${JSON.stringify(statusFile)}, JSON.stringify(external, null, 2));
      for (let attempt = 0; attempt < 50 && notifications.length === 0; attempt++) {
        await Bun.sleep(20);
      }
      if (notifications.length !== 1 || notifications[0].ids.join(",") !== "loop-2" || notifications[0].status !== "Done") {
        throw new Error(\`external update was not published exactly once: \${JSON.stringify(notifications)}\`);
      }
      if (getLoopStatus()["loop-2"]?.status !== "Done") {
        throw new Error("external update did not replace the in-memory snapshot");
      }

      await Bun.write(${JSON.stringify(statusFile)}, JSON.stringify(external, null, 2));
      await Bun.sleep(250);
      if (notifications.length !== 1) {
        throw new Error(\`identical external rewrite produced a duplicate: \${JSON.stringify(notifications)}\`);
      }
      unwatch();
    `

    try {
      await run([process.execPath, "--eval", script], { LOOPAT_HOME: home })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
