#!/usr/bin/env node
/**
 * i18n scanner/extractor for loopat web.
 *
 * Based on .agents/i18n principles:
 * - user-facing copy should live behind react-i18next keys
 * - en-US is the base locale
 * - zh-CN / en-US must stay key-complete for dev preview
 *
 * loopat differs from the LobeHub template in .agents/i18n:
 * it uses nested JSON locale files under web/src/i18n/locales.
 *
 * Usage:
 *   node scripts/i18n-scan.mjs
 *   node scripts/i18n-scan.mjs --extract
 *   node scripts/i18n-scan.mjs --fix      # replace TSX UI strings when a React component scope is known
 *   node scripts/i18n-scan.mjs --check
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const fix = process.argv.includes("--fix")
const checkOnly = process.argv.includes("--check")
const showAll = process.argv.includes("--all") || process.argv.includes("--extract")

let ts = null
if (process.env.I18N_SCAN_DISABLE_TYPESCRIPT !== "1") {
  try {
    ts = (await import("typescript")).default
  } catch (error) {
    if (!checkOnly) {
      console.error("typescript is required for AST i18n scanning. Install dependencies or run --check for CI-only validation.")
      throw error
    }
  }
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = join(SCRIPT_DIR, "..")
const WEB_SRC = join(ROOT, "web/src")
const LOCALES_DIR = join(WEB_SRC, "i18n/locales")
const BASE_LOCALE = "en-US"
const ZH_LOCALE = "zh-CN"

const EXT = /\.(tsx?|jsx?)$/
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"])
const CHINESE_RE = /[\u4e00-\u9fff]/
const CLASS_TOKEN_RE = /(?:^|\s)(?:absolute|fixed|relative|sticky|hidden|block|inline|inline-flex|flex|grid|items-|justify-|gap-|px-|py-|p-|mx-|my-|m-|w-|h-|min-|max-|text-|bg-|border|rounded|shadow|hover:|focus:|active:|disabled:|data-|group-|dark:|sm:|md:|lg:|xl:|z-|inset-|left-|right-|top-|bottom-|translate-|scale-|shrink-|grow|truncate|overflow-|pointer-events-|opacity-)/
const NON_UI_LITERALS = new Set(["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Tab"])

const UI_PROP_NAMES = new Set([
  "aria-label",
  "cancelText",
  "children",
  "content",
  "description",
  "emptyText",
  "error",
  "header",
  "helperText",
  "label",
  "message",
  "name",
  "notice",
  "okText",
  "placeholder",
  "subtitle",
  "success",
  "text",
  "title",
  "tooltip",
])

const UI_CALL_NAMES = new Set([
  "alert",
  "confirm",
  "prompt",
  "setErr",
  "setError",
  "setMsg",
  "setPendingNotice",
])

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) walk(path, out)
    else if (EXT.test(name)) out.push(path)
  }
  return out
}

function sourceKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX
  if (file.endsWith(".ts")) return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}

function saveJson(path, data) {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`)
}

function flattenKeys(obj, prefix = "") {
  const keys = []
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === "object" && !Array.isArray(value)) keys.push(...flattenKeys(value, full))
    else keys.push(full)
  }
  return keys
}

function getKey(obj, key) {
  let cur = obj
  for (const part of key.split(".")) {
    if (!cur || typeof cur !== "object" || !(part in cur)) return undefined
    cur = cur[part]
  }
  return cur
}

function setKey(obj, key, value) {
  const parts = key.split(".")
  let cur = obj
  for (const part of parts.slice(0, -1)) {
    if (!cur[part] || typeof cur[part] !== "object" || Array.isArray(cur[part])) cur[part] = {}
    cur = cur[part]
  }
  if (cur[parts.at(-1)] === undefined) cur[parts.at(-1)] = value
}

function cleanText(text) {
  return text.replace(/\s+/g, " ").trim()
}

function escapeString(text) {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

function isLikelyUiText(text, { uiContext = false } = {}) {
  const value = cleanText(text)
  if (!value || value.length < 2) return false
  if (NON_UI_LITERALS.has(value)) return false
  if (/^https?:\/\//.test(value)) return false
  if (/^[a-z]+:[\w*./-]+$/i.test(value)) return false
  if (/^[\d\s./\\:]+$/.test(value)) return false
  if (CLASS_TOKEN_RE.test(value)) return false
  if (/^(className|flex|grid|px-|py-|text-|bg-|border|rounded)/.test(value)) return false
  if (uiContext) {
    if (CHINESE_RE.test(value)) return true
    if (/\s/.test(value)) return /[A-Za-z]/.test(value)
    return /^[A-Z][A-Za-z0-9'’_-]*$/.test(value)
  }
  if (/^[\w./-]+$/.test(value) && !CHINESE_RE.test(value)) return false
  return CHINESE_RE.test(value) || /^[A-Z][a-z]/.test(value) || /\s/.test(value)
}

function suggestKey(text, file) {
  const rel = relative(WEB_SRC, file)
    .replace(/\.[^.]+$/, "")
    .replace(/\//g, ".")
    .replace(/^index$/, "app")
  const slug = cleanText(text)
    .slice(0, 42)
    .replace(/[^\w\u4e00-\u9fff]+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase()
  return `auto.${rel}.${slug || "text"}`
}

function uniqueKey(base, en, text) {
  if (getKey(en, base) === undefined || getKey(en, base) === text) return base
  let index = 2
  while (getKey(en, `${base}_${index}`) !== undefined && getKey(en, `${base}_${index}`) !== text) index++
  return `${base}_${index}`
}

function nodeLine(source, node) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
}

function stringLiteralText(node) {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return null
}

function nameText(name) {
  if (!name) return ""
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return String(name.text)
  if (ts.isJsxNamespacedName(name)) return `${name.namespace.text}:${name.name.text}`
  return name.getText()
}

function calleeName(node) {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  return ""
}

function isUpperName(name) {
  return /^[A-Z]/.test(name)
}

function functionName(node) {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) return node.name.text
  const parent = node.parent
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  if (ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  return ""
}

function findReactOwner(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      const name = functionName(cur)
      if (name && isUpperName(name) && cur.body && ts.isBlock(cur.body)) return cur
    }
    if (ts.isClassDeclaration(cur)) return null
    if (ts.isSourceFile(cur)) return null
  }
  return null
}

function chooseTranslatorName(source, owner) {
  const body = owner.body
  const text = body.getText(source)
  if (/\bt\s*:\s*i18nT\b/.test(text) || !/\bi18nT\b/.test(text)) return "i18nT"
  for (let index = 2; index < 20; index++) {
    const candidate = `i18nT${index}`
    if (!new RegExp(`\\b${candidate}\\b`).test(text)) return candidate
  }
  return null
}

function hookAlreadyExists(source, owner, translatorName) {
  const body = owner.body.getText(source)
  return new RegExp(`\\bt\\s*:\\s*${translatorName}\\b[\\s\\S]{0,80}\\buseTranslation\\s*\\(`).test(body)
}

function needsReactI18nextImport(source) {
  let hasImport = false
  let hasUseTranslation = false
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    if (statement.moduleSpecifier.getText(source).replace(/['"]/g, "") !== "react-i18next") continue
    hasImport = true
    const clause = statement.importClause
    const named = clause?.namedBindings
    if (named && ts.isNamedImports(named)) {
      hasUseTranslation = named.elements.some((element) => element.name.text === "useTranslation")
    }
  }
  return { hasImport, hasUseTranslation }
}

function importReplacement(source, content) {
  const info = needsReactI18nextImport(source)
  if (info.hasUseTranslation) return []
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    if (statement.moduleSpecifier.getText(source).replace(/['"]/g, "") !== "react-i18next") continue
    const clause = statement.importClause
    const named = clause?.namedBindings
    if (named && ts.isNamedImports(named)) {
      const openBrace = content.indexOf("{", named.pos)
      if (openBrace >= 0 && openBrace < named.end) return [{ start: openBrace + 1, end: openBrace + 1, text: " useTranslation," }]
    }
  }
  const lastImport = [...source.statements].reverse().find((statement) => ts.isImportDeclaration(statement))
  const insertAt = lastImport ? lastImport.end : 0
  const prefix = insertAt > 0 ? "\n" : ""
  return [{ start: insertAt, end: insertAt, text: `${prefix}import { useTranslation } from "react-i18next"` }]
}

function insideI18n(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isCallExpression(cur) && /^(t|i18nT\d*)$/.test(calleeName(cur.expression))) return true
    if (ts.isJsxOpeningLikeElement(cur) && nameText(cur.tagName) === "Trans") return true
    if (ts.isImportDeclaration(cur) || ts.isExportDeclaration(cur)) return true
    if (ts.isSourceFile(cur)) return false
  }
  return false
}

function isReactNodeType(type) {
  return !!type && /\b(React\.)?ReactNode\b|\bJSX\.Element\b|\bReactElement\b/.test(type.getText())
}

function isInsideJsxAttribute(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isJsxAttribute(cur)) return true
    if (ts.isJsxElement(cur) || ts.isJsxSelfClosingElement(cur) || ts.isJsxFragment(cur) || ts.isSourceFile(cur)) return false
  }
  return false
}

function collectIdentifierUseInReactNode(source) {
  const used = new Set()
  function collect(node) {
    if (ts.isIdentifier(node)) used.add(node.text)
    ts.forEachChild(node, collect)
  }
  function visit(node) {
    if (ts.isJsxExpression(node) && node.expression && !isInsideJsxAttribute(node)) collect(node.expression)
    if (
      ts.isJsxAttribute(node) &&
      UI_PROP_NAMES.has(nameText(node.name)) &&
      node.initializer &&
      ts.isJsxExpression(node.initializer) &&
      node.initializer.expression
    ) {
      collect(node.initializer.expression)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return used
}

function scanFile(file, en, zh) {
  const content = readFileSync(file, "utf8")
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, sourceKind(file))
  const identifiersUsedInReactNode = collectIdentifierUseInReactNode(source)
  const hits = []
  const replacements = []
  const ownerTranslator = new Map()
  const hookInsertions = new Map()

  function translatorFor(node) {
    if (!file.endsWith(".tsx")) return null
    const owner = findReactOwner(node)
    if (!owner) return null
    if (ownerTranslator.has(owner.pos)) return ownerTranslator.get(owner.pos)
    const name = chooseTranslatorName(source, owner)
    if (!name) return null
    ownerTranslator.set(owner.pos, name)
    if (!hookAlreadyExists(source, owner, name)) {
      hookInsertions.set(owner.body.statements.pos, {
        start: owner.body.statements.pos,
        end: owner.body.statements.pos,
        text: `\n  const { t: ${name} } = useTranslation()`,
      })
    }
    return name
  }

  function addHit(node, text, replacementFactory = null) {
    const cleaned = cleanText(text)
    if (!isLikelyUiText(cleaned, { uiContext: true })) return
    if (insideI18n(node)) return
    const key = uniqueKey(suggestKey(cleaned, file), en, cleaned)
    const translatorName = replacementFactory ? translatorFor(node) : null
    const fixable = !!translatorName
    hits.push({
      file: relative(ROOT, file),
      line: nodeLine(source, node),
      text: cleaned,
      key,
      fixable,
    })
    if (fix) {
      setKey(en, key, cleaned)
      setKey(zh, key, getKey(zh, key) ?? cleaned)
      if (fixable) replacements.push(replacementFactory(`${translatorName}("${escapeString(key)}")`))
    }
  }

  function recordExpressionStrings(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) return
    if (
      ts.isJsxElement(node) ||
      ts.isJsxSelfClosingElement(node) ||
      ts.isJsxFragment(node) ||
      ts.isJsxOpeningElement(node) ||
      ts.isJsxOpeningFragment(node) ||
      ts.isJsxClosingElement(node) ||
      ts.isJsxClosingFragment(node) ||
      ts.isJsxAttribute(node)
    ) {
      return
    }
    if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (ts.isBinaryExpression(node.parent) || ts.isCaseClause(node.parent)) return
      if (ts.isArrayLiteralExpression(node.parent) && ts.isCallExpression(node.parent.parent)) return
    }
    const text = stringLiteralText(node)
    if (text != null) addHit(node, text, (replacement) => ({ start: node.getStart(source), end: node.end, text: replacement }))
    ts.forEachChild(node, recordExpressionStrings)
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
    if (ts.isJsxText(node)) {
      addHit(node, node.getText(source), (replacement) => ({ start: node.pos, end: node.end, text: `{${replacement}}` }))
      return
    }
    if (ts.isJsxExpression(node) && node.expression && !isInsideJsxAttribute(node)) recordExpressionStrings(node.expression)
    if (ts.isJsxAttribute(node) && node.initializer && UI_PROP_NAMES.has(nameText(node.name))) {
      if (ts.isStringLiteral(node.initializer)) {
        addHit(node.initializer, node.initializer.text, (replacement) => ({ start: node.initializer.getStart(source), end: node.initializer.end, text: `{${replacement}}` }))
      }
      if (ts.isJsxExpression(node.initializer) && node.initializer.expression) recordExpressionStrings(node.initializer.expression)
    }
    if (ts.isPropertyAssignment(node) && UI_PROP_NAMES.has(nameText(node.name))) {
      const text = stringLiteralText(node.initializer)
      if (text != null) addHit(node.initializer, text, (replacement) => ({ start: node.initializer.getStart(source), end: node.initializer.end, text: replacement }))
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const varName = node.name.text
      if (identifiersUsedInReactNode.has(varName) || isReactNodeType(node.type) || UI_PROP_NAMES.has(varName)) {
        recordExpressionStrings(node.initializer)
      }
    }
    if (ts.isCallExpression(node) && UI_CALL_NAMES.has(calleeName(node.expression))) {
      for (const arg of node.arguments) {
        const text = stringLiteralText(arg)
        if (text != null) addHit(arg, text, (replacement) => ({ start: arg.getStart(source), end: arg.end, text: replacement }))
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(source)
  if (fix && replacements.length) {
    const allReplacements = [
      ...replacements,
      ...hookInsertions.values(),
      ...importReplacement(source, content),
    ]
    const nonOverlapping = []
    for (const replacement of allReplacements.sort((a, b) => a.start - b.start)) {
      const prev = nonOverlapping.at(-1)
      if (prev && replacement.start < prev.end) continue
      nonOverlapping.push(replacement)
    }
    let next = content
    for (const replacement of nonOverlapping.sort((a, b) => b.start - a.start)) {
      next = `${next.slice(0, replacement.start)}${replacement.text}${next.slice(replacement.end)}`
    }
    writeFileSync(file, next)
  }
  return hits
}

function scanFileFallback(file) {
  const content = readFileSync(file, "utf8")
  if (/i18n\/locales/.test(file) || /\.(test|spec)\.[tj]sx?$/.test(file)) return []
  return content
    .split(/\r?\n/)
    .flatMap((line, index) => {
      if (!CHINESE_RE.test(line)) return []
      const trimmed = line.trim()
      if (/^(\/\/|\*|\/\*)/.test(trimmed)) return []
      if (/\/.*[\u4e00-\u9fff].*\//.test(trimmed)) return []
      if (/\b(?:t|i18nT\d*)\s*\(/.test(trimmed)) return []
      const text = cleanText(line).slice(0, 80)
      if (!text) return []
      return [{
        file: relative(ROOT, file),
        line: index + 1,
        text,
        key: "(typescript unavailable)",
        fixable: false,
      }]
    })
}

function checkCompleteness(en) {
  const baseKeys = new Set(flattenKeys(en))
  const locales = readdirSync(LOCALES_DIR)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.replace(".json", ""))
  return locales.map((locale) => {
    const data = loadJson(join(LOCALES_DIR, `${locale}.json`))
    const keys = new Set(flattenKeys(data))
    const missing = [...baseKeys].filter((key) => !keys.has(key))
    const extra = [...keys].filter((key) => !baseKeys.has(key))
    return { locale, total: baseKeys.size, matched: baseKeys.size - missing.length, missing, extra }
  })
}

const enPath = join(LOCALES_DIR, `${BASE_LOCALE}.json`)
const zhPath = join(LOCALES_DIR, `${ZH_LOCALE}.json`)
const en = loadJson(enPath)
const zh = loadJson(zhPath)
const files = walk(WEB_SRC)
const astAvailable = !!ts
const hardcoded = astAvailable
  ? files.flatMap((file) => scanFile(file, en, zh))
  : files.flatMap((file) => scanFileFallback(file))

if (fix) {
  saveJson(enPath, en)
  saveJson(zhPath, zh)
}

const completeness = checkCompleteness(en)

function printReport() {
  console.log("## i18n scan report\n")
  console.log("### Hardcoded UI candidates\n")
  console.log("| File | Line | Text | Suggested key | Fixable |")
  console.log("|------|------|------|---------------|---------|")
  const reportable = hardcoded.filter((hit) => CHINESE_RE.test(hit.text) || hit.text.length > 4)
  const rows = showAll ? hardcoded : reportable.slice(0, 40)
  for (const hit of rows) {
    const text = hit.text.replace(/\|/g, "\\|").slice(0, 60)
    console.log(`| ${hit.file} | ${hit.line} | ${text} | ${hit.key} | ${hit.fixable ? "yes" : "no"} |`)
  }
  if (!showAll && reportable.length > rows.length) {
    console.log(`\n_... ${reportable.length - rows.length} more rows. Use --extract or --all for the full list._\n`)
  }

  console.log("\n### Locale completeness\n")
  for (const result of completeness) {
    const pct = result.total ? ((result.matched / result.total) * 100).toFixed(1) : "100.0"
    console.log(`- ${result.locale}: ${result.matched}/${result.total} (${pct}%)${result.missing.length ? " missing" : ""}`)
    for (const key of result.missing.slice(0, 20)) console.log(`  - ${key}`)
  }

  console.log("\n### Stats\n")
  console.log(`- scanned files: ${files.length}`)
  console.log(`- scanner: ${astAvailable ? "typescript AST" : "fallback text scan (typescript unavailable)"}`)
  console.log(`- candidates: ${hardcoded.length}`)
  console.log(`- fixable candidates: ${hardcoded.filter((hit) => hit.fixable).length}`)
  console.log(`- chinese candidates: ${hardcoded.filter((hit) => CHINESE_RE.test(hit.text)).length}`)
}

function runCheck() {
  printReport()
  const failures = []
  for (const result of completeness) {
    if (result.missing.length) failures.push(`${result.locale} missing ${result.missing.length} keys`)
  }
  const chineseHits = hardcoded.filter((hit) => CHINESE_RE.test(hit.text))
  if (chineseHits.length) failures.push(`found ${chineseHits.length} hardcoded Chinese UI strings`)
  if (failures.length) {
    console.error("\ni18n check FAILED\n")
    for (const failure of failures) console.error(`- ${failure}`)
    process.exit(1)
  }
  console.log("\ni18n check passed\n")
}

if (checkOnly) runCheck()
else printReport()
