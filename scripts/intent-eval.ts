/**
 * Accuracy evaluation harness for the A2A intent classifier: runs a labeled
 * question set through the PRODUCTION classifier path against a real workspace,
 * then reports accuracy / per-intent recall+precision / latency.
 *
 * Only `question` is fed to the model; `intent` (the label) is used afterwards
 * for comparison only. Keep this around to re-validate accuracy after editing
 * the intent yaml.
 *
 * Config via env (no hardcoded paths):
 *   INTENT_EVAL_ENV_FILE   creds file, colon-separated `api_key:...` / `llm_base_url:...` (required)
 *   INTENT_EVAL_DATASET    path to a .jsonl of {question,intent} rows (required)
 *   INTENT_LLM_MODEL       judge model id (default qwen3.8-max)
 *   N, CONC                sample count / concurrency
 *
 * Example:
 *   INTENT_EVAL_ENV_FILE=~/.a2a-eval.env \
 *   INTENT_EVAL_DATASET=./labeled_questions.jsonl \
 *   N=310 CONC=5 bun run scripts/intent-eval.ts
 */
declare const process: { env: Record<string, string | undefined>; exit(code?: number): never }
export {}

const { readFileSync, mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs")
const { join } = await import("node:path")
const { tmpdir } = await import("node:os")

const ENV_FILE = process.env.INTENT_EVAL_ENV_FILE
const DATASET = process.env.INTENT_EVAL_DATASET
if (!ENV_FILE || !DATASET) {
  console.error("set INTENT_EVAL_ENV_FILE (creds) and INTENT_EVAL_DATASET (.jsonl); see header for format")
  process.exit(1)
}

// ── creds from the colon-separated env file ──
const conf: Record<string, string> = {}
for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
  const s = line.trim()
  if (!s || s.startsWith("#")) continue
  const i = s.indexOf(":")
  if (i < 0) continue
  conf[s.slice(0, i).trim()] = s.slice(i + 1).trim()
}
const KEY = conf.api_key ?? ""
const LLM_BASE = (conf.llm_base_url ?? "").replace(/\/+$/, "")
if (!KEY || !LLM_BASE) { console.error(`need api_key + llm_base_url in ${ENV_FILE}`); process.exit(1) }
const HOST = LLM_BASE.replace(/\/apps\/anthropic$/, "")
const MODEL = process.env.INTENT_LLM_MODEL ?? "qwen3.8-max"
const CONC = Number(process.env.CONC ?? "4")
const USER = "evaluser"

const HOME = mkdtempSync(join(tmpdir(), "loopat-eval-"))
process.env.LOOPAT_HOME = HOME
const envs = join(HOME, "personal", USER, ".loopat", "vaults", "default", "envs")
mkdirSync(envs, { recursive: true })
writeFileSync(join(envs, "A2A_EMBEDDING_API_KEY"), KEY + "\n")
writeFileSync(join(envs, "A2A_EMBEDDING_BASE_URL"), `${HOST}/compatible-mode/v1\n`)
writeFileSync(join(envs, "BAILIAN_API_KEY"), KEY + "\n")
writeFileSync(
  join(HOME, "personal", USER, ".loopat", "config.json"),
  JSON.stringify({ providers: {
    default: `dashscope/${MODEL}`,
    dashscope: { baseUrl: LLM_BASE, apiKey: "${BAILIAN_API_KEY}", authScheme: "bearer", models: [{ id: MODEL }], enabled: true },
  } }, null, 2),
)

const { DashScopeEmbedder, ProviderLlmJudge, getIntentStore, loadIntentDefs } = await import("../server/src/a2a-intent-loader")
const { A2AIntentClassifier } = await import("../server/src/a2a-intent-classifier")

// ── dataset ──
type Row = { question: string; intent: string }
const rows: Row[] = readFileSync(DATASET, "utf8")
  .split("\n").filter(Boolean).map((l: string) => JSON.parse(l) as Row)
  .filter((r: Row) => typeof r.question === "string" && r.question.trim())
const N = Math.min(Number(process.env.N ?? rows.length), rows.length)
const data = rows.slice(0, N)

const ms = () => performance.now()
function pct(a: number[], p: number) { return a.length ? a[Math.min(a.length - 1, Math.ceil(p / 100 * a.length) - 1)] : 0 }

async function main() {
  console.log(`dataset=${data.length} 条  model=${MODEL}  concurrency=${CONC}`)
  console.log(`host=${HOST}\n`)

  const { defs, yamlHash } = await loadIntentDefs(USER)
  const embedder = new DashScopeEmbedder(USER)
  const judge = new ProviderLlmJudge(USER)
  let t = ms()
  const store = await getIntentStore(defs, embedder, yamlHash)
  console.log(`意图库=${defs.length} 个  索引构建=${(ms() - t).toFixed(0)}ms  yamlHash=${yamlHash}\n`)

  const clf = new A2AIntentClassifier(store, embedder, judge, { timeoutMs: 30_000, cacheSize: 0 })

  type Res = { q: string; label: string; got: string | null; conf: number; failure?: string; ms: number }
  const results: Res[] = new Array(data.length)
  let done = 0
  let cursor = 0
  async function worker() {
    while (true) {
      const i = cursor++
      if (i >= data.length) return
      const r = data[i]
      const t0 = ms()
      try {
        const out = await clf.classify(r.question)
        results[i] = out.ok
          ? { q: r.question, label: r.intent, got: out.classification.intentId, conf: out.classification.confidence, ms: ms() - t0 }
          : { q: r.question, label: r.intent, got: null, conf: 0, failure: out.failure, ms: ms() - t0 }
      } catch (e: any) {
        results[i] = { q: r.question, label: r.intent, got: null, conf: 0, failure: `throw:${e?.message}`, ms: ms() - t0 }
      }
      if (++done % 25 === 0) console.log(`  ...${done}/${data.length}`)
    }
  }
  const wall = ms()
  await Promise.all(Array.from({ length: CONC }, worker))
  console.log(`\n全部完成，墙钟 ${((ms() - wall) / 1000).toFixed(1)}s\n`)

  // ── 统计 ──
  const fails = results.filter((r) => r.got === null)
  const ok = results.filter((r) => r.got !== null)
  const hit = ok.filter((r) => r.got === r.label)
  const lat = results.map((r) => r.ms).sort((a, b) => a - b)

  console.log("══════ 输出与稳定性 ══════")
  console.log(`  成功输出合法 intent : ${ok.length}/${results.length}  (${(ok.length / results.length * 100).toFixed(1)}%)`)
  if (fails.length) {
    const fk: Record<string, number> = {}
    for (const f of fails) fk[f.failure ?? "?"] = (fk[f.failure ?? "?"] ?? 0) + 1
    console.log(`  失败明细            : ${JSON.stringify(fk)}`)
  }
  console.log(`  耗时(ms)            : avg=${(lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(0)} p50=${pct(lat, 50).toFixed(0)} p90=${pct(lat, 90).toFixed(0)} p95=${pct(lat, 95).toFixed(0)} p99=${pct(lat, 99).toFixed(0)} max=${lat[lat.length - 1].toFixed(0)}`)

  console.log("\n══════ 与既有标注的一致率（参考，非绝对真值）══════")
  console.log(`  一致 ${hit.length}/${ok.length}  (${(hit.length / ok.length * 100).toFixed(1)}%)`)

  // 按标注分组
  const byLabel: Record<string, { total: number; agree: number; got: Record<string, number> }> = {}
  for (const r of ok) {
    const b = (byLabel[r.label] ??= { total: 0, agree: 0, got: {} })
    b.total++
    if (r.got === r.label) b.agree++
    b.got[r.got!] = (b.got[r.got!] ?? 0) + 1
  }
  console.log("\n  标注 intent            数量   一致   一致率   模型实际输出分布")
  for (const [label, b] of Object.entries(byLabel).sort((a, b2) => b2[1].total - a[1].total)) {
    const dist = Object.entries(b.got).sort((a, b2) => b2[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(" ")
    console.log(`  ${label.padEnd(24)} ${String(b.total).padStart(4)} ${String(b.agree).padStart(6)}  ${(b.agree / b.total * 100).toFixed(0).padStart(5)}%   ${dist}`)
  }

  // 模型输出的整体分布（含标注里为 0 的意图）
  const gotDist: Record<string, number> = {}
  for (const r of ok) gotDist[r.got!] = (gotDist[r.got!] ?? 0) + 1
  console.log("\n  模型输出意图总分布:", Object.entries(gotDist).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join("  "))

  // 置信度
  const cAgree = hit.map((r) => r.conf).sort((a, b) => a - b)
  const cDis = ok.filter((r) => r.got !== r.label).map((r) => r.conf).sort((a, b) => a - b)
  const avg = (a: number[]) => a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(3) : "n/a"
  console.log(`\n  置信度: 一致组 avg=${avg(cAgree)} 中位=${cAgree.length ? pct(cAgree, 50).toFixed(2) : "n/a"} | 不一致组 avg=${avg(cDis)} 中位=${cDis.length ? pct(cDis, 50).toFixed(2) : "n/a"}`)

  // 落盘明细供人工抽检
  const outPath = join(tmpdir(), "intent-eval-result.jsonl")
  writeFileSync(outPath, results.map((r) => JSON.stringify(r)).join("\n") + "\n")
  console.log(`\n  逐条明细已写入: ${outPath}`)

  console.log("\n  ── 不一致样本（前 15 条，供人工判断谁对）──")
  for (const r of ok.filter((x) => x.got !== x.label).slice(0, 15)) {
    console.log(`  标注=${r.label} 模型=${r.got} conf=${r.conf}\n    Q: ${r.q.slice(0, 90).replace(/\n/g, " ")}`)
  }
}

main().catch((e) => { console.error("FATAL:", e?.message ?? e); process.exit(1) })
