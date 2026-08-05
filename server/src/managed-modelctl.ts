import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LOOPAT_HOME } from "./paths"

export const MANAGED_MODELCTL_VERSION = "v1.0.0"
export const MANAGED_MODELCTL_CONTAINER_PATH = "/usr/local/bin/modelctl"
export const A2A_CI_TOOLCHAIN_UNAVAILABLE_CODE = "A2A_CI_TOOLCHAIN_UNAVAILABLE"

// modelctl v1 validates that ~/.modelctl/config.json contains at least one
// workspace before it applies the SPECTRUM_KEY environment override. Routed CI
// turns always pass the report's raw workspace id explicitly, so the managed
// config deliberately contains no credential and no usable default alias. It
// only satisfies that startup invariant; the selected Loopat vault remains the
// sole source of the Spectrum credential.
const MANAGED_MODELCTL_CONFIG = JSON.stringify({
  workspaces: { "loopat-explicit-workspace-required": "" },
}, null, 2) + "\n"

const MODELCTL_OSS_BASE = "https://aquila-bj.oss-cn-beijing.aliyuncs.com/modelctl/release"
const MODELCTL_SHA256: Readonly<Record<string, string>> = {
  amd64: "af0730f71c21ee1cffc1789f6451ebe17237cc9a1e669be1b998346763ada568",
  arm64: "9c0efb9b52b1f9b4678a4d168f7b698b7a163701b25a0f439f58aceda0eacfd5",
}
const MAX_MODELCTL_BYTES = 64 * 1024 * 1024

function modelctlArch(): "amd64" | "arm64" {
  if (process.arch === "x64") return "amd64"
  if (process.arch === "arm64") return "arm64"
  throw new Error(`unsupported modelctl architecture: ${process.arch}`)
}

export function managedModelctlBinaryPath(): string {
  return join(LOOPAT_HOME, "cache", "managed-tools", "modelctl", MANAGED_MODELCTL_VERSION, modelctlArch(), "modelctl")
}

export function managedModelctlConfigPath(): string {
  return join(LOOPAT_HOME, "cache", "managed-tools", "modelctl", MANAGED_MODELCTL_VERSION, "config.json")
}

export async function ensureManagedModelctlConfig(): Promise<string> {
  const target = managedModelctlConfigPath()
  await mkdir(join(LOOPAT_HOME, "cache", "managed-tools", "modelctl", MANAGED_MODELCTL_VERSION), { recursive: true })
  let current = ""
  try {
    current = await readFile(target, "utf8")
  } catch {}
  if (current !== MANAGED_MODELCTL_CONFIG) {
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, MANAGED_MODELCTL_CONFIG, { mode: 0o600 })
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  }
  await chmod(target, 0o600)
  return target
}

async function hasExpectedChecksum(path: string, expected: string): Promise<boolean> {
  if (!existsSync(path)) return false
  try {
    const body = await readFile(path)
    return createHash("sha256").update(body).digest("hex") === expected
  } catch {
    return false
  }
}

let ensureInFlight: Promise<string> | null = null

/**
 * Materialize the pinned modelctl binary in a host-only cache. CI-report
 * containers bind this single file read-only; ordinary loop containers never
 * download or mount it. The checksum is pinned so a mutable remote artifact
 * cannot silently become executable inside every CI diagnosis loop.
 */
export async function ensureManagedModelctlBinary(): Promise<string> {
  if (ensureInFlight) return ensureInFlight
  ensureInFlight = (async () => {
    if (process.platform !== "linux") {
      throw new Error(`managed modelctl requires a linux Loopat host, got ${process.platform}`)
    }
    const arch = modelctlArch()
    const expected = MODELCTL_SHA256[arch]
    const target = managedModelctlBinaryPath()
    if (await hasExpectedChecksum(target, expected)) {
      await chmod(target, 0o755)
      return target
    }

    const dir = join(LOOPAT_HOME, "cache", "managed-tools", "modelctl", MANAGED_MODELCTL_VERSION, arch)
    await mkdir(dir, { recursive: true })
    const temporary = join(dir, `.modelctl-${randomUUID()}.tmp`)
    const url = `${MODELCTL_OSS_BASE}/${MANAGED_MODELCTL_VERSION}/modelctl-${MANAGED_MODELCTL_VERSION}-linux-${arch}`
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
      if (!response.ok) throw new Error(`download returned HTTP ${response.status}`)
      const body = Buffer.from(await response.arrayBuffer())
      if (body.length === 0 || body.length > MAX_MODELCTL_BYTES) {
        throw new Error(`download size ${body.length} is outside the allowed range`)
      }
      const actual = createHash("sha256").update(body).digest("hex")
      if (actual !== expected) throw new Error(`checksum mismatch (got ${actual})`)
      await writeFile(temporary, body, { mode: 0o755 })
      await chmod(temporary, 0o755)
      await rename(temporary, target)
      return target
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  })()
  try {
    return await ensureInFlight
  } finally {
    ensureInFlight = null
  }
}
