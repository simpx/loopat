import { describe, expect, test } from "bun:test"

import {
  callerIdFromUser,
  LOOPAT_CALLER_ID_HEADER,
  LOOPAT_FORWARD_CALLER_ID_MARKER,
  prepareMcpServersForCaller,
} from "../src/caller-identity"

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
