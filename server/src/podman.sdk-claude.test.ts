import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildSdkClaudeCommand,
  buildSdkClaudeKillScript,
  sdkClaudePidfile,
  sdkClaudePidfilePrefix,
  SDK_CLAUDE_PIDFILE,
  SDK_CLAUDE_SWEEP_SCRIPT,
} from "./podman"

// Guards for the in-container claude process leak: podman exec forwards no
// host-side signals, so the SDK's SIGTERM→SIGKILL teardown never reached the
// claude process inside the container and every turn leaked one (~240MiB).
// These test the two pure building blocks: the pidfile spawn wrapper and the
// stale-process sweep script.

describe("buildSdkClaudeCommand", () => {
  test("builds a loop-scoped prefix and per-spawn pidfile", () => {
    expect(sdkClaudePidfilePrefix("loop-a")).toBe(`${SDK_CLAUDE_PIDFILE}.loop-a`)
    expect(sdkClaudePidfile("loop-a", "abc123")).toBe(`${SDK_CLAUDE_PIDFILE}.loop-a.abc123`)
  })

  test("rejects loop IDs and nonces that are not plain identifier tokens", () => {
    expect(() => sdkClaudePidfilePrefix("../loop-a")).toThrow()
    expect(() => sdkClaudePidfilePrefix("")).toThrow()
    expect(() => sdkClaudePidfile("loop-a", "nonce/child")).toThrow()
    expect(() => sdkClaudePidfile("loop-a", "")).toThrow()
  })

  test("wraps with sh -c, passes binary as $0 and argv through untouched", () => {
    const { command, args } = buildSdkClaudeCommand("/opt/claude", ["--continue", "--output-format", "stream-json"])
    expect(command).toBe("/bin/sh")
    expect(args[0]).toBe("-c")
    expect(args[1]).toContain(`> ${SDK_CLAUDE_PIDFILE}`)
    expect(args[1]).toContain('exec "$0" "$@"')
    expect(args[2]).toBe("/opt/claude")
    expect(args.slice(3)).toEqual(["--continue", "--output-format", "stream-json"])
  })

  test("shared tmp cleanup removes only the current loop's stale pidfiles", () => {
    const dir = mkdtempSync(join(tmpdir(), "sdk-claude-shared-tmp-"))
    const loopAPrefix = join(dir, "sdk.loop-a")
    const loopBPrefix = join(dir, "sdk.loop-b")
    const loopAPidfile = `${loopAPrefix}.nonce-a`
    const loopBStalePidfile = `${loopBPrefix}.stale`
    const loopBPidfile = `${loopBPrefix}.nonce-b`
    try {
      const loopA = buildSdkClaudeCommand("/usr/bin/true", [], loopAPidfile, loopAPrefix)
      expect(spawnSync(loopA.command, loopA.args).status).toBe(0)
      writeFileSync(loopBStalePidfile, "123\n")

      const loopB = buildSdkClaudeCommand("/usr/bin/true", [], loopBPidfile, loopBPrefix)
      expect(spawnSync(loopB.command, loopB.args).status).toBe(0)

      expect(existsSync(loopAPidfile)).toBe(true)
      expect(existsSync(loopBStalePidfile)).toBe(false)
      expect(existsSync(loopBPidfile)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("custom pidfiles require their matching cleanup prefix", () => {
    const pidfile = `${SDK_CLAUDE_PIDFILE}.loop-a.nonce-a`
    expect(() => buildSdkClaudeCommand("/usr/bin/true", [], pidfile)).toThrow()
    expect(() => buildSdkClaudeCommand(
      "/usr/bin/true",
      [],
      pidfile,
      `${SDK_CLAUDE_PIDFILE}.loop-b`,
    )).toThrow()
  })

  test("pidfile records the PID of the exec'd binary itself (exec keeps PID)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sdk-claude-"))
    const pidfile = join(dir, "pid")
    try {
      // Same wrapper shape, custom pidfile; the wrapped "binary" prints its
      // own PID so we can compare against what the wrapper recorded.
      const { command, args } = buildSdkClaudeCommand("/bin/sh", ["-c", 'echo "$$"'], pidfile, pidfile)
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

describe("buildSdkClaudeKillScript", () => {
  test("successful SIGKILL removes the exact pidfile but SIGTERM preserves its escalation target", () => {
    const pidfile = "/tmp/loop-a.nonce-a.pid"
    expect(buildSdkClaudeKillScript("KILL", pidfile)).toContain(`&& rm -f ${pidfile}`)
    expect(buildSdkClaudeKillScript("TERM", pidfile)).not.toContain("rm -f")
  })

  test("cannot match its own cmdline (bracketed marker)", () => {
    const script = buildSdkClaudeKillScript("KILL")
    expect(script).not.toContain("--output-format stream-json")
    expect(script).toContain("[-]-output-format stream-json")
  })

  test("kills only a PID whose cmdline carries the SDK marker", () => {
    // /proc is Linux-only; elsewhere just assert the script's shape.
    if (process.platform !== "linux") {
      const script = buildSdkClaudeKillScript("KILL", "/tmp/x.pid")
      expect(script).toContain("cat /tmp/x.pid")
      expect(script).toContain("/proc/$pid/cmdline")
      expect(script).toContain("kill -KILL")
      return
    }
    const dir = mkdtempSync(join(tmpdir(), "sdk-kill-"))
    try {
      // Decoy WITHOUT the marker: the pidfile points at it (stale/recycled
      // PID scenario) — the ownership check must spare it.
      const bystander = Bun.spawn(["/bin/sh", "-c", "sleep 300"], { stdout: "ignore", stderr: "ignore" })
      const bystanderPidfile = join(dir, "bystander.pid")
      writeFileSync(bystanderPidfile, `${bystander.pid}\n`)
      // Decoy WITH the marker in argv: the intended target.
      const target = Bun.spawn(["/bin/sh", "-c", "sleep 300", "decoy", "--output-format", "stream-json"], { stdout: "ignore", stderr: "ignore" })
      const targetPidfile = join(dir, "target.pid")
      writeFileSync(targetPidfile, `${target.pid}\n`)
      try {
        const spare = spawnSync("/bin/sh", ["-c", buildSdkClaudeKillScript("KILL", bystanderPidfile)], { encoding: "utf8" })
        expect(spare.status).not.toBe(0) // grep miss → kill never runs
        expect(bystander.killed).toBe(false)
        const hit = spawnSync("/bin/sh", ["-c", buildSdkClaudeKillScript("KILL", targetPidfile)], { encoding: "utf8" })
        expect(hit.status).toBe(0)
        expect(existsSync(targetPidfile)).toBe(false)
      } finally {
        bystander.kill()
        target.kill()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("missing pidfile is a no-op", () => {
    const res = spawnSync("/bin/sh", ["-c", buildSdkClaudeKillScript("KILL", "/nonexistent/none.pid")], { encoding: "utf8" })
    // [ -n "$pid" ] fails → short-circuit, no kill attempted, no stderr spam.
    expect(res.stderr.trim()).toBe("")
  })

  test("rejects shell-active input instead of interpolating it", () => {
    // The builders interpolate into `sh -c` strings; they must be
    // injection-safe standalone, not rely on callers pre-validating.
    expect(() => buildSdkClaudeKillScript("KILL; rm -rf /")).toThrow()
    expect(() => buildSdkClaudeKillScript("KILL", "/tmp/x.pid; reboot")).toThrow()
    expect(() => buildSdkClaudeKillScript("KILL", '/tmp/$(whoami).pid')).toThrow()
    expect(() => buildSdkClaudeCommand("/opt/claude", [], "/tmp/x.pid; reboot")).toThrow()
    expect(() => buildSdkClaudeCommand("/opt/claude", [], '/tmp/`id`.pid')).toThrow()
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
