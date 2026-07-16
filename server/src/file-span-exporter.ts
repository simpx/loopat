import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-node"

const EXPORT_SUCCESS = 0
const EXPORT_FAILED = 1

function hrTimeToMicroseconds([seconds, nanoseconds]: [number, number]): number {
  return seconds * 1_000_000 + Math.round(nanoseconds / 1_000)
}

function serializeSpan(span: ReadableSpan): string {
  const context = span.spanContext()
  return JSON.stringify({
    resource: { attributes: span.resource.attributes },
    instrumentationScope: span.instrumentationLibrary,
    traceId: context.traceId,
    parentId: span.parentSpanId,
    traceState: context.traceState?.serialize(),
    name: span.name,
    id: context.spanId,
    kind: span.kind,
    timestamp: hrTimeToMicroseconds(span.startTime),
    duration: hrTimeToMicroseconds(span.duration),
    attributes: span.attributes,
    status: span.status,
    events: span.events,
    links: span.links,
  })
}

export class FileSpanExporter implements SpanExporter {
  readonly filePath: string
  private pending: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly directory: string) {
    this.filePath = join(directory, "otel_traces.jsonl")
  }

  export(spans: ReadableSpan[], resultCallback: Parameters<SpanExporter["export"]>[1]): void {
    if (this.stopped) {
      resultCallback({ code: EXPORT_FAILED, error: new Error("FileSpanExporter is shut down") })
      return
    }

    let payload: string
    try {
      payload = spans.map(serializeSpan).join("\n")
      if (payload) payload += "\n"
    } catch (error) {
      resultCallback({ code: EXPORT_FAILED, error: error as Error })
      return
    }

    const operation = this.pending.then(async () => {
      await mkdir(this.directory, { recursive: true })
      if (payload) await appendFile(this.filePath, payload, "utf8")
    })
    this.pending = operation.catch(() => {})

    void operation.then(
      () => resultCallback({ code: EXPORT_SUCCESS }),
      (error) => resultCallback({ code: EXPORT_FAILED, error: error as Error }),
    )
  }

  async forceFlush(): Promise<void> {
    await this.pending
  }

  async shutdown(): Promise<void> {
    this.stopped = true
    await this.forceFlush()
  }
}
