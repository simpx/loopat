import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { FileSpanExporter } from "./file-span-exporter"

const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function createTempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "loopat-otel-file-"))
  tempDirectories.push(directory)
  return directory
}

describe("FileSpanExporter", () => {
  test("writes each span as one JSONL record", async () => {
    const root = await createTempDirectory()
    const directory = join(root, "nested", "logs")
    const exporter = new FileSpanExporter(directory)
    const provider = new NodeTracerProvider()
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter))

    const span = provider.getTracer("test-scope", "1.0.0").startSpan("test-span", {
      attributes: { "loop.id": "loop-123", attempts: 2 },
    })
    span.end()
    await provider.shutdown()

    const contents = await readFile(join(directory, "otel_traces.jsonl"), "utf8")
    const lines = contents.trimEnd().split("\n")
    expect(lines).toHaveLength(1)

    const record = JSON.parse(lines[0]!)
    expect(record.name).toBe("test-span")
    expect(record.traceId).toBe(span.spanContext().traceId)
    expect(record.id).toBe(span.spanContext().spanId)
    expect(record.instrumentationScope).toEqual({ name: "test-scope", version: "1.0.0" })
    expect(record.attributes).toEqual({ "loop.id": "loop-123", attempts: 2 })
    expect(record.timestamp).toBeNumber()
    expect(record.duration).toBeNumber()
  })

  test("appends to an existing trace file without truncating it", async () => {
    const directory = await createTempDirectory()
    const filePath = join(directory, "otel_traces.jsonl")
    await writeFile(filePath, '{"name":"existing-span"}\n')

    const exporter = new FileSpanExporter(directory)
    const provider = new NodeTracerProvider()
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter))
    provider.getTracer("test").startSpan("new-span").end()
    await provider.shutdown()

    const records = (await readFile(filePath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line))
    expect(records.map((record) => record.name)).toEqual(["existing-span", "new-span"])
  })
})
