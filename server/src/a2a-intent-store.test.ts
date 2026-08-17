import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  A2AIntentStore,
  isValidIntentId,
  l2normalize,
  parseIntentsYaml,
  type Embedder,
  type IntentDef,
} from "./a2a-intent-store"

// A fake embedder that returns a fixed vector per exact text. Unknown text
// throws so tests never silently pass on a typo.
function fakeEmbedder(table: Record<string, number[]>): Embedder {
  return {
    async embed(texts: string[]): Promise<Float64Array[]> {
      return texts.map((t) => {
        const v = table[t]
        if (!v) throw new Error(`fakeEmbedder: no vector for ${JSON.stringify(t)}`)
        return new Float64Array(v)
      })
    },
  }
}

describe("parseIntentsYaml", () => {
  test("parses block scalars, nested lists, comments and empty examples", () => {
    const raw = `# comment
- intent_id: request_diagnosis
  name: 请求链路诊断
  description: >
    line1
    line2
  examples:
    - 帮我看看这个请求为什么报错了
    - "request_id=abc-123 排查一下: 什么问题"
- intent_id: general
  name: 通用
  description: 其他情况
  examples: []
`
    const defs = parseIntentsYaml(raw)
    expect(defs).toHaveLength(2)
    expect(defs[0].intentId).toBe("request_diagnosis")
    // block scalar folds to a single line
    expect(defs[0].description).toBe("line1 line2")
    expect(defs[0].examples).toEqual(["帮我看看这个请求为什么报错了", "request_id=abc-123 排查一下: 什么问题"])
    expect(defs[1].examples).toEqual([])
  })

  test("rejects an invalid intent_id (whitelist enforcement)", () => {
    const raw = `- intent_id: not_a_real_intent
  name: x
  description: y
`
    expect(() => parseIntentsYaml(raw)).toThrow(/invalid intent_id/)
  })

  test("rejects duplicate intent_id", () => {
    const raw = `- intent_id: general
  name: a
  description: a
- intent_id: general
  name: b
  description: b
`
    expect(() => parseIntentsYaml(raw)).toThrow(/duplicate intent_id/)
  })

  test("rejects a non-list top level", () => {
    expect(() => parseIntentsYaml("intent_id: general\nname: x\ndescription: y\n")).toThrow(/top-level must be a list/)
  })

  test("rejects non-string examples", () => {
    const raw = `- intent_id: general
  name: x
  description: y
  examples:
    - 123
`
    // YAML parses 123 as a number → must be rejected
    expect(() => parseIntentsYaml(raw)).toThrow(/examples must be a list of strings/)
  })
})

describe("isValidIntentId", () => {
  test("accepts enum members and rejects others", () => {
    expect(isValidIntentId("request_diagnosis")).toBe(true)
    expect(isValidIntentId("general")).toBe(true)
    expect(isValidIntentId("nope")).toBe(false)
    expect(isValidIntentId(123)).toBe(false)
    expect(isValidIntentId(undefined)).toBe(false)
  })
})

describe("bundled a2a-intents.yaml", () => {
  test("parses and exactly matches the 12 A2AExecutionIntent members", () => {
    const raw = readFileSync(join(import.meta.dir, "..", "templates", "a2a-intents.yaml"), "utf8")
    const defs = parseIntentsYaml(raw)
    const ids = defs.map((d) => String(d.intentId)).sort()
    expect(ids).toEqual(
      [
        "batch_task_status",
        "ci_report_diagnosis",
        "general",
        "integration_config",
        "mixed",
        "model_availability",
        "product_behavior",
        "quota_request_diagnosis",
        "request_diagnosis",
        "throttling_analysis",
        "ttft_comparison",
        "user_batch_task_summary",
      ].sort(),
    )
    // every intent carries at least a description or examples so it is recallable
    for (const d of defs) expect(d.description.length > 0 || d.examples.length > 0).toBe(true)
  })
})

describe("l2normalize", () => {
  test("normalizes to unit length; zero vector stays zero", () => {
    const n = l2normalize([3, 4])
    expect(n[0]).toBeCloseTo(0.6, 6)
    expect(n[1]).toBeCloseTo(0.8, 6)
    const z = l2normalize([0, 0])
    expect(z[0]).toBe(0)
    expect(z[1]).toBe(0)
  })
})

describe("A2AIntentStore.recall", () => {
  const defs: IntentDef[] = [
    { intentId: "request_diagnosis", name: "A", description: "", examples: ["a1", "a2"] },
    { intentId: "throttling_analysis", name: "B", description: "", examples: ["b1"] },
  ]
  // a1 is identical to the query (sim 1), a2 is orthogonal (sim 0),
  // b1 is close (sim 0.8). Max-aggregation ⇒ A wins (1). Mean would pick B (0.8 > 0.5).
  const embedder = fakeEmbedder({
    a1: [1, 0, 0],
    a2: [0, 1, 0],
    b1: [0.8, 0.6, 0],
    q: [1, 0, 0],
  })

  test("aggregates per intent by MAX, not mean", async () => {
    const store = await A2AIntentStore.build(defs, embedder, "hash1")
    const [qv] = await embedder.embed(["q"])
    const cands = store.recall(qv, 5)
    expect(cands[0].intentId).toBe("request_diagnosis")
    expect(cands[0].similarity).toBeCloseTo(1, 6)
    expect(cands[1].intentId).toBe("throttling_analysis")
    expect(cands[1].similarity).toBeCloseTo(0.8, 6)
  })

  test("respects topk", async () => {
    const store = await A2AIntentStore.build(defs, embedder, "hash1")
    const [qv] = await embedder.embed(["q"])
    expect(store.recall(qv, 1)).toHaveLength(1)
    expect(store.recall(qv, 1)[0].intentId).toBe("request_diagnosis")
  })

  test("carries the yaml hash for cache keying", async () => {
    const store = await A2AIntentStore.build(defs, embedder, "hash-xyz")
    expect(store.yamlHash).toBe("hash-xyz")
  })
})
