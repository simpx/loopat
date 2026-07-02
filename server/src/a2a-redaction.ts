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
