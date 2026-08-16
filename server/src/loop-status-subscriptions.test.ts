import { describe, expect, test } from "bun:test"
import type { LoopStatusMap } from "./loop-status"
import {
  selectSubscribedStatusUpdates,
  StatusWatcherRegistry,
  type StatusWatcherConnection,
  type StatusWatcherContext,
} from "./loop-status-subscriptions"

type TestConnection = StatusWatcherConnection & {
  sent: string[]
}

function connection(): TestConnection {
  return {
    sent: [],
    send(data: string) {
      this.sent.push(data)
    },
  }
}

function context(raw: TestConnection): StatusWatcherContext {
  return {
    raw,
    send(data: string) {
      raw.send(data)
    },
  }
}

describe("loop status WebSocket dispatch", () => {
  test("checks changed IDs instead of iterating the complete subscription set", () => {
    const subscribedIds = new Set(Array.from({ length: 15_000 }, (_, index) => `loop-${index}`))
    const originalHas = subscribedIds.has.bind(subscribedIds)
    let membershipChecks = 0
    subscribedIds.has = (id: string) => {
      membershipChecks++
      return originalHas(id)
    }

    const current: LoopStatusMap = {
      "loop-42": { status: "Generating", updated: "now" },
      "not-subscribed": { status: "Done", updated: "now" },
    }
    const updates = selectSubscribedStatusUpdates(
      current,
      new Set(["loop-42", "not-subscribed"]),
      subscribedIds,
    )

    expect(membershipChecks).toBe(2)
    expect(updates).toEqual({ "loop-42": current["loop-42"] })
  })

  test("skips serialization when no changed loop is subscribed", () => {
    const current: LoopStatusMap = {
      changed: { status: "Done", updated: "now" },
    }

    expect(selectSubscribedStatusUpdates(current, new Set(["changed"]), new Set(["other"]))).toBeNull()
  })
})

describe("status watcher registry", () => {
  test("uses one stable entry across different lifecycle wrappers", () => {
    const registry = new StatusWatcherRegistry()
    const raw = connection()

    registry.open(context(raw))
    expect(registry.snapshot()).toEqual({ connections: 1, currentSubscribedIds: 0 })

    registry.subscribe(context(raw), new Set(["loop-1", "loop-2"]))
    expect(registry.snapshot()).toEqual({ connections: 1, currentSubscribedIds: 2 })

    expect(registry.close(context(raw))).toBeTrue()
    expect(registry.snapshot()).toEqual({ connections: 0, currentSubscribedIds: 0 })
  })

  test("replaces subscriptions for the same raw connection", () => {
    const registry = new StatusWatcherRegistry()
    const raw = connection()

    registry.open(context(raw))
    registry.subscribe(context(raw), new Set(["loop-1", "loop-2"]))
    registry.subscribe(context(raw), new Set(["loop-3"]))

    expect(registry.snapshot()).toEqual({ connections: 1, currentSubscribedIds: 1 })
    expect([...registry]).toEqual([[raw, new Set(["loop-3"])]])
  })

  test("keeps connections isolated when one closes", () => {
    const registry = new StatusWatcherRegistry()
    const first = connection()
    const second = connection()

    registry.open(context(first))
    registry.open(context(second))
    registry.subscribe(context(first), new Set(["loop-1"]))
    registry.subscribe(context(second), new Set(["loop-2"]))

    expect(registry.close(context(first))).toBeTrue()
    expect(registry.snapshot()).toEqual({ connections: 1, currentSubscribedIds: 1 })

    for (const [ws, ids] of registry) {
      if (ids.has("loop-2")) ws.send("loop-2 update")
    }
    expect(first.sent).toEqual([])
    expect(second.sent).toEqual(["loop-2 update"])
  })

  test("removes an empty subscription without affecting other connections", () => {
    const registry = new StatusWatcherRegistry()
    const empty = connection()
    const subscribed = connection()

    registry.open(context(empty))
    registry.open(context(subscribed))
    registry.subscribe(context(subscribed), new Set(["loop-1"]))

    expect(registry.close(context(empty))).toBeTrue()
    expect(registry.snapshot()).toEqual({ connections: 1, currentSubscribedIds: 1 })
    expect(registry.close(context(empty))).toBeFalse()
  })
})
