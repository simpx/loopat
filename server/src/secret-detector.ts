/**
 * Pattern-based detector for known credential / secret formats. Used by
 * the `imports` endpoints to refuse uploads that contain recognizable
 * credentials, unless the caller explicitly sends `force: true`.
 *
 * Mirrors the client-side mask rules in `loopatctl` (Go: internal/mask/mask.go;
 * Python predecessor: SECRET_PATTERNS in cli.py). Both sides should use the
 * same regex set so client-mask and server-detect can never disagree on
 * "what counts as a secret".
 *
 * Detector ≠ masker: we don't replace anything here, we just enumerate hits
 * and let the endpoint decide whether to refuse the request.
 */

const REDACTED_MARKER = "***REDACTED***"

/**
 * Boundary handling note: Anthropic SDK regexp doesn't have lookbehind.
 * To match "key为la_xxxxxx" (Chinese-adjacent), we capture an explicit
 * non-ASCII-alphanumeric boundary char on each side. We don't need to use
 * the captures (we only emit a hit, not a replacement), so the regex stays
 * simple — but the boundary still keeps us from matching tokens-in-words.
 */
const PATTERNS: Array<{ name: string; re: RegExp }> = [
  // ── loopat / A2A ───────────────────────────────────────────────────
  { name: "loopat-token",       re: /(?:^|[^A-Za-z0-9])la_[a-f0-9]{32,}(?:$|[^A-Za-z0-9])/g },
  { name: "loopat-a2ak",        re: /(?:^|[^A-Za-z0-9])a2ak_[a-f0-9]{32,}(?:$|[^A-Za-z0-9])/g },

  // ── LLM API keys ───────────────────────────────────────────────────
  { name: "anthropic-key",      re: /(?:^|[^A-Za-z0-9])sk-ant-[A-Za-z0-9\-_]+(?:$|[^A-Za-z0-9])/g },
  { name: "openai-key",         re: /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9]{32,}(?:$|[^A-Za-z0-9])/g },

  // ── Cloud provider AK ──────────────────────────────────────────────
  { name: "aws-akia",           re: /(?:^|[^A-Za-z0-9])AKIA[0-9A-Z]{16}(?:$|[^A-Za-z0-9])/g },
  { name: "aws-asia",           re: /(?:^|[^A-Za-z0-9])ASIA[0-9A-Z]{16}(?:$|[^A-Za-z0-9])/g },
  { name: "aliyun-ltai",        re: /(?:^|[^A-Za-z0-9])LTAI[0-9A-Za-z]{12,}(?:$|[^A-Za-z0-9])/g },

  // ── VCS PATs ───────────────────────────────────────────────────────
  { name: "github-classic-pat", re: /(?:^|[^A-Za-z0-9])ghp_[A-Za-z0-9]{30,}(?:$|[^A-Za-z0-9])/g },
  { name: "github-fg-pat",      re: /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_]{30,}(?:$|[^A-Za-z0-9])/g },
  { name: "github-app-token",   re: /(?:^|[^A-Za-z0-9])gh[sou]_[A-Za-z0-9]{30,}(?:$|[^A-Za-z0-9])/g },
  { name: "gitlab-pat",         re: /(?:^|[^A-Za-z0-9])glpat-[A-Za-z0-9\-_]{20,}(?:$|[^A-Za-z0-9])/g },

  // ── JWT ────────────────────────────────────────────────────────────
  { name: "jwt",                re: /(?:^|[^A-Za-z0-9])eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{4,}(?:$|[^A-Za-z0-9])/g },

  // ── Bearer ─────────────────────────────────────────────────────────
  { name: "bearer-header",      re: /Bearer\s+[A-Za-z0-9_\-\.~]{20,}/g },

  // ── key=value forms ────────────────────────────────────────────────
  { name: "key-value-credential", re: /(?:password|passwd|pwd|secret(?:_access)?_?key|api[_\-]?key|access[_\-]?key|auth[_\-]?token|token)\s*[:=]\s*['"]?[A-Za-z0-9_\-+/=]{16,}['"]?/gi },

  // ── SSH PEM private key block ──────────────────────────────────────
  { name: "ssh-private-key",    re: /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g },
]

/** A match is "already-masked" when its text is the REDACTED marker. We
 *  treat such hits as not-a-secret so a re-upload of an already-scrubbed
 *  transcript doesn't keep tripping the detector. */
function isAlreadyMasked(matched: string): boolean {
  return matched.includes(REDACTED_MARKER)
}

/** Per-line hit shape for plain-text scans (no message envelope). */
export type SecretHitInText = {
  /** which pattern fired */
  pattern: string
  /** 1-based line number where the (first) match was found */
  line: number
}

/**
 * Scan a plain-text blob and return per-(pattern, line) hits. Used by the
 * `imports` endpoints, where the upload is a markdown / transcript file,
 * not an SDK message array.
 *
 * - dedupes by (pattern, line): same pattern firing twice on one line → 1 hit
 * - caps total returned hits at `maxHits` (default 50) to keep the response
 *   bounded for huge dumps; the `truncated` field tells the caller more were
 *   suppressed
 *
 * Defensive: non-string input returns no hits (never throws).
 */
export function detectSecretsInText(
  text: unknown,
  maxHits: number = 50,
): { hits: SecretHitInText[]; truncated: boolean } {
  if (typeof text !== "string" || text.length === 0) return { hits: [], truncated: false }
  const hits: SecretHitInText[] = []
  const seen = new Set<string>() // "pattern@line"
  let truncated = false
  // Splitting once is O(n); cheaper than locating line for each match.
  const lines = text.split("\n")
  outer: for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const ln = lines[lineIdx]
    if (!ln) continue
    for (const p of PATTERNS) {
      let fired = false
      for (const m of ln.matchAll(p.re)) {
        if (isAlreadyMasked(m[0])) continue
        fired = true
        break
      }
      if (!fired) continue
      const key = `${p.name}@${lineIdx + 1}`
      if (seen.has(key)) continue
      seen.add(key)
      if (hits.length >= maxHits) {
        truncated = true
        break outer
      }
      hits.push({ pattern: p.name, line: lineIdx + 1 })
    }
  }
  // Multi-line patterns (e.g. SSH PEM block) may not fire on per-line scan.
  // Run them across the whole text and tag with the start line.
  for (const p of PATTERNS) {
    if (p.name !== "ssh-private-key") continue
    for (const m of text.matchAll(p.re)) {
      if (isAlreadyMasked(m[0])) continue
      // Locate start-line of this match.
      const before = text.slice(0, m.index ?? 0)
      const startLine = before.split("\n").length
      const key = `${p.name}@${startLine}`
      if (seen.has(key)) continue
      seen.add(key)
      if (hits.length >= maxHits) {
        truncated = true
        break
      }
      hits.push({ pattern: p.name, line: startLine })
    }
  }
  return { hits, truncated }
}
