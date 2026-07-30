import { describe, expect, test } from "bun:test"
import type { ResponseRedactionPolicy } from "../src/a2a-redaction"

process.env.LOOPAT_HOME ??= `/tmp/loopat-a2a-security-${process.pid}`
process.env.PORT = "0"
process.env.LOOPAT_SERVE_PORT = "0"

const { normalizeA2AExecutionError, sanitizeA2AOutput } = await import("../src/a2a")
const { loadA2AConfig, saveA2AConfig } = await import("../src/config")
const { isA2ARestrictedSlsTool } = await import("../src/session")

const answerPolicy: ResponseRedactionPolicy = {
  replacements: [
    { pattern: "((?:uid|account_id)\\s*[：:=]\\s*)(\\d{8,17})", flags: "gi", maskGroup: 2, mask: "keep4Last4" },
    { pattern: "\\b(\\d{15,17})\\b", maskGroup: 1, mask: "keep4Last4" },
    { pattern: "(\\b\\d{1,3}\\.\\d{1,3})\\.\\d{1,3}\\.\\d{1,3}\\b", replacement: "$1.[redacted]" },
    { pattern: "((?:workspace_id|apiKeyId|deployment|service_id|source_cluster)\\s*[：:=]\\s*)[^\\s,;]+", flags: "gi", replacement: "$1[redacted]" },
    { pattern: "\\b(?:model_input_and_output|dashllm_model_generate_start|text_data_inspection)\\b", replacement: "[functional-log]" },
    { pattern: "((?:messages|content|prompt|generated_ids|input_ids|token_ids|[a-z0-9_]*_ids)\\s*[：:=]\\s*)(\\[[\\s\\S]*?\\]|\"[^\"\\n]*\")", flags: "gi", replacement: "$1[redacted]" },
    { pattern: "[A-Z0-9._%+-]+@prod\\.trusteeship\\.aliyunid\\.com", flags: "gi", replacement: "[redacted-email]" },
    { pattern: "\\bcn-[a-z0-9-]+\\b", flags: "gi", replacement: "[redacted-region]" },
  ],
  lineReplacements: [
    { pattern: "select\\s+|group\\s+by|total\\s*=", flags: "i", replacement: "[redacted-sensitive-summary]" },
  ],
}

describe("A2A security boundary", () => {
  test("maps policy no-progress failures to customer-safe evidence errors", () => {
    const beforeEvidence = normalizeA2AExecutionError(
      "agent stopped: A2A_POLICY_NO_PROGRESS:before_evidence",
    )
    expect(beforeEvidence).toContain("未成功取得 Trace 证据")
    expect(beforeEvidence).not.toContain("A2A_POLICY_NO_PROGRESS")

    const afterEvidence = normalizeA2AExecutionError(
      "agent stopped: A2A_POLICY_NO_PROGRESS:after_evidence",
    )
    expect(afterEvidence).toContain("不输出未经证据支持的技术根因")
    expect(afterEvidence).not.toContain("A2A_POLICY_NO_PROGRESS")

    expect(normalizeA2AExecutionError("ordinary execution error")).toBe("ordinary execution error")
  })

  test("default output sanitizer only redacts generic credentials", () => {
    const raw = [
      "region=cn-beijing",
      "project=internal-project logstore=internal-logstore",
      "userId=12345 caller=someone@example.com ip=10.1.2.3 token=abc123",
      "Authorization: Bearer secret-token-xyz",
      "total=42 5xx=3 p99=800ms",
      "select count(*) from request_logs group by status",
      "customer-safe conclusion remains",
    ].join("\n")

    const safe = sanitizeA2AOutput(raw)

    expect(safe).toContain("cn-beijing")
    expect(safe).toContain("internal-project")
    expect(safe).toContain("internal-logstore")
    expect(safe).toContain("someone@example.com")
    expect(safe).toContain("10.1.2.3")
    expect(safe).not.toContain("abc123")
    expect(safe).not.toContain("secret-token-xyz")
    expect(safe).toContain("total=42")
    expect(safe.toLowerCase()).toContain("select count")
    expect(safe).toContain("customer-safe conclusion remains")
  })

  test("applies answer-scene policy when provided", () => {
    const raw = [
      "uid=188501741 account_id=1234567890123456",
      "workspace_id=ws-abc apiKeyId=ak-xyz",
      "client ip 30.221.164.151 deployment=customer-model-v7 service_id=svc-123 source_cluster=/prod/cn-beijing/a",
      "step=model_input_and_output step2=dashllm_model_generate_start step3=text_data_inspection",
      "input_ids=[101,102,103] generated_ids=[201,202] prompt=\"customer prompt\" content=\"raw user content\"",
      "messages=[",
      "  {\"role\":\"user\",\"content\":\"multi-line raw input\"}",
      "]",
      "generated_ids=[",
      "  301,302,303",
      "]",
      "trusteeship account openmind@prod.trusteeship.aliyunid.com cn-beijing→cn-wulanchabu",
    ].join("\n")

    const safe = sanitizeA2AOutput(raw, answerPolicy)

    expect(safe).toContain("uid=1885…1741")
    expect(safe).not.toContain("1234567890123456")
    expect(safe).not.toContain("ws-abc")
    expect(safe).not.toContain("ak-xyz")
    expect(safe).not.toContain("30.221.164.151")
    expect(safe).not.toContain("customer-model-v7")
    expect(safe).not.toContain("svc-123")
    expect(safe).not.toContain("/prod/cn-beijing/a")
    expect(safe).not.toContain("model_input_and_output")
    expect(safe).not.toContain("dashllm_model_generate_start")
    expect(safe).not.toContain("text_data_inspection")
    expect(safe).not.toContain("101,102,103")
    expect(safe).not.toContain("301,302,303")
    expect(safe).not.toContain("customer prompt")
    expect(safe).not.toContain("raw user content")
    expect(safe).not.toContain("multi-line raw input")
    expect(safe).not.toContain("openmind@prod.trusteeship.aliyunid.com")
    expect(safe).not.toContain("cn-beijing")
    expect(safe).not.toContain("cn-wulanchabu")
  })

  test("only blocks raw SLS tools from the spectrum MCP server", () => {
    expect(isA2ARestrictedSlsTool("mcp__spectrum-mcp__sls_query")).toBe(true)
    expect(isA2ARestrictedSlsTool("mcp__spectrum-mcp__trace_request")).toBe(false)
    expect(isA2ARestrictedSlsTool("mcp__other__sls_query")).toBe(false)
    expect(isA2ARestrictedSlsTool("Read")).toBe(false)
  })

  test("preserves security and answer policy config across partial A2A settings saves", async () => {
    const user = `a2a-sec-${process.pid}`
    const security = {
      restrictSlsTools: true,
      redactSensitiveOutput: true,
      injectDataBoundary: true,
    }
    await saveA2AConfig(user, {
      security,
      answerDataBoundary: "Follow docs/a2a-restrictions.md for customer-facing answers.",
      answerRedactionPolicy: answerPolicy,
    })
    await saveA2AConfig(user, { profiles: ["sre"] })

    const cfg = await loadA2AConfig(user)
    expect(cfg.security).toEqual(security)
    expect(cfg.answerDataBoundary).toContain("docs/a2a-restrictions.md")
    expect(cfg.answerRedactionPolicy).toEqual(answerPolicy)
    expect(cfg.profiles).toEqual(["sre"])
  })
})
