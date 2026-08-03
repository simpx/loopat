import { describe, expect, test } from "bun:test"

import {
  a2aUniTraceCallerDenial,
  callerIdFromA2AMetadata,
  callerIdFromUser,
  consumeA2ATurnCallerContext,
  LOOPAT_CALLER_ID_HEADER,
  LOOPAT_FORWARD_CALLER_ID_MARKER,
  prepareMcpServersForCaller,
  registerA2ATurnCallerContext,
} from "../src/caller-identity"

describe("A2A caller identity", () => {
  test("extracts a numeric staffId from message metadata", () => {
    expect(callerIdFromA2AMetadata({ user: { staffId: "123456" } })).toBe("123456")
  })

  test("fails closed for missing or non-numeric staffId", () => {
    expect(callerIdFromA2AMetadata(undefined)).toBeNull()
    expect(callerIdFromA2AMetadata({})).toBeNull()
    expect(callerIdFromA2AMetadata({ user: { staffId: "employee-name" } })).toBeNull()
  })

  test("passes a staged caller once and expires stale assertions", () => {
    registerA2ATurnCallerContext("turn_once", "123456", 1_000)
    expect(consumeA2ATurnCallerContext("turn_once", 1_001)).toEqual({ callerId: "123456" })
    expect(consumeA2ATurnCallerContext("turn_once", 1_002)).toBeNull()

    registerA2ATurnCallerContext("turn_expired", "654321", 1_000)
    expect(consumeA2ATurnCallerContext("turn_expired", 301_000)).toBeNull()
  })

  test("preserves the A2A request marker when staffId is missing", () => {
    registerA2ATurnCallerContext("turn_without_staff", null, 1_000)
    expect(consumeA2ATurnCallerContext("turn_without_staff", 1_001)).toEqual({ callerId: null })
  })

  test("denies US uni_trace without the current A2A staffId", () => {
    expect(a2aUniTraceCallerDenial(
      "mcp__spectrum-mcp__uni_trace",
      { request_id: "req", region_id: "us" },
      null,
    )).toContain("message.metadata.user.staffId")
    expect(a2aUniTraceCallerDenial(
      "mcp__spectrum-mcp__uni_trace",
      { request_id: "req", region_id: "US" },
      "123456",
    )).toBeNull()
  })

  test("does not require A2A staffId for non-US uni_trace or other tools", () => {
    expect(a2aUniTraceCallerDenial(
      "mcp__spectrum-mcp__uni_trace",
      { request_id: "req", region_id: "cn" },
      null,
    )).toBeNull()
    expect(a2aUniTraceCallerDenial(
      "mcp__spectrum-mcp__trace_request",
      { request_id: "req", region_id: "us" },
      null,
    )).toBeNull()
  })
})

describe("callerIdFromUser", () => {
  test("prefers a verified numeric SSO identity", () => {
    expect(
      callerIdFromUser({
        id: "loopat-user",
        oauthProvider: "corporate-sso",
        oauthId: "123456",
      }),
    ).toBe("123456")
  })

  test("does not treat a numeric local username as a corporate identity", () => {
    expect(callerIdFromUser({ id: "654321" })).toBeNull()
  })

  test("requires the numeric identity to come from an external-auth provider", () => {
    expect(callerIdFromUser({ id: "loopat-user", oauthId: "123456" })).toBeNull()
  })

  test("fails closed for non-numeric identities", () => {
    expect(
      callerIdFromUser({
        id: "loopat-user",
        oauthProvider: "corporate-sso",
        oauthId: "corp-user",
      }),
    ).toBeNull()
  })
})

describe("prepareMcpServersForCaller", () => {
  test("injects caller id only for an opted-in server and strips the marker", () => {
    const prepared = prepareMcpServersForCaller(
      {
        spectrum: {
          type: "http",
          url: "https://spectrum.example/mcp",
          headers: { Authorization: "Bearer service-credential" },
          [LOOPAT_FORWARD_CALLER_ID_MARKER]: true,
        },
        other: {
          type: "http",
          url: "https://other.example/mcp",
        },
      },
      "123456",
    ) as Record<string, any>

    expect(prepared.spectrum.headers[LOOPAT_CALLER_ID_HEADER]).toBe("123456")
    expect(prepared.spectrum.headers.Authorization).toBe("Bearer service-credential")
    expect(prepared.spectrum[LOOPAT_FORWARD_CALLER_ID_MARKER]).toBeUndefined()
    expect(prepared.other.headers).toBeUndefined()
  })

  test("removes a caller id supplied in settings when forwarding is disabled", () => {
    const prepared = prepareMcpServersForCaller(
      {
        spectrum: {
          type: "http",
          url: "https://spectrum.example/mcp",
          headers: {
            authorization: "Bearer ordinary-client",
            "x-loopat-caller-id": "999999",
          },
        },
      },
      "123456",
    ) as Record<string, any>

    expect(prepared.spectrum.headers.authorization).toBe("Bearer ordinary-client")
    expect(prepared.spectrum.headers["x-loopat-caller-id"]).toBeUndefined()
    expect(prepared.spectrum.headers[LOOPAT_CALLER_ID_HEADER]).toBeUndefined()
  })

  test("does not inject a non-numeric authenticated identity", () => {
    const prepared = prepareMcpServersForCaller(
      {
        spectrum: {
          type: "http",
          url: "https://spectrum.example/mcp",
          [LOOPAT_FORWARD_CALLER_ID_MARKER]: true,
        },
      },
      null,
    ) as Record<string, any>

    expect(prepared.spectrum.headers).toBeUndefined()
  })
})
