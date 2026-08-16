import type { LoopStatusMap } from "./loop-status"

export type StatusWatcherContext = {
  raw?: unknown
  send(data: string): unknown
}

export type StatusWatcherConnection = {
  send(data: string): unknown
}

export type StatusWatcherRegistrySnapshot = {
  connections: number
  currentSubscribedIds: number
}

/**
 * Resolve the stable connection identity hidden behind an adapter context.
 * Hono creates a new WSContext for each Bun WebSocket lifecycle callback,
 * while raw points to the same ServerWebSocket for the whole connection.
 */
export function statusWatcherConnection(ws: StatusWatcherContext): StatusWatcherConnection {
  return (ws.raw ?? ws) as StatusWatcherConnection
}

export class StatusWatcherRegistry {
  private readonly subscriptions = new Map<StatusWatcherConnection, ReadonlySet<string>>()

  open(ws: StatusWatcherContext): void {
    this.subscriptions.set(statusWatcherConnection(ws), new Set())
  }

  subscribe(ws: StatusWatcherContext, ids: ReadonlySet<string>): void {
    this.subscriptions.set(statusWatcherConnection(ws), ids)
  }

  close(ws: StatusWatcherContext): boolean {
    return this.subscriptions.delete(statusWatcherConnection(ws))
  }

  snapshot(): StatusWatcherRegistrySnapshot {
    let currentSubscribedIds = 0
    for (const ids of this.subscriptions.values()) currentSubscribedIds += ids.size
    return {
      connections: this.subscriptions.size,
      currentSubscribedIds,
    }
  }

  [Symbol.iterator](): MapIterator<[StatusWatcherConnection, ReadonlySet<string>]> {
    return this.subscriptions.entries()
  }
}

/**
 * Select only statuses that changed and are relevant to one subscriber.
 * Runtime updates normally change a handful of loops, while a sidebar may
 * subscribe to thousands, so work must scale with changed IDs rather than the
 * complete subscription set.
 */
export function selectSubscribedStatusUpdates(
  current: LoopStatusMap,
  changedIds: ReadonlySet<string>,
  subscribedIds: ReadonlySet<string>,
): LoopStatusMap | null {
  let updates: LoopStatusMap | null = null
  for (const id of changedIds) {
    if (!subscribedIds.has(id)) continue
    const entry = current[id]
    if (!entry) continue
    if (!updates) updates = {}
    updates[id] = entry
  }
  return updates
}
