import { describe, expect, test } from "bun:test"
import {
  sanitizeCustomerImplementationDetails,
  sanitizeResponseText,
} from "./a2a-redaction"

describe("A2A response redaction", () => {
  test("removes internal model and routing details from customer answers", () => {
    const answer = `结论：该请求 Prefill 阶段实际加载的模型是 qwen3.7-max 的量化变体（版本 v33-re-nvfp4-inputscale-newmtp）。

- Prefill 节点加载 qwen3.7-max，耗时约 548ms。
- Decode 节点使用同模型同版本，与 Prefill 并行重叠。
- 顶层聚合节点对外业务模型名为 qwen3.8-max（input 59 tokens / output 44 tokens）。
- 该请求走 PD 分离架构，Prefill 与 Decode 由独立实例承载。
- 对客建议：请继续使用公开模型 ID qwen3.8-max。`

    const sanitized = sanitizeCustomerImplementationDetails(answer)

    expect(sanitized).toContain("平台内部实现信息已省略")
    expect(sanitized).toContain("对外模型：qwen3.8-max")
    expect(sanitized).toContain("请继续使用公开模型 ID qwen3.8-max")
    expect(sanitized).not.toContain("qwen3.7-max")
    expect(sanitized).not.toContain("v33-re-nvfp4")
    expect(sanitized).not.toContain("PD 分离")
    expect(sanitized).not.toContain("独立实例")
    expect(sanitized).not.toMatch(/证据\s*[:：]\s*$/)
  })

  test("keeps public model names and stage latency without topology claims", () => {
    const answer = "公开模型 qwen3.8-max 调用成功；Prefill 耗时 548ms，Decode 耗时 1134ms。"

    expect(sanitizeCustomerImplementationDetails(answer)).toBe(answer)
  })

  test("removes customer-facing non-disclosure lists that still name PD topology", () => {
    const answer = `## 结论
本次请求由公开模型 **qwen3.6-plus** 处理。

## 不对外披露项
- PD 拆分拓扑（prefill / decode 的 worker 映射）
- 对客建议：继续使用公开模型 qwen3.6-plus。`

    const sanitized = sanitizeCustomerImplementationDetails(answer)

    expect(sanitized).toContain("公开模型 **qwen3.6-plus**")
    expect(sanitized).toContain("继续使用公开模型 qwen3.6-plus")
    expect(sanitized).not.toContain("PD 拆分")
    expect(sanitized).not.toContain("worker 映射")
  })

  test("removes serving model and application details from prose and markdown tables", () => {
    const answer = `## 结论
| 字段 | 取值 |
| --- | --- |
| 对外模型 | **qwen3.8-max** |
| 实际承载模型 | qwen3.7-max-internal |
| 承载应用 | dashllm-prod-qwen-v37 |

后端运行服务名称：qwen-v37-decoder。
对客建议：继续使用公开模型 qwen3.8-max。`

    const sanitized = sanitizeCustomerImplementationDetails(answer)

    expect(sanitized).toContain("对外模型 | **qwen3.8-max**")
    expect(sanitized).toContain("继续使用公开模型 qwen3.8-max")
    expect(sanitized).not.toContain("qwen3.7-max-internal")
    expect(sanitized).not.toContain("dashllm-prod-qwen-v37")
    expect(sanitized).not.toContain("qwen-v37-decoder")
  })

  test("removes English serving application aliases without hiding public model ids", () => {
    const answer = `Public model: qwen3.8-max.
serving_model_name=qwen3.7-max-nvfp4
backend_app_id=dashllm-qwen37-prod
Prefill latency: 548ms; Decode latency: 1134ms.`

    const sanitized = sanitizeCustomerImplementationDetails(answer)

    expect(sanitized).toContain("Public model: qwen3.8-max")
    expect(sanitized).toContain("Prefill latency: 548ms; Decode latency: 1134ms")
    expect(sanitized).not.toContain("qwen3.7-max-nvfp4")
    expect(sanitized).not.toContain("dashllm-qwen37-prod")
  })

  test("keeps caller application and public product wording", () => {
    const answer = "客户应用 application_id=app-123 调用公开模型 qwen3.8-max；当前模型服务可正常处理请求。"

    expect(sanitizeCustomerImplementationDetails(answer)).toBe(answer)
  })

  test("keeps generic credential redaction composable with the customer guard", () => {
    const answer = "Authorization: Bearer secret-value\nPrefill 实际加载模型 qwen-internal。"
    const sanitized = sanitizeCustomerImplementationDetails(sanitizeResponseText(answer))

    expect(sanitized).toContain("Authorization: [redacted]")
    expect(sanitized).not.toContain("qwen-internal")
  })
})
