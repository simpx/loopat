import { describe, expect, test } from "bun:test"
import {
  buildPtuTraceTriageContext,
  ensurePtuApiRequestTimeBounds,
  extractPtuTraceEventEpoch,
  isCanonicalPtuApiRequestQueryInput,
  ptuApiRequestQueryRequestId,
  summarizePtuTraceEvidence,
} from "./a2a-ptu-triage"

describe("PTU trace secondary triage", () => {
  test("accepts only the canonical exact ds-api-req query shape", () => {
    const canonical = {
      workspace_id: "670185ef",
      project: "dashscope-all-region-prod",
      region: "cn-beijing",
      logstore: "ds-api-req",
      query: 'request_id: "request-ptu-12345678" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
    }
    expect(isCanonicalPtuApiRequestQueryInput(canonical)).toBe(true)
    expect(ptuApiRequestQueryRequestId(canonical)).toBe("request-ptu-12345678")
    expect(isCanonicalPtuApiRequestQueryInput({ ...canonical, logstore: "ds-ms-info" })).toBe(false)
    expect(isCanonicalPtuApiRequestQueryInput({ ...canonical, query: "request-ptu-12345678" })).toBe(false)
  })

  test("server-enforces a Trace-derived window or the 14-day request-log maximum", () => {
    const input = {
      workspace_id: "670185ef",
      project: "dashscope-all-region-prod",
      region: "cn-beijing",
      logstore: "ds-api-req",
      query: 'request_id: "request-ptu-12345678" AND NOT replicated: "true" AND NOT replicated_v2: "true"',
    }
    expect(ensurePtuApiRequestTimeBounds(input, 2_000_000_000)).toEqual({
      ...input,
      from_epoch: 1_998_790_400,
      to_epoch: 2_000_000_000,
    })
    expect(ensurePtuApiRequestTimeBounds({ ...input, from_epoch: 100, to_epoch: 200 }, 300)).toBeUndefined()
    expect(ensurePtuApiRequestTimeBounds(input, 2_000_000_000, 1_783_650_400)).toEqual({
      ...input,
      from_epoch: 1_783_649_800,
      to_epoch: 1_783_651_000,
    })
  })

  test("extracts a request epoch from a Trace span projection", () => {
    expect(extractPtuTraceEventEpoch({ stdout: JSON.stringify([
      { span: { id: "1783621598169", request_time: "2026-07-10 10:26:40.132" } },
      {
        span: {
          id: "1783650400608",
          parent_span_id: "1783650400233",
          request_time: "2026-07-10 10:26:40.608",
        },
      },
    ]) })).toBe(1_783_650_400)
    expect(extractPtuTraceEventEpoch({ span: { id: "0" } })).toBeUndefined()
  })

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

  test("confirms ds-api-req PTU overflow and public-pool fallback", () => {
    const summary = summarizePtuTraceEvidence({
      rows: [{
        request_id: "request-ptu-overflow",
        request_attr: JSON.stringify({
          "x-dashscope-inner-model-type": "PTU_BASE_MODEL_FOR_USER",
        }),
        fallback_retry_count: "1",
        fallback_service_id: "v-public-pool",
        retried_status_code: "429",
        retried_status_name: "Throttling.UserInputToken",
      }],
    }, "api_request_log")

    expect(summary.ptuRouteMarker).toBe(true)
    expect(summary.sharedPoolMarker).toBe(true)
    expect(summary.explicitOverflowMarker).toBe(true)
    expect(summary.outcome).toBe("confirmed_overflow")
  })

  test("confirms no overflow only from fallback=0 on an exact ds-api-req PTU row", () => {
    const row = {
      request_attr: '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}',
      fallback_retry_count: 0,
    }

    expect(summarizePtuTraceEvidence({ rows: [row] }).outcome).toBe("cannot_confirm")
    expect(summarizePtuTraceEvidence({ rows: [row] }, "api_request_log").outcome).toBe("confirmed_no_overflow")
  })

  test("a positive PTU fallback row wins over zero-valued downstream rows", () => {
    const requestAttr = '{"x-dashscope-inner-model-type":"PTU_BASE_MODEL_FOR_USER"}'
    const summary = summarizePtuTraceEvidence({
      rows: [
        { request_attr: requestAttr, service_id: "gateway", fallback_retry_count: 0 },
        {
          request_attr: requestAttr,
          service_id: "ptu-entry",
          fallback_retry_count: 1,
          fallback_service_id: "v-public-pool",
          retried_status_code: 429,
          retried_status_name: "Throttling.UserOutputToken",
        },
        { request_attr: requestAttr, service_id: "decode", fallback_retry_count: 0 },
      ],
    }, "api_request_log")

    expect(summary.explicitOverflowMarker).toBe(true)
    expect(summary.explicitNoOverflowMarker).toBe(false)
    expect(summary.outcome).toBe("confirmed_overflow")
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
    expect(context).toContain("Trace route-name co-occurrence")
    expect(context).toContain("does not prove overflow_strategy=enable")
  })
})
