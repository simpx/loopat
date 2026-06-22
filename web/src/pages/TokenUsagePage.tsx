import { useState, useEffect, useMemo } from "react"
import { useNavigate } from "react-router-dom"
import { BarChart3, Hash, MessageSquare, ArrowUpDown, ArrowUp, ArrowDown } from "lucide-react"
import { getDailyTokenUsage, getLoopTokenUsage, type DailyUsage, type LoopTokenUsage } from "@/api"
import { useTranslation } from "react-i18next"

type ViewMode = "models" | "daily" | "loops"
type TimeRange = "today" | "7d" | "30d" | "all"
type SortDir = "asc" | "desc" | null

function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

function fmtDate(d: string) {
  return new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

function fmtDateFull(d: string) {
  return new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
}

function daysAgo(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return d.toISOString().slice(0, 10)
}

function nextSortDir(current: SortDir): SortDir {
  if (!current) return "desc"
  if (current === "desc") return "asc"
  return null
}

function SortableTh({ label, field, sortField, sortDir, onSort, className }: {
  label: string
  field: string
  sortField: string | null
  sortDir: SortDir
  onSort: (f: string) => void
  className?: string
}) {
  const active = sortField === field
  return (
    <th
      className={`px-4 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider cursor-pointer select-none hover:text-gray-700 transition-colors ${className ?? ""}`}
      onClick={() => onSort(field)}
    >
      <span className="inline-flex items-center gap-1">
        {label}
        {active && sortDir === "desc" ? <ArrowDown className="h-3 w-3" />
          : active && sortDir === "asc" ? <ArrowUp className="h-3 w-3" />
          : <ArrowUpDown className="h-3 w-3 opacity-30" />}
      </span>
    </th>
  )
}

// ── Simple SVG horizontal bar chart ──

function HBarChart({ data, maxVal, height = 24, gap = 6 }: {
  data: { label: string; input: number; output: number }[]
  maxVal: number
  height?: number
  gap?: number
}) {
  const w = 280
  const totalH = data.length * (height + gap)
  return (
    <svg width={w} height={totalH} className="shrink-0">
      {data.map((d, i) => {
        const y = i * (height + gap)
        const inputW = maxVal > 0 ? (d.input / maxVal) * w : 0
        const outputW = maxVal > 0 ? (d.output / maxVal) * w : 0
        return (
          <g key={d.label}>
            <rect x={0} y={y} width={inputW} height={height} rx={3} fill="var(--color-blue-500)" opacity={0.7} />
            <rect x={inputW} y={y} width={outputW} height={height} rx={3} fill="var(--color-green-500)" opacity={0.7} />
            <text x={inputW + outputW + 4} y={y + height / 2} dominantBaseline="central" className="fill-gray-500 text-[10px]">{d.label}</text>
          </g>
        )
      })}
    </svg>
  )
}

// ── Simple SVG area chart ──

function AreaChart({ data, w = 600, h = 180 }: {
  data: { date: string; input: number; output: number }[]
  w?: number
  h?: number
}) {
  const pad = { top: 10, right: 10, bottom: 24, left: 50 }
  const pw = w - pad.left - pad.right
  const ph = h - pad.top - pad.bottom
  const maxVal = Math.max(1, ...data.map(d => d.input + d.output))

  const xScale = (i: number) => pad.left + (data.length > 1 ? (i / (data.length - 1)) * pw : pw / 2)
  const yScale = (v: number) => pad.top + ph - (v / maxVal) * ph

  const inputPoints = data.map((d, i) => `${xScale(i)},${yScale(d.input)}`).join(" ")
  const totalPoints = data.map((d, i) => `${xScale(i)},${yScale(d.input + d.output)}`).join(" ")
  const bottomLine = `${xScale(data.length - 1)},${pad.top + ph} ${xScale(0)},${pad.top + ph}`

  // Y axis ticks
  const yTicks = [0, maxVal / 2, maxVal].map(v => ({
    y: yScale(v),
    label: formatTokens(v),
  }))

  return (
    <svg width={w} height={h} className="w-full" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid meet">
      {/* Grid lines */}
      {yTicks.map(t => (
        <g key={t.label}>
          <line x1={pad.left} y1={t.y} x2={w - pad.right} y2={t.y} stroke="var(--color-gray-200)" strokeDasharray="3,2" />
          <text x={pad.left - 6} y={t.y} textAnchor="end" dominantBaseline="central" className="fill-gray-400 text-[9px]">{t.label}</text>
        </g>
      ))}
      {/* Area: output (stacked on top of input) */}
      <polygon points={`${totalPoints} ${bottomLine}`} fill="var(--color-green-500)" opacity={0.2} />
      <polyline points={totalPoints} fill="none" stroke="var(--color-green-500)" strokeWidth={1.5} opacity={0.6} />
      {/* Area: input only */}
      <polygon points={`${inputPoints} ${bottomLine}`} fill="var(--color-blue-500)" opacity={0.2} />
      <polyline points={inputPoints} fill="none" stroke="var(--color-blue-500)" strokeWidth={1.5} />
      {/* Date labels */}
      {data.filter((_, i) => data.length <= 14 || i % Math.ceil(data.length / 14) === 0 || i === data.length - 1).map((d, i) => {
        const origIdx = data.indexOf(d)
        return (
          <text key={d.date} x={xScale(origIdx)} y={h - 4} textAnchor="middle" className="fill-gray-400 text-[9px]">
            {fmtDate(d.date)}
          </text>
        )
      })}
    </svg>
  )
}

// ── Model summary view ──

function ModelsView({ dailyUsage, timeRange }: { dailyUsage: DailyUsage; timeRange: TimeRange }) {
  const { t: i18nT } = useTranslation()
  const [sortField, setSortField] = useState<string | null>("total")
  const [sortDir, setSortDir] = useState<SortDir>("desc")
  const [showAll, setShowAll] = useState(false)
  const LIMIT = 10

  const rawEntries = useMemo(() => {
    const cutoff = timeRange === "today" ? daysAgo(0)
      : timeRange === "7d" ? daysAgo(7)
      : timeRange === "30d" ? daysAgo(30)
      : ""
    const modelMap: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }> = {}
    for (const [model, dates] of Object.entries(dailyUsage)) {
      for (const [date, u] of Object.entries(dates)) {
        if (cutoff && date < cutoff) continue
        const entry = modelMap[model] ?? { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
        entry.inputTokens += u.inputTokens
        entry.outputTokens += u.outputTokens
        entry.cacheReadInputTokens += u.cacheReadInputTokens ?? 0
        entry.cacheCreationInputTokens += u.cacheCreationInputTokens ?? 0
        modelMap[model] = entry
      }
    }
    return Object.entries(modelMap)
      .map(([model, u]) => {
        const totalInput = u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens
        return { model, ...u, totalInput, total: totalInput + u.outputTokens, cacheRate: totalInput > 0 ? Math.round(u.cacheReadInputTokens / totalInput * 100) : 0 }
      })
  }, [dailyUsage, timeRange])

  const entries = useMemo(() => {
    const sorted = [...rawEntries]
    if (sortField && sortDir) {
      sorted.sort((a: any, b: any) => {
        const va = sortField === "model" ? a.model : a[sortField] ?? 0
        const vb = sortField === "model" ? b.model : b[sortField] ?? 0
        if (typeof va === "string" && typeof vb === "string") return sortDir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb)
        return sortDir === "desc" ? (vb as number) - (va as number) : (va as number) - (vb as number)
      })
    }
    return sorted
  }, [rawEntries, sortField, sortDir])

  const handleSort = (f: string) => {
    if (sortField === f) {
      const next = nextSortDir(sortDir)
      if (!next) { setSortField(null); setSortDir(null) }
      else setSortDir(next)
    } else {
      setSortField(f)
      setSortDir("desc")
    }
  }

  const grandTotal = entries.reduce((s, e) => s + e.total, 0)
  const maxTotal = Math.max(...entries.map(e => e.total), 1)
  const displayEntries = showAll ? entries : entries.slice(0, LIMIT)
  const chartData = displayEntries.map(e => ({ label: e.model, input: e.totalInput, output: e.outputTokens }))

  return (
    <div>
      {/* Summary cards */}
      <div className="grid grid-cols-4 gap-3 mb-6">
        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="text-[11px] text-gray-500 mb-1">{i18nT("auto.pages.TokenUsagePage.total_tokens")}</div>
          <div className="text-xl font-semibold text-gray-900">{formatTokens(grandTotal)}</div>
        </div>
        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="text-[11px] text-gray-500 mb-1">{i18nT("auto.pages.TokenUsagePage.prompt")}</div>
          <div className="text-xl font-semibold text-blue-600">{formatTokens(entries.reduce((s, e) => s + e.totalInput, 0))}</div>
        </div>
        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="text-[11px] text-gray-500 mb-1">{i18nT("auto.pages.TokenUsagePage.completion")}</div>
          <div className="text-xl font-semibold text-green-600">{formatTokens(entries.reduce((s, e) => s + e.outputTokens, 0))}</div>
        </div>
        <div className="bg-white border border-gray-200 rounded-lg p-4">
          <div className="text-[11px] text-gray-500 mb-1">{i18nT("auto.pages.TokenUsagePage.cached_tokens")}</div>
          <div className="text-xl font-semibold text-purple-600">{formatTokens(entries.reduce((s, e) => s + (e as any).cacheReadInputTokens, 0))}</div>
          <div className="text-[11px] text-purple-400 mt-0.5">{(() => {
            const totalCache = entries.reduce((s, e) => s + e.cacheReadInputTokens, 0)
            const totalInputAll = entries.reduce((s, e) => s + e.totalInput, 0)
            return totalInputAll > 0 ? `${Math.round(totalCache / totalInputAll * 100)}% of input` : "—"
          })()}</div>
        </div>
      </div>

      {/* Bar chart + legend */}
      {displayEntries.length > 0 && (
        <div className="bg-white border border-gray-200 rounded-lg p-4 mb-4">
          <div className="flex items-center gap-4 mb-3">
            <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{i18nT("auto.pages.TokenUsagePage.token_distribution")}</span>
            <span className="flex items-center gap-1 text-[10px] text-gray-500"><span className="w-2.5 h-2.5 rounded-sm bg-blue-500 opacity-70" />{i18nT("auto.pages.TokenUsagePage.input")}</span>
            <span className="flex items-center gap-1 text-[10px] text-gray-500"><span className="w-2.5 h-2.5 rounded-sm bg-green-500 opacity-70" />{i18nT("auto.pages.TokenUsagePage.output")}</span>
          </div>
          <div className="overflow-x-auto">
            <HBarChart data={chartData} maxVal={maxTotal} />
          </div>
        </div>
      )}

      {/* Model table */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <table className="w-full">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50/50">
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.model")} field="model" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-left" />
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.input")} field="totalInput" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right" />
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.output")} field="outputTokens" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right" />
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.total")} field="total" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right" />
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.cached")} field="cacheRate" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right" />
              <th className="text-right px-4 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">%</th>
            </tr>
          </thead>
          <tbody>
            {displayEntries.map((e) => (
              <tr key={e.model} className="border-b border-gray-100 hover:bg-gray-50/50 transition-colors">
                <td className="px-4 py-2.5">
                  <code className="text-[12px] text-gray-800">{e.model}</code>
                </td>
                <td className="px-4 py-2.5 text-right text-[12px] text-blue-600 tabular-nums">{formatTokens(e.totalInput)}</td>
                <td className="px-4 py-2.5 text-right text-[12px] text-green-600 tabular-nums">{formatTokens(e.outputTokens)}</td>
                <td className="px-4 py-2.5 text-right text-[12px] text-gray-900 font-medium tabular-nums">{formatTokens(e.total)}</td>
                <td className="px-4 py-2.5 text-right text-[12px] text-purple-600 tabular-nums">{formatTokens(e.cacheReadInputTokens)} <span className="text-[10px] text-purple-400">({e.cacheRate}%)</span></td>
                <td className="px-4 py-2.5 text-right text-[11px] text-gray-400 tabular-nums">
                  {grandTotal > 0 ? ((e.total / grandTotal) * 100).toFixed(1) : 0}%
                </td>
              </tr>
            ))}
            {displayEntries.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-[12px] text-gray-400 italic">{i18nT("auto.pages.TokenUsagePage.no_token_usage_data")}</td>
              </tr>
            )}
          </tbody>
        </table>
        {entries.length > LIMIT && (
          <div className="px-4 py-2 border-t border-gray-100 bg-gray-50/50">
            <button
              onClick={() => setShowAll(!showAll)}
              className="text-[11px] text-gray-500 hover:text-gray-900 transition-colors"
            >
              {showAll ? i18nT("auto.pages.TokenUsagePage.show_less") : `Show all ${entries.length} models`}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Daily breakdown view ──

function DailyView({ dailyUsage, timeRange }: { dailyUsage: DailyUsage; timeRange: TimeRange }) {
  const { t: i18nT } = useTranslation()
  const { dates, models, data, chartData } = useMemo(() => {
    const modelSet = new Set(Object.keys(dailyUsage))
    const dateSet = new Set<string>()
    for (const m of Object.keys(dailyUsage)) {
      for (const d of Object.keys(dailyUsage[m])) dateSet.add(d)
    }
    const sortedDates = Array.from(dateSet).sort()
    const sortedModels = Array.from(modelSet).sort()

    const cutoff = timeRange === "today" ? daysAgo(0)
      : timeRange === "7d" ? daysAgo(7)
      : timeRange === "30d" ? daysAgo(30)
      : ""
    const filteredDates = cutoff ? sortedDates.filter(d => d >= cutoff) : sortedDates

    const data: Record<string, Record<string, number>> = {}
    for (const model of sortedModels) {
      data[model] = {}
      for (const date of filteredDates) {
        const u = dailyUsage[model]?.[date]
        data[model][date] = (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0) + (u?.cacheReadInputTokens ?? 0) + (u?.cacheCreationInputTokens ?? 0)
      }
    }

    const chartData = filteredDates.map(date => {
      let input = 0; let output = 0
      for (const m of sortedModels) {
        const u = dailyUsage[m]?.[date]
        input += (u?.inputTokens ?? 0) + (u?.cacheReadInputTokens ?? 0) + (u?.cacheCreationInputTokens ?? 0)
        output += u?.outputTokens ?? 0
      }
      return { date, input, output }
    })

    return { dates: filteredDates, models: sortedModels, data, chartData }
  }, [dailyUsage, timeRange])

  if (dates.length === 0) {
    return <div className="text-center py-8 text-[12px] text-gray-400 italic">{i18nT("auto.pages.TokenUsagePage.no_daily_data_for_this_time_range")}</div>
  }

  return (
    <div>
      {/* Area chart */}
      <div className="bg-white border border-gray-200 rounded-lg p-4 mb-4">
        <div className="flex items-center gap-4 mb-2">
          <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{i18nT("auto.pages.TokenUsagePage.daily_trend")}</span>
          <span className="flex items-center gap-1 text-[10px] text-gray-500"><span className="w-2.5 h-2.5 rounded-sm bg-blue-500 opacity-70" />{i18nT("auto.pages.TokenUsagePage.input")}</span>
          <span className="flex items-center gap-1 text-[10px] text-gray-500"><span className="w-2.5 h-2.5 rounded-sm bg-green-500 opacity-20" />{i18nT("auto.pages.TokenUsagePage.output")}</span>
        </div>
        <AreaChart data={chartData} />
      </div>

      {/* Pivot table */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[500px]">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50/50">
                <th className="text-left px-4 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider sticky left-0 bg-gray-50/50">{i18nT("auto.pages.TokenUsagePage.date")}</th>
                <th className="text-right px-4 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{i18nT("auto.pages.TokenUsagePage.total")}</th>
                {models.map(m => (
                  <th key={m} className="text-right px-3 py-2.5 text-[10px] font-medium text-gray-400 uppercase tracking-wider max-w-[120px]">
                    <span className="truncate block">{m}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {dates.map(d => (
                <tr key={d} className="border-b border-gray-100 hover:bg-gray-50/50 transition-colors">
                  <td className="px-4 py-2 text-[12px] text-gray-700 sticky left-0 bg-white">{fmtDate(d)}</td>
                  <td className="px-4 py-2 text-right text-[12px] text-gray-900 font-medium tabular-nums">
                    {formatTokens(models.reduce((s, m) => s + (data[m]?.[d] ?? 0), 0))}
                  </td>
                  {models.map(m => (
                    <td key={m} className="px-3 py-2 text-right text-[11px] text-gray-500 tabular-nums">
                      {data[m]?.[d] ? formatTokens(data[m][d]) : ""}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

// ── Per-loop view ──

function LoopsView({ loopUsage, timeRange }: { loopUsage: LoopTokenUsage[]; timeRange: TimeRange }) {
  const { t: i18nT } = useTranslation()
  const [sortField, setSortField] = useState<string | null>("lastActivity")
  const [sortDir, setSortDir] = useState<SortDir>("desc")

  const cutoff = timeRange === "today" ? daysAgo(0)
    : timeRange === "7d" ? daysAgo(7)
    : timeRange === "30d" ? daysAgo(30)
    : ""
  const filtered = useMemo(() => {
    let list = cutoff
      ? loopUsage.filter(l => (l.lastActivity ?? "").slice(0, 10) >= cutoff)
      : [...loopUsage]
    if (sortField && sortDir) {
      list.sort((a: any, b: any) => {
        let va: any, vb: any
        if (sortField === "total") {
          va = a.inputTokens + a.outputTokens + a.cacheReadInputTokens + (a.cacheCreationInputTokens ?? 0)
          vb = b.inputTokens + b.outputTokens + b.cacheReadInputTokens + (b.cacheCreationInputTokens ?? 0)
        } else if (sortField === "totalInput") {
          va = a.inputTokens + a.cacheReadInputTokens + (a.cacheCreationInputTokens ?? 0)
          vb = b.inputTokens + b.cacheReadInputTokens + (b.cacheCreationInputTokens ?? 0)
        } else if (sortField === "title" || sortField === "lastActivity") {
          va = a[sortField] ?? ""
          vb = b[sortField] ?? ""
        } else {
          va = a[sortField] ?? 0
          vb = b[sortField] ?? 0
        }
        if (typeof va === "string" && typeof vb === "string") return sortDir === "desc" ? vb.localeCompare(va) : va.localeCompare(vb)
        return sortDir === "desc" ? (vb as number) - (va as number) : (va as number) - (vb as number)
      })
    }
    return list
  }, [loopUsage, cutoff, sortField, sortDir])

  const handleSort = (f: string) => {
    if (sortField === f) {
      const next = nextSortDir(sortDir)
      if (!next) { setSortField(null); setSortDir(null) }
      else setSortDir(next)
    } else {
      setSortField(f)
      setSortDir("desc")
    }
  }

  const grandTotal = filtered.reduce((s, l) => s + l.inputTokens + l.outputTokens + l.cacheReadInputTokens + (l.cacheCreationInputTokens ?? 0), 0)
  const navigate = useNavigate()

  return (
    <div>
      {/* Summary row */}
      <div className="flex items-center gap-4 mb-4 px-1">
        <span className="text-[13px] text-gray-600">
          <span className="font-semibold text-gray-900">{filtered.length}</span>{i18nT("auto.pages.TokenUsagePage.loops")}{" "}
          <span className="font-semibold text-gray-900">{formatTokens(grandTotal)}</span>{i18nT("auto.pages.TokenUsagePage.total_tokens_2")}</span>
      </div>

      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <table className="w-full">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50/50">
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.loop")} field="title" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-left" />
              <th className="hidden sm:table-cell text-left px-4 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{i18nT("auto.pages.TokenUsagePage.models")}</th>
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.input")} field="totalInput" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right" />
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.output")} field="outputTokens" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right" />
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.total")} field="total" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right" />
              <th className="text-right px-4 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{i18nT("auto.pages.TokenUsagePage.cached")}</th>
              <SortableTh label={i18nT("auto.pages.TokenUsagePage.last_active")} field="lastActivity" sortField={sortField} sortDir={sortDir} onSort={handleSort} className="text-right hidden sm:table-cell" />
            </tr>
          </thead>
          <tbody>
            {filtered.map((l) => {
              const totalInput = l.inputTokens + l.cacheReadInputTokens + (l.cacheCreationInputTokens ?? 0)
              const total = totalInput + l.outputTokens
              const cacheRate = totalInput > 0 ? Math.round(l.cacheReadInputTokens / totalInput * 100) : 0
              return (
                <tr
                  key={l.loopId}
                  className="border-b border-gray-100 hover:bg-gray-50/50 transition-colors cursor-pointer"
                  onClick={() => navigate(`/loop/${l.loopId}`)}
                >
                  <td className="px-4 py-2.5">
                    <span className="text-[12px] text-gray-800 font-medium hover:text-blue-600">{l.title}</span>
                  </td>
                  <td className="hidden sm:table-cell px-4 py-2.5">
                    <code className="text-[11px] text-gray-500">{l.model}</code>
                  </td>
                  <td className="px-4 py-2.5 text-right text-[12px] text-blue-600 tabular-nums">{formatTokens(totalInput)}</td>
                  <td className="px-4 py-2.5 text-right text-[12px] text-green-600 tabular-nums">{formatTokens(l.outputTokens)}</td>
                  <td className="px-4 py-2.5 text-right text-[12px] text-gray-900 font-medium tabular-nums">{formatTokens(total)}</td>
                  <td className="px-4 py-2.5 text-right text-[12px] text-purple-600 tabular-nums">{formatTokens(l.cacheReadInputTokens)} <span className="text-[10px] text-purple-400">({cacheRate}%)</span></td>
                  <td className="hidden sm:table-cell px-4 py-2.5 text-right text-[11px] text-gray-400">{fmtDateFull(l.lastActivity)}</td>
                </tr>
              )
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-[12px] text-gray-400 italic">{i18nT("auto.pages.TokenUsagePage.no_loops_with_token_usage")}{cutoff ? i18nT("auto.pages.TokenUsagePage.in_this_range") : ""}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ── Page ──

const TIME_RANGES: { id: TimeRange; labelKey: string }[] = [
  { id: "today", labelKey: "timeRange.today" },
  { id: "7d", labelKey: "timeRange.7d" },
  { id: "30d", labelKey: "timeRange.30d" },
  { id: "all", labelKey: "timeRange.all" },
]

const VIEWS: { id: ViewMode; labelKey: string; icon: React.ReactNode }[] = [
  { id: "models", labelKey: "tokenUsage.views.models", icon: <Hash className="h-3.5 w-3.5" /> },
  { id: "daily", labelKey: "tokenUsage.views.daily", icon: <BarChart3 className="h-3.5 w-3.5" /> },
  { id: "loops", labelKey: "tokenUsage.views.loops", icon: <MessageSquare className="h-3.5 w-3.5" /> },
]

export function TokenUsagePage() {
  const { t: i18nT } = useTranslation()
  const navigate = useNavigate()
  const [view, setView] = useState<ViewMode>("models")
  const [timeRange, setTimeRange] = useState<TimeRange>("30d")
  const [dailyUsage, setDailyUsage] = useState<DailyUsage>({})
  const [loopUsage, setLoopUsage] = useState<LoopTokenUsage[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    setLoading(true)
    Promise.all([
      getDailyTokenUsage().then(setDailyUsage),
      getLoopTokenUsage().then(setLoopUsage),
    ]).finally(() => setLoading(false))
  }, [])

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center bg-gray-50">
        <div className="text-[13px] text-gray-400">{i18nT("auto.pages.TokenUsagePage.loading_token_data")}</div>
      </div>
    )
  }

  return (
    <div>
        {/* View tabs + time filter */}
        <div className="flex items-center gap-1 mb-6">
          {VIEWS.map(v => (
            <button
              key={v.id}
              type="button"
              onClick={() => setView(v.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-[12px] font-medium transition-colors ${
                view === v.id
                  ? "bg-white border border-gray-200 text-gray-900 shadow-sm"
                  : "text-gray-500 hover:text-gray-700"
              }`}
            >
              {v.icon}
              {i18nT(v.labelKey)}
            </button>
          ))}
          <div className="flex-1" />
          <div className="flex items-center gap-0.5">
            {TIME_RANGES.map(tr => (
              <button
                key={tr.id}
                type="button"
                onClick={() => setTimeRange(tr.id)}
                className={`px-2 py-1 rounded text-[11px] font-medium transition-colors ${
                  timeRange === tr.id
                    ? "bg-white border border-gray-200 text-gray-900 shadow-sm"
                    : "text-gray-500 hover:text-gray-700"
                }`}
              >
                {i18nT(tr.labelKey)}
              </button>
            ))}
          </div>
        </div>

        {/* Content */}
        {view === "models" && <ModelsView dailyUsage={dailyUsage} timeRange={timeRange} />}
        {view === "daily" && <DailyView dailyUsage={dailyUsage} timeRange={timeRange} />}
        {view === "loops" && <LoopsView loopUsage={loopUsage} timeRange={timeRange} />}
    </div>
  )
}
