import { describe, expect, test } from "bun:test"
import { routeA2ATurn } from "./a2a-execution-router"

describe("routeA2ATurn", () => {
  test("routes model availability with structured parameters to fast path", () => {
    const route = routeA2ATurn(`查询 qwen3.7-plus 今天下午13点到14点的服务可用性指标，是否跌破99%

[structured input]
- time_window: 2026-07-01 13:00~14:00
- model: qwen3.7-plus`)

    expect(route.intent).toBe("model_availability")
    expect(route.profile).toBe("sre-diagnostics")
    expect(route.mode).toBe("fast_path")
    expect(route.params.models).toContain("qwen3.7-plus")
    expect(route.params.timeRange).toBe("2026-07-01 13:00~14:00")
    expect(route.prompt).toContain("Execution template: model availability")
    expect(route.prompt).toContain("spectrum-mcp tools directly")
    expect(route.executionPolicy?.deniedTools).toContain("Skill")
    expect(route.executionPolicy?.allowedMcpPrefixes).toEqual(["mcp__spectrum-mcp__"])
  })

  test("routes request diagnosis by request id", () => {
    const id = "6c5f9de0-85e6-4744-935b-7e351860f8ae"
    const route = routeA2ATurn(`查看请求 ${id}，分析重复输出和内部重试`)

    expect(route.intent).toBe("request_diagnosis")
    expect(route.mode).toBe("fast_path")
    expect(route.params.requestIds).toEqual([id])
    expect(route.prompt).toContain("retry_count")
  })

  test("routes TTFT comparison and extracts models and regions", () => {
    const route = routeA2ATurn("对比 us-east-1 和 cn-beijing 的 glm-5.2 首包耗时，按 input 长度分桶")

    expect(route.intent).toBe("ttft_comparison")
    expect(route.mode).toBe("fast_path")
    expect(route.params.models).toContain("glm-5.2")
    expect(route.params.regions).toEqual(["us-east-1", "cn-beijing"])
    expect(route.prompt).toContain("<=8k, 8k-16k, 16k-32k and 32k-64k")
  })

  test("routes throttling analysis", () => {
    const route = routeA2ATurn("查询 glm-5.2 最近15分钟的 BurstRate、RPM、TPM 和并发限流配置")

    expect(route.intent).toBe("throttling_analysis")
    expect(route.mode).toBe("fast_path")
    expect(route.prompt).toContain("incr_rate_limit")
    expect(route.prompt).toContain("short sliding window")
    expect(route.prompt).toMatch(/Resolved time range: from_epoch=\d+, to_epoch=\d+/)
    expect(route.prompt).toContain("Use exactly these epoch values")
  })

  test("falls back when required parameters are missing", () => {
    const route = routeA2ATurn("今天服务可用性有没有跌破 99%？")

    expect(route.intent).toBe("model_availability")
    expect(route.mode).toBe("slow_path")
    expect(route.missingParams).toEqual(["model"])
    expect(route.prompt).toContain("Missing parameters: model")
  })

  test("leaves general turns unchanged", () => {
    const text = "解释一下这个仓库的架构"
    const route = routeA2ATurn(text)

    expect(route.intent).toBe("general")
    expect(route.profile).toBe("general")
    expect(route.mode).toBe("slow_path")
    expect(route.prompt).toBe(text)
  })

  test("the policy isolates current-turn entities from prior turns", () => {
    const route = routeA2ATurn("查询 qwen3.7-plus 最近 1 小时的限流情况")

    expect(route.prompt).toContain("applies only to the current turn")
    expect(route.prompt).toContain("do not inherit model, request_id, region or time range")
  })
})
