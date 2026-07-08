import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildSdkClaudeCommand,
  SDK_CLAUDE_PIDFILE,
  SDK_CLAUDE_SWEEP_SCRIPT,
} from "./podman"

// Guards for the in-container claude process leak: podman exec forwards no
// host-side signals, so the SDK's SIGTERM→SIGKILL teardown never reached the
// claude process inside the container and every turn leaked one (~240MiB).
// These test the two pure building blocks: the pidfile spawn wrapper and the
// stale-process sweep script.

describe("buildSdkClaudeCommand", () => {
  test("wraps with sh -c, passes binary as $0 and argv through untouched", () => {
    const { command, args } = buildSdkClaudeCommand("/opt/claude", ["--continue", "--output-format", "stream-json"])
    expect(command).toBe("/bin/sh")
    expect(args[0]).toBe("-c")
    expect(args[1]).toContain(`> ${SDK_CLAUDE_PIDFILE}`)
    expect(args[1]).toContain('exec "$0" "$@"')
    expect(args[2]).toBe("/opt/claude")
    expect(args.slice(3)).toEqual(["--continue", "--output-format", "stream-json"])
  })

  test("pidfile records the PID of the exec'd binary itself (exec keeps PID)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sdk-claude-"))
    const pidfile = join(dir, "pid")
    try {
      // Same wrapper shape, custom pidfile; the wrapped "binary" prints its
      // own PID so we can compare against what the wrapper recorded.
      const { command, args } = buildSdkClaudeCommand("/bin/sh", ["-c", 'echo "$$"'], pidfile)
      const res = spawnSync(command, args, { encoding: "utf8" })
      expect(res.status).toBe(0)
      const echoed = res.stdout.trim()
      const recorded = readFileSync(pidfile, "utf8").trim()
      expect(recorded).toBe(echoed)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("SDK_CLAUDE_SWEEP_SCRIPT", () => {
  test("cannot match its own cmdline (bracketed marker)", () => {
    // The literal marker must NOT appear in the script, or the /proc scan
    // would kill the sweep shell itself.
    expect(SDK_CLAUDE_SWEEP_SCRIPT).not.toContain("--output-format stream-json")
    expect(SDK_CLAUDE_SWEEP_SCRIPT).toContain("[-]-output-format stream-json")
  })

  test("kills matching processes and reports the count", () => {
    // Run the sweep on the host against a decoy process whose argv carries
    // the SDK marker. /proc is Linux-only; on other hosts just assert shape.
    if (process.platform !== "linux") {
      expect(SDK_CLAUDE_SWEEP_SCRIPT).toContain("kill -9")
      expect(SDK_CLAUDE_SWEEP_SCRIPT.trim().endsWith('echo "$n"')).toBe(true)
      return
    }
    // Extra argv after the -c script become $0/$1… — inert for the shell but
    // visible in /proc/<pid>/cmdline, which is what the sweep matches on.
    const decoy = Bun.spawn(["/bin/sh", "-c", "sleep 300", "decoy", "--output-format", "stream-json"], { stdout: "ignore", stderr: "ignore" })
    try {
      const res = spawnSync("/bin/sh", ["-c", SDK_CLAUDE_SWEEP_SCRIPT], { encoding: "utf8" })
      expect(res.status).toBe(0)
      expect(Number.parseInt(res.stdout.trim(), 10)).toBeGreaterThanOrEqual(1)
    } finally {
      decoy.kill()
    }
  })
})
