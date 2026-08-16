import { describe, expect, test } from "bun:test"
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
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
  test("coalesces concurrent personal refreshes without bypassing queued repo work", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-create-refresh-coalesce-"))
    const home = join(root, "home")
    const seed = join(root, "seed")
    const origin = join(root, "personal-origin.git")
    const personal = join(home, "personal", "alice")
    const bin = join(root, "bin")
    const trace = join(root, "git-trace.log")
    const refreshStarted = join(root, "refresh-started")
    const releaseRefresh = join(root, "release-refresh")
    const refreshGateClaimed = join(root, "refresh-gate-claimed")
    const git = Bun.which("git")
    if (!git) throw new Error("git executable not found")

    await mkdir(join(seed, ".loopat"), { recursive: true })
    await writeFile(
      join(seed, ".loopat", "config.json"),
      JSON.stringify({ providers: { default: "" }, knowledge: { git: "" }, repos: [] }, null, 2),
    )
    await run([git, "init", "-b", "main"], seed)
    await run([git, "add", "."], seed)
    await run(
      [git, "-c", "user.name=Loopat Test", "-c", "user.email=loopat-test@example.com", "commit", "-m", "seed personal"],
      seed,
    )
    await run([git, "clone", "--bare", seed, origin])
    await mkdir(join(home, "personal"), { recursive: true })
    await run([git, "clone", origin, personal])
    await mkdir(bin, { recursive: true })
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
printf '%s\\037' "$@" >> "$LOOPAT_GIT_TRACE_FILE"
printf '\\n' >> "$LOOPAT_GIT_TRACE_FILE"
if [ "$1" = "-C" ] && [ "$2" = "$LOOPAT_PERSONAL_DIR" ] && [ "$3" = "fetch" ] && [ "$4" = "--quiet" ] && [ ! -e "$LOOPAT_REFRESH_GATE_CLAIMED" ]; then
  : > "$LOOPAT_REFRESH_GATE_CLAIMED"
  : > "$LOOPAT_REFRESH_STARTED"
  while [ ! -e "$LOOPAT_RELEASE_REFRESH" ]; do sleep 0.01; done
fi
exec ${JSON.stringify(git)} "$@"
`,
    )
    await chmod(join(bin, "git"), 0o755)

    const script = `
      const { createLoop, withPersonalRepoLock } = await import(${JSON.stringify(join(import.meta.dir, "loops.ts"))});
      const first = createLoop({ title: "concurrent-0", createdBy: "alice" });
      while (!(await Bun.file(${JSON.stringify(refreshStarted)}).exists())) await Bun.sleep(5);

      let markQueuedStarted;
      let releaseQueued;
      const queuedStarted = new Promise((resolve) => { markQueuedStarted = resolve; });
      const queuedRelease = new Promise((resolve) => { releaseQueued = resolve; });
      const queued = withPersonalRepoLock("alice", async () => {
        markQueuedStarted();
        await queuedRelease;
      });
      const rest = Array.from({ length: 23 }, (_, index) => createLoop({
        title: \`concurrent-\${index + 1}\`,
        createdBy: "alice",
      }));

      await Bun.write(${JSON.stringify(releaseRefresh)}, "release\\n");
      await queuedStarted;
      const bypassedQueuedWork = await Promise.race([
        Promise.race(rest).then(() => true),
        Bun.sleep(2_000).then(() => false),
      ]);
      releaseQueued();

      const loops = await Promise.all([first, ...rest]);
      await queued;
      if (bypassedQueuedWork) {
        throw new Error("a coalesced refresh bypassed queued personal repo work");
      }
      if (new Set(loops.map((loop) => loop.id)).size !== 24) {
        throw new Error("expected 24 distinct loops");
      }
    `

    try {
      await run([process.execPath, "--eval", script], undefined, {
        LOOPAT_HOME: home,
        LOOPAT_GIT_TRACE_FILE: trace,
        LOOPAT_PERSONAL_DIR: personal,
        LOOPAT_REFRESH_STARTED: refreshStarted,
        LOOPAT_RELEASE_REFRESH: releaseRefresh,
        LOOPAT_REFRESH_GATE_CLAIMED: refreshGateClaimed,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      })
      const entries = (await readFile(trace, "utf8")).trim().split("\n")
      const prepareFetch = `-C\u001f${personal}\u001ffetch\u001f--quiet\u001forigin\u001f`
      expect(entries.filter((entry) => entry === prepareFetch)).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)

  test("snapshots the default model so only new loops follow later settings changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-create-model-snapshot-"))
    const home = join(root, "home")
    const user = "alice"
    const personalConfig = join(home, "personal", user, ".loopat", "config.json")

    await mkdir(join(home, "personal", user, ".loopat"), { recursive: true })
    await writeFile(join(home, "config.json"), JSON.stringify({
      knowledge: { git: "" },
      default: "workspace-provider/model-a",
      providers: {
        "workspace-provider": {
          baseUrl: "https://provider.example.test",
          apiKey: "sk-test",
          models: [
            { id: "model-a", enabled: true },
            { id: "model-b", enabled: true },
          ],
        },
      },
    }, null, 2))
    await writeFile(personalConfig, JSON.stringify({
      providers: { default: "workspace-provider/model-a" },
      knowledge: { git: "" },
      repos: [],
    }, null, 2))

    const script = `
      const { clearPersonalCache } = await import(${JSON.stringify(join(import.meta.dir, "config.ts"))});
      const { createLoop, getLoop, patchLoopMeta, pinUnpinnedLoopDefaults } = await import(${JSON.stringify(join(import.meta.dir, "loops.ts"))});
      const { buildLoopEnv } = await import(${JSON.stringify(join(import.meta.dir, "podman.ts"))});

      const first = await createLoop({ title: "created with A", createdBy: ${JSON.stringify(user)} });
      if (first.config?.default_model !== "workspace-provider" || first.config?.default_model_id !== "model-a") {
        throw new Error(\`expected first loop to snapshot model-a, got \${JSON.stringify(first.config)}\`);
      }
      if (first.config?.default_model_source !== "workspace") {
        throw new Error(\`expected workspace source, got \${first.config?.default_model_source}\`);
      }

      // Simulate a loop written by a version before creation-time snapshots.
      // The settings-save compatibility path must pin it against A before the
      // personal default is changed to B.
      const legacy = await createLoop({ title: "legacy unpinned loop", createdBy: ${JSON.stringify(user)} });
      await patchLoopMeta(legacy.id, {
        config: {
          default_model: undefined,
          default_model_source: undefined,
          default_model_id: undefined,
        },
      });
      const pinnedLegacyCount = await pinUnpinnedLoopDefaults(${JSON.stringify(user)});
      if (pinnedLegacyCount !== 1) {
        throw new Error(\`expected one legacy loop to be pinned, got \${pinnedLegacyCount}\`);
      }

      await Bun.write(${JSON.stringify(personalConfig)}, JSON.stringify({
        providers: { default: "workspace-provider/model-b" },
        knowledge: { git: "" },
        repos: [],
      }, null, 2));
      clearPersonalCache(${JSON.stringify(user)});

      const second = await createLoop({ title: "created with B", createdBy: ${JSON.stringify(user)} });
      if (second.config?.default_model !== "workspace-provider" || second.config?.default_model_id !== "model-b") {
        throw new Error(\`expected second loop to snapshot model-b, got \${JSON.stringify(second.config)}\`);
      }

      const firstAfterSettingsChange = await getLoop(first.id);
      if (firstAfterSettingsChange?.config?.default_model_id !== "model-a") {
        throw new Error(\`existing loop changed with the personal default: \${JSON.stringify(firstAfterSettingsChange?.config)}\`);
      }
      const legacyAfterSettingsChange = await getLoop(legacy.id);
      if (legacyAfterSettingsChange?.config?.default_model_id !== "model-a") {
        throw new Error(\`legacy loop changed with the personal default: \${JSON.stringify(legacyAfterSettingsChange?.config)}\`);
      }
      const firstEnv = await buildLoopEnv({
        loopId: first.id,
        driver: ${JSON.stringify(user)},
        providerOverride: firstAfterSettingsChange?.config?.default_model,
        modelIdOverride: firstAfterSettingsChange?.config?.default_model_id,
      });
      const secondEnv = await buildLoopEnv({
        loopId: second.id,
        driver: ${JSON.stringify(user)},
        providerOverride: second.config?.default_model,
        modelIdOverride: second.config?.default_model_id,
      });
      if (firstEnv.ANTHROPIC_DEFAULT_SONNET_MODEL !== "model-a") {
        throw new Error(\`expected existing loop runtime to stay on model-a, got \${firstEnv.ANTHROPIC_DEFAULT_SONNET_MODEL}\`);
      }
      if (secondEnv.ANTHROPIC_DEFAULT_SONNET_MODEL !== "model-b") {
        throw new Error(\`expected new loop runtime to use model-b, got \${secondEnv.ANTHROPIC_DEFAULT_SONNET_MODEL}\`);
      }
    `
    await run([process.execPath, "--eval", script], undefined, { LOOPAT_HOME: home })
  })

  test("honors the starred owner when a personal and a team provider share a name", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-create-same-name-provider-"))
    const home = join(root, "home")
    const user = "alice"
    const personalConfig = join(home, "personal", user, ".loopat", "config.json")
    const teamBaseUrl = "https://team.example.test"
    const personalBaseUrl = "https://personal.example.test"

    await mkdir(join(home, "personal", user, ".loopat"), { recursive: true })
    // Same provider NAME on both sides — the exact collision that makes a
    // name-only lookup ambiguous. Different baseUrl + model id so the assertions
    // below can tell which config file actually won.
    await writeFile(join(home, "config.json"), JSON.stringify({
      knowledge: { git: "" },
      providers: {
        Anthropic: {
          baseUrl: teamBaseUrl,
          apiKey: "sk-team",
          models: [{ id: "claude-team", enabled: true }],
        },
      },
    }, null, 2))
    const writePersonal = (def: string) => JSON.stringify({
      providers: {
        default: def,
        Anthropic: {
          baseUrl: personalBaseUrl,
          apiKey: "sk-personal",
          models: [{ id: "claude-personal", enabled: true }],
        },
      },
      knowledge: { git: "" },
      repos: [],
    }, null, 2)
    await writeFile(personalConfig, writePersonal("workspace:Anthropic/claude-team"))

    const script = `
      const { clearPersonalCache } = await import(${JSON.stringify(join(import.meta.dir, "config.ts"))});
      const { createLoop } = await import(${JSON.stringify(join(import.meta.dir, "loops.ts"))});
      const { buildLoopEnv } = await import(${JSON.stringify(join(import.meta.dir, "podman.ts"))});

      // ── Starring the TEAM card ────────────────────────────────────────────
      // Before the ownership prefix, pickProvider's "personal ?? workspace"
      // handed this to the personal provider and the star did nothing.
      const teamLoop = await createLoop({ title: "team-starred", createdBy: ${JSON.stringify(user)} });
      if (teamLoop.config?.default_model_source !== "workspace") {
        throw new Error(\`expected workspace source, got \${JSON.stringify(teamLoop.config)}\`);
      }
      if (teamLoop.config?.default_model_id !== "claude-team") {
        throw new Error(\`expected claude-team, got \${JSON.stringify(teamLoop.config)}\`);
      }
      const teamEnv = await buildLoopEnv({
        loopId: teamLoop.id,
        driver: ${JSON.stringify(user)},
        providerOverride: teamLoop.config?.default_model,
        providerSource: teamLoop.config?.default_model_source,
        modelIdOverride: teamLoop.config?.default_model_id,
      });
      if (teamEnv.ANTHROPIC_BASE_URL !== ${JSON.stringify(teamBaseUrl)}) {
        throw new Error(\`container must talk to the team endpoint, got \${teamEnv.ANTHROPIC_BASE_URL}\`);
      }
      if (teamEnv.ANTHROPIC_API_KEY !== "sk-team") {
        throw new Error(\`container must use the team key, got \${teamEnv.ANTHROPIC_API_KEY}\`);
      }
      if (teamEnv.ANTHROPIC_DEFAULT_SONNET_MODEL !== "claude-team") {
        throw new Error(\`expected claude-team at runtime, got \${teamEnv.ANTHROPIC_DEFAULT_SONNET_MODEL}\`);
      }

      // ── Starring the PERSONAL card ────────────────────────────────────────
      // Asserted too, so the fix cannot be a blanket priority flip.
      await Bun.write(${JSON.stringify(personalConfig)}, ${JSON.stringify(writePersonal("personal:Anthropic/claude-personal"))});
      clearPersonalCache(${JSON.stringify(user)});

      const personalLoop = await createLoop({ title: "personal-starred", createdBy: ${JSON.stringify(user)} });
      if (personalLoop.config?.default_model_source !== "personal") {
        throw new Error(\`expected personal source, got \${JSON.stringify(personalLoop.config)}\`);
      }
      if (personalLoop.config?.default_model_id !== "claude-personal") {
        throw new Error(\`expected claude-personal, got \${JSON.stringify(personalLoop.config)}\`);
      }
      const personalEnv = await buildLoopEnv({
        loopId: personalLoop.id,
        driver: ${JSON.stringify(user)},
        providerOverride: personalLoop.config?.default_model,
        providerSource: personalLoop.config?.default_model_source,
        modelIdOverride: personalLoop.config?.default_model_id,
      });
      if (personalEnv.ANTHROPIC_BASE_URL !== ${JSON.stringify(personalBaseUrl)}) {
        throw new Error(\`container must talk to the personal endpoint, got \${personalEnv.ANTHROPIC_BASE_URL}\`);
      }
      if (personalEnv.ANTHROPIC_DEFAULT_SONNET_MODEL !== "claude-personal") {
        throw new Error(\`expected claude-personal at runtime, got \${personalEnv.ANTHROPIC_DEFAULT_SONNET_MODEL}\`);
      }
    `
    await run([process.execPath, "--eval", script], undefined, { LOOPAT_HOME: home })
  })

  test("refreshes a remotely updated vault env before composing a new loop", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-create-vault-refresh-"))
    const home = join(root, "home")
    const origin = join(root, "personal-origin.git")
    const seed = join(root, "seed")
    const personal = join(home, "personal", "alice")
    const envRel = join(".loopat", "vaults", "default", "envs", "ASDF_API_KEY")

    await mkdir(join(seed, ".loopat", "vaults", "default", "envs"), { recursive: true })
    await writeFile(
      join(seed, ".loopat", "config.json"),
      JSON.stringify({ providers: { default: "" }, knowledge: { git: "" }, repos: [] }, null, 2),
    )
    await writeFile(join(seed, envRel), "before\n")
    await run(["git", "init", "-b", "main"], seed)
    await run(["git", "add", "."], seed)
    await run(
      ["git", "-c", "user.name=Loopat Test", "-c", "user.email=loopat-test@example.com", "commit", "-m", "seed personal"],
      seed,
    )
    await run(["git", "init", "--bare", origin])
    await run(["git", "remote", "add", "origin", origin], seed)
    await run(["git", "push", "-u", "origin", "main"], seed)
    await run(["git", "symbolic-ref", "HEAD", "refs/heads/main"], origin)

    await mkdir(join(home, "personal"), { recursive: true })
    await run(["git", "clone", origin, personal])

    await writeFile(join(seed, envRel), "after-value\n")
    await run(["git", "add", envRel], seed)
    await run(
      ["git", "-c", "user.name=Loopat Test", "-c", "user.email=loopat-test@example.com", "commit", "-m", "update env"],
      seed,
    )
    await run(["git", "push", "origin", "main"], seed)
    const updated = (await run(["git", "rev-parse", "--short", "HEAD"], seed)).stdout.trim()

    const script = `
      const { loadPersonalConfig } = await import(${JSON.stringify(join(import.meta.dir, "config.ts"))});
      const { createLoop } = await import(${JSON.stringify(join(import.meta.dir, "loops.ts"))});
      const { buildLoopEnv } = await import(${JSON.stringify(join(import.meta.dir, "podman.ts"))});
      const before = await loadPersonalConfig("alice", "default");
      if (before.vaultEnvs.ASDF_API_KEY !== "before") {
        throw new Error("expected the local checkout to start with the cached old env");
      }
      const meta = await createLoop({
        title: "vault refresh",
        createdBy: "alice",
        context: { personal: ${JSON.stringify(updated)} },
      });
      if (meta.versions?.personal !== ${JSON.stringify(updated)}) {
        throw new Error(\`expected personal version ${updated}, got \${meta.versions?.personal}\`);
      }
      const env = await buildLoopEnv({ loopId: meta.id, driver: "alice", vault: "default" });
      if (env.ASDF_API_KEY !== "after-value") {
        throw new Error(\`expected refreshed env, got length \${env.ASDF_API_KEY?.length ?? -1}\`);
      }
    `
    await run([process.execPath, "--eval", script], undefined, { LOOPAT_HOME: home })
  }, 20_000)

  test("preserves dirty personal edits while rebasing remote updates", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-create-dirty-refresh-"))
    const home = join(root, "home")
    const origin = join(root, "personal-origin.git")
    const seed = join(root, "seed")
    const personal = join(home, "personal", "alice")
    const envRel = join(".loopat", "vaults", "default", "envs", "ASDF_API_KEY")
    const configRel = join(".loopat", "config.json")
    const localRel = join(".loopat", "local-note.txt")

    await mkdir(join(seed, ".loopat", "vaults", "default", "envs"), { recursive: true })
    await writeFile(
      join(seed, configRel),
      JSON.stringify({
        providers: {
          default: "bailian/qwen3.7-plus",
          bailian: {
            baseUrl: "https://provider.example.test",
            apiKey: "${ASDF_API_KEY}",
            models: [{ id: "qwen3.7-plus", maxContextTokens: 1_000_000 }],
            maxContextTokens: 1_000_000,
          },
        },
        knowledge: { git: "" },
        repos: [],
      }, null, 2),
    )
    await writeFile(join(seed, envRel), "before\n")
    await run(["git", "init", "-b", "main"], seed)
    await run(["git", "add", "."], seed)
    await run(
      ["git", "-c", "user.name=Loopat Test", "-c", "user.email=loopat-test@example.com", "commit", "-m", "seed personal"],
      seed,
    )
    await run(["git", "init", "--bare", origin])
    await run(["git", "remote", "add", "origin", origin], seed)
    await run(["git", "push", "-u", "origin", "main"], seed)
    await run(["git", "symbolic-ref", "HEAD", "refs/heads/main"], origin)

    await mkdir(join(home, "personal"), { recursive: true })
    await run(["git", "clone", origin, personal])
    await writeFile(join(personal, localRel), "preserve me\n")
    const staleConfig = JSON.parse(await Bun.file(join(personal, configRel)).text())
    staleConfig.providers.bailian.maxContextTokens = 200_000
    staleConfig.providers.bailian.models = [{ id: "qwen3.7-plus" }]
    await writeFile(join(personal, configRel), JSON.stringify(staleConfig, null, 2) + "\n")

    await writeFile(join(seed, envRel), "after-value\n")
    await run(["git", "add", envRel], seed)
    await run(
      ["git", "-c", "user.name=Loopat Test", "-c", "user.email=loopat-test@example.com", "commit", "-m", "remote env update"],
      seed,
    )
    await run(["git", "push", "origin", "main"], seed)

    const script = `
      const { createLoop } = await import(${JSON.stringify(join(import.meta.dir, "loops.ts"))});
      const { loadPersonalConfig } = await import(${JSON.stringify(join(import.meta.dir, "config.ts"))});
      const { buildLoopEnv } = await import(${JSON.stringify(join(import.meta.dir, "podman.ts"))});
      const { loopContextPersonal } = await import(${JSON.stringify(join(import.meta.dir, "paths.ts"))});
      const meta = await createLoop({ title: "dirty vault refresh", createdBy: "alice" });
      if (meta.contextWarnings?.some((warning) => warning.includes("personal refresh"))) {
        throw new Error(\`unexpected personal refresh warning: \${meta.contextWarnings.join(", ")}\`);
      }
      const env = await buildLoopEnv({ loopId: meta.id, driver: "alice", vault: "default" });
      if (env.ASDF_API_KEY !== "after-value") {
        throw new Error("expected the remote env update after rebase");
      }
      const config = await loadPersonalConfig("alice", "default");
      const provider = config.providers.bailian;
      if (provider.maxContextTokens !== 1_000_000 || provider.models[0]?.maxContextTokens !== 1_000_000) {
        throw new Error(\`expected remote-authoritative 1M config, got \${JSON.stringify(provider)}\`);
      }
      const localNote = await Bun.file(loopContextPersonal(meta.id) + "/" + ${JSON.stringify(localRel)}).text();
      if (localNote.trim() !== "preserve me") {
        throw new Error("expected the dirty local edit to survive the refresh");
      }
    `
    await run([process.execPath, "--eval", script], undefined, { LOOPAT_HOME: home })

    const status = (await run(["git", "status", "--porcelain"], personal)).stdout.trim()
    expect(status).toBe("")
  }, 20_000)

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

  test("rejects single and multi-repo requests when any repo is missing from the roster", async () => {
    const root = await mkdtemp(join(tmpdir(), "loopat-create-repos-"))
    const home = join(root, "home")
    const user = "alice"

    await mkdir(join(home, "personal", user, ".loopat"), { recursive: true })
    await writeFile(
      join(home, "personal", user, ".loopat", "config.json"),
      JSON.stringify({
        providers: { default: "" },
        knowledge: { git: "" },
        repos: [{ name: "current", git: "/unused/current.git" }],
      }, null, 2),
    )

    const script = `
      const { createLoop } = await import(${JSON.stringify(join(import.meta.dir, "loops.ts"))});
      const cases = [
        {
          repo: "removed",
          error: 'repo "removed" not found / clone failed',
        },
        {
          repo: "current,removed",
          error: 'repo "removed" not found / clone failed',
        },
        {
          repo: "removed-a,removed-b",
          error: 'repo "removed-a", "removed-b" not found / clone failed',
        },
      ];
      for (const testCase of cases) {
        let actual = "";
        try {
          await createLoop({ title: "missing repo", createdBy: ${JSON.stringify(user)}, repo: testCase.repo });
        } catch (error) {
          actual = error instanceof Error ? error.message : String(error);
        }
        if (actual !== testCase.error) {
          throw new Error(\`expected "\${testCase.error}", got "\${actual}"\`);
        }
      }
    `
    await run([process.execPath, "--eval", script], undefined, { LOOPAT_HOME: home })
  })
})
