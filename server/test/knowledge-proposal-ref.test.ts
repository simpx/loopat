/**
 * L1 — parseRepoRef: derive {owner,name} from a knowledge repo git URL for
 * cross-review PR/MR creation (the D8 fallback when no structured ref is set).
 * Must handle ssh + https, optional .git, and GitLab nested namespaces.
 * // G-XREVIEW-01
 */
import { test, expect, describe } from "bun:test"

const { parseRepoRef } = await import("../src/loops")

describe("parseRepoRef — G-XREVIEW-01", () => {
  test("ssh scp-style with .git", () => {
    expect(parseRepoRef("git@gitlab.alibaba-inc.com:dashscope/knowledge.git")).toEqual({ owner: "dashscope", name: "knowledge" })
  })
  test("ssh without .git", () => {
    expect(parseRepoRef("git@github.com:alice/knowledge")).toEqual({ owner: "alice", name: "knowledge" })
  })
  test("https with .git", () => {
    expect(parseRepoRef("https://github.com/alice/knowledge.git")).toEqual({ owner: "alice", name: "knowledge" })
  })
  test("https without .git", () => {
    expect(parseRepoRef("https://code.alibaba-inc.com/dashscope/knowledge")).toEqual({ owner: "dashscope", name: "knowledge" })
  })
  test("GitLab nested namespace — owner keeps the full group path", () => {
    expect(parseRepoRef("git@gitlab.example.com:group/subgroup/project.git")).toEqual({ owner: "group/subgroup", name: "project" })
    expect(parseRepoRef("https://gitlab.example.com/group/subgroup/project")).toEqual({ owner: "group/subgroup", name: "project" })
  })
  test("token-embedded https (personal-repo style) still parses path", () => {
    expect(parseRepoRef("https://alice:ghp_xxx@github.com/alice/knowledge.git")).toEqual({ owner: "alice", name: "knowledge" })
  })
  test("garbage / single-segment → null", () => {
    expect(parseRepoRef("")).toBeNull()
    expect(parseRepoRef("not-a-url")).toBeNull()
    expect(parseRepoRef("https://host/onlyone")).toBeNull()
  })
})
