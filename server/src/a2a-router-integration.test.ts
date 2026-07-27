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
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).toContain("trace_request")
    expect(prepared.route?.executionPolicy?.allowedToolCapabilities).not.toContain("sls_query")
    expect(prepared.route?.executionPolicy?.deniedToolCapabilities).toContain("sls_query")
    expect(prepared.text).toContain("Execution template: customer-safe throttling analysis")
    expect(prepared.text).toContain("Raw SLS is not allowed")
    expect(prepared.text).toContain("Those wrappers may query SLS internally")
  })

  test("routes Aone AI by default but respects opt-out and other callers", () => {
    const text = "glm-5.2模型的增速限流配置"
    expect(prepareA2ATurn({ text, source: "aone-ai", importParts: [] }, {}).route?.intent).toBe("throttling_analysis")
    expect(prepareA2ATurn({ text, source: "aone-ai", importParts: [] }, { a2aRouterEnabled: false }).text).toBe(text)
    expect(prepareA2ATurn({ text, source: "other", importParts: [] }, { a2aRouterEnabled: true }).text).toBe(text)
  })

  test("routes access configuration through versioned documentation evidence", () => {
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

    expect(prepared.text).toContain(text)
    expect(prepared.route?.intent).toBe("integration_config")
    expect(prepared.route?.executionPolicy?.allowedTools).toEqual(["WebSearch", "WebFetch"])
    expect(prepared.audience).toBe("customer")
  })
})
