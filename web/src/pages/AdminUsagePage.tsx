/**
 * Admin dashboard for tool / skill / MCP usage across all loops.
 * Backed by GET /api/admin/usage-stats (offline tally of each loop's
 * messages.jsonl). Admin-only — non-admins are redirected; server enforces 403.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowLeft, RefreshCw, Download } from "lucide-react"
import { getUsageStats, type UsageStats } from "../api"
import { useWorkspace } from "../ctx"

type WindowKey = "all" | "7d" | "30d"
const WINDOWS: { key: WindowKey; label: string; ms: number | null }[] = [
  { key: "all", label: "全部", ms: null },
  { key: "7d", label: "近 7 天", ms: 7 * 86400_000 },
  { key: "30d", label: "近 30 天", ms: 30 * 86400_000 },
]

function CountTable({ title, data, note }: { title: string; data: Record<string, number>; note?: string }) {
  const rows = Object.entries(data).sort((a, b) => b[1] - a[1])
  const max = rows.length ? rows[0][1] : 0
  const total = rows.reduce((s, [, v]) => s + v, 0)
  return (
    <div className="border border-gray-200 rounded-lg overflow-hidden">
      <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
        <span className="text-sm font-medium text-gray-800">{title}</span>
        <span className="text-[11px] text-gray-400">{rows.length} 项 · 合计 {total}</span>
      </div>
      {rows.length === 0 ? (
        <div className="px-3 py-4 text-[12px] text-gray-400 italic">{note ?? "无数据"}</div>
      ) : (
        <div className="divide-y divide-gray-100">
          {rows.map(([name, count]) => (
            <div key={name} className="px-3 py-1.5 flex items-center gap-2">
              <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0" title={name}>{name}</span>
              <div className="w-24 h-1.5 bg-gray-100 rounded overflow-hidden shrink-0">
                <div className="h-full bg-gray-700" style={{ width: max ? `${(count / max) * 100}%` : "0%" }} />
              </div>
              <span className="text-[12px] tabular-nums text-gray-900 w-12 text-right shrink-0">{count}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function AdminUsagePage() {
  const navigate = useNavigate()
  const ws = useWorkspace()
  const isAdmin = ws.currentUser?.role === "admin"

  const [stats, setStats] = useState<UsageStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [win, setWin] = useState<WindowKey>("all")
  const [subagents, setSubagents] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError("")
    const ms = WINDOWS.find((w) => w.key === win)?.ms ?? null
    const since = ms ? Date.now() - ms : undefined
    const next = await getUsageStats({ since, subagents })
    if (next) setStats(next)
    else setError("加载失败（需要 admin 权限，或服务不可达）")
    setLoading(false)
  }, [win, subagents])

  useEffect(() => {
    if (!isAdmin) return
    refresh()
  }, [isAdmin, refresh])

  // Group skills by module for display.
  const skillsByModule = useMemo(() => {
    const m: Record<string, { name: string; count: number }[]> = {}
    for (const s of stats?.skills ?? []) {
      ;(m[s.module] ??= []).push({ name: s.name, count: s.count })
    }
    return m
  }, [stats])

  const exportCsv = () => {
    if (!stats) return
    const lines = ["category,name,module,count"]
    for (const [n, c] of Object.entries(stats.tools)) lines.push(`builtin,${n},,${c}`)
    for (const [n, c] of Object.entries(stats.mcp)) lines.push(`mcp,${n},,${c}`)
    for (const s of stats.skills) lines.push(`skill,${s.name},${s.module},${s.count}`)
    for (const s of stats.unusedSkills) lines.push(`skill_unused,${s.name},${s.module},0`)
    const blob = new Blob([lines.join("\n")], { type: "text/csv" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `loopat-usage-${win}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  if (!isAdmin) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-gray-500">
        仅管理员可见&nbsp;
        <button className="underline" onClick={() => navigate("/loop")}>返回</button>
      </div>
    )
  }

  return (
    <div className="h-full overflow-auto bg-gray-50">
      <div className="max-w-4xl mx-auto px-5 py-6">
        {/* header */}
        <div className="flex items-center gap-3 mb-4">
          <button onClick={() => navigate("/loop")} className="text-gray-400 hover:text-gray-700 p-1 rounded hover:bg-gray-100">
            <ArrowLeft size={18} />
          </button>
          <h1 className="text-lg font-semibold text-gray-900">使用量统计</h1>
          <div className="flex-1" />
          <button
            onClick={refresh}
            disabled={loading}
            className="flex items-center gap-1.5 px-2.5 h-8 text-[12px] rounded border border-gray-300 text-gray-700 hover:bg-gray-100 disabled:opacity-50"
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} /> 刷新
          </button>
          <button
            onClick={exportCsv}
            disabled={!stats}
            className="flex items-center gap-1.5 px-2.5 h-8 text-[12px] rounded border border-gray-300 text-gray-700 hover:bg-gray-100 disabled:opacity-50"
          >
            <Download size={13} /> CSV
          </button>
        </div>

        {/* controls */}
        <div className="flex items-center gap-3 mb-4 flex-wrap">
          <div className="flex rounded border border-gray-300 overflow-hidden">
            {WINDOWS.map((w) => (
              <button
                key={w.key}
                onClick={() => setWin(w.key)}
                className={`px-3 h-7 text-[12px] ${win === w.key ? "bg-gray-900 text-white" : "bg-white text-gray-600 hover:bg-gray-100"}`}
              >
                {w.label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-1.5 text-[12px] text-gray-600">
            <input type="checkbox" checked={subagents} onChange={(e) => setSubagents(e.target.checked)} className="accent-gray-900" />
            含子 agent
          </label>
          {stats && (
            <span className="text-[11px] text-gray-400">
              扫描 {stats.loopsScanned} loop · {stats.toolCalls} 次调用 · {new Date(stats.generatedAt).toLocaleString()}
            </span>
          )}
        </div>

        {error && <div className="text-[12px] text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2 mb-4">{error}</div>}

        {stats && (
          <div className="flex flex-col gap-4">
            <CountTable title="内置工具" data={stats.tools} />
            <CountTable title="MCP（按 server）" data={stats.mcpByServer} note="窗口内无 MCP 调用" />

            {/* skills by module */}
            <div className="border border-gray-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
                <span className="text-sm font-medium text-gray-800">各模块技能用量</span>
                <span className="text-[11px] text-gray-400">{stats.skills.length} 个技能被调用</span>
              </div>
              {stats.skills.length === 0 ? (
                <div className="px-3 py-4 text-[12px] text-gray-400 italic">窗口内无技能调用</div>
              ) : (
                Object.entries(skillsByModule)
                  .sort((a, b) => b[1].reduce((s, x) => s + x.count, 0) - a[1].reduce((s, x) => s + x.count, 0))
                  .map(([module, items]) => (
                    <div key={module} className="border-b border-gray-100 last:border-0">
                      <div className="px-3 py-1.5 bg-gray-50/60 text-[11px] font-medium text-gray-500">
                        {module} · 合计 {items.reduce((s, x) => s + x.count, 0)}
                      </div>
                      {items.sort((a, b) => b.count - a.count).map((it) => (
                        <div key={it.name} className="px-3 py-1.5 flex items-center gap-2">
                          <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0">{it.name}</span>
                          <span className="text-[12px] tabular-nums text-gray-900 w-12 text-right">{it.count}</span>
                        </div>
                      ))}
                    </div>
                  ))
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <CountTable title="按用户（driver）" data={stats.byUser} />
              <CountTable title="按 profile" data={stats.byProfile} note="窗口内 loop 无 profile" />
            </div>

            {/* unused skills */}
            <div className="border border-gray-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
                <span className="text-sm font-medium text-gray-800">未使用的技能（已定义、窗口内 0 调用）</span>
                <span className="text-[11px] text-gray-400">{stats.unusedSkills.length} 个</span>
              </div>
              {stats.unusedSkills.length === 0 ? (
                <div className="px-3 py-4 text-[12px] text-gray-400 italic">无（或未定义任何技能）</div>
              ) : (
                <div className="px-3 py-2 flex flex-wrap gap-1.5">
                  {stats.unusedSkills.map((s) => (
                    <span key={`${s.module}/${s.name}`} className="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 font-mono" title={s.module}>
                      {s.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
