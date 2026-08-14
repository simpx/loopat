import type { A2AExecutionIntent } from "./a2a-scenarios"
import { A2AIntentStore, isValidIntentId, type Embedder, type IntentCandidate, type IntentLibrarySource } from "./a2a-intent-store"

/**
 * A2A intent classifier: two-stage (embedding recall -> LLM rerank) orchestration
 * with timeout, circuit breaker and an LRU result cache.
 *
 * P1 scope: this is the orchestration only. The concrete embedding/judge HTTP
 * backends (DashScope embedding + provider-resolved Anthropic judge) and the
 * wiring into routeA2ATurnAsync are added in P2. Everything here is injectable
 * so it is unit-testable without any network access.
 */

export type LlmJudgeResult = {
  /** Raw intent id chosen by the model; validated against the enum by the caller. */
  intentId: string
  confidence: number
  reason: string
}

/** Injected LLM reranker. Given the query and recalled candidates, pick one. */
export type LlmJudge = {
  judge(query: string, candidates: IntentCandidate[]): Promise<LlmJudgeResult>
}

export type IntentClassification = {
  intentId: A2AExecutionIntent
  confidence: number
  candidates: IntentCandidate[]
  reason: string
  latencyMs: number
  /** true when confidence fell below threshold and intent was forced to general. */
  lowConfidence: boolean
}

export type IntentFailure =
  | "timeout"
  | "http_error"
  | "invalid_output"
  | "circuit_open"

/** Discriminated outcome: ok -> use classification; !ok -> caller falls back to
 *  the rule cascade and records `failure` for observability. */
export type IntentClassifyOutcome =
  | { ok: true; classification: IntentClassification }
  | { ok: false; failure: IntentFailure }

export type ClassifierOptions = {
  recallTopk?: number
  threshold?: number
  timeoutMs?: number
  cacheSize?: number
  circuitThreshold?: number
  circuitCooldownMs?: number
  now?: () => number
}

const DEFAULTS = {
  recallTopk: 5,
  threshold: 0.6,
  timeoutMs: 12_000,
  cacheSize: 512,
  circuitThreshold: 5,
  circuitCooldownMs: 60_000,
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("intent-classifier timeout")), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/**
 * Map a thrown pipeline error onto a failure code.
 *
 * Two different timeout shapes reach here and BOTH must report `timeout`:
 *   - `withTimeout` above rejects with "intent-classifier timeout"
 *   - a per-request `AbortSignal.timeout()` rejects with a `TimeoutError` whose
 *     message is "The operation timed out." — note the space, so a naive
 *     /timeout/ test misses it and would mislabel an abort as `http_error`.
 */
function classifyThrown(e: unknown): IntentFailure {
  const err = e as { name?: unknown; message?: unknown } | null | undefined
  const text = `${String(err?.name ?? "")} ${String(err?.message ?? e)}`
  return /timeout|timed out|abort/i.test(text) ? "timeout" : "http_error"
}

function normalizeQuery(text: string): string {
  return text.trim().replace(/\s+/g, " ")
}

export class A2AIntentClassifier {
  private readonly store: A2AIntentStore
  private readonly embedder: Embedder
  private readonly judge: LlmJudge
  private readonly opts: Required<Omit<ClassifierOptions, "now">> & { now: () => number }

  // LRU cache: Map preserves insertion order; re-insert on hit, evict oldest.
  private readonly cache = new Map<string, IntentClassification>()
  // Circuit breaker state.
  private consecutiveFailures = 0
  private openUntil = 0

  constructor(store: A2AIntentStore, embedder: Embedder, judge: LlmJudge, options: ClassifierOptions = {}) {
    this.store = store
    this.embedder = embedder
    this.judge = judge
    this.opts = {
      recallTopk: options.recallTopk ?? DEFAULTS.recallTopk,
      threshold: options.threshold ?? DEFAULTS.threshold,
      timeoutMs: options.timeoutMs ?? DEFAULTS.timeoutMs,
      cacheSize: options.cacheSize ?? DEFAULTS.cacheSize,
      circuitThreshold: options.circuitThreshold ?? DEFAULTS.circuitThreshold,
      circuitCooldownMs: options.circuitCooldownMs ?? DEFAULTS.circuitCooldownMs,
      now: options.now ?? Date.now,
    }
  }

  /** Which yaml the live intent library came from ("knowledge" | "bundled").
   *  Surfaced so callers can put it in per-turn audit logs. */
  get libSource(): IntentLibrarySource {
    return this.store.libSource
  }

  private cacheKey(query: string): string {
    return `${this.store.yamlHash}\u0000${normalizeQuery(query)}`
  }

  private cacheGet(key: string): IntentClassification | undefined {
    const hit = this.cache.get(key)
    if (hit === undefined) return undefined
    // Mark as most-recently-used.
    this.cache.delete(key)
    this.cache.set(key, hit)
    return hit
  }

  private cacheSet(key: string, value: IntentClassification): void {
    this.cache.set(key, value)
    while (this.cache.size > this.opts.cacheSize) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1
    if (this.consecutiveFailures >= this.opts.circuitThreshold) {
      this.openUntil = this.opts.now() + this.opts.circuitCooldownMs
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0
    this.openUntil = 0
  }

  /**
   * Classify one query. Never throws — every error path resolves to
   * `{ ok: false, failure }` so the caller deterministically falls back to the
   * rule cascade.
   */
  async classify(query: string): Promise<IntentClassifyOutcome> {
    const key = this.cacheKey(query)
    const cached = this.cacheGet(key)
    if (cached) return { ok: true, classification: { ...cached, latencyMs: 0 } }

    if (this.opts.now() < this.openUntil) {
      return { ok: false, failure: "circuit_open" }
    }

    const startedAt = this.opts.now()
    let judged: LlmJudgeResult
    let candidates: IntentCandidate[]
    try {
      const result = await withTimeout(this.runPipeline(query), this.opts.timeoutMs)
      judged = result.judged
      candidates = result.candidates
    } catch (e: any) {
      this.recordFailure()
      return { ok: false, failure: classifyThrown(e) }
    }

    // "No match" convention: JUDGE_SYSTEM instructs the model to signal "nothing
    // fits" via the general intent (older prompts used an empty intent_id).
    // Normalize empty → general so a legitimate no-match becomes a clean general
    // fallback instead of a spurious invalid_output failure.
    let intentId = judged.intentId
    if (typeof intentId === "string" && intentId.trim() === "") intentId = "general"

    if (!isValidIntentId(intentId)) {
      // A non-empty, unknown id must never pollute routing.
      this.recordFailure()
      return { ok: false, failure: "invalid_output" }
    }

    this.recordSuccess()
    const confidence = Number.isFinite(judged.confidence) ? judged.confidence : 0
    const lowConfidence = confidence < this.opts.threshold
    const classification: IntentClassification = {
      intentId: lowConfidence ? "general" : intentId,
      confidence,
      candidates,
      reason: typeof judged.reason === "string" ? judged.reason : "",
      latencyMs: this.opts.now() - startedAt,
      lowConfidence,
    }
    this.cacheSet(key, classification)
    return { ok: true, classification }
  }

  private async runPipeline(query: string): Promise<{ judged: LlmJudgeResult; candidates: IntentCandidate[] }> {
    const [queryVec] = await this.embedder.embed([query])
    if (!queryVec) throw new Error("embedder returned no vector for query")
    const candidates = this.store.recall(queryVec, this.opts.recallTopk)
    const judged = await this.judge.judge(query, candidates)
    return { judged, candidates }
  }
}
