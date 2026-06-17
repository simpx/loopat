#!/usr/bin/env node
/**
 * i18n scanner — finds hardcoded UI strings and checks locale file completeness.
 *
 * Usage:
 *   node scripts/i18n-scan.mjs          # full report
 *   node scripts/i18n-scan.mjs --check    # exit 1 if keys missing (CI)
 */
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = join(SCRIPT_DIR, "..")
const WEB_SRC = join(ROOT, "web/src")
const LOCALES_DIR = join(WEB_SRC, "i18n/locales")
const BASE_LOCALE = "en-US"

const EXT = /\.(tsx?|jsx?)$/
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"])

// Heuristic: user-visible strings (exclude imports, URLs, console, class names)
const STRING_RE = /(?:>|title=|aria-label=|placeholder=|alert\(|setMsg\(|setErr\(|setError\(|setPendingNotice\()[\s\n]*["'`]([^"'`\n]{2,})["'`]/g
const JSX_TEXT_RE = />([^<{][^<]{1,80})</g
const CHINESE_RE = /[\u4e00-\u9fff]/

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (SKIP_DIRS.has(name)) continue
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (EXT.test(name)) out.push(p)
  }
  return out
}

function flattenKeys(obj, prefix = "") {
  const keys = []
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === "object" && !Array.isArray(v)) keys.push(...flattenKeys(v, full))
    else keys.push(full)
  }
  return keys
}

function loadLocale(name) {
  const path = join(LOCALES_DIR, `${name}.json`)
  return JSON.parse(readFileSync(path, "utf8"))
}

function suggestKey(text, file) {
  const rel = relative(WEB_SRC, file).replace(/\.[^.]+$/, "").replace(/\//g, ".")
  const slug = text
    .slice(0, 30)
    .replace(/[^\w\u4e00-\u9fff]+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase()
  return `${rel}.${slug || "text"}`
}

function isLikelyUI(text) {
  if (!text || text.length < 2) return false
  if (/^https?:\/\//.test(text)) return false
  if (/^[\w./-]+$/.test(text) && !CHINESE_RE.test(text)) return false
  if (/^(className|flex|grid|px-|py-|text-|bg-|border|rounded)/.test(text)) return false
  if (/^[\d\s./\\:]+$/.test(text)) return false
  return CHINESE_RE.test(text) || /^[A-Z][a-z]/.test(text) || /\s/.test(text)
}

function scanHardcoded(files) {
  const hits = []
  for (const file of files) {
    const content = readFileSync(file, "utf8")
    const lines = content.split("\n")
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/^\s*(import|export|console\.|\/\/|\/\*|\*)/.test(line)) continue
      if (line.includes("t(") || line.includes("i18nKey") || line.includes("Trans")) continue

      for (const re of [STRING_RE, JSX_TEXT_RE]) {
        re.lastIndex = 0
        let m
        while ((m = re.exec(line))) {
          const text = m[1]?.trim()
          if (!isLikelyUI(text)) continue
          hits.push({ file: relative(ROOT, file), line: i + 1, text, key: suggestKey(text, file) })
        }
      }
    }
  }
  // dedupe by file+line+text
  const seen = new Set()
  return hits.filter((h) => {
    const k = `${h.file}:${h.line}:${h.text}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

function checkCompleteness() {
  const base = loadLocale(BASE_LOCALE)
  const baseKeys = new Set(flattenKeys(base))
  const locales = readdirSync(LOCALES_DIR).filter((f) => f.endsWith(".json")).map((f) => f.replace(".json", ""))
  const results = []

  for (const locale of locales) {
    if (locale === BASE_LOCALE) {
      results.push({ locale, total: baseKeys.size, matched: baseKeys.size, missing: [], extra: [] })
      continue
    }
    const data = loadLocale(locale)
    const keys = new Set(flattenKeys(data))
    const missing = [...baseKeys].filter((k) => !keys.has(k))
    const extra = [...keys].filter((k) => !baseKeys.has(k))
    results.push({ locale, total: baseKeys.size, matched: baseKeys.size - missing.length, missing, extra })
  }
  return results
}

const files = walk(WEB_SRC)
const hardcoded = scanHardcoded(files)
const completeness = checkCompleteness()
const checkOnly = process.argv.includes("--check")

function printReport() {
  console.log("## 📊 i18n 扫描报告\n")

  console.log("### 硬编码文本（抽样，已排除 t() 调用）\n")
  console.log("| 文件 | 行号 | 内容 | 建议 key |")
  console.log("|------|------|------|----------|")
  const sample = hardcoded.filter((h) => CHINESE_RE.test(h.text) || h.text.length > 4).slice(0, 40)
  for (const h of sample) {
    const text = h.text.replace(/\|/g, "\\|").slice(0, 50)
    console.log(`| ${h.file} | ${h.line} | ${text} | ${h.key} |`)
  }
  if (hardcoded.length > sample.length) {
    console.log(`\n_…还有 ${hardcoded.length - sample.length} 条未列出_\n`)
  } else {
    console.log()
  }

  console.log("### 语言文件\n")
  console.log(`已配置 \`web/src/i18n/locales/${BASE_LOCALE}.json\` 及翻译文件\n`)

  console.log("### 翻译完整性\n")
  for (const r of completeness) {
    const pct = r.total ? ((r.matched / r.total) * 100).toFixed(1) : "100.0"
    const icon = r.missing.length === 0 ? "✅" : "⚠️"
    console.log(`- ${r.locale}: ${r.matched}/${r.total} (${pct}%) ${icon}`)
    if (r.missing.length) {
      console.log(`  缺少 ${r.missing.length} 个 key:`)
      for (const k of r.missing.slice(0, 20)) console.log(`    - ${k}`)
      if (r.missing.length > 20) console.log(`    …还有 ${r.missing.length - 20} 个`)
    }
    if (r.extra?.length) {
      console.log(`  多余 ${r.extra.length} 个 key（不在 ${BASE_LOCALE} 中）`)
    }
  }

  console.log(`\n### 统计\n`)
  console.log(`- 扫描文件: ${files.length}`)
  console.log(`- 疑似硬编码: ${hardcoded.length}`)
  console.log(`- 含中文: ${hardcoded.filter((h) => CHINESE_RE.test(h.text)).length}`)
}

function runCheck() {
  const failures = []

  for (const r of completeness) {
    if (r.missing.length) {
      failures.push(`${r.locale} 缺少 ${r.missing.length} 个翻译 key: ${r.missing.slice(0, 5).join(", ")}${r.missing.length > 5 ? " …" : ""}`)
    }
  }

  const chineseHits = hardcoded.filter((h) => CHINESE_RE.test(h.text))
  if (chineseHits.length) {
    const preview = chineseHits.slice(0, 5).map((h) => `${h.file}:${h.line}`).join(", ")
    failures.push(`发现 ${chineseHits.length} 处硬编码中文 UI 文本（应改用 t()）: ${preview}${chineseHits.length > 5 ? " …" : ""}`)
  }

  printReport()

  if (failures.length) {
    console.error("\n❌ i18n check FAILED\n")
    for (const f of failures) console.error(`  • ${f}`)
    console.error("\n修复后本地验证: bun run i18n:check\n")
    process.exit(1)
  }

  console.log("\n✅ i18n check passed\n")
  process.exit(0)
}

if (checkOnly) {
  runCheck()
} else {
  printReport()
}
