/**
 * Per-loop egress gateway. A small Bun.serve the loop's claude points its
 * ANTHROPIC_BASE_URL at; it forwards every call to the real provider and
 * records the full request/response to loops/<id>/trace.jsonl. The loop talks
 * to it in plaintext over the bridge (host.containers.internal:<port>), so no
 * MITM cert is needed; the gateway makes the real HTTPS call upstream.
 *
 * Lives and dies with the LoopSession. Always records — one extra hop, a few
 * MB; cheap, and trace is the point. Future home for usage / audit / authz /
 * cross-provider model-id remap; today it's transparent + traced.
 *
 * Keys are never written to disk: trace records only hasKey + a 4-char prefix.
 */
import { appendFile } from "node:fs/promises"
import { loopTracePath } from "./paths"

export type LoopGateway = {
  port: number
  stop: () => void
  /**
   * True iff THIS gateway's Bun.serve is still listening on its port. Probes
   * `/__health` and checks the returned per-instance token. The token matters:
   * a dead gateway's OS-ephemeral port can be recycled to a DIFFERENT loop's
   * gateway, whose `/__health` would also answer 200 — a bare status check
   * would falsely report "alive" and the stale port would misroute requests to
   * the wrong upstream (the 400-无效api-key failure). Matching the token means
   * "alive" ⟺ "still my server on this port".
   */
  isAlive: () => Promise<boolean>
}

/** Start a gateway for one loop, forwarding to `upstream` (provider baseUrl). */
export function startLoopGateway(loopId: string, upstream: string, trace = false, expectedKey?: string, allowHeaders: string[] = []): LoopGateway {
  const base = upstream.replace(/\/+$/, "")
  // Provider-configured custom header names (from ANTHROPIC_CUSTOM_HEADERS),
  // lowercased for the case-insensitive Headers.get() below. These extend the
  // fixed allowlist so provider-required extras reach upstream instead of being
  // stripped like claude's incidental headers.
  const extraAllow = allowHeaders.map(h => h.toLowerCase()).filter(Boolean)
  // Per-instance liveness token, returned by /__health. Lives exactly as long
  // as this Bun.serve does — see LoopGateway.isAlive.
  const healthToken = crypto.randomUUID()
  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: 0, // ephemeral; container reaches it via host.containers.internal
    idleTimeout: 240,
    async fetch(req) {
      const t0 = Date.now()
      const url = new URL(req.url)
      // Liveness probe — answered locally, never forwarded upstream.
      if (url.pathname === "/__health") return new Response(healthToken, { status: 200 })
      const target = base + url.pathname + url.search
      const key = req.headers.get("x-api-key") || req.headers.get("authorization") || ""
      const turn = req.headers.get("x-loopat-turn") || null
      const reqBody = req.method === "POST" ? await req.clone().text() : ""
      // ── Identity guard: port-recycle race ──────────────────────────────
      // A dead gateway's OS-ephemeral port can be recycled by a DIFFERENT loop's
      // gateway pointing at a DIFFERENT upstream. The original loop's claude
      // (ANTHROPIC_BASE_URL fixed at spawn) keeps hitting this port mid-turn;
      // without this guard its request would be forwarded to the WRONG upstream
      // and rejected with a confusing cross-key 403/400 (or 模型不存在). The
      // presented key is the loop's own provider key. If it isn't the key THIS
      // gateway was built for, the request belongs to another gateway — reject
      // cleanly (421) instead of misrouting. Only fires when BOTH keys are
      // present and differ, so keyless probes (count_tokens/HEAD) pass through.
      const presentedKey = req.headers.get("x-api-key") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "")
      if (expectedKey && presentedKey && presentedKey !== expectedKey) {
        await record(loopId, { turn, hasKey: true, keyPrefix: presentedKey.slice(0, 4), method: req.method, target, status: 421, durMs: Date.now() - t0, error: "gateway identity mismatch — OS port recycled to another loop's gateway; request not for this gateway", reqBody: trunc(reqBody) })
        return new Response(JSON.stringify({ error: "gateway identity mismatch: this port was recycled to a different loop's gateway; not forwarding (would misroute to the wrong upstream)" }), { status: 421 })
      }
      // Drop hop headers — forwarding Host: host.containers.internal upstream
      // makes the provider 404. Let fetch set Host from the target.
      // Allowlist only the headers the provider needs — claude sends extras
      // (accept-encoding, connection, …) that trip idealab through a proxy.
      const fwd = new Headers()
      for (const h of ["content-type", "x-api-key", "authorization", "anthropic-version", "anthropic-beta", "user-agent", ...extraAllow]) {
        const v = req.headers.get(h); if (v) fwd.set(h, v)
      }
      let res: Response
      try {
        res = await fetch(target, { method: req.method, headers: fwd, body: req.method === "POST" ? reqBody : undefined, tls: { rejectUnauthorized: false } } as any)
        if (res.status >= 500 && req.method === "POST") { res = await fetch(target, { method: req.method, headers: fwd, body: reqBody, tls: { rejectUnauthorized: false } } as any) } // one retry on upstream 5xx
      } catch (e: any) {
        await record(loopId, { turn, hasKey: !!key, keyPrefix: key.slice(0, 4), method: req.method, target, status: 0, durMs: Date.now() - t0, error: String(e?.message ?? e), reqBody: trunc(reqBody) })
        return new Response(JSON.stringify({ error: "gateway upstream failed" }), { status: 502 })
      }
      // Tee: clone for the trace (async, non-blocking), stream original to loop
      // so SSE passes through unbuffered. Drop content-encoding (we un-gzip'd).
      // Always capture upstream x-request-id (Bailian's per-request ID lives in
      // the response header, not the body) so we can cross-reference SLS even
      // when trace is off — it's one header read, no body buffering.
      const requestId = res.headers.get("x-request-id") || res.headers.get("request-id") || null
      if (trace) {
        res.clone().text().then((b) => record(loopId, { turn, hasKey: !!key, keyPrefix: key.slice(0, 4), method: req.method, target, status: res.status, durMs: Date.now() - t0, requestId, reqBody: trunc(reqBody), respBody: trunc(b) })).catch(() => {})
      } else {
        record(loopId, { turn, hasKey: !!key, keyPrefix: key.slice(0, 4), method: req.method, target, status: res.status, durMs: Date.now() - t0, requestId }).catch(() => {})
      }
      const out = new Headers(res.headers); out.delete("content-encoding"); out.delete("content-length")
      return new Response(res.body, { status: res.status, headers: out })
    },
  })
  const port = server.port as number
  return {
    port,
    stop: () => server.stop(true),
    isAlive: async (): Promise<boolean> => {
      // Short-timeout self-probe. Dead port → fetch rejects → false. Port
      // recycled to another loop's gateway → token mismatch → false. Only a
      // matching token (this server still listening) → true.
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 300)
      try {
        const r = await fetch(`http://127.0.0.1:${port}/__health`, { signal: ctrl.signal })
        if (!r.ok) return false
        return (await r.text()) === healthToken
      } catch {
        return false
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function trunc(s: string): string { return s.length > 8192 ? s.slice(0, 8192) + "…[+" + (s.length - 8192) + "]" : s }

async function record(loopId: string, e: Record<string, unknown>): Promise<void> {
  try { await appendFile(loopTracePath(loopId), JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n") } catch {}
}
