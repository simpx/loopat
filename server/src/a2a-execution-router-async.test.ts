import { describe, expect, test } from "bun:test"
import { routeA2ATurnAsync, type IntentClassifierFn } from "./a2a-execution-router"
import type { IntentClassification, IntentClassifyOutcome } from "./a2a-intent-classifier"

// Build a fake classifier fn that records how many times it was called.
function fakeClassifier(outcome: IntentClassifyOutcome, counter: { n: number }): IntentClassifierFn {
  return async () => {
    counter.n += 1
    return outcome
  }
}

function ok(intentId: IntentClassification["intentId"], confidence = 0.95): IntentClassifyOutcome {
  return {
    ok: true,
    classification: { intentId, confidence, candidates: [], reason: "", latencyMs: 5, lowConfidence: confidence < 0.6 },
  }
}

describe("routeA2ATurnAsync", () => {
  test("no classifier → pure rule cascade (source rule_disabled)", async () => {
    const { route, decision } = await routeA2ATurnAsync("qwen3.7-plus 最近限流情况", { skillId: undefined })
    expect(decision.source).toBe("rule_disabled")
    expect(decision.intent).toBe(route.intent)
    expect(route.intent).toBe("throttling_analysis") // rule still works
  })

  test("structured signal (CI report URL) short-circuits — model NOT called", async () => {
    const counter = { n: 0 }
    const clf = fakeClassifier(ok("general"), counter)
    const text = "诊断 https://dashscope-spectrum.alibaba-inc.com/console/devops/ci-summary/detail?cnm=unici_chimp_case.yaml&wid=670185ef"
    const { route, decision } = await routeA2ATurnAsync(text, {}, clf)
    expect(counter.n).toBe(0) // regex-certain signal → never consult the model
    expect(decision.source).toBe("rule_deterministic")
    expect(route.intent).toBe("ci_report_diagnosis")
  })

  test("structured batch ID short-circuits the model classifier", async () => {
    const counter = { n: 0 }
    const clf = fakeClassifier(ok("general"), counter)
    const { route, decision } = await routeA2ATurnAsync(
      "查询batch任务batch_acdfabf9-6209-46fd-b7b0-2f51dedc0963执行情况",
      {},
      clf,
    )
    expect(counter.n).toBe(0)
    expect(decision.source).toBe("rule_deterministic")
    expect(route.intent).toBe("batch_task_status")
  })

  test("model success wins for a plain-text turn (source model)", async () => {
    const counter = { n: 0 }
    const clf = fakeClassifier(ok("request_diagnosis"), counter)
    const { route, decision } = await routeA2ATurnAsync("帮我看看这个请求为什么报错了 abc-1234-def-5678-....", {}, clf)
    expect(counter.n).toBe(1)
    expect(decision.source).toBe("model")
    expect(decision.modelIntent).toBe("request_diagnosis")
  })

  test("★ product_behavior becomes reachable from plain text (no skillId)", async () => {
    const counter = { n: 0 }
    const clf = fakeClassifier(ok("product_behavior"), counter)
    const { route, decision } = await routeA2ATurnAsync("这个模型的输出内容断句不太对", {}, clf)
    expect(decision.source).toBe("model")
    expect(route.intent).toBe("product_behavior")
  })

  test("model failure → rule fallback, carrying the failure code", async () => {
    const counter = { n: 0 }
    const clf = fakeClassifier({ ok: false, failure: "timeout" }, counter)
    const { route, decision } = await routeA2ATurnAsync("qwen3.7-plus 最近限流情况", {}, clf)
    expect(decision.source).toBe("rule_fallback")
    expect(decision.failure).toBe("timeout")
    expect(route.intent).toBe("throttling_analysis") // rule verdict used
  })

  test("requiresModelAnchor guard still applies to a model-chosen intent", async () => {
    const counter = { n: 0 }
    // Model says throttling, but the text names no model → guard downgrades to general.
    const clf = fakeClassifier(ok("throttling_analysis"), counter)
    const { route, decision } = await routeA2ATurnAsync("为什么被限流了", {}, clf)
    expect(decision.modelIntent).toBe("throttling_analysis")
    expect(route.intent).toBe("general") // boundary/guard applied after the model
    expect(decision.intent).toBe("general") // decision.intent reflects the FINAL routed intent
  })
})
