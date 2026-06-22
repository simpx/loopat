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
export function classifyErrorHint(text: string): { title: string; body: string } | null {
  if (!text) return null
  const t = text
  if (/429|throttl|exceeded your current quota|token[-\s]?limit|rate ?limit|too many requests|限流|配额/i.test(t))
    return { title: "模型提供方限流 / 配额超限", body: "该 provider / workspace 的 token 配额或调用频率到上限了。请提升配额,或降低调用频率(调稀定时任务、减少并发)后" }
  if (/access denied|accessdenied|model access denied|无访问权限|未开通|not authorized/i.test(t))
    return { title: "模型访问被拒 · 未开通或无权限", body: "当前 API key / 账号未开通这个模型。请到 provider 控制台开通该模型后" }
  if (/invalid api[-\s]?key|无效的\s*api\s*key|invalid_api_key|unauthorized|api error:\s*401/i.test(t))
    return { title: "API key 无效或缺失", body: "请到 Settings → AI Providers 检查 / 更新 API key(workspace 的 key 需填明文),改好后" }
  if (/invalid\s?parameter|unexpected item type|messages input is invalid/i.test(t))
    return { title: "请求内容不被模型接受", body: "本轮历史可能含该模型不支持的内容(图片 / 思考块)或参数。换用支持的模型、或清理历史后" }
  if (/unable to connect to api|connectionrefused|failed to authenticate|模型提供方错误|api error:\s*[45]\d\d|event:\s*error/i.test(t))
    return { title: "模型调用失败", body: "可能是鉴权失败、限流 / 配额超限、或服务暂不可用(不一定是网络)。请检查 API key 与配额后" }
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
