import type { A2AExecutionIntent } from "./a2a-scenarios"

/**
 * A2A intent library: YAML parsing, in-memory vector index, and recall.
 *
 * Loaded lazily and cached by content hash (see a2a-intent-classifier.ts). All
 * vectors are L2-normalized so recall is a plain dot product (= cosine).
 *
 * This module has NO IO of its own except through the injected `Embedder`, so
 * it is fully unit-testable with a fake embedder.
 */

/** Compile-time exhaustiveness guard: adding an A2AExecutionIntent member
 *  without listing it here is a type error. Its keys are the whitelist. */
const INTENT_ID_PRESENCE: Record<A2AExecutionIntent, true> = {
  batch_task_status: true,
  user_batch_task_summary: true,
  model_availability: true,
  ci_report_diagnosis: true,
  request_diagnosis: true,
  quota_request_diagnosis: true,
  ttft_comparison: true,
  throttling_analysis: true,
  product_behavior: true,
  integration_config: true,
  mixed: true,
  general: true,
}
const VALID_INTENT_IDS: ReadonlySet<string> = new Set(Object.keys(INTENT_ID_PRESENCE))

export function isValidIntentId(id: unknown): id is A2AExecutionIntent {
  return typeof id === "string" && VALID_INTENT_IDS.has(id)
}

export type IntentDef = {
  intentId: A2AExecutionIntent
  name: string
  description: string
  examples: string[]
}

/** A recalled intent plus everything the LLM reranker needs to judge it.
 *  `description` and `examples` MUST be carried here — without them the judge
 *  prompt degenerates to bare ids and the model cannot apply intent boundaries. */
export type IntentCandidate = {
  intentId: A2AExecutionIntent
  name: string
  similarity: number
  description: string
  examples: string[]
}

/** Injected text-embedding backend. Implementations may batch internally.
 *  The store normalizes defensively, so the embedder need not normalize. */
export type Embedder = {
  embed(texts: string[]): Promise<Float64Array[]>
}

type BunYaml = { YAML: { parse(src: string): unknown } }

/**
 * Parse + validate the intents YAML. Uses Bun's built-in YAML parser (no
 * dependency). Throws on any structural or whitelist violation so the caller
 * can fall back to the bundled default (knowledge override) or fail loudly
 * (bundled default is a code bug).
 */
export function parseIntentsYaml(raw: string): IntentDef[] {
  const yaml = (globalThis as unknown as { Bun?: BunYaml }).Bun?.YAML
  if (!yaml) throw new Error("Bun.YAML is unavailable; a Bun runtime is required")
  const root = yaml.parse(raw)
  // Accept either a bare list of intents, or a mapping with an `intents:` key
  // (the latter allows top-level comments/metadata in the file).
  const parsed = Array.isArray(root)
    ? root
    : (root && typeof root === "object" && Array.isArray((root as Record<string, unknown>).intents)
      ? (root as Record<string, unknown>).intents as unknown[]
      : undefined)
  if (!parsed) throw new Error("a2a-intents.yaml: top-level must be a list of intents (or a mapping with an `intents:` list)")
  const defs: IntentDef[] = []
  const seen = new Set<string>()
  parsed.forEach((item, i) => {
    if (!item || typeof item !== "object") throw new Error(`a2a-intents.yaml: entry ${i} is not a mapping`)
    const rec = item as Record<string, unknown>
    const intentId = rec.intent_id
    if (!isValidIntentId(intentId)) {
      throw new Error(`a2a-intents.yaml: entry ${i} has invalid intent_id ${JSON.stringify(intentId)}`)
    }
    if (seen.has(intentId)) throw new Error(`a2a-intents.yaml: duplicate intent_id ${intentId}`)
    seen.add(intentId)
    const name = rec.name
    if (typeof name !== "string" || !name.trim()) throw new Error(`a2a-intents.yaml: ${intentId} missing name`)
    const description = rec.description
    if (typeof description !== "string") throw new Error(`a2a-intents.yaml: ${intentId} description must be a string`)
    const examplesRaw = rec.examples ?? []
    if (!Array.isArray(examplesRaw) || examplesRaw.some((e) => typeof e !== "string")) {
      throw new Error(`a2a-intents.yaml: ${intentId} examples must be a list of strings`)
    }
    defs.push({
      intentId,
      name: name.trim(),
      description: description.trim(),
      examples: (examplesRaw as string[]).map((e) => e.trim()).filter(Boolean),
    })
  })
  if (defs.length === 0) throw new Error("a2a-intents.yaml: no intents defined")
  return defs
}

/** L2-normalize a vector so a subsequent dot product equals cosine similarity. */
export function l2normalize(v: number[] | Float64Array): Float64Array {
  let sum = 0
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i]
  const norm = Math.sqrt(sum) || 1
  const out = new Float64Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm
  return out
}

function dot(a: Float64Array, b: Float64Array): number {
  const n = Math.min(a.length, b.length)
  let s = 0
  for (let i = 0; i < n; i++) s += a[i] * b[i]
  return s
}

/** Which yaml the live intent library came from. Purely observational metadata,
 *  but essential in production: a stale or malformed knowledge override falls
 *  back to the bundled default SILENTLY, and this is how you tell which one won. */
export type IntentLibrarySource = "knowledge" | "bundled"

export class A2AIntentStore {
  private readonly vectors: Float64Array[]
  private readonly owners: number[]
  private readonly defs: IntentDef[]
  readonly yamlHash: string
  readonly libSource: IntentLibrarySource

  private constructor(
    defs: IntentDef[],
    vectors: Float64Array[],
    owners: number[],
    yamlHash: string,
    libSource: IntentLibrarySource,
  ) {
    this.defs = defs
    this.vectors = vectors
    this.owners = owners
    this.yamlHash = yamlHash
    this.libSource = libSource
  }

  /**
   * Build the index: one vector per intent `description` plus one per `example`,
   * each attributed to its owning intent. `yamlHash` keys the shared cache so
   * distinct libraries never collide.
   */
  static async build(
    defs: IntentDef[],
    embedder: Embedder,
    yamlHash: string,
    libSource: IntentLibrarySource = "bundled",
  ): Promise<A2AIntentStore> {
    const texts: string[] = []
    const owners: number[] = []
    defs.forEach((def, idx) => {
      if (def.description) {
        texts.push(def.description)
        owners.push(idx)
      }
      for (const ex of def.examples) {
        texts.push(ex)
        owners.push(idx)
      }
    })
    const embedded = texts.length ? await embedder.embed(texts) : []
    if (embedded.length !== texts.length) {
      throw new Error(`embedder returned ${embedded.length} vectors for ${texts.length} texts`)
    }
    const vectors = embedded.map((v) => l2normalize(v))
    return new A2AIntentStore(defs, vectors, owners, yamlHash, libSource)
  }

  get intents(): readonly IntentDef[] {
    return this.defs
  }

  /**
   * Recall the top-k intents by max similarity across each intent's vectors.
   * Max (not mean) so one strongly-matching example is enough to surface the
   * intent — averaging would dilute a strong signal.
   */
  recall(queryVec: number[] | Float64Array, topk: number): IntentCandidate[] {
    const q = l2normalize(queryVec)
    const best = new Map<number, number>()
    for (let i = 0; i < this.vectors.length; i++) {
      const owner = this.owners[i]
      const sim = dot(this.vectors[i], q)
      const prev = best.get(owner)
      if (prev === undefined || sim > prev) best.set(owner, sim)
    }
    return [...best.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(0, topk))
      .map(([owner, similarity]) => ({
        intentId: this.defs[owner].intentId,
        name: this.defs[owner].name,
        similarity,
        description: this.defs[owner].description,
        examples: this.defs[owner].examples,
      }))
  }
}
