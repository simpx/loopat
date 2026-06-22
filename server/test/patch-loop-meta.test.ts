/**
 * patchLoopMeta deep-merges the nested `config` object so a partial config
 * write doesn't clobber sibling keys (regression: UI-selected provider /
 * default_model lost after idle-timeout respawn because a later
 * `{config:{permission_mode}}` patch wiped default_model).
 *
 * NOTE: LOOPAT_HOME must be set BEFORE source imports (paths.ts captures it at
 * module load time).
 */
import { test, expect, describe, beforeEach } from "bun:test"
import { mkdir, writeFile, rm } from "node:fs/promises"
import { dirname } from "node:path"

process.env.LOOPAT_HOME ??= `/tmp/loopat-patchmeta-test-${process.pid}`

const { patchLoopMeta, getLoop } = await import("../src/loops")
const { loopMetaPath } = await import("../src/paths")

const ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

async function seed(meta: any) {
  const p = loopMetaPath(ID)
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, JSON.stringify(meta, null, 2))
}

beforeEach(async () => {
  await rm(dirname(loopMetaPath(ID)), { recursive: true, force: true })
})

describe("patchLoopMeta — config deep-merge", () => {
  test("partial config patch preserves sibling config keys (the provider-loss bug)", async () => {
    await seed({
      id: ID,
      createdBy: "alice",
      title: "t",
      config: { default_model: "idea-mo", default_model_id: "claude-opus-4-7", vault: "default", profiles: ["sre"] },
    })

    // A later permission_mode patch must NOT wipe default_model / vault / profiles.
    const updated = await patchLoopMeta(ID, { config: { permission_mode: "plan" } as any })

    expect(updated!.config).toEqual({
      default_model: "idea-mo",
      default_model_id: "claude-opus-4-7",
      vault: "default",
      profiles: ["sre"],
      permission_mode: "plan",
    } as any)

    // And it's actually persisted to disk.
    const reread = await getLoop(ID)
    expect((reread!.config as any).default_model).toBe("idea-mo")
    expect((reread!.config as any).permission_mode).toBe("plan")
  })

  test("provider_select then permission_mode then respawn-read keeps the selected provider", async () => {
    await seed({ id: ID, createdBy: "alice", config: { vault: "default" } })
    // 1) user picks provider/model (provider_select handler)
    await patchLoopMeta(ID, { config: { default_model: "idea-mo", default_model_id: "claude-opus-4-7" } as any })
    // 2) a turn with a different permission mode (the clobber path)
    await patchLoopMeta(ID, { config: { permission_mode: "acceptEdits" } as any })
    // 3) what the next session spawn reads
    const meta = await getLoop(ID)
    expect((meta!.config as any).default_model).toBe("idea-mo")
    expect((meta!.config as any).vault).toBe("default")
  })

  test("top-level fields still patch normally", async () => {
    await seed({ id: ID, createdBy: "alice", title: "old", config: { vault: "default" } })
    const updated = await patchLoopMeta(ID, { title: "new" })
    expect(updated!.title).toBe("new")
    expect((updated!.config as any).vault).toBe("default")
  })
})
