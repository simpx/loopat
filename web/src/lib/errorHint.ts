/**
 * Actionable hint for a failed model turn.
 *
 * IMPORTANT: this classifier must only run on turns that ACTUALLY failed (see
 * the `turnHadError` gate in AssistantMessage, driven by the SDK result frame's
 * `is_error` / error subtype / `api_error_status`). Matching these signatures
 * against arbitrary assistant prose produces false positives — a loop doing
 * model-ops / CI work legitimately writes "access denied", "未开通",
 * "not authorized", "API Error: 403", etc. in its normal output, which would
 * otherwise paint a misleading error banner on a successful message.
 *
 * Given the text IS a real error, pick the most specific signature; fall back
 * to a neutral "call failed" message rather than wrongly blaming the API key.
 */
export type ErrorHintCode = "rate_limit" | "access_denied" | "invalid_api_key" | "invalid_request" | "call_failed"

export function classifyErrorHint(text: string): { code: ErrorHintCode } | null {
  if (!text) return null
  const t = text
  if (/429|throttl|exceeded your current quota|token[-\s]?limit|rate ?limit|too many requests|限流|配额/i.test(t))
    return { code: "rate_limit" }
  if (/access denied|accessdenied|model access denied|无访问权限|未开通|not authorized/i.test(t))
    return { code: "access_denied" }
  if (/invalid api[-\s]?key|无效的\s*api\s*key|invalid_api_key|unauthorized|api error:\s*401/i.test(t))
    return { code: "invalid_api_key" }
  if (/invalid\s?parameter|unexpected item type|messages input is invalid/i.test(t))
    return { code: "invalid_request" }
  if (/unable to connect to api|connectionrefused|failed to authenticate|模型提供方错误|api error:\s*[45]\d\d|event:\s*error/i.test(t))
    return { code: "call_failed" }
  return null
}

/**
 * Whether the just-finished SDK result frame represents a failed turn.
 * Pure so it can be unit-tested without the streaming runtime. Covers all
 * error shapes: explicit `is_error`, an `error_*` subtype, or a 4xx/5xx
 * `api_error_status` carried on an otherwise-"success" result.
 */
export function resultIsError(m: {
  is_error?: unknown
  subtype?: unknown
  api_error_status?: unknown
}): boolean {
  if (m.is_error === true) return true
  if (typeof m.subtype === "string" && m.subtype !== "success" && m.subtype.startsWith("error")) return true
  if (typeof m.api_error_status === "number" && m.api_error_status >= 400) return true
  return false
}
