/**
 * Egress gateway identity guard (port-recycle misrouting).
 *
 * A dead gateway's OS-ephemeral port can be recycled by another loop's gateway
 * on a different upstream; the original loop's claude keeps hitting that port
 * mid-turn and its request would be forwarded to the WRONG upstream, rejected
 * with a confusing cross-key 403/400. The gateway is built with the loop's own
 * provider key and rejects (421) any request bearing a different key, instead
 * of misrouting it.
 */
import { test, expect } from "bun:test"

process.env.LOOPAT_HOME ??= `/tmp/loopat-gw-identity-${process.pid}`

const { startLoopGateway } = await import("../src/egress-gateway")

// Minimal fake upstream: echoes which key it received so we can prove a request
// was actually forwarded (not rejected by the identity guard).
function startUpstream() {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const k = req.headers.get("x-api-key") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "")
      return new Response(JSON.stringify({ ok: true, sawKey: k }), { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}

const REAL = "sk-real-aaaa1111"
const WRONG = "1276-other-loop-key"

test("matching key → forwarded to upstream (200)", async () => {
  const up = startUpstream()
  const gw = startLoopGateway("idguard-1", up.url, false, REAL)
  try {
    const r = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: "POST", headers: { "x-api-key": REAL, "content-type": "application/json" }, body: "{}",
    })
    expect(r.status).toBe(200)
    expect((await r.json()).sawKey).toBe(REAL)
  } finally { gw.stop(); up.stop() }
})

test("wrong key (port-recycle victim) → 421, NOT forwarded", async () => {
  const up = startUpstream()
  const gw = startLoopGateway("idguard-2", up.url, false, REAL)
  try {
    const r = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: "POST", headers: { "x-api-key": WRONG, "content-type": "application/json" }, body: "{}",
    })
    expect(r.status).toBe(421)
    expect((await r.json()).error).toContain("identity mismatch")
  } finally { gw.stop(); up.stop() }
})

test("bearer-style matching key → forwarded", async () => {
  const up = startUpstream()
  const gw = startLoopGateway("idguard-3", up.url, false, REAL)
  try {
    const r = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: "POST", headers: { authorization: `Bearer ${REAL}`, "content-type": "application/json" }, body: "{}",
    })
    expect(r.status).toBe(200)
  } finally { gw.stop(); up.stop() }
})

test("keyless probe (no key) passes the guard (forwarded, not 421)", async () => {
  const up = startUpstream()
  const gw = startLoopGateway("idguard-4", up.url, false, REAL)
  try {
    const r = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, { method: "POST", body: "{}" })
    expect(r.status).not.toBe(421)
  } finally { gw.stop(); up.stop() }
})

test("no expectedKey configured → guard disabled (back-compat, any key forwarded)", async () => {
  const up = startUpstream()
  const gw = startLoopGateway("idguard-5", up.url, false) // 3-arg form, no expectedKey
  try {
    const r = await fetch(`http://127.0.0.1:${gw.port}/v1/messages`, {
      method: "POST", headers: { "x-api-key": WRONG }, body: "{}",
    })
    expect(r.status).toBe(200)
  } finally { gw.stop(); up.stop() }
})
