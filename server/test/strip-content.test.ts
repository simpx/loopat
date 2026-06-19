/**
 * Pure-function tests for history sanitizers used to keep cross-model history
 * valid: stripImagesFromContent (tool_result images break non-Claude /
 * OpenAI-compat gateways) and stripThinkingFromContent (cross-Claude thinking
 * signature mismatches), plus the isClaudeModelId heuristic.
 *
 * NOTE: LOOPAT_HOME must be set before source imports (paths.ts reads it).
 */
import { test, expect, describe } from "bun:test"

process.env.LOOPAT_HOME ??= `/tmp/loopat-strip-test-${process.pid}`

const { stripImagesFromContent, stripThinkingFromContent, isClaudeModelId } = await import("../src/session")

describe("isClaudeModelId", () => {
  test("claude ids are claude; gateway models are not", () => {
    expect(isClaudeModelId("claude-opus-4-7")).toBe(true)
    expect(isClaudeModelId("claude-opus-4-7[1m]")).toBe(true)
    expect(isClaudeModelId("qwen3.7-max")).toBe(false)
    expect(isClaudeModelId("deepseek-v4-pro")).toBe(false)
    expect(isClaudeModelId(undefined)).toBe(false)
  })
})

describe("stripImagesFromContent", () => {
  test("removes an image nested in a tool_result, keeps its text", () => {
    const content = [
      { type: "tool_result", tool_use_id: "t1", content: [
        { type: "text", text: "Read /tmp/x.png" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      ] },
    ]
    const r = stripImagesFromContent(content)
    expect(r.removed).toBe(1)
    expect(r.content[0].content).toEqual([{ type: "text", text: "Read /tmp/x.png" }])
  })

  test("tool_result that was image-only gets a text placeholder (stays valid)", () => {
    const content = [
      { type: "tool_result", tool_use_id: "t1", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      ] },
    ]
    const r = stripImagesFromContent(content)
    expect(r.removed).toBe(1)
    expect(r.content[0].content).toEqual([{ type: "text", text: "[image omitted — model has no vision]" }])
  })

  test("removes top-level (user-attached) image items", () => {
    const content = [
      { type: "text", text: "look at this" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } },
    ]
    const r = stripImagesFromContent(content)
    expect(r.removed).toBe(1)
    expect(r.content).toEqual([{ type: "text", text: "look at this" }])
  })

  test("no-op when there are no images", () => {
    const content = [
      { type: "text", text: "hi" },
      { type: "tool_use", id: "t1", name: "Bash", input: {} },
      { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "ok" }] },
    ]
    const r = stripImagesFromContent(content)
    expect(r.removed).toBe(0)
    expect(r.content).toEqual(content)
  })

  test("counts images across multiple tool_results + top-level", () => {
    const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } }
    const content = [
      { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "t" }, img] },
      { type: "tool_result", tool_use_id: "b", content: [img, img] },
      img,
    ]
    const r = stripImagesFromContent(content)
    expect(r.removed).toBe(4)
  })
})

describe("stripThinkingFromContent", () => {
  test("removes thinking + redacted_thinking, keeps text/tool blocks", () => {
    const content = [
      { type: "thinking", thinking: "...", signature: "sig" },
      { type: "redacted_thinking", data: "..." },
      { type: "text", text: "answer" },
      { type: "tool_use", id: "t1", name: "Bash", input: {} },
    ]
    const r = stripThinkingFromContent(content)
    expect(r.removed).toBe(2)
    expect(r.content.map((c: any) => c.type)).toEqual(["text", "tool_use"])
  })

  test("does not touch images (that's the other sanitizer)", () => {
    const content = [{ type: "image", source: {} }, { type: "text", text: "x" }]
    const r = stripThinkingFromContent(content)
    expect(r.removed).toBe(0)
  })
})
