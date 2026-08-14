import { describe, expect, test } from "bun:test"
import { A2AIntentStore, type Embedder, type IntentDef } from "./a2a-intent-store"
import { A2AIntentClassifier, type LlmJudge, type LlmJudgeResult } from "./a2a-intent-classifier"

const DEFS: IntentDef[] = [
  { intentId: "request_diagnosis", name: "A", description: "", examples: ["a1"] },
  { intentId: "throttling_analysis", name: "B", description: "", examples: ["b1"] },
  { intentId: "general", name: "G", description: "", examples: ["g1"] },
]

// Every text the store or a query needs a vector for.
function embedder(extra: Record<string, number[]> = {}, counter?: { n: number }): Embedder {
  const table: Record<string, number[]> = {
    a1: [1, 0, 0],
    b1: [0, 1, 0],
    g1: [0, 0, 1],
    q: [1, 0, 0],
    ...extra,
  }
  return {
    async embed(texts: string[]): Promise<Float64Array[]> {
      if (counter) counter.n += 1
      return texts.map((t) => {
        const v = table[t]
        if (!v) throw new Error(`no vector for ${JSON.stringify(t)}`)
        return new Float64Array(v)
      })
    },
  }
}

function judgeReturning(result: LlmJudgeResult, counter?: { n: number }): LlmJudge {
  return {
    async judge(): Promise<LlmJudgeResult> {
      if (counter) counter.n += 1
      return result
    },
  }
}

async function buildStore(emb: Embedder): Promise<A2AIntentStore> {
  return A2AIntentStore.build(DEFS, emb, "hashA")
}

describe("A2AIntentClassifier.classify", () => {
  test("high-confidence match returns the judged intent", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    const clf = new A2AIntentClassifier(store, emb, judgeReturning({ intentId: "request_diagnosis", confidence: 0.95, reason: "r" }))
    const out = await clf.classify("q")
    expect(out.ok).toBe(true)
    if (out.ok) {
      expect(out.classification.intentId).toBe("request_diagnosis")
      expect(out.classification.confidence).toBeCloseTo(0.95, 6)
      expect(out.classification.lowConfidence).toBe(false)
      expect(out.classification.candidates.length).toBeGreaterThan(0)
    }
  })

  test("low confidence (< threshold) is forced to general", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    const clf = new A2AIntentClassifier(store, emb, judgeReturning({ intentId: "request_diagnosis", confidence: 0.4, reason: "" }), { threshold: 0.6 })
    const out = await clf.classify("q")
    expect(out.ok).toBe(true)
    if (out.ok) {
      expect(out.classification.intentId).toBe("general")
      expect(out.classification.lowConfidence).toBe(true)
    }
  })

  test("an invalid intent id never pollutes routing (invalid_output)", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    const clf = new A2AIntentClassifier(store, emb, judgeReturning({ intentId: "totally_bogus", confidence: 0.99, reason: "" }))
    const out = await clf.classify("q")
    expect(out).toEqual({ ok: false, failure: "invalid_output" })
  })

  test("empty intent id (no-match convention) becomes general, not a failure", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    const clf = new A2AIntentClassifier(store, emb, judgeReturning({ intentId: "", confidence: 0.1, reason: "no match" }))
    const out = await clf.classify("q")
    expect(out.ok).toBe(true)
    if (out.ok) {
      expect(out.classification.intentId).toBe("general")
      expect(out.classification.lowConfidence).toBe(true)
    }
  })

  test("judge throwing yields http_error, not a throw", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    const judge: LlmJudge = { async judge() { throw new Error("boom 500") } }
    const clf = new A2AIntentClassifier(store, emb, judge)
    const out = await clf.classify("q")
    expect(out).toEqual({ ok: false, failure: "http_error" })
  })

  test("★ an aborted request (AbortSignal.timeout) reports timeout, not http_error", async () => {
    // `AbortSignal.timeout()` rejects with a TimeoutError whose message is
    // "The operation timed out." — the space means a naive /timeout/ test misses
    // it. Guard against regressing the failure classification, since the
    // rollout playbook keys off `intentFailure` to tell timeouts from HTTP errors.
    const emb = embedder()
    const store = await buildStore(emb)
    const judge: LlmJudge = {
      async judge() {
        const e = new Error("The operation timed out.")
        e.name = "TimeoutError"
        throw e
      },
    }
    const clf = new A2AIntentClassifier(store, emb, judge)
    expect(await clf.classify("q")).toEqual({ ok: false, failure: "timeout" })
  })

  test("embedder aborting also reports timeout", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    const aborting: Embedder = {
      async embed() {
        const e = new Error("The operation timed out.")
        e.name = "TimeoutError"
        throw e
      },
    }
    const judge: LlmJudge = { async judge() { return { intentId: "general", confidence: 1, reason: "n/a" } } }
    const clf = new A2AIntentClassifier(store, aborting, judge)
    expect(await clf.classify("q")).toEqual({ ok: false, failure: "timeout" })
  })

  test("a slow pipeline times out and falls back", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    const slow: LlmJudge = {
      async judge() {
        await new Promise((r) => setTimeout(r, 80))
        return { intentId: "request_diagnosis", confidence: 0.9, reason: "" }
      },
    }
    const clf = new A2AIntentClassifier(store, emb, slow, { timeoutMs: 15 })
    const out = await clf.classify("q")
    expect(out).toEqual({ ok: false, failure: "timeout" })
  })

  test("cache: identical query does not re-run embedding or judge", async () => {
    const embCount = { n: 0 }
    const judgeCount = { n: 0 }
    const emb = embedder({}, embCount)
    const store = await buildStore(emb) // build consumes 1 embed call for the index
    const embedAfterBuild = embCount.n
    const clf = new A2AIntentClassifier(store, emb, judgeReturning({ intentId: "request_diagnosis", confidence: 0.9, reason: "" }, judgeCount))
    await clf.classify("q")
    await clf.classify("q")
    expect(embCount.n).toBe(embedAfterBuild + 1) // only the first classify embeds the query
    expect(judgeCount.n).toBe(1) // judge called once
  })

  test("circuit breaker opens after N failures, then recovers after cooldown", async () => {
    const emb = embedder()
    const store = await buildStore(emb)
    let clock = 1000
    const failing: LlmJudge = { async judge() { throw new Error("boom") } }
    const clf = new A2AIntentClassifier(store, emb, failing, {
      circuitThreshold: 2,
      circuitCooldownMs: 500,
      now: () => clock,
    })
    // two failures trip the breaker
    expect((await clf.classify("q")).ok).toBe(false)
    expect((await clf.classify("q")).ok).toBe(false)
    // now the breaker is open: returns circuit_open WITHOUT invoking the pipeline
    const opened = await clf.classify("q")
    expect(opened).toEqual({ ok: false, failure: "circuit_open" })
    // advance past cooldown → breaker allows a retry (which fails again → http_error)
    clock += 600
    const retried = await clf.classify("q")
    expect(retried).toEqual({ ok: false, failure: "http_error" })
  })
})
