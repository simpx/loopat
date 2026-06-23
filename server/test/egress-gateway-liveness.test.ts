/**
 * Egress gateway liveness detection (issue #672276).
 *
 * `bun run --hot` reloads the egress-gateway module and kills its Bun.serve,
 * but the owning LoopSession survives holding a dead `this.gateway`. Reusing it
 * routes the sandbox to a dead port (ConnectionRefused) or to a port another
 * loop's gateway recycled (wrong upstream → 400 无效api key). `isAlive()` makes
 * a dead gateway detectable so ensureStarted can rebuild it.
 */
import { test, expect } from "bun:test"

process.env.LOOPAT_HOME ??= `/tmp/loopat-gw-liveness-${process.pid}`

const { startLoopGateway } = await import("../src/egress-gateway")

test("isAlive() is true while serving and false after stop()", async () => {
  const gw = startLoopGateway("liveness-loop", "https://upstream.invalid", false)
  expect(await gw.isAlive()).toBe(true)

  // /__health answers 200 with a non-empty token, locally (not forwarded).
  const r = await fetch(`http://127.0.0.1:${gw.port}/__health`)
  expect(r.status).toBe(200)
  expect((await r.text()).length).toBeGreaterThan(0)

  gw.stop()
  // Port no longer listening → probe rejects → dead.
  expect(await gw.isAlive()).toBe(false)
})

test("each gateway has a DISTINCT health token (guards against port recycle false-positive)", async () => {
  const a = startLoopGateway("loop-a", "https://a.invalid", false)
  const b = startLoopGateway("loop-b", "https://b.invalid", false)
  try {
    const ta = await (await fetch(`http://127.0.0.1:${a.port}/__health`)).text()
    const tb = await (await fetch(`http://127.0.0.1:${b.port}/__health`)).text()
    expect(ta).not.toBe(tb)
    expect(await a.isAlive()).toBe(true)
    expect(await b.isAlive()).toBe(true)
  } finally {
    a.stop(); b.stop()
  }
})

test("a stopped gateway stays dead even if its port is later reused (token mismatch)", async () => {
  // Simulate the --hot scenario: gateway A dies; a NEW gateway B comes up.
  // A.isAlive() must be false — even in the (rare) event B reused A's port,
  // B answers /__health with B's token, so A's token check still fails.
  const a = startLoopGateway("loop-a2", "https://a.invalid", false)
  const aPort = a.port
  a.stop()
  const b = startLoopGateway("loop-b2", "https://b.invalid", false)
  try {
    expect(await a.isAlive()).toBe(false)
    // sanity: B itself is alive on its own port
    expect(await b.isAlive()).toBe(true)
    void aPort
  } finally {
    b.stop()
  }
})
