export type ResponseRedactionRule = {
  pattern: string
  flags?: string
  replacement?: string
  maskGroup?: number
  mask?: "keep4Last4" | "redact"
}

export type ResponseLineRedactionRule = {
  pattern: string
  flags?: string
  replacement?: string
}

export type ResponseRedactionPolicy = {
  replacements?: ResponseRedactionRule[]
  lineReplacements?: ResponseLineRedactionRule[]
}

const GENERIC_SECRET_POLICY: ResponseRedactionPolicy = {
  replacements: [
    // Cloud access-key ids are credentials in practice and should never be
    // echoed verbatim, regardless of the scene-specific policy.
    { pattern: "\\b(?:LTAI|AKIA|ASIA)[A-Z0-9]{12,}\\b", replacement: "[redacted-secret]" },
    // Authorization headers may be printed as "Authorization: Bearer ...",
    // "authorization=..." or with a Chinese colon copied from logs.
    { pattern: "(authorization\\s*[：:=]\\s*)(?:bearer\\s+)?[\"']?[^\"',;`\\s]+[\"']?", flags: "gi", replacement: "$1[redacted]" },
    // Common secret-like key/value fields in logs and JSON-ish snippets.
    { pattern: "((?:access[_-]?key|secret|token|password)\\s*[：:=]\\s*)[\"']?[^\"',;`\\s]+[\"']?", flags: "gi", replacement: "$1[redacted]" },
  ],
}

const CUSTOMER_INTERNAL_IMPLEMENTATION_NOTICE =
  "平台内部实现信息已省略；对外模型以请求使用的公开模型 ID 为准。"

// Customer-facing diagnosis may use these fields as evidence, but exposing
// them would turn an implementation detail into a public product contract.
// Keep the patterns scoped to topology/weight context so normal model names
// and user-requested Prefill/Decode latency metrics remain visible.
const CUSTOMER_INTERNAL_IMPLEMENTATION_LINE_RES = [
  /(?:prefill|decode).*(?:实际(?:加载|使用)|承载|模型(?:名|版本)?|量化|权重|实例|节点|并行重叠|同时启动|\bKV\b|调度路径)/i,
  /(?:prefill|decode).*(?:部署|应用|后端|服务|实例|worker|pod|资源池|地域|区域|机房|集群|路由)/i,
  /(?:PD\s*(?:分离|拆分)|量化(?:变体|权重|版本)|\bNVFP\d*\b|\bMTP\b|新MTP头|内部(?:模型|版本|权重|实例|节点|路由|拓扑)|路由与模型详情|顶层聚合节点|独立实例承载)/i,
  /(?:路由路径|跨(?:区域|地域|域)转发|入口层|Chat\/Mint\s*层|Mint\/Chat\s*层|经\s*NLB\s*转发|中卫|张北|乌兰察布|河源|batch(?:ing|_schedule|_queue)|调度通道)/i,
  /(?:(?:实际|底层|内部|后端)[的\s]*)?(?:承载|运行|部署)[的\s]*(?:模型|应用|服务)(?:名|名称|ID|标识|实例|别名)?/i,
  /(?:模型|请求).*(?:由|落到|路由到|运行在).*(?:内部|后端|底层)?(?:应用|服务|实例).*(?:承载|处理|执行)/i,
  /\b(?:actual|serving|backend|runtime|deployment)[._ -]?(?:model|app(?:lication)?|service|instance)(?:[._ -]?(?:id|name|alias))?\b/i,
  /\bv\d[\w.-]*(?:nvfp|inputscale|mtp|quant|fp8)[\w.-]*\b/i,
  /\b(?:(?:virtual|physical)[._ -]?service[._ -]?id|service[._ -]?id|instance[._ -]?id|pod[._ -]?name|worker[._ -]?id|resource[._ -]?pool|backend[._ -]?host)\b/i,
  /\b[a-z][a-z0-9.-]*-(?:prefill|decode)-[a-z0-9.-]*\b/i,
]
const PUBLIC_MODEL_FROM_INTERNAL_LINE_RE =
  /对外(?:业务)?模型(?:名|\s*ID)?\s*(?:为|是|[:：|])\s*\**([a-z][a-z0-9._-]{2,})/i

function safeRegExp(pattern: string, flags?: string): RegExp | null {
  try {
    const base = flags ?? ""
    const normalized = base.includes("g") ? base : `${base}g`
    return new RegExp(pattern, normalized)
  } catch {
    return null
  }
}

function maskValue(value: string, mask: ResponseRedactionRule["mask"]): string {
  if (mask === "keep4Last4") {
    // Keeping 4+4 for values up to 8 chars would reveal the full value, so
    // short values keep a smaller suffix while preserving the same policy name.
    return value.length <= 8 ? `${value.slice(0, 4)}…${value.slice(-2)}` : `${value.slice(0, 4)}…${value.slice(-4)}`
  }
  return "[redacted]"
}

function applyReplacementRule(text: string, rule: ResponseRedactionRule): string {
  const re = safeRegExp(rule.pattern, rule.flags)
  if (!re) return text
  if (rule.mask) {
    return text.replace(re, (...args) => {
      const match = String(args[0])
      // replace() passes captures followed by offset/input and, when named
      // captures exist, a groups object. Slice only the capture section.
      const groupEnd = typeof args[args.length - 1] === "object" ? -3 : -2
      const groups = args.slice(1, groupEnd).map((value) => value == null ? "" : String(value))
      const value = groups[Math.max(0, (rule.maskGroup ?? 1) - 1)]
      if (!value) return rule.replacement ?? "[redacted]"
      const at = match.indexOf(value)
      if (at < 0) return rule.replacement ?? "[redacted]"
      return `${match.slice(0, at)}${maskValue(value, rule.mask)}${match.slice(at + value.length)}`
    })
  }
  return text.replace(re, rule.replacement ?? "[redacted]")
}

function applyPolicy(text: string, policy: ResponseRedactionPolicy | undefined): string {
  if (!policy) return text
  let out = text
  for (const rule of policy.replacements ?? []) {
    out = applyReplacementRule(out, rule)
  }
  for (const rule of policy.lineReplacements ?? []) {
    const re = safeRegExp(rule.pattern, rule.flags)
    if (!re) continue
    const replacement = rule.replacement ?? "[redacted]"
    out = out.split("\n").map((line) => {
      re.lastIndex = 0
      return re.test(line) ? replacement : line
    }).join("\n")
  }
  return out
}

export function sanitizeResponseText(text: string, policy?: ResponseRedactionPolicy): string {
  if (!text) return text
  return applyPolicy(applyPolicy(text, GENERIC_SECRET_POLICY), policy)
}

/** Remove customer-unsafe implementation details after the model has produced
 * its answer. The generation prompt carries the same boundary, but this guard
 * is deterministic because tool evidence can contain convincing internal
 * aliases that the model may otherwise repeat verbatim. */
export function sanitizeCustomerImplementationDetails(text: string): string {
  if (!text) return text
  let noticeAdded = false
  let publicModel: string | undefined
  const safeLines: string[] = []
  for (const line of text.split("\n")) {
    const containsInternalDetail = CUSTOMER_INTERNAL_IMPLEMENTATION_LINE_RES.some((re) => re.test(line))
    if (!containsInternalDetail) {
      safeLines.push(line)
      continue
    }
    publicModel ??= line.match(PUBLIC_MODEL_FROM_INTERNAL_LINE_RE)?.[1]
    if (!noticeAdded) {
      safeLines.push(CUSTOMER_INTERNAL_IMPLEMENTATION_NOTICE)
      noticeAdded = true
    }
  }
  let sanitized = safeLines.join("\n").replace(/\n{3,}/g, "\n\n").trim()
  sanitized = sanitized.replace(/(?:^|\n)(?:证据|路由与模型详情)\s*[:：]\s*$/i, "").trim()
  if (publicModel && !/对外模型\s*[:：]/.test(sanitized)) {
    sanitized = `对外模型：${publicModel}。\n${sanitized}`
  }
  return sanitized
}
