import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CURATED_KNOWLEDGE_END_MARKER,
  CURATED_KNOWLEDGE_MARKER,
  extractCuratedKnowledgeEvidence,
  findCuratedKnowledgeEvidence,
  prependCuratedKnowledgeEvidence,
  remediationIdentifiers,
} from "./a2a-knowledge-evidence"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function knowledgeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "loopat-knowledge-"))
  roots.push(root)
  await mkdir(join(root, "docs"), { recursive: true })
  return root
}

describe("curated A2A remediation knowledge", () => {
  test("selects the section sharing the exact header and error status", async () => {
    const root = await knowledgeRoot()
    await writeFile(join(root, "docs", "generic.md"), [
      "# Generic AccessDenied",
      "AccessDenied may be caused by a workspace permission.",
    ].join("\n"))
    await writeFile(join(root, "docs", "routing.md"), [
      "# Data inspection",
      "The x-dashscope-datainspection header is trusted.",
      "## Cross region",
      "A 403 AccessDenied for x-dashscope-datainspection means the region-scoped token should be re-signed in the target region.",
    ].join("\n"))

    const evidence = await findCuratedKnowledgeEvidence(root, {
      status_code: 403,
      status_name: "AccessDenied",
      message: 'Header "x-dashscope-datainspection" authentication failed.',
    })

    expect(evidence?.source).toBe("docs/routing.md")
    expect(evidence?.excerpt).toContain("region-scoped token")
    expect(evidence?.matchedIdentifiers).toContain("x-dashscope-datainspection")
  })

  test("rejects a single generic identifier and unrelated documents", async () => {
    const root = await knowledgeRoot()
    await writeFile(join(root, "docs", "generic.md"), "AccessDenied may have many causes.")
    expect(await findCuratedKnowledgeEvidence(root, { status_name: "AccessDenied" })).toBeNull()
    expect(await findCuratedKnowledgeEvidence(root, { status_name: "Timeout" })).toBeNull()
  })

  test("prepends a bounded evidence marker without dropping the trace", () => {
    const context = `${CURATED_KNOWLEDGE_MARKER}\nmatched_identifiers: x-test-header\n${CURATED_KNOWLEDGE_END_MARKER}`
    const output = prependCuratedKnowledgeEvidence({ status_code: 403 }, context)
    expect(output.startsWith(CURATED_KNOWLEDGE_MARKER)).toBe(true)
    expect(output).toContain('"status_code":403')
    expect(remediationIdentifiers(output)).toContain("403")
    expect(extractCuratedKnowledgeEvidence(output)).toBe(context)
  })

  test("extracts only the curated block from an injected Trace result", () => {
    const context = [
      CURATED_KNOWLEDGE_MARKER,
      "matched_identifiers: internalerror, 500",
      CURATED_KNOWLEDGE_END_MARKER,
    ].join("\n")
    const output = prependCuratedKnowledgeEvidence(
      { status: "LastPacketFailure", component: "batching-backend" },
      context,
    )

    expect(extractCuratedKnowledgeEvidence(output)).toBe(context)
    expect(extractCuratedKnowledgeEvidence(output)).not.toContain("batching-backend")
  })
})
