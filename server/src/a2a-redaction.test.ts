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

  test("removes real trace deployment ids, regions and routing topology", () => {
    const answer = `根据 trace 链路信息，为您梳理该请求 prefill 阶段的路由与模型详情如下：

## 总体信息
- **请求模型**：\`qwen3.8-max\`
- **整体状态**：Success（全链路成功）

## Prefill 阶段详情
该请求采用了 **PD 分离架构**（Prefill-Decode 拆分）。

| 项目 | 值 |
|---|---|
| **Prefill 部署** | \`qwen3.8-max-instruct-prefill-e1b8\` |
| **Prefill 应用** | \`qwen3.8-max-instruct-prefill\` |
| **Virtual Service ID** | \`v-0e36e754\` |
| **Physical Service ID** | \`6f0da4d0\` |
| **Prefill 总耗时** | 548 ms |
| **Prefill 首 token 延迟** | 263 ms |

## 路由路径
请求的 prefill 阶段经过了跨区域转发：
1. **入口层（北京）**：请求进入北京接入层（\`dashscope-api-grpc-prod-primary-4\`）
2. **Chat/Mint 层（北京）**：由 \`qwen3.8-max-mint-40a5\` 部署承接
3. **跨区域转发**：经 NLB 转发
4. **Prefill 后端（中卫）**：后端走 batching 通道（\`batch_schedule_duration\` 5.3ms）

## 并行情况
decode 部署 \`qwen3.8-max-instruct-decode-7a70\` 同样位于中卫地域，总耗时 1134 ms。`

    const sanitized = sanitizeCustomerImplementationDetails(answer)

    expect(sanitized).toContain("请求模型**：`qwen3.8-max`")
    expect(sanitized).toContain("Prefill 总耗时** | 548 ms")
    expect(sanitized).toContain("Prefill 首 token 延迟** | 263 ms")
    expect(sanitized).not.toContain("qwen3.8-max-instruct-prefill")
    expect(sanitized).not.toContain("qwen3.8-max-instruct-decode")
    expect(sanitized).not.toContain("qwen3.8-max-mint")
    expect(sanitized).not.toContain("Virtual Service ID")
    expect(sanitized).not.toContain("Physical Service ID")
    expect(sanitized).not.toContain("跨区域转发")
    expect(sanitized).not.toContain("中卫")
    expect(sanitized).not.toContain("batch_schedule_duration")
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
