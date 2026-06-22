import { test, expect } from "bun:test"
import { classifyErrorHint, resultIsError } from "./errorHint"

// ── classifyErrorHint: only invoked once a turn is known-failed; it picks the
//    most specific hint from the error text. ──

test("classifyErrorHint: access-denied text → 模型访问被拒", () => {
  expect(classifyErrorHint("Failed to authenticate. API Error: 403 access denied")?.title)
    .toBe("模型访问被拒 · 未开通或无权限")
})

test("classifyErrorHint: throttling wins over other signatures", () => {
  expect(classifyErrorHint("event: error 429 throttling: exceeded your current quota")?.title)
    .toBe("模型提供方限流 / 配额超限")
})

test("classifyErrorHint: invalid api-key", () => {
  expect(classifyErrorHint("API Error: 401 invalid api-key")?.title).toBe("API key 无效或缺失")
})

test("classifyErrorHint: bare connection error falls back to neutral 模型调用失败", () => {
  expect(classifyErrorHint("Unable to connect to API (ConnectionRefused)")?.title).toBe("模型调用失败")
})

test("classifyErrorHint: empty / no-signature text → null", () => {
  expect(classifyErrorHint("")).toBeNull()
  expect(classifyErrorHint("here is the report you asked for")).toBeNull()
})

// NOTE: classifyErrorHint intentionally still matches prose containing the
// words — the guarantee against false positives lives in the CALLER, which
// only runs it when resultIsError() flagged the turn. This documents that
// contract: prose alone would match, so the gate matters.
test("classifyErrorHint matches prose too — the gate (resultIsError) is what prevents false banners", () => {
  expect(classifyErrorHint("I checked the model and it was not access denied")).not.toBeNull()
})

// ── resultIsError: the structural gate, from the SDK result frame ──

test("resultIsError: explicit is_error flag", () => {
  expect(resultIsError({ subtype: "success", is_error: true })).toBe(true)
})

test("resultIsError: error_* subtype", () => {
  expect(resultIsError({ subtype: "error_during_execution", is_error: false })).toBe(true)
  expect(resultIsError({ subtype: "error_max_turns" })).toBe(true)
})

test("resultIsError: 4xx api_error_status on an otherwise-success result", () => {
  expect(resultIsError({ subtype: "success", is_error: false, api_error_status: 403 })).toBe(true)
})

test("resultIsError: clean success → false (a normal turn never shows an error banner)", () => {
  expect(resultIsError({ subtype: "success", is_error: false, api_error_status: null })).toBe(false)
  expect(resultIsError({ subtype: "success", is_error: false })).toBe(false)
})
