import { describe, expect, test } from "bun:test"
import { A2AProgressTracker, buildA2AStartProgress } from "./a2a-progress"
import type { A2AExecutionRoute } from "./a2a-execution-router"

function route(requestIds: string[] = ["request-1"]): A2AExecutionRoute {
  return {
    scenarioId: "request_diagnosis",
    profile: "customer-support-diagnostics",
    audience: "customer",
    intent: "request_diagnosis",
    mode: "fast_path",
    confidence: 0.96,
    params: { batchIds: [], models: [], requestIds, regions: [] },
    missingParams: [],
    prompt: "",
  }
}

describe("A2A semantic progress", () => {
  test("announces the dedicated Batch status path", () => {
    const batchRoute: A2AExecutionRoute = {
      ...route([]),
      scenarioId: "batch_task_status",
      intent: "batch_task_status",
      params: {
        batchIds: ["batch_acdfabf9-6209-46fd-b7b0-2f51dedc0963"],
        models: [],
        requestIds: [],
        regions: [],
      },
    }
    const message = buildA2AStartProgress(batchRoute)
    expect(message).toContain("正在查看这个 Batch 任务")
    expect(message).toContain("Batch 专用状态接口")
  })

  test("builds a deterministic start message from routing metadata", () => {
    const message = buildA2AStartProgress(route(["a", "b"]))
    expect(message).toContain("正在查看2 个请求的异常情况")
    expect(message).toContain("查看请求的调用链路和返回状态")
    expect(message).toContain("预计需要约 2～5 分钟")
    expect(message).not.toContain("request-1")
    expect(message).not.toContain("###")
  })

  test("announces the UniTrace-only boundary for US requests", () => {
    const usRoute = route()
    usRoute.params.regions = ["us"]

    const message = buildA2AStartProgress(usRoute)
    expect(message).toContain("查看该区域请求的调用情况")
    expect(message).not.toMatch(/UniTrace|SLS|Trace/)
  })

  test("sets expectations for complete CI failed-case coverage", () => {
    const ciRoute = route([])
    ciRoute.intent = "ci_report_diagnosis"
    ciRoute.params.ciReportFile = "unici_chimp_manual_example.yaml"

    const message = buildA2AStartProgress(ciRoute)
    expect(message).toContain("CI 报告中的全部失败 case 和根因")
    expect(message).toContain("生成失败族覆盖计划")
    expect(message).toContain("预计需要约 5～15 分钟")
  })

  test("waits for all tool results and summarizes safe evidence categories", () => {
    const progress = new A2AProgressTracker(true)
    progress.onToolCall({ tool_use_id: "tool-1", tool: "mcp__spectrum-mcp__trace_request" })
    progress.onToolCall({ tool_use_id: "tool-2", tool: "mcp__spectrum-mcp__metrics" })
    progress.onToolResult({ tool_use_id: "tool-1", ok: true, output: "sensitive trace" })
    expect(progress.takeEvidenceProgress()).toBeNull()
    progress.onToolResult({ tool_use_id: "tool-2", ok: false, output: "internal failure" })

    const message = progress.takeEvidenceProgress()
    expect(message).toContain("请求链路")
    expect(message).toContain("正在整理结果")
    expect(message).not.toMatch(/成功 \d+ 项|查询失败|证据/)
    expect(message).not.toContain("sensitive trace")
    expect(message).not.toContain("internal failure")
    expect(progress.takeEvidenceProgress()).toBeNull()
  })

  test("reports an evidence gap when every diagnostic query fails", () => {
    const progress = new A2AProgressTracker(true)
    progress.onToolCall({ tool_use_id: "tool-1", tool: "trace_request" })
    progress.onToolResult({ tool_use_id: "tool-1", ok: false })
    expect(progress.takeEvidenceProgress()).toBe("暂时没有查到更多相关信息，正在整理现有结果。\n\n")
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
    expect(general.takeResultProgress()).toBeNull()
    expect(general.takeResultProgress()).toBeNull()
  })
})
