import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LOOPAT_HOME, LOOPAT_INSTALL_DIR } from "./paths"

export const MANAGED_MODELCTL_VERSION = "v1.0.0"
export const MANAGED_MODELCTL_CONTAINER_PATH = "/usr/local/bin/modelctl"
export const MANAGED_CI_TRACE_RUNNER_CONTAINER_PATH = "/usr/local/bin/loopat-ci-trace-plan"
export const A2A_CI_TOOLCHAIN_UNAVAILABLE_CODE = "A2A_CI_TOOLCHAIN_UNAVAILABLE"

// modelctl v1 resolves every --workspace argument through config.workspaces,
// even when the argument already is a raw workspace id. Give each routed CI
// loop a credential-free config that registers only the wid parsed from its
// report URL. The selected Loopat vault remains the sole credential source.
const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9_-]{3,127}$/i

export function isManagedModelctlWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && WORKSPACE_ID_RE.test(value)
}

function managedModelctlConfig(workspaceId: string): string {
  if (!isManagedModelctlWorkspaceId(workspaceId)) throw new Error("managed modelctl requires a valid report workspace id")
  return JSON.stringify({ workspaces: { [workspaceId]: workspaceId } }, null, 2) + "\n"
}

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

export function managedCiTraceRunnerPath(): string {
  return join(LOOPAT_INSTALL_DIR, "server", "tools", "ci_trace_plan_runner.py")
}

export function managedModelctlConfigPath(workspaceId: string): string {
  if (!isManagedModelctlWorkspaceId(workspaceId)) throw new Error("managed modelctl requires a valid report workspace id")
  const workspaceHash = createHash("sha256").update(workspaceId).digest("hex").slice(0, 16)
  return join(LOOPAT_HOME, "cache", "managed-tools", "modelctl", MANAGED_MODELCTL_VERSION, "configs", `${workspaceHash}.json`)
}

export async function ensureManagedModelctlConfig(workspaceId: string): Promise<string> {
  const expected = managedModelctlConfig(workspaceId)
  const target = managedModelctlConfigPath(workspaceId)
  await mkdir(join(LOOPAT_HOME, "cache", "managed-tools", "modelctl", MANAGED_MODELCTL_VERSION, "configs"), { recursive: true })
  let current = ""
  try {
    current = await readFile(target, "utf8")
  } catch {}
  if (current !== expected) {
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, expected, { mode: 0o600 })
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
