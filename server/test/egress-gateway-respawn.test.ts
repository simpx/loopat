/**
 * Egress gateway lifecycle on session respawn.
 *
 * The per-loop egress gateway (egress-gateway.ts) pins its upstream at
 * construction. `ensureStarted` rebuilds it when the resolved upstream string
 * changes, but a session that is told to respawn (provider switch via
 * setProvider, goal change, driver handoff) must not carry a live gateway
 * across the respawn: an OS-ephemeral port that was bound for the previous
 * provider can otherwise be reused/misrouted. `restartOnNextMessage` therefore
 * tears the gateway down so the next `ensureStarted` always rebuilds it fresh
 * with the current provider's upstream.
 */
import { test, expect } from "bun:test"

process.env.LOOPAT_HOME ??= `/tmp/loopat-egress-${process.pid}`

const { getSession, gatewayNeedsRebuild } = await import("../src/session")

test("restartOnNextMessage tears down the egress gateway so the next ensureStarted rebuilds it", () => {
  const s: any = getSession(`egress-respawn-${process.pid}`)
  let stopped = 0
  // Inject a fake gateway as if a previous provider (e.g. idealab) had started one.
  s.gateway = { port: 35279, stop: () => { stopped++ } }
  s.gatewayUpstream = "https://idealab.example/v1"

  s.restartOnNextMessage()

  expect(stopped).toBe(1)
  expect(s.gateway).toBeNull()
  expect(s.gatewayUpstream).toBeNull()
})

test("restartOnNextMessage is a no-op on a session with no gateway", () => {
  const s: any = getSession(`egress-respawn-empty-${process.pid}`)
  s.gateway = null
  s.gatewayUpstream = null
  // Must not throw when there is nothing to tear down.
  s.restartOnNextMessage()
  expect(s.gateway).toBeNull()
  expect(s.gatewayUpstream).toBeNull()
})

test("gatewayNeedsRebuild: rebuild when no gateway yet", () => {
  expect(gatewayNeedsRebuild(null, null, "https://dashscope.example/v1")).toBe(true)
})

test("gatewayNeedsRebuild: reuse the live gateway when upstream is unchanged", () => {
  // Same-provider next turn must NOT rebuild — rebuilding would churn the port
  // and sever in-flight CC→gateway streams ("socket connection was closed").
  const gw = { port: 35279 }
  expect(gatewayNeedsRebuild(gw, "https://dashscope.example/v1", "https://dashscope.example/v1")).toBe(false)
})

test("gatewayNeedsRebuild: rebuild when the resolved upstream changes (provider switch)", () => {
  const gw = { port: 35279 }
  expect(gatewayNeedsRebuild(gw, "https://idealab.example/v1", "https://dashscope.example/v1")).toBe(true)
})
