import { useState, useEffect, useMemo, Fragment } from "react"
import { ChevronDown, ChevronRight, ArrowUpDown, ArrowUp, ArrowDown } from "lucide-react"
import { getMemberTokenUsage, getTurnLatency, getLlmMetrics, getMe, listAdminUsers, type MemberTokenUsage, type TurnLatency, type LlmMetrics } from "@/api"
import { useTranslation } from "react-i18next"
import { PerfHistogram, DEFAULT_BINS, TTLT_BINS } from "./perf-histogram"

type TimeRange = "1h" | "today" | "1d-2d" | "7d" | "30d" | "all" | "custom"
type UserFilter = "all" | "me" | string  // "all" | "me" | <userId>
type SortField = "total" | "input" | "output" | "loops"
type SortDir = "asc" | "desc"

const TAG_COLORS = ["#6366f1", "#10b981", "#8b5cf6", "#3b82f6", "#14b8a6", "#ec4899", "#f59e0b", "#ef4444"]

const TIME_RANGES: { id: TimeRange; labelKey: string }[] = [
  { id: "1h", labelKey: "timeRange.1h" },
  { id: "today", labelKey: "timeRange.today" },
  { id: "1d-2d", labelKey: "timeRange.1d-2d" },
  { id: "7d", labelKey: "timeRange.7d" },
  { id: "30d", labelKey: "timeRange.30d" },
  { id: "all", labelKey: "timeRange.all" },
]

function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "—"
  if (n < 1000) return Number.isInteger(n) ? String(n) : n.toFixed(1)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

/** Convert a preset id into {since, until} ms-epoch bounds. `until` is set for
 *  fixed windows (1h, 24h, 7d, 30d) and 1d-2d (past 24h~48h). `all` returns
 *  empty bounds. */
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

// ── Squarified Treemap layout ──

type TreemapItem = { tag: string; tokens: number; members: string[] }
type TreemapRect = TreemapItem & { x: number; y: number; w: number; h: number }

function squarify(items: TreemapItem[], x: number, y: number, w: number, h: number): TreemapRect[] {
  if (items.length === 0) return []
  if (items.length === 1) return [{ ...items[0], x, y, w, h }]

  const total = items.reduce((s, it) => s + it.tokens, 0)
  if (total === 0) return []

  const sorted = [...items].sort((a, b) => b.tokens - a.tokens)
  const rects: TreemapRect[] = []
  let remaining = sorted.slice()
  let rx = x, ry = y, rw = w, rh = h, rTotal = total

  while (remaining.length > 0) {
    const isWide = rw >= rh
    const side = isWide ? rh : rw
    let row: TreemapItem[] = [remaining[0]]
    let rowSum = remaining[0].tokens
    remaining = remaining.slice(1)

    const worstRatio = (currentRow: TreemapItem[], currentSum: number) => {
      const rowFrac = currentSum / rTotal
      const rowLen = isWide ? rw * rowFrac : rh * rowFrac
      let worst = 0
      for (const it of currentRow) {
        const frac = it.tokens / currentSum
        const itemLen = side * frac
        const ratio = rowLen > itemLen ? rowLen / itemLen : itemLen / rowLen
        if (ratio > worst) worst = ratio
      }
      return worst
    }

    while (remaining.length > 0) {
      const candidate = remaining[0]
      const oldWorst = worstRatio(row, rowSum)
      row.push(candidate)
      rowSum += candidate.tokens
      const newWorst = worstRatio(row, rowSum)

      if (newWorst <= oldWorst) {
        remaining = remaining.slice(1)
      } else {
        row.pop()
        rowSum -= candidate.tokens
        break
      }
    }

    const rowFrac = rowSum / rTotal
    if (isWide) {
      const rowW = rw * rowFrac
      let cy = ry
      for (const it of row) {
        const itemH = rowSum > 0 ? (it.tokens / rowSum) * rh : 0
        rects.push({ ...it, x: rx, y: cy, w: rowW, h: itemH })
        cy += itemH
      }
      rx += rowW
      rw -= rowW
    } else {
      const rowH = rh * rowFrac
      let cx = rx
      for (const it of row) {
        const itemW = rowSum > 0 ? (it.tokens / rowSum) * rw : 0
        rects.push({ ...it, x: cx, y: ry, w: itemW, h: rowH })
        cx += itemW
      }
      ry += rowH
      rh -= rowH
    }
    rTotal -= rowSum
  }

  return rects
}

function TagTreemap({ items, width = 680, height = 220 }: { items: TreemapItem[]; width?: number; height?: number }) {
  const { t: i18nT } = useTranslation()
  const rects = useMemo(() => squarify(items, 0, 0, width, height), [items, width, height])
  const total = items.reduce((s, it) => s + it.tokens, 0)

  if (rects.length === 0) return <div className="text-[12px] text-gray-400 py-8 text-center">{i18nT("auto.components.settings.AdminUsagePanel.no_tag_data")}</div>

  return (
    <svg width="100%" height={height} className="rounded-lg overflow-hidden block" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
      {rects.map((r, i) => {
        const pct = total > 0 ? ((r.tokens / total) * 100).toFixed(0) : "0"
        const showLabel = r.w > 60 && r.h > 36
        const showMembers = r.w > 80 && r.h > 52
        return (
          <g key={r.tag}>
            <rect x={r.x + 1} y={r.y + 1} width={Math.max(0, r.w - 2)} height={Math.max(0, r.h - 2)} rx={4} fill={TAG_COLORS[i % TAG_COLORS.length]} opacity={0.82} />
            {showLabel && (
              <text x={r.x + 8} y={r.y + 18} className="text-[11px] font-semibold" fill="white">
                #{r.tag} ({pct}%)
              </text>
            )}
            {showMembers && (
              <text x={r.x + 8} y={r.y + 34} className="text-[10px]" fill="rgba(255,255,255,0.8)">
                {r.members.slice(0, 3).join(", ")}{r.members.length > 3 ? ` +${r.members.length - 3}` : ""}
              </text>
            )}
            <title>#{r.tag}: {formatTokens(r.tokens)} ({pct}%) — {r.members.join(", ")}</title>
          </g>
        )
      })}
    </svg>
  )
}

// ── Main Panel ──

export function AdminUsagePanel() {
  const { t: i18nT } = useTranslation()
  const [memberUsage, setMemberUsage] = useState<MemberTokenUsage[]>([])
  const [loading, setLoading] = useState(true)
  const initial = useMemo(() => rangeBounds("7d"), [])
  const [preset, setPreset] = useState<TimeRange>("7d")
  const [fromMs, setFromMs] = useState<number | undefined>(initial.since)
  const [toMs, setToMs] = useState<number | undefined>(initial.until)
  const [userFilter, setUserFilter] = useState<UserFilter>("all")
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [allUsers, setAllUsers] = useState<Array<{ id: string }>>([])
  const [sortField, setSortField] = useState<SortField>("total")
  const [sortDir, setSortDir] = useState<SortDir>("desc")
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [latency, setLatency] = useState<TurnLatency | null>(null)
  const [llmMetrics, setLlmMetrics] = useState<LlmMetrics | null>(null)

  useEffect(() => {
    getMemberTokenUsage().then(r => setMemberUsage(r.members)).finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    getMe().then(u => setCurrentUserId(u?.id ?? null))
    listAdminUsers().then(users => setAllUsers(users))
  }, [])

  // Other users = allUsers minus currentUserId. Sorted alphabetically.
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
    getTurnLatency({ since: fromMs, until: toMs, ...userParams })
      .then(r => setLatency(r))
      .catch(() => setLatency(null))
    getLlmMetrics({ since: fromMs, until: toMs, ...userParams })
      .then(r => setLlmMetrics(r))
      .catch(() => setLlmMetrics(null))
  }, [fromMs, toMs, userParams])

  const applyPreset = (p: TimeRange) => {
    setPreset(p)
    const { since, until } = rangeBounds(p)
    setFromMs(since)
    setToMs(until)
  }

  const filtered = useMemo(() => {
    if (!fromMs) return memberUsage

    return memberUsage.map(m => {
      const loops = m.loops.filter(l => {
        if (l.lastModified < fromMs) return false
        if (toMs && l.lastModified > toMs) return false
        return true
      })
      if (loops.length === 0) return null
      const inputTokens = loops.reduce((s, l) => s + l.tokens.input, 0)
      const outputTokens = loops.reduce((s, l) => s + l.tokens.output, 0)
      const totalTokens = loops.reduce((s, l) => s + l.tokens.input + l.tokens.output + l.tokens.cacheRead + l.tokens.cacheCreation, 0)
      const tags: Record<string, number> = {}
      for (const l of loops) for (const t of l.tags) tags[t] = (tags[t] ?? 0) + 1
      return { ...m, loops, loopCount: loops.length, inputTokens, outputTokens, totalTokens, tags }
    }).filter(Boolean) as MemberTokenUsage[]
  }, [memberUsage, fromMs, toMs])

  const sorted = useMemo(() => {
    const arr = [...filtered]
    const getter = (m: MemberTokenUsage) => {
      if (sortField === "total") return m.totalTokens
      if (sortField === "input") return m.inputTokens
      if (sortField === "output") return m.outputTokens
      return m.loopCount
    }
    arr.sort((a, b) => sortDir === "desc" ? getter(b) - getter(a) : getter(a) - getter(b))
    return arr
  }, [filtered, sortField, sortDir])

  const grandTotal = filtered.reduce((s, m) => s + m.totalTokens, 0)
  const totalLoops = filtered.reduce((s, m) => s + m.loopCount, 0)

  const treemapItems = useMemo((): TreemapItem[] => {
    const tagMap: Record<string, { tokens: number; members: Set<string> }> = {}
    for (const m of filtered) {
      for (const loop of m.loops) {
        const loopTokens = loop.tokens.input + loop.tokens.output + loop.tokens.cacheRead + loop.tokens.cacheCreation
        const tags = loop.tags.length > 0 ? loop.tags : ["untagged"]
        const perTag = loopTokens / tags.length
        for (const t of tags) {
          if (!tagMap[t]) tagMap[t] = { tokens: 0, members: new Set() }
          tagMap[t].tokens += perTag
          tagMap[t].members.add(m.userId)
        }
      }
    }
    return Object.entries(tagMap)
      .map(([tag, { tokens, members }]) => ({ tag, tokens, members: [...members] }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 12)
  }, [filtered])

  const toggleSort = (field: SortField) => {
    if (sortField === field) setSortDir(d => d === "desc" ? "asc" : "desc")
    else { setSortField(field); setSortDir("desc") }
  }

  const toggleExpand = (userId: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(userId)) next.delete(userId)
      else next.add(userId)
      return next
    })
  }

  const SortIcon = ({ field }: { field: SortField }) => {
    if (sortField !== field) return <ArrowUpDown className="h-3 w-3 opacity-40" />
    return sortDir === "desc" ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />
  }

  if (loading) {
    return <div className="text-center py-12 text-gray-400 text-[13px]">{i18nT("auto.components.settings.AdminUsagePanel.loading_usage_data")}</div>
  }

  return (
    <div className="space-y-5">
      {/* Time range filter — preset chips + custom datetime-local range */}
      <div className="flex flex-wrap items-center gap-2 bg-gray-50/60 rounded-lg px-2.5 py-2">
        <div className="flex items-center gap-1">
          {TIME_RANGES.map(tr => (
            <button
              key={tr.id}
              type="button"
              onClick={() => applyPreset(tr.id)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-medium transition-colors border ${
                preset === tr.id
                  ? "bg-gray-900 text-white border-gray-900 shadow-sm"
                  : "bg-white text-gray-600 border-gray-200 hover:border-gray-300 hover:text-gray-900"
              }`}
            >
              {i18nT(tr.labelKey)}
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
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-3 gap-3">
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-3">
          <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-1">{i18nT("auto.components.settings.AdminUsagePanel.total_tokens")}</div>
          <div className="text-xl font-semibold text-gray-900 tabular-nums">{formatTokens(grandTotal)}</div>
        </div>
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-3">
          <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-1">{i18nT("auto.components.settings.AdminUsagePanel.active_members")}</div>
          <div className="text-xl font-semibold text-gray-900 tabular-nums">{filtered.length}</div>
        </div>
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-3">
          <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-1">{i18nT("auto.components.settings.AdminUsagePanel.total_loops")}</div>
          <div className="text-xl font-semibold text-gray-900 tabular-nums">{totalLoops}</div>
        </div>
      </div>

      {/* Turn Latency */}
      <div className="bg-white border border-gray-200 rounded-lg p-4">
        <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider mb-4">
          {i18nT("auto.components.settings.AdminUsagePanel.turn_latency")}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="border border-gray-100 rounded-lg p-4">
            <PerfHistogram
              name="TTFT (time to first token)"
              durations={latency?.ttft ?? []}
              count={latency?.count ?? 0}
              successCount={0}
              bins={DEFAULT_BINS}
            />
          </div>
          <div className="border border-gray-100 rounded-lg p-4">
            <PerfHistogram
              name="TTLT (time to last token)"
              durations={latency?.ttlt ?? []}
              count={latency?.count ?? 0}
              successCount={0}
              bins={TTLT_BINS}
            />
          </div>
        </div>
      </div>

      {/* LLM metrics: request count, avg / P50 / P95 context, cache hit rate */}
      <div className="bg-white border border-gray-200 rounded-lg p-4">
        <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider mb-4">
          {i18nT("auto.components.settings.AdminUsagePanel.llm_metrics")}
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="border border-gray-100 rounded-lg px-4 py-3">
            <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-1">{i18nT("auto.components.settings.AdminUsagePanel.llm_request_count")}</div>
            <div className="text-xl font-semibold text-gray-900 tabular-nums">{llmMetrics?.requestCount ?? "—"}</div>
          </div>
          <div className="border border-gray-100 rounded-lg px-4 py-3">
            <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-1">{i18nT("auto.components.settings.AdminUsagePanel.llm_avg_context")}</div>
            <div className="text-xl font-semibold text-gray-900 tabular-nums">{llmMetrics ? formatTokens(llmMetrics.avgContextLength) : "—"}</div>
          </div>
          <div className="border border-gray-100 rounded-lg px-4 py-3">
            <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-1">{i18nT("auto.components.settings.AdminUsagePanel.llm_context_p50_p95")}</div>
            <div className="text-xl font-semibold text-gray-900 tabular-nums">
              {llmMetrics && llmMetrics.p50ContextLength != null && llmMetrics.p95ContextLength != null
                ? `${formatTokens(llmMetrics.p50ContextLength)} / ${formatTokens(llmMetrics.p95ContextLength)}`
                : "—"}
            </div>
          </div>
          <div className="border border-gray-100 rounded-lg px-4 py-3">
            <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-1">{i18nT("auto.components.settings.AdminUsagePanel.llm_cache_hit_rate")}</div>
            <div className="text-xl font-semibold text-gray-900 tabular-nums">
              {llmMetrics ? `${(llmMetrics.cacheHitRate * 100).toFixed(1)}%` : "—"}
            </div>
          </div>
        </div>
      </div>

      {/* Tag Treemap */}
      <div className="bg-white border border-gray-200 rounded-lg p-4">
        <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider mb-3">{i18nT("auto.components.settings.AdminUsagePanel.focus_areas")}</div>
        <TagTreemap items={treemapItems} />
        <div className="mt-3 flex flex-wrap gap-2">
          {treemapItems.slice(0, 8).map((it, i) => (
            <span key={it.tag} className="inline-flex items-center gap-1 text-[10px] text-gray-600">
              <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: TAG_COLORS[i % TAG_COLORS.length] }} />
              #{it.tag}
            </span>
          ))}
        </div>
      </div>

      {/* Member table */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <table className="w-full">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50/50">
              <th className="w-6" />
              <th className="text-left px-4 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{i18nT("auto.components.settings.AdminUsagePanel.member")}</th>
              <th className="text-right px-3 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider cursor-pointer select-none" onClick={() => toggleSort("total")}>
                <span className="inline-flex items-center gap-1">{i18nT("auto.components.settings.AdminUsagePanel.total")}<SortIcon field="total" /></span>
              </th>
              <th className="text-right px-3 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider cursor-pointer select-none" onClick={() => toggleSort("input")}>
                <span className="inline-flex items-center gap-1">{i18nT("auto.components.settings.AdminUsagePanel.input")}<SortIcon field="input" /></span>
              </th>
              <th className="text-right px-3 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider cursor-pointer select-none" onClick={() => toggleSort("output")}>
                <span className="inline-flex items-center gap-1">{i18nT("auto.components.settings.AdminUsagePanel.output")}<SortIcon field="output" /></span>
              </th>
              <th className="text-right px-3 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider cursor-pointer select-none" onClick={() => toggleSort("loops")}>
                <span className="inline-flex items-center gap-1">{i18nT("auto.components.settings.AdminUsagePanel.loops")}<SortIcon field="loops" /></span>
              </th>
              <th className="text-right px-3 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">%</th>
              <th className="text-left px-3 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{i18nT("auto.components.settings.AdminUsagePanel.tags")}</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((m) => {
              const isExpanded = expanded.has(m.userId)
              const tagEntries = Object.entries(m.tags).sort((a, b) => b[1] - a[1])
              const tagTotal = tagEntries.reduce((s, [, v]) => s + v, 0)

              return (
                <Fragment key={m.userId}>
                  <tr
                    className="border-b border-gray-100 hover:bg-gray-50/50 transition-colors cursor-pointer"
                    onClick={() => toggleExpand(m.userId)}
                  >
                    <td className="pl-3 py-2.5 text-gray-400">
                      {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <div className="w-6 h-6 rounded-full bg-gray-200 text-gray-600 font-semibold flex items-center justify-center text-[10px] shrink-0">
                          {(m.userId[0] ?? "?").toUpperCase()}
                        </div>
                        <span className="text-[12px] text-gray-800 font-medium">{m.userId}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right text-[12px] text-gray-900 font-medium tabular-nums">{formatTokens(m.totalTokens)}</td>
                    <td className="px-3 py-2.5 text-right text-[12px] text-blue-600 tabular-nums">{formatTokens(m.inputTokens)}</td>
                    <td className="px-3 py-2.5 text-right text-[12px] text-green-600 tabular-nums">{formatTokens(m.outputTokens)}</td>
                    <td className="px-3 py-2.5 text-right text-[12px] text-gray-600 tabular-nums">{m.loopCount}</td>
                    <td className="px-3 py-2.5 text-right text-[11px] text-gray-400 tabular-nums">
                      {grandTotal > 0 ? ((m.totalTokens / grandTotal) * 100).toFixed(1) : 0}%
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex gap-1 flex-wrap">
                        {tagEntries.slice(0, 3).map(([tag], i) => (
                          <span key={tag} className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-medium text-white" style={{ backgroundColor: TAG_COLORS[i % TAG_COLORS.length] }}>
                            {tag}
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr className="bg-gray-50/30">
                      <td colSpan={8} className="px-8 py-4">
                        <div className="grid grid-cols-2 gap-6">
                          <div>
                            <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-2">{i18nT("auto.components.settings.AdminUsagePanel.tag_breakdown")}</div>
                            <div className="space-y-1.5">
                              {tagEntries.slice(0, 10).map(([tag, count], i) => (
                                <div key={tag} className="flex items-center gap-2">
                                  <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: TAG_COLORS[i % TAG_COLORS.length] }} />
                                  <span className="text-[11px] text-gray-700 flex-1">#{tag}</span>
                                  <span className="text-[10px] text-gray-400 tabular-nums">{count}</span>
                                  <span className="text-[10px] text-gray-300 tabular-nums">{tagTotal > 0 ? ((count / tagTotal) * 100).toFixed(0) : 0}%</span>
                                </div>
                              ))}
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-gray-400 uppercase tracking-wider mb-2">{i18nT("auto.components.settings.AdminUsagePanel.top_loops")}</div>
                            <div className="space-y-1.5">
                              {m.loops
                                .sort((a, b) => (b.tokens.input + b.tokens.output) - (a.tokens.input + a.tokens.output))
                                .slice(0, 10)
                                .map(loop => {
                                  const lt = loop.tokens.input + loop.tokens.output + loop.tokens.cacheRead + loop.tokens.cacheCreation
                                  return (
                                    <div key={loop.loopId} className="flex items-center gap-2">
                                      <span className="text-[11px] text-gray-700 truncate flex-1">{loop.title}</span>
                                      <span className="text-[10px] text-gray-400 tabular-nums shrink-0">{formatTokens(lt)}</span>
                                    </div>
                                  )
                                })}
                              {m.loops.length > 10 && (
                                <div className="text-[10px] text-gray-400 italic">...and {m.loops.length - 10} more</div>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
            {sorted.length === 0 && (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-[12px] text-gray-400 italic">{i18nT("auto.components.settings.AdminUsagePanel.no_member_usage_data_for_this_time_range")}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
