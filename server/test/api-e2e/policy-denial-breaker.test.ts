import { describe, expect, test } from "bun:test"
import {
  blocks,
  createLoop,
  mock,
  podmanAvailable,
  readUntilTurnEnds,
  sendMessage,
} from "./helpers"

describe.skipIf(!podmanAvailable)("api-e2e: policy denial breaker", () => {
  test("ends a turn after three denied tool selections without limiting valid tools", async () => {
    const marker = `[[policy-denial-breaker-${Date.now()}]]`
    const loopId = await createLoop({ title: "policy-denial-breaker" })

    mock.register({
      marker,
      *respond(req) {
        if ((req.tools ?? []).length === 0) {
          yield blocks.text("policy denial breaker")
          yield blocks.endTurn()
          return
        }
        yield blocks.bash("echo should-not-run")
        yield blocks.endTool()
      },
    })

    const startedAt = Date.now()
    const response = await sendMessage(loopId, marker, {
      permission_mode: "bypassPermissions",
      executionPolicy: {
        allowedTools: ["Bash"],
        allowedToolCapabilities: ["trace_request"],
        requiredInitialToolCapability: "trace_request",
        maxConsecutivePolicyDenials: 3,
        label: "test:policy-denial-breaker",
      },
    })
    expect(response.status).toBe(200)

    const events = await readUntilTurnEnds(response, 60_000)
    const terminal = events.findLast((event) =>
      event.event === "done" || event.event === "error" || event.event === "interrupted"
    )

    expect(Date.now() - startedAt).toBeLessThan(30_000)
    const toolRounds = mock.requests.filter((request) =>
      request.marker === marker && request.tools.includes("Bash")
    )
    expect(toolRounds).toHaveLength(3)
    expect(terminal?.event).toBe("error")
    expect(JSON.stringify(terminal?.data)).toContain("A2A_POLICY_NO_PROGRESS:before_evidence")
  }, 90_000)

  test("an accepted tool resets the denial streak", async () => {
    const marker = `[[policy-denial-reset-${Date.now()}]]`
    const loopId = await createLoop({ title: "policy-denial-reset" })

    mock.register({
      marker,
      *respond(_req, turn) {
        if (turn === 0 || turn === 1 || turn === 3 || turn === 4) {
          yield blocks.read("/etc/hosts")
          yield blocks.endTool()
          return
        }
        if (turn === 2 || turn === 5) {
          yield blocks.bash("printf reset")
          yield blocks.endTool()
          return
        }
        yield blocks.text("completed after two valid resets")
        yield blocks.endTurn()
      },
    })

    const response = await sendMessage(loopId, marker, {
      permission_mode: "bypassPermissions",
      executionPolicy: {
        allowedTools: ["Bash"],
        maxConsecutivePolicyDenials: 3,
        label: "test:policy-denial-reset",
      },
    })
    const events = await readUntilTurnEnds(response, 60_000)
    const terminal = events.findLast((event) =>
      event.event === "done" || event.event === "error" || event.event === "interrupted"
    )

    const toolRounds = mock.requests.filter((request) =>
      request.marker === marker && request.tools.length > 0
    )
    expect(toolRounds).toHaveLength(7)
    expect(terminal?.event).toBe("done")
    expect(JSON.stringify(events)).toContain("completed after two valid resets")
  }, 90_000)
})
