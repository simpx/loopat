import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

async function run(command: string[], cwd?: string, env?: Record<string, string>) {
  const proc = Bun.spawn(command, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed (${exitCode})\n${stdout}\n${stderr}`)
  }
  return { stdout, stderr }
}

describe("createLoop", () => {
  test("composes loop .claude after per-user knowledge context is ready", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-create-order-"))
    const home = join(root, "home")
    const knowledge = join(root, "knowledge")
    const user = "alice"

    await mkdir(join(knowledge, ".loopat", ".claude"), { recursive: true })
    await writeFile(
      join(knowledge, ".loopat", ".claude", "settings.json"),
      JSON.stringify({
        mcpServers: {
          "test-mcp": { type: "http", url: "https://example.invalid/mcp" },
        },
      }, null, 2),
    )
    await writeFile(join(knowledge, ".loopat", "config.json"), JSON.stringify({ notes: { git: "" } }, null, 2))
    await run(["git", "init", "-b", "main"], knowledge)
    await run(["git", "add", "."], knowledge)
    await run(
      ["git", "-c", "user.name=Loopat Test", "-c", "user.email=loopat-test@example.com", "commit", "-m", "seed knowledge"],
      knowledge,
    )

    await mkdir(join(home, "personal", user, ".loopat"), { recursive: true })
    await writeFile(
      join(home, "personal", user, ".loopat", "config.json"),
      JSON.stringify({ providers: { default: "" }, knowledge: { git: knowledge }, repos: [] }, null, 2),
    )

    const script = `
      const { createLoop } = await import(${JSON.stringify(join(import.meta.dir, "loops.ts"))});
      const { loopClaudeDir } = await import(${JSON.stringify(join(import.meta.dir, "paths.ts"))});
      const meta = await createLoop({ title: "compose order", createdBy: ${JSON.stringify(user)} });
      const settings = JSON.parse(await Bun.file(loopClaudeDir(meta.id) + "/settings.json").text());
      if (!settings.mcpServers?.["test-mcp"]) {
        throw new Error("expected test-mcp from per-user knowledge settings");
      }
    `
    await run([process.execPath, "--eval", script], undefined, { LOOPAT_HOME: home })

    const loopsDir = join(home, "loops")
    const loopIds = (await readdir(loopsDir)).filter((entry) => !entry.startsWith("."))
    expect(loopIds).toHaveLength(1)
    const settings = JSON.parse(await readFile(join(loopsDir, loopIds[0], ".claude", "settings.json"), "utf8"))
    expect(settings.mcpServers["test-mcp"].url).toBe("https://example.invalid/mcp")
  })
})
