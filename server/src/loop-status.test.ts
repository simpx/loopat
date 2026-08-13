import { describe, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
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
    const script = `
      const {
        flushLoopStatusDeltas,
        getLoopStatus,
        queueLoopStatusDelta,
        updateLoopStatus,
        watchStatusFile,
      } = await import(${JSON.stringify(loopStatusPath)});

      let notifications = 0;
      watchStatusFile(() => notifications++);

      queueLoopStatusDelta("loop-1", "hello");
      queueLoopStatusDelta("loop-1", " world");
      queueLoopStatusDelta("loop-2", "second loop");
      if (Object.keys(getLoopStatus()).length !== 0) {
        throw new Error("delta updates were not buffered");
      }
      if (flushLoopStatusDeltas() !== 2) {
        throw new Error("expected two loop previews in one flush");
      }
      if (notifications !== 1) {
        throw new Error(\`expected one batch notification, got \${notifications}\`);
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
})
