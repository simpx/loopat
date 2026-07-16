/**
 * Tool usage overview — tool / skill / MCP / CLI usage scanned from each loop's
 * message log (GET /api/admin/usage-stats). Admin-only. Sub-tabs: MCP / skill /
 * CLI. Each row has a bar-chart icon button to view the duration distribution histogram.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { getUsageStats, getToolPerfDistribution, type UsageStats } from "@/api"
import { PerfDistModal, fmtMs, rateBarColor, type PerfLookup } from "./perf-histogram"

type TimeRange = "today" | "7d" | "30d" | "all"
const TIME_RANGES: TimeRange[] = ["today", "7d", "30d", "all"]
function rangeSince(tr: TimeRange): number | undefined {
  const now = Date.now()
  if (tr === "today") return now - 86400000
  if (tr === "7d") return now - 7 * 86400000
  if (tr === "30d") return now - 30 * 86400000
  return undefined
}

type SubTab = "mcp" | "skill" | "cli"

function CountRows({ data, empty, bucket, perfLookup, onPerfClick }: {
  data: Record<string, number>
  empty: string
  bucket?: string
  perfLookup?: PerfLookup
  onPerfClick?: (name: string) => void
}) {
  const rows = Object.entries(data).sort((a, b) => b[1] - a[1])
  const max = rows.length ? rows[0][1] : 0
  if (rows.length === 0) return <div className="px-3 py-4 text-[12px] text-gray-400 italic">{empty}</div>
  return (
    <div className="divide-y divide-gray-100">
      {rows.map(([name, count]) => {
        const perf = perfLookup?.[name]
        const rate = perf?.successRate
        return (
          <div key={name} className="px-3 py-1.5 flex items-center gap-2">
            <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0" title={name}>{name || "—"}</span>
            <div className="w-20 h-1.5 bg-gray-100 rounded overflow-hidden shrink-0">
              <div className={`h-full ${rateBarColor(rate)}`} style={{ width: max ? `${(count / max) * 100}%` : "0%" }} />
            </div>
            <span className="text-[12px] tabular-nums text-gray-900 w-8 text-right shrink-0">{count}</span>
            {perf ? (
              <div className="flex items-center gap-2 shrink-0 w-36 justify-end" title={`success ${perf.successCount}/${perf.count} with results, total calls ${count}, P50 ${fmtMs(perf.p50)}, P95 ${fmtMs(perf.p95)}`}>
                <span className="text-[10px] tabular-nums text-gray-500 w-14 text-right">success {Number.isFinite(rate) ? (rate! * 100).toFixed(0) : "—"}%</span>
                <div className="flex flex-col gap-0.5 w-16">
                  <span className="text-[10px] tabular-nums text-gray-700 text-right">P50 {fmtMs(perf.p50)}</span>
                  <span className="text-[10px] tabular-nums text-gray-700 text-right">P95 {fmtMs(perf.p95)}</span>
                </div>
              </div>
            ) : (
              <span className="text-[10px] text-gray-300 w-36 shrink-0" />
            )}
            {onPerfClick && bucket && (
              <button
                type="button"
                onClick={() => onPerfClick(name)}
                className="text-[11px] px-1.5 h-5 rounded border border-gray-300 text-gray-600 hover:bg-gray-50 shrink-0"
                title="view duration distribution"
              ><svg width="11" height="11" viewBox="0 0 12 12" className="shrink-0"><rect x="1" y="6" width="2" height="5" fill="currentColor" /><rect x="5" y="3" width="2" height="8" fill="currentColor" /><rect x="9" y="5" width="2" height="6" fill="currentColor" /></svg></button>
            )}
          </div>
        )
      })}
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
  const { t: i18nT } = useTranslation()
  const T = (k: string, opts?: Record<string, unknown>) => i18nT(`auto.components.settings.ToolUsagePanel.${k}`, opts)
  const [stats, setStats] = useState<UsageStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [timeRange, setTimeRange] = useState<TimeRange>("30d")
  const [subTab, setSubTab] = useState<SubTab>("mcp")
  const [perfDist, setPerfDist] = useState<{ name: string; durations: number[]; count: number; successCount: number } | null>(null)
  const [perfLoading, setPerfLoading] = useState(false)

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

  const perfLookup = useMemo<PerfLookup>(() => {
    const m: PerfLookup = {}
    const rows = stats?.toolPerf ?? []
    const rollups = rows.filter((p) => p.rollup)
    for (const p of rollups.length ? rollups : rows) {
      const next = { count: p.count, successRate: p.successRate, p50: p.p50, p95: p.p95, successCount: p.successCount }
      const prev = m[p.evkey]
      if (!prev || next.count > prev.count) m[p.evkey] = next
    }
    return m
  }, [stats])

  const onPerfClick = async (name: string) => {
    const bucket = subTab
    setPerfLoading(true)
    try {
      const data = await getToolPerfDistribution({ bucket, evkey: name, since: rangeSince(timeRange) })
      if (data) setPerfDist({ name, durations: data.durations, count: data.count, successCount: data.successCount })
    } catch {
      // network error — silently ignore
    } finally {
      setPerfLoading(false)
    }
  }

  const SUBTABS: { id: SubTab; label: string; n?: number }[] = [
    { id: "mcp", label: "MCP", n: stats ? Object.keys(stats.mcpByServer).length : undefined },
    { id: "skill", label: T("subtab_skill"), n: stats?.skills.length },
    { id: "cli", label: "CLI", n: stats ? Object.keys(stats.cli).length : undefined },
  ]

  return (
    <div className="space-y-5">
      {/* Time range filter */}
      <div className="flex items-center gap-0.5">
        {TIME_RANGES.map((tr) => (
          <button
            key={tr}
            type="button"
            onClick={() => setTimeRange(tr)}
            className={`px-3 h-7 text-[12px] rounded ${timeRange === tr ? "bg-gray-900 text-white" : "text-gray-600 hover:bg-gray-100"}`}
          >
            {i18nT(`timeRange.${tr}`)}
          </button>
        ))}
        {stats && (
          <span className="ml-3 text-[11px] text-gray-400">{T("scanned", { loops: stats.loopsScanned, calls: stats.toolCalls })}</span>
        )}
        {perfLoading && <span className="ml-2 text-[11px] text-gray-400">loading distribution…</span>}
      </div>

      {/* Sub tabs */}
      <div className="flex items-center gap-1 border-b border-gray-200">
        {SUBTABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setSubTab(tab.id)}
            className={`px-3 py-1.5 text-[13px] -mb-px border-b-2 ${subTab === tab.id ? "border-gray-900 text-gray-900 font-medium" : "border-transparent text-gray-500 hover:text-gray-800"}`}
          >
            {tab.label}{typeof tab.n === "number" ? <span className="ml-1 text-[11px] text-gray-400">{tab.n}</span> : null}
          </button>
        ))}
      </div>

      {loading && !stats ? (
        <div className="text-center py-12 text-gray-400 text-[13px]">{T("loading")}</div>
      ) : !stats ? (
        <div className="text-[13px] text-red-500 py-4">{T("load_failed")}</div>
      ) : subTab === "mcp" ? (
        <Card title={T("mcp_title")} sub={T("mcp_sub", { servers: Object.keys(stats.mcpByServer).length, tools: Object.keys(stats.mcp).length })}>
          <CountRows data={stats.mcpByServer} empty={T("mcp_empty")} bucket="mcp" perfLookup={perfLookup} onPerfClick={onPerfClick} />
        </Card>
      ) : subTab === "cli" ? (
        <Card title={T("cli_title")} sub={T("count_sub", { n: Object.keys(stats.cli).length })}>
          <CountRows data={stats.cli} empty={T("cli_empty")} bucket="cli" perfLookup={perfLookup} onPerfClick={onPerfClick} />
        </Card>
      ) : (
        <div className="space-y-4">
          <Card title={T("skill_title")} sub={T("skill_sub", { n: stats.skills.length })}>
            {stats.skills.length === 0 ? (
              <div className="px-3 py-4 text-[12px] text-gray-400 italic">{T("skill_empty")}</div>
            ) : (
              Object.entries(skillsByModule)
                .sort((a, b) => b[1].reduce((s, x) => s + x.count, 0) - a[1].reduce((s, x) => s + x.count, 0))
                .map(([mod, items]) => (
                  <div key={mod} className="border-b border-gray-100 last:border-0">
                    <div className="px-3 py-1.5 bg-gray-50/60 text-[11px] font-medium text-gray-500">{T("module_total", { module: mod, total: items.reduce((s, x) => s + x.count, 0) })}</div>
                    {items.sort((a, b) => b.count - a.count).map((it) => (
                      <div key={it.name} className="px-3 py-1.5 flex items-center gap-2">
                        <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0">{it.name}</span>
                        <span className="text-[12px] tabular-nums text-gray-900 w-14 text-right">{it.count}</span>
                        <button
                          type="button"
                          onClick={() => onPerfClick(it.name)}
                          className="text-[11px] px-1.5 h-5 rounded border border-gray-300 text-gray-600 hover:bg-gray-50 shrink-0"
                          title="view duration distribution"
                        ><svg width="11" height="11" viewBox="0 0 12 12" className="shrink-0"><rect x="1" y="6" width="2" height="5" fill="currentColor" /><rect x="5" y="3" width="2" height="8" fill="currentColor" /><rect x="9" y="5" width="2" height="6" fill="currentColor" /></svg></button>
                      </div>
                    ))}
                  </div>
                ))
            )}
          </Card>
          <Card title={T("unused_title")} sub={T("count_sub", { n: stats.unusedSkills.length })}>
            {stats.unusedSkills.length === 0 ? (
              <div className="px-3 py-4 text-[12px] text-gray-400 italic">{T("unused_empty")}</div>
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

      {perfDist && (
        <PerfDistModal
          name={perfDist.name}
          durations={perfDist.durations}
          count={perfDist.count}
          successCount={perfDist.successCount}
          onClose={() => setPerfDist(null)}
        />
      )}
    </div>
  )
}
