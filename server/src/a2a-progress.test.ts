import { describe, expect, test } from "bun:test"
import { A2AProgressTracker, buildA2AStartProgress } from "./a2a-progress"
import type { A2AExecutionRoute } from "./a2a-execution-router"

function route(requestIds: string[] = ["request-1"]): A2AExecutionRoute {
  return {
    profile: "customer-support-diagnostics",
    audience: "customer",
    intent: "request_diagnosis",
    mode: "fast_path",
    confidence: 0.96,
    params: { models: [], requestIds, regions: [] },
    missingParams: [],
    prompt: "",
  }
}

describe("A2A semantic progress", () => {
  test("builds a deterministic start message from routing metadata", () => {
    const message = buildA2AStartProgress(route(["a", "b"]))
    expect(message).toContain("已收到：2 个请求的异常诊断")
    expect(message).toContain("暂不判断具体责任方")
    expect(message).toContain("预计耗时：约 2～5 分钟")
    expect(message).not.toContain("request-1")
  })

  test("announces the UniTrace-only boundary for US requests", () => {
    const usRoute = route()
    usRoute.params.regions = ["us"]

    const message = buildA2AStartProgress(usRoute)
    expect(message).toContain("仅通过 UniTrace")
    expect(message).toContain("不使用 SLS、其他 Trace 工具或文档查询")
  })

  test("waits for all tool results and summarizes safe evidence categories", () => {
    const progress = new A2AProgressTracker(true)
    progress.onToolCall({ tool_use_id: "tool-1", tool: "mcp__spectrum-mcp__trace_request" })
    progress.onToolCall({ tool_use_id: "tool-2", tool: "mcp__spectrum-mcp__metrics" })
    progress.onToolResult({ tool_use_id: "tool-1", ok: true, output: "sensitive trace" })
    expect(progress.takeEvidenceProgress()).toBeNull()
    progress.onToolResult({ tool_use_id: "tool-2", ok: false, output: "internal failure" })

    const message = progress.takeEvidenceProgress()
    expect(message).toContain("证据收集完成")
    expect(message).toContain("请求链路")
    expect(message).toContain("成功 1 项")
    expect(message).toContain("1 项查询失败")
    expect(message).not.toContain("sensitive trace")
    expect(message).not.toContain("internal failure")
    expect(progress.takeEvidenceProgress()).toBeNull()
  })

  test("reports an evidence gap when every diagnostic query fails", () => {
    const progress = new A2AProgressTracker(true)
    progress.onToolCall({ tool_use_id: "tool-1", tool: "trace_request" })
    progress.onToolResult({ tool_use_id: "tool-1", ok: false })
    expect(progress.takeEvidenceProgress()).toContain("未返回可验证证据")
  })

  test("labels uni_trace as request trace evidence", () => {
    const progress = new A2AProgressTracker(true)
    progress.onToolCall({ tool_use_id: "tool-unitrace", tool: "mcp__spectrum-mcp__uni_trace" })
    progress.onToolResult({ tool_use_id: "tool-unitrace", ok: true })
    expect(progress.takeEvidenceProgress()).toContain("请求链路")
  })

  test("emits each final stage once and skips evidence for general answers", () => {
    const general = new A2AProgressTracker(false)
    expect(general.takeEvidenceFallback()).toBeNull()
    expect(general.takeResultProgress()).toBe("### 答疑结果\n\n")
    expect(general.takeResultProgress()).toBeNull()
  })
})
