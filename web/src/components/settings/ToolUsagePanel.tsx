/**
 * 工具用量概览 — tool / skill / MCP / CLI usage scanned from each loop's
 * message log (GET /api/admin/usage-stats). Admin-only. Sub-tabs: MCP / 技能 /
 * CLI. (Built-in tool counts intentionally omitted.)
 */
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { getUsageStats, type UsageStats } from "@/api"

type TimeRange = "today" | "7d" | "30d" | "all"
const TIME_RANGES: { id: TimeRange; label: string }[] = [
  { id: "today", label: "今天" },
  { id: "7d", label: "7 天" },
  { id: "30d", label: "30 天" },
  { id: "all", label: "全部时间" },
]
function rangeSince(tr: TimeRange): number | undefined {
  const now = Date.now()
  if (tr === "today") return now - 86400000
  if (tr === "7d") return now - 7 * 86400000
  if (tr === "30d") return now - 30 * 86400000
  return undefined
}

type SubTab = "mcp" | "skill" | "cli"

function CountRows({ data, empty }: { data: Record<string, number>; empty: string }) {
  const rows = Object.entries(data).sort((a, b) => b[1] - a[1])
  const max = rows.length ? rows[0][1] : 0
  if (rows.length === 0) return <div className="px-3 py-4 text-[12px] text-gray-400 italic">{empty}</div>
  return (
    <div className="divide-y divide-gray-100">
      {rows.map(([name, count]) => (
        <div key={name} className="px-3 py-1.5 flex items-center gap-2">
          <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0" title={name}>{name || "(空)"}</span>
          <div className="w-28 h-1.5 bg-gray-100 rounded overflow-hidden shrink-0">
            <div className="h-full bg-gray-600" style={{ width: max ? `${(count / max) * 100}%` : "0%" }} />
          </div>
          <span className="text-[12px] tabular-nums text-gray-900 w-14 text-right shrink-0">{count}</span>
        </div>
      ))}
    </div>
  )
}

function Card({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <div className="border border-gray-200 rounded-lg overflow-hidden">
      <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
        <span className="text-[13px] font-medium text-gray-800">{title}</span>
        {sub && <span className="text-[11px] text-gray-400">{sub}</span>}
      </div>
      {children}
    </div>
  )
}

export function ToolUsagePanel() {
  const [stats, setStats] = useState<UsageStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [timeRange, setTimeRange] = useState<TimeRange>("30d")
  const [subTab, setSubTab] = useState<SubTab>("mcp")

  useEffect(() => {
    let alive = true
    setLoading(true)
    getUsageStats({ since: rangeSince(timeRange) })
      .then((r) => { if (alive) setStats(r) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [timeRange])

  const skillsByModule = useMemo(() => {
    const m: Record<string, { name: string; count: number }[]> = {}
    for (const s of stats?.skills ?? []) (m[s.module] ??= []).push({ name: s.name, count: s.count })
    return m
  }, [stats])

  const SUBTABS: { id: SubTab; label: string; n?: number }[] = [
    { id: "mcp", label: "MCP", n: stats ? Object.keys(stats.mcpByServer).length : undefined },
    { id: "skill", label: "技能", n: stats?.skills.length },
    { id: "cli", label: "CLI", n: stats ? Object.keys(stats.cli).length : undefined },
  ]

  return (
    <div className="space-y-5">
      {/* Time range filter */}
      <div className="flex items-center gap-0.5">
        {TIME_RANGES.map((tr) => (
          <button
            key={tr.id}
            type="button"
            onClick={() => setTimeRange(tr.id)}
            className={`px-3 h-7 text-[12px] rounded ${timeRange === tr.id ? "bg-gray-900 text-white" : "text-gray-600 hover:bg-gray-100"}`}
          >
            {tr.label}
          </button>
        ))}
        {stats && (
          <span className="ml-3 text-[11px] text-gray-400">扫描 {stats.loopsScanned} loop · {stats.toolCalls} 次调用</span>
        )}
      </div>

      {/* Sub tabs */}
      <div className="flex items-center gap-1 border-b border-gray-200">
        {SUBTABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSubTab(t.id)}
            className={`px-3 py-1.5 text-[13px] -mb-px border-b-2 ${subTab === t.id ? "border-gray-900 text-gray-900 font-medium" : "border-transparent text-gray-500 hover:text-gray-800"}`}
          >
            {t.label}{typeof t.n === "number" ? <span className="ml-1 text-[11px] text-gray-400">{t.n}</span> : null}
          </button>
        ))}
      </div>

      {loading && !stats ? (
        <div className="text-center py-12 text-gray-400 text-[13px]">加载用量数据…</div>
      ) : !stats ? (
        <div className="text-[13px] text-red-500 py-4">加载失败（需要 admin 权限）</div>
      ) : subTab === "mcp" ? (
        <Card title="MCP（按 server）" sub={`${Object.keys(stats.mcpByServer).length} 个 server · ${Object.keys(stats.mcp).length} 个工具`}>
          <CountRows data={stats.mcpByServer} empty="窗口内无 MCP 调用" />
        </Card>
      ) : subTab === "cli" ? (
        <Card title="CLI（Bash 命令的主程序）" sub={`${Object.keys(stats.cli).length} 个`}>
          <CountRows data={stats.cli} empty="窗口内无 CLI 调用" />
        </Card>
      ) : (
        <div className="space-y-4">
          <Card title="各模块技能用量" sub={`${stats.skills.length} 个被调用`}>
            {stats.skills.length === 0 ? (
              <div className="px-3 py-4 text-[12px] text-gray-400 italic">窗口内无技能调用</div>
            ) : (
              Object.entries(skillsByModule)
                .sort((a, b) => b[1].reduce((s, x) => s + x.count, 0) - a[1].reduce((s, x) => s + x.count, 0))
                .map(([mod, items]) => (
                  <div key={mod} className="border-b border-gray-100 last:border-0">
                    <div className="px-3 py-1.5 bg-gray-50/60 text-[11px] font-medium text-gray-500">{mod} · 合计 {items.reduce((s, x) => s + x.count, 0)}</div>
                    {items.sort((a, b) => b.count - a.count).map((it) => (
                      <div key={it.name} className="px-3 py-1.5 flex items-center gap-2">
                        <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0">{it.name}</span>
                        <span className="text-[12px] tabular-nums text-gray-900 w-14 text-right">{it.count}</span>
                      </div>
                    ))}
                  </div>
                ))
            )}
          </Card>
          <Card title="未使用的技能（已定义、窗口内 0 调用）" sub={`${stats.unusedSkills.length} 个`}>
            {stats.unusedSkills.length === 0 ? (
              <div className="px-3 py-4 text-[12px] text-gray-400 italic">无（或未定义任何技能）</div>
            ) : (
              <div className="px-3 py-2 flex flex-wrap gap-1.5">
                {stats.unusedSkills.map((s) => (
                  <span key={`${s.module}/${s.name}`} className="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 font-mono" title={s.module}>{s.name}</span>
                ))}
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  )
}
