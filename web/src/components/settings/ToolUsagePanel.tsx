/**
 * Tool usage overview — tool / skill / MCP / CLI usage scanned from each loop's
 * message log (GET /api/admin/usage-stats). Admin-only. Sub-tabs: MCP / skill /
 * CLI. Each row has a bar-chart icon button to view the duration distribution histogram.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { getUsageStats, getToolPerfDistribution, getMe, listAdminUsers, type UsageStats } from "@/api"
import { PerfDistModal, fmtMs, rateBarColor, type PerfLookup } from "./perf-histogram"

type TimeRange = "1h" | "today" | "1d-2d" | "7d" | "30d" | "all" | "custom"
type UserFilter = "all" | "me" | string  // "all" | "me" | <userId>
const TIME_RANGES: TimeRange[] = ["1h", "today", "1d-2d", "7d", "30d", "all"]
function rangeBounds(tr: TimeRange): { since?: number; until?: number } {
  const now = Date.now()
  if (tr === "1h") return { since: now - 3600000, until: now }
  if (tr === "today") return { since: now - 86400000, until: now }
  if (tr === "1d-2d") return { since: now - 2 * 86400000, until: now - 86400000 }
  if (tr === "7d") return { since: now - 7 * 86400000, until: now }
  if (tr === "30d") return { since: now - 30 * 86400000, until: now }
  return {}
}

/** ms-epoch → datetime-local input value "YYYY-MM-DDTHH:MM" in browser local
 *  time. NaN/undefined → "" so the input renders empty. */
function msToDatetimeLocal(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return ""
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** datetime-local input value → ms-epoch. Empty/invalid → undefined. */
function datetimeLocalToMs(s: string): number | undefined {
  if (!s) return undefined
  const ms = new Date(s).getTime()
  return Number.isFinite(ms) ? ms : undefined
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
  const [preset, setPreset] = useState<TimeRange>("7d")
  const [fromMs, setFromMs] = useState<number | undefined>(() => rangeBounds("7d").since)
  const [toMs, setToMs] = useState<number | undefined>(() => rangeBounds("7d").until)
  const [userFilter, setUserFilter] = useState<UserFilter>("all")
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [allUsers, setAllUsers] = useState<Array<{ id: string }>>([])
  const [subTab, setSubTab] = useState<SubTab>("mcp")
  const [perfDist, setPerfDist] = useState<{ name: string; durations: number[]; count: number; successCount: number } | null>(null)
  const [perfLoading, setPerfLoading] = useState(false)

  const applyPreset = (p: TimeRange) => {
    setPreset(p)
    const { since, until } = rangeBounds(p)
    setFromMs(since)
    setToMs(until)
  }

  useEffect(() => {
    getMe().then(u => setCurrentUserId(u?.id ?? null))
    listAdminUsers().then(users => setAllUsers(users))
  }, [])

  const otherUsers = useMemo(() => {
    return allUsers
      .map(u => u.id)
      .filter(id => id && id !== currentUserId)
      .sort((a, b) => a.localeCompare(b))
  }, [allUsers, currentUserId])

  const userParams = useMemo(() => {
    if (userFilter === "me" && currentUserId) return { user: currentUserId }
    if (userFilter !== "all" && userFilter !== "me") return { user: userFilter }
    return {}
  }, [userFilter, currentUserId])

  useEffect(() => {
    let alive = true
    setLoading(true)
    getUsageStats({ since: fromMs, until: toMs, ...userParams })
      .then((r) => { if (alive) setStats(r) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [fromMs, toMs, userParams])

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
      const data = await getToolPerfDistribution({ bucket, evkey: name, since: fromMs, until: toMs, ...userParams })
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
      {/* Time range filter — preset chips + custom datetime-local range */}
      <div className="flex flex-wrap items-center gap-2 bg-gray-50/60 rounded-lg px-2.5 py-2">
        <div className="flex items-center gap-1">
          {TIME_RANGES.map((tr) => (
            <button
              key={tr}
              type="button"
              onClick={() => applyPreset(tr)}
              className={`px-3 h-7 text-[12px] rounded-full border ${preset === tr ? "bg-gray-900 text-white border-gray-900 shadow-sm" : "bg-white text-gray-600 border-gray-200 hover:border-gray-300 hover:text-gray-900"}`}
            >
              {i18nT(`timeRange.${tr}`)}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <input
            type="datetime-local"
            value={msToDatetimeLocal(fromMs)}
            onChange={e => { setPreset("custom"); setFromMs(datetimeLocalToMs(e.target.value)) }}
            className="px-2 py-1 text-[11px] border border-gray-200 rounded-md text-gray-700 bg-white focus:outline-none focus:ring-1 focus:ring-gray-300 focus:border-gray-400"
            aria-label="custom range start"
          />
          <span className="text-gray-400 text-[11px]">→</span>
          <input
            type="datetime-local"
            value={msToDatetimeLocal(toMs)}
            onChange={e => { setPreset("custom"); setToMs(datetimeLocalToMs(e.target.value)) }}
            className="px-2 py-1 text-[11px] border border-gray-200 rounded-md text-gray-700 bg-white focus:outline-none focus:ring-1 focus:ring-gray-300 focus:border-gray-400"
            aria-label="custom range end"
          />
        </div>
        <select
          value={userFilter}
          onChange={e => setUserFilter(e.target.value as UserFilter)}
          className="px-2 py-1 text-[11px] border border-gray-200 rounded-md text-gray-700 bg-white focus:outline-none focus:ring-1 focus:ring-gray-300 focus:border-gray-400"
          aria-label="user filter"
        >
          <option value="all">{i18nT("auto.components.settings.AdminUsagePanel.user_filter_all")}</option>
          <option value="me">{i18nT("auto.components.settings.AdminUsagePanel.user_filter_me")}</option>
          {otherUsers.length > 0 && (
            <optgroup label={i18nT("auto.components.settings.AdminUsagePanel.user_filter_others_label")}>
              {otherUsers.map(id => (
                <option key={id} value={id}>{id}</option>
              ))}
            </optgroup>
          )}
        </select>
        {stats && (
          <>
            <span className="ml-3 text-[11px] text-gray-400">{T("scanned", { loops: stats.loopsScanned, calls: stats.toolCalls })}</span>
            {stats.avgDurationMs != null && (
              <span className="ml-3 text-[11px] text-gray-400">{T("avg_duration", { ms: fmtMs(stats.avgDurationMs) })}</span>
            )}
          </>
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
