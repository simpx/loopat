import { randomUUID } from "node:crypto"
import { mkdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { LOOPAT_DB_HOME, LOOPAT_HOME } from "./paths"

function processCredentials(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "unavailable"
  const gid = typeof process.getgid === "function" ? process.getgid() : "unavailable"
  const groups = typeof process.getgroups === "function" ? process.getgroups().join(",") : "unavailable"
  return `uid=${uid} gid=${gid} groups=[${groups}]`
}

function preflightError(variable: string, home: string, operation: string, error: unknown): Error {
  const cause = error instanceof Error ? error.message : String(error)
  return new Error(
    `${variable} preflight failed: cannot ${operation} in "${home}" as ${processCredentials()}. ` +
      `The service process must be able to create and delete files in this directory. Cause: ${cause}`,
    { cause: error },
  )
}

async function assertDirectoryWritable(variable: string, home: string): Promise<void> {
  try {
    await mkdir(home, { recursive: true })
  } catch (error) {
    throw preflightError(variable, home, "create the directory", error)
  }

  const probe = join(home, `.loopat-write-probe-${process.pid}-${randomUUID()}`)
  try {
    await writeFile(probe, "", { flag: "wx", mode: 0o600 })
  } catch (error) {
    throw preflightError(variable, home, "create a probe file", error)
  }

  try {
    await unlink(probe)
  } catch (error) {
    throw preflightError(variable, home, `delete probe file "${probe}"`, error)
  }
}

/** Verify LOOPAT_HOME with the effective credentials of the server process. */
export async function assertLoopatHomeWritable(home = LOOPAT_HOME): Promise<void> {
  await assertDirectoryWritable("LOOPAT_HOME", home)
}

/** Verify LOOPAT_DB_HOME before SQLite opens any database files. */
export async function assertLoopatDbHomeWritable(home = LOOPAT_DB_HOME): Promise<void> {
  if (home === LOOPAT_HOME) return
  await assertDirectoryWritable("LOOPAT_DB_HOME", home)
}
