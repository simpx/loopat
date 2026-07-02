import { describe, expect, test } from "bun:test"
import { prepareA2ATurn } from "./a2a"

describe("prepareA2ATurn", () => {
  test("routes aone-ai customer-support turns when enabled", () => {
    const prepared = prepareA2ATurn({
      text: "glm-5.2模型的增速限流配置",
      source: "aone-ai",
      skillId: "service_status_check",
      cardName: "Bailian SRE Customer Support",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
      profiles: ["sre"],
    })

    expect(prepared.route?.intent).toBe("throttling_analysis")
    expect(prepared.route?.profile).toBe("customer-support-diagnostics")
    expect(prepared.route?.executionPolicy?.allowedMcpPrefixes).toEqual(["mcp__spectrum-mcp__"])
    expect(prepared.route?.executionPolicy?.allowedTools).toContain("mcp__spectrum-mcp__trace_request")
    expect(prepared.route?.executionPolicy?.allowedTools).not.toContain("mcp__spectrum-mcp__sls_query")
    expect(prepared.route?.executionPolicy?.deniedTools).toContain("mcp__spectrum-mcp__sls_query")
    expect(prepared.text).toContain("Execution template: customer-safe throttling analysis")
    expect(prepared.text).toContain("Raw SLS is not allowed")
    expect(prepared.text).toContain("Those wrappers may query SLS internally")
  })

  test("does not affect ordinary A2A callers or disabled settings", () => {
    const text = "glm-5.2模型的增速限流配置"
    expect(prepareA2ATurn({ text, source: "aone-ai", importParts: [] }, { a2aRouterEnabled: false }).text).toBe(text)
    expect(prepareA2ATurn({ text, source: "other", importParts: [] }, { a2aRouterEnabled: true }).text).toBe(text)
  })

  test("leaves general routed turns to the baseline A2A boundary", () => {
    const text = "解释一下 AccessKey 怎么配置"
    const prepared = prepareA2ATurn({
      text,
      source: "aone-ai",
      skillId: "access_config_help",
      cardName: "Bailian SRE Customer Support",
      importParts: [],
    }, {
      a2aRouterEnabled: true,
      a2aRouterRolloutPercent: 100,
    })

    expect(prepared.text).toBe(text)
    expect(prepared.route).toBeUndefined()
    expect(prepared.audience).toBe("customer")
  })
})
