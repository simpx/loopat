import { randomUUID } from "node:crypto"
import { mkdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LOOPAT_HOME } from "./paths"

function processCredentials(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "unavailable"
  const gid = typeof process.getgid === "function" ? process.getgid() : "unavailable"
  const groups = typeof process.getgroups === "function" ? process.getgroups().join(",") : "unavailable"
  return `uid=${uid} gid=${gid} groups=[${groups}]`
}

function preflightError(home: string, operation: string, error: unknown): Error {
  const cause = error instanceof Error ? error.message : String(error)
  return new Error(
    `LOOPAT_HOME preflight failed: cannot ${operation} in "${home}" as ${processCredentials()}. ` +
      `The service process must be able to create and delete files in this directory. Cause: ${cause}`,
    { cause: error },
  )
}

/** Verify LOOPAT_HOME with the effective credentials of the server process. */
export async function assertLoopatHomeWritable(home = LOOPAT_HOME): Promise<void> {
  try {
    await mkdir(home, { recursive: true })
  } catch (error) {
    throw preflightError(home, "create the directory", error)
  }

  const probe = join(home, `.loopat-write-probe-${process.pid}-${randomUUID()}`)
  try {
    await writeFile(probe, "", { flag: "wx", mode: 0o600 })
  } catch (error) {
    throw preflightError(home, "create a probe file", error)
  }

  try {
    await unlink(probe)
  } catch (error) {
    throw preflightError(home, `delete probe file "${probe}"`, error)
  }
}
