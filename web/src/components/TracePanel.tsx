/**
 * Agent run trace — per-loop execution chain from GET /api/loops/:id/trace.
 * Groups events by turn (turn_start → tool_use… → turn_end), shows each tool
 * call with a bucket badge (cli/mcp/skill/tool), the turn prompt and outcome.
 */
import { useCallback, useEffect, useState } from "react"
import { RefreshCw } from "lucide-react"
import { getLoopTrace, type LoopTrace, type TraceEvent } from "../api"

const BUCKET: Record<string, { label: string; cls: string }> = {
  cli: { label: "CLI", cls: "bg-amber-100 text-amber-700" },
  mcp: { label: "MCP", cls: "bg-violet-100 text-violet-700" },
  skill: { label: "SKILL", cls: "bg-emerald-100 text-emerald-700" },
  builtin: { label: "TOOL", cls: "bg-gray-100 text-gray-600" },
}

function fmtDur(ms: number | null): string {
  if (ms == null) return ""
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}
function fmtTime(ts: number): string {
  try { return new Date(ts).toLocaleTimeString() } catch { return "" }
}

export function TracePanel({ loopId }: { loopId: string }) {
  const [trace, setTrace] = useState<LoopTrace | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    setLoading(true)
    setTrace(await getLoopTrace(loopId))
    setLoading(false)
  }, [loopId])
  useEffect(() => { refresh() }, [refresh])

  // Group consecutive events by turnId, preserving order.
  const turns: { turnId: string; events: TraceEvent[] }[] = []
  for (const e of trace?.events ?? []) {
    let t = turns[turns.length - 1]
    if (!t || t.turnId !== e.turnId) { t = { turnId: e.turnId, events: [] }; turns.push(t) }
    t.events.push(e)
  }
  const toolCalls = (trace?.events ?? []).filter((e) => e.type === "tool_use").length

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-white">
      <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100 sticky top-0 bg-white">
        <span className="text-[12px] text-gray-500">
          {trace ? `${trace.turns} turns · ${toolCalls} tool calls` : "…"}
        </span>
        <button
          onClick={refresh}
          className="flex items-center gap-1 text-[11px] text-gray-500 hover:text-gray-800 px-1.5 h-6 rounded hover:bg-gray-100"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} /> refresh
        </button>
      </div>

      {loading && !trace ? (
        <div className="text-[12px] text-gray-400 text-center py-10">loading trace…</div>
      ) : turns.length === 0 ? (
        <div className="text-[12px] text-gray-400 text-center py-10 px-4">
          No trace yet. Tool events are recorded as the agent runs (turns after this feature was deployed).
        </div>
      ) : (
        <div className="p-3 flex flex-col gap-3">
          {turns.map((t, i) => {
            const start = t.events.find((e) => e.type === "turn_start")
            const end = t.events.find((e) => e.type === "turn_end")
            const tools = t.events.filter((e) => e.type === "tool_use")
            return (
              <div key={t.turnId} className="border border-gray-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-gray-50 border-b border-gray-200">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-medium text-gray-800">Turn {i + 1}</span>
                    <span className="text-[10px] text-gray-400">{tools.length} calls{end?.durationMs != null ? ` · ${fmtDur(end.durationMs)}` : ""}</span>
                  </div>
                  {start?.detail && (
                    <div className="text-[11px] text-gray-500 mt-1 line-clamp-2" title={start.detail}>{start.detail}</div>
                  )}
                </div>
                <ol className="divide-y divide-gray-100">
                  {tools.length === 0 && (
                    <li className="px-3 py-2 text-[11px] text-gray-400 italic">no tool calls (text-only turn)</li>
                  )}
                  {tools.map((e) => {
                    const b = BUCKET[e.bucket ?? "builtin"] ?? BUCKET.builtin
                    return (
                      <li key={e.seq} className="px-3 py-1.5 flex items-center gap-2">
                        <span className="text-[10px] text-gray-300 tabular-nums w-5 text-right shrink-0">{e.seq}</span>
                        <span className={`text-[9px] px-1 py-0.5 rounded font-medium shrink-0 ${b.cls}`}>{b.label}</span>
                        <span className="text-[12px] text-gray-800 font-mono truncate flex-1 min-w-0" title={e.tool ?? ""}>{e.evkey || e.tool}</span>
                        {e.durationMs != null && <span className="text-[10px] text-gray-400 tabular-nums shrink-0">{fmtDur(e.durationMs)}</span>}
                        <span className="text-[10px] text-gray-300 shrink-0">{fmtTime(e.ts)}</span>
                      </li>
                    )
                  })}
                </ol>
                {end && (
                  <div className="px-3 py-1.5 border-t border-gray-100 flex items-center gap-2 text-[11px]">
                    <span className={end.ok === 0 ? "text-red-600" : "text-emerald-600"}>{end.ok === 0 ? "✕ failed" : "✓ done"}</span>
                    {end.detail && <span className="text-gray-400">{end.detail}</span>}
                    {end.durationMs != null && <span className="text-gray-400 ml-auto tabular-nums">{fmtDur(end.durationMs)}</span>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
