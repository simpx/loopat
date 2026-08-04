import { describe, expect, test } from "bun:test"
import { buildPtuTraceTriageContext, summarizePtuTraceEvidence } from "./a2a-ptu-triage"

describe("PTU trace secondary triage", () => {
  test("does not infer overflow from route co-occurrence and retry counters", () => {
    const summary = summarizePtuTraceEvidence({
      log_items: [
        { app: { name: "ptu-chat" }, retry_count: 1 },
        { app: { name: "tpm-chat" }, status: "Success" },
      ],
    })

    expect(summary).toEqual({
      ptuRouteMarker: true,
      sharedPoolMarker: true,
      explicitOverflowMarker: false,
      explicitNoOverflowMarker: false,
      outcome: "cannot_confirm",
    })
  })

  test("confirms overflow only from an explicit PTU to shared-pool target", () => {
    const summary = summarizePtuTraceEvidence({
      transition: {
        source: "ptu-chat",
        fallback_target: "tpm-chat",
        action: "overflow",
      },
    })

    expect(summary.ptuRouteMarker).toBe(true)
    expect(summary.sharedPoolMarker).toBe(true)
    expect(summary.explicitOverflowMarker).toBe(true)
    expect(summary.outcome).toBe("confirmed_overflow")
  })

  test("accepts an explicit no-overflow decision for a PTU request", () => {
    const summary = summarizePtuTraceEvidence({
      service_tier: "ptu_reserved",
      overflowed_to_shared_pool: false,
    })

    expect(summary.ptuRouteMarker).toBe(true)
    expect(summary.explicitNoOverflowMarker).toBe(true)
    expect(summary.outcome).toBe("confirmed_no_overflow")
  })

  test("recognizes a structured PTU subtype marker", () => {
    const summary = summarizePtuTraceEvidence({
      subtype: "ptu_reserved",
      overflowed_to_shared_pool: false,
    })
    expect(summary.ptuRouteMarker).toBe(true)
    expect(summary.outcome).toBe("confirmed_no_overflow")
  })

  test("does not treat the user's generic PTU wording as a route marker", () => {
    const summary = summarizePtuTraceEvidence("请问这个 PTU 请求是否溢出到了共享池？")
    expect(summary.ptuRouteMarker).toBe(false)
    expect(summary.outcome).toBe("cannot_confirm")
  })

  test("builds a bounded model context with the conservative outcome", () => {
    const context = buildPtuTraceTriageContext({
      app: "ptu-chat",
      target: "tpm-chat",
      retry_count: 1,
    })
    expect(context).toContain("Conservative scan outcome: cannot_confirm")
    expect(context).toContain("does not treat route-name co-occurrence")
  })
})
