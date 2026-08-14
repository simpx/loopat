import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Embedder } from "./a2a-intent-store"
import {
  _intentCacheSizes,
  _resetIntentCaches,
  buildJudgePrompt,
  getIntentClassifier,
  getIntentStore,
  intentYamlHash,
  intentClassifierOptionsFromEnv,
  isIntentModelEnabled,
  loadIntentDefs,
  parseJudgeResponse,
  resolveEmbeddingSettings,
  resolveJudgeModelId,
} from "./a2a-intent-loader"
import { resolveEmbeddingConfig } from "./config"

const ENV_KEYS = [
  "LOOPAT_A2A_INTENT_MODEL",
  "LOOPAT_A2A_INTENT_TIMEOUT_MS",
  "LOOPAT_A2A_INTENT_THRESHOLD",
  "LOOPAT_A2A_INTENT_RECALL_TOPK",
]
const savedEnv: Record<string, string | undefined> = {}
for (const k of ENV_KEYS) savedEnv[k] = process.env[k]

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  _resetIntentCaches()
})

describe("resolveEmbeddingSettings", () => {
  test("key precedence: dedicated > bailian > dashscope", () => {
    expect(resolveEmbeddingSettings({ A2A_EMBEDDING_API_KEY: "k1", BAILIAN_API_KEY: "k2" })?.apiKey).toBe("k1")
    expect(resolveEmbeddingSettings({ BAILIAN_API_KEY: "k2", DASHSCOPE_API_KEY: "k3" })?.apiKey).toBe("k2")
    expect(resolveEmbeddingSettings({ DASHSCOPE_API_KEY: "k3" })?.apiKey).toBe("k3")
  })

  test("null when no key present", () => {
    expect(resolveEmbeddingSettings({})).toBeNull()
  })

  test("defaults for base url and model, overridable", () => {
    const d = resolveEmbeddingSettings({ DASHSCOPE_API_KEY: "k" })!
    expect(d.model).toBe("text-embedding-v4")
    expect(d.baseUrl).toContain("dashscope")
    const o = resolveEmbeddingSettings({ DASHSCOPE_API_KEY: "k", A2A_EMBEDDING_MODEL: "m2", A2A_EMBEDDING_BASE_URL: "https://x/v1/" })!
    expect(o.model).toBe("m2")
    expect(o.baseUrl).toBe("https://x/v1") // trailing slash trimmed
  })

  test("config.json `embedding` block wins over vault envs", () => {
    const s = resolveEmbeddingSettings(
      { A2A_EMBEDDING_API_KEY: "vault-key", A2A_EMBEDDING_BASE_URL: "https://vault/v1", A2A_EMBEDDING_MODEL: "vault-model" },
      { apiKey: "cfg-key", baseUrl: "https://cfg/v1", model: "cfg-model" },
    )!
    expect(s.apiKey).toBe("cfg-key")
    expect(s.baseUrl).toBe("https://cfg/v1")
    expect(s.model).toBe("cfg-model")
  })

  test("fields merge independently: config url/model + vault key", () => {
    // The intended production shape: non-secret url/model reviewable in
    // config.json, secret key still coming from the encrypted vault.
    const s = resolveEmbeddingSettings(
      { BAILIAN_API_KEY: "vault-key" },
      { baseUrl: "https://ws-x.maas.aliyuncs.com/compatible-mode/v1", model: "text-embedding-v4" },
    )!
    expect(s.apiKey).toBe("vault-key")
    expect(s.baseUrl).toBe("https://ws-x.maas.aliyuncs.com/compatible-mode/v1")
  })

  test("config block with only url and no key anywhere → null (stays inert)", () => {
    expect(resolveEmbeddingSettings({}, { baseUrl: "https://cfg/v1" })).toBeNull()
  })
})

describe("resolveEmbeddingConfig (${VAR} expansion + normalization)", () => {
  test("expands ${VAR} in apiKey from the vault", () => {
    const c = resolveEmbeddingConfig(
      { baseUrl: "https://x/v1/", apiKey: "${A2A_EMBEDDING_API_KEY}", model: "m" },
      { A2A_EMBEDDING_API_KEY: "real-secret" },
    )
    expect(c.apiKey).toBe("real-secret")
    expect(c.baseUrl).toBe("https://x/v1") // trailing slash trimmed
    expect(c.model).toBe("m")
  })
  test("unknown ${VAR} resolves empty → apiKey dropped, not a literal placeholder", () => {
    const c = resolveEmbeddingConfig({ apiKey: "${MISSING_VAR}" }, {})
    expect(c.apiKey).toBeUndefined()
  })
  test("blank/whitespace fields are dropped so lower-precedence sources apply", () => {
    const c = resolveEmbeddingConfig({ baseUrl: "   ", apiKey: "", model: "  " }, {})
    expect(c).toEqual({})
  })
})

describe("resolveJudgeModelId (strong consistency with CC agent)", () => {
  const provider = { models: [{ id: "a", enabled: false }, { id: "b" }, { id: "c" }] }
  test("personal default modelId when provider matches", () => {
    expect(resolveJudgeModelId("P", provider, "P/c")).toBe("c")
  })
  test("ignores personal default modelId from a different provider", () => {
    expect(resolveJudgeModelId("P", provider, "OTHER/c")).toBe("b") // first enabled
  })
  test("falls back to first enabled then models[0]", () => {
    expect(resolveJudgeModelId("P", provider, "")).toBe("b")
    expect(resolveJudgeModelId("P", { models: [{ id: "only", enabled: false }] }, "")).toBe("only")
  })
  test("stale personal default modelId not in provider list → first enabled (matches CC)", () => {
    expect(resolveJudgeModelId("P", provider, "P/does-not-exist")).toBe("b")
  })
})

describe("parseJudgeResponse", () => {
  test("plain json", () => {
    expect(parseJudgeResponse('{"intent_id":"request_diagnosis","confidence":0.9,"reason":"r"}')).toEqual({
      intentId: "request_diagnosis",
      confidence: 0.9,
      reason: "r",
    })
  })
  test("fenced json", () => {
    const out = parseJudgeResponse('```json\n{"intent_id":"general","confidence":0.3,"reason":""}\n```')
    expect(out.intentId).toBe("general")
    expect(out.confidence).toBe(0.3)
  })
  test("json embedded in prose", () => {
    const out = parseJudgeResponse('好的，结果是 {"intent_id":"mixed","confidence":0.7} 谢谢')
    expect(out.intentId).toBe("mixed")
    expect(out.confidence).toBe(0.7)
  })
  test("unparseable → empty intent, zero confidence", () => {
    expect(parseJudgeResponse("not json at all")).toEqual({ intentId: "", confidence: 0, reason: "unparseable judge output" })
  })
  test("missing fields default safely", () => {
    expect(parseJudgeResponse('{"intent_id":"general"}')).toEqual({ intentId: "general", confidence: 0, reason: "" })
  })
})

describe("buildJudgePrompt", () => {
  const cand = {
    intentId: "request_diagnosis" as const,
    name: "请求链路诊断",
    similarity: 0.9,
    description: "锚点是 request_id。不属于本意图：抱怨输出内容不对→mixed。",
    examples: ["帮我看这个请求为什么报错", "这个 request_id 诊断一下", "为什么一直失败", "第四条不应出现"],
  }
  test("wraps user text in delimiters and lists candidates", () => {
    const p = buildJudgePrompt("请求为什么报错", [cand])
    expect(p).toContain("intent_id: request_diagnosis")
    expect(p).toContain("===用户问题")
    expect(p).toContain("请求为什么报错")
    expect(p).toContain("===END===")
  })
  test("★ carries the candidate description and examples into the prompt", () => {
    // Regression guard: a prompt with only bare ids measurably collapses accuracy
    // (the model cannot apply intent boundaries). Descriptions MUST be present.
    const p = buildJudgePrompt("请求输出乱码", [cand])
    expect(p).toContain("不属于本意图：抱怨输出内容不对→mixed")   // description
    expect(p).toContain("帮我看这个请求为什么报错")                    // example 1
    expect(p).toContain("为什么一直失败")                                // example 3
    expect(p).not.toContain("第四条不应出现")                          // only top-3 examples
  })
  test("truncates very long queries", () => {
    const p = buildJudgePrompt("x".repeat(9000), [])
    // 4000-char cap keeps the whole prompt well under the raw input length
    expect(p.length).toBeLessThan(5000)
  })
})

describe("intentYamlHash", () => {
  test("deterministic and content-sensitive", () => {
    expect(intentYamlHash("abc")).toBe(intentYamlHash("abc"))
    expect(intentYamlHash("abc")).not.toBe(intentYamlHash("abd"))
  })
})

describe("env gating", () => {
  test("isIntentModelEnabled honors kill switch", () => {
    delete process.env.LOOPAT_A2A_INTENT_MODEL
    expect(isIntentModelEnabled()).toBe(true)
    process.env.LOOPAT_A2A_INTENT_MODEL = "0"
    expect(isIntentModelEnabled()).toBe(false)
    process.env.LOOPAT_A2A_INTENT_MODEL = "1"
    expect(isIntentModelEnabled()).toBe(true)
  })

  test("options read from env with fallbacks", () => {
    delete process.env.LOOPAT_A2A_INTENT_TIMEOUT_MS
    expect(intentClassifierOptionsFromEnv().timeoutMs).toBe(12_000)
    process.env.LOOPAT_A2A_INTENT_TIMEOUT_MS = "5000"
    expect(intentClassifierOptionsFromEnv().timeoutMs).toBe(5000)
    process.env.LOOPAT_A2A_INTENT_THRESHOLD = "0.8"
    expect(intentClassifierOptionsFromEnv().threshold).toBe(0.8)
  })
})

describe("loadIntentDefs (bundled default)", () => {
  test("loads the bundled 10-intent library for a user with no override", async () => {
    const { defs, yamlHash } = await loadIntentDefs("no-such-user-xyz")
    expect(defs.length).toBe(10)
    expect(yamlHash).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe("getIntentStore caching", () => {
  test("dedups concurrent builds by yamlHash (embedder called once)", async () => {
    let builds = 0
    const emb: Embedder = {
      async embed(texts) {
        builds += 1
        return texts.map(() => new Float64Array([1, 0, 0]))
      },
    }
    const defs = [{ intentId: "general" as const, name: "G", description: "", examples: ["g1"] }]
    const [s1, s2] = await Promise.all([
      getIntentStore(defs, emb, "sharehash"),
      getIntentStore(defs, emb, "sharehash"),
    ])
    expect(s1).toBe(s2)
    expect(builds).toBe(1)
  })

  test("★ storeCache is bounded — distinct yaml hashes evict instead of growing forever", async () => {
    // Each abandoned index is ~1.2 MB, so an unbounded Map leaks on every yaml
    // edit. Push well past the ceiling and assert occupancy stops growing.
    _resetIntentCaches()
    const emb: Embedder = { async embed(texts) { return texts.map(() => new Float64Array([1, 0, 0])) } }
    const defs = [{ intentId: "general" as const, name: "G", description: "", examples: ["g1"] }]
    const { maxStores } = _intentCacheSizes()
    for (let i = 0; i < maxStores + 5; i++) {
      await getIntentStore(defs, emb, `hash-${i}`)
    }
    expect(_intentCacheSizes().stores).toBe(maxStores)
  })

  test("★ LRU order: a re-read entry survives eviction, an untouched one does not", async () => {
    _resetIntentCaches()
    let builds = 0
    const emb: Embedder = {
      async embed(texts) { builds += 1; return texts.map(() => new Float64Array([1, 0, 0])) },
    }
    const defs = [{ intentId: "general" as const, name: "G", description: "", examples: ["g1"] }]
    const { maxStores } = _intentCacheSizes()
    await getIntentStore(defs, emb, "keepme")
    for (let i = 0; i < maxStores - 1; i++) await getIntentStore(defs, emb, `filler-${i}`)
    // Touch "keepme" so it becomes most-recently-used, then overflow by one.
    await getIntentStore(defs, emb, "keepme")
    const buildsBefore = builds
    await getIntentStore(defs, emb, "overflow")
    // "keepme" must still be cached (no rebuild), while filler-0 was evicted.
    await getIntentStore(defs, emb, "keepme")
    expect(builds).toBe(buildsBefore + 1) // only "overflow" built
    await getIntentStore(defs, emb, "filler-0")
    expect(builds).toBe(buildsBefore + 2) // filler-0 had to rebuild
  })
})

describe("getIntentClassifier gating", () => {
  test("null when kill switch is off", async () => {
    process.env.LOOPAT_A2A_INTENT_MODEL = "0"
    expect(await getIntentClassifier("anyone")).toBeNull()
  })
  test("null when the vault has no embedding key", async () => {
    process.env.LOOPAT_A2A_INTENT_MODEL = "1"
    // A user with no vault on disk → loadVaultEnvs returns {} → no key → null.
    expect(await getIntentClassifier("no-such-user-xyz")).toBeNull()
  })
  test("★ a bad key never throws — index-build failure degrades to null", async () => {
    // Regression guard for a launch-blocking bug: index building happens OUTSIDE
    // the classifier's per-query try/catch, so a 401/403/network error used to
    // propagate and fail the whole A2A turn instead of falling back to rules.
    process.env.LOOPAT_A2A_INTENT_MODEL = "1"
    const home = mkdtempSync(join(tmpdir(), "loopat-badkey-"))
    const prev = process.env.LOOPAT_HOME
    process.env.LOOPAT_HOME = home
    try {
      const user = "badkey-user"
      const envs = join(home, "personal", user, ".loopat", "vaults", "default", "envs")
      mkdirSync(envs, { recursive: true })
      // Key present (so we get past the null-key gate) but unusable, and pointed
      // at an unroutable host so the build fails fast without real network I/O.
      writeFileSync(join(envs, "A2A_EMBEDDING_API_KEY"), "sk-invalid\n")
      writeFileSync(join(envs, "A2A_EMBEDDING_BASE_URL"), "http://127.0.0.1:1/v1\n")
      _resetIntentCaches()
      expect(await getIntentClassifier(user)).toBeNull()
    } finally {
      if (prev === undefined) delete process.env.LOOPAT_HOME
      else process.env.LOOPAT_HOME = prev
      _resetIntentCaches()
    }
  })
})
