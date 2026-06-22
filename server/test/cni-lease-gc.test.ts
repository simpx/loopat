/**
 * CNI orphan-lease GC (rootless podman 4 + host-local IPAM).
 * Pure-function tests for pruneOrphanCniLeases — exercise the lease-pruning
 * logic with a temp lease dir; never invoke podman.
 *
 * NOTE: LOOPAT_HOME must be set BEFORE source imports (paths.ts captures it at
 * module load time).
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test"
import { mkdtempSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

process.env.LOOPAT_HOME ??= `/tmp/loopat-cni-test-${process.pid}`

const { pruneOrphanCniLeases } = await import("../src/podman")

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "loopat-cni-leases-")) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function lease(ip: string, owner: string) {
  // host-local writes the owning container's full ID (sometimes "<id>\n<ifname>").
  writeFileSync(join(dir, ip), owner + "\neth0\n")
}

describe("pruneOrphanCniLeases", () => {
  test("removes leases whose owner is not a live container, keeps live ones", async () => {
    lease("10.89.1.10", "aaaa") // live
    lease("10.89.1.11", "bbbb") // orphan
    lease("10.89.1.12", "cccc") // orphan
    const removed = await pruneOrphanCniLeases({ dir, liveIds: new Set(["aaaa", "dddd"]) })

    expect(removed.sort()).toEqual(["10.89.1.11", "10.89.1.12"])
    expect(existsSync(join(dir, "10.89.1.10"))).toBe(true)
    expect(existsSync(join(dir, "10.89.1.11"))).toBe(false)
    expect(existsSync(join(dir, "10.89.1.12"))).toBe(false)
  })

  test("never touches non-IPv4 bookkeeping files (lock, last_reserved_ip.0)", async () => {
    lease("10.89.1.20", "stale")
    writeFileSync(join(dir, "lock"), "")
    writeFileSync(join(dir, "last_reserved_ip.0"), "10.89.1.20")
    const removed = await pruneOrphanCniLeases({ dir, liveIds: new Set() })

    expect(removed).toEqual(["10.89.1.20"])
    expect(existsSync(join(dir, "lock"))).toBe(true)
    expect(existsSync(join(dir, "last_reserved_ip.0"))).toBe(true)
  })

  test("bails out (deletes nothing) when the live-set is unknown (null)", async () => {
    lease("10.89.1.30", "whatever")
    const removed = await pruneOrphanCniLeases({ dir, liveIds: null })

    expect(removed).toEqual([])
    expect(existsSync(join(dir, "10.89.1.30"))).toBe(true) // safety: nothing deleted
  })

  test("no-op when the lease dir does not exist", async () => {
    const removed = await pruneOrphanCniLeases({ dir: join(dir, "missing"), liveIds: new Set() })
    expect(removed).toEqual([])
  })

  test("reclaims an exhausted range down to only the live leases", async () => {
    for (let i = 1; i <= 200; i++) lease(`10.89.1.${i}`, `dead${i}`)
    lease("10.89.2.1", "live1")
    lease("10.89.2.2", "live2")
    const removed = await pruneOrphanCniLeases({ dir, liveIds: new Set(["live1", "live2"]) })

    expect(removed.length).toBe(200)
    expect(readdirSync(dir).filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n)).sort()).toEqual([
      "10.89.2.1", "10.89.2.2",
    ])
  })
})
