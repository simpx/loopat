import { useState, useEffect, useMemo, Fragment, type ReactNode } from "react"
import { ChevronDown, ChevronRight, ArrowUpDown, ArrowUp, ArrowDown } from "lucide-react"
import { getMemberTokenUsage, getUsageStats, type MemberTokenUsage, type UsageStats } from "@/api"
import { useTranslation } from "react-i18next"

type TimeRange = "today" | "7d" | "30d" | "all"
type SortField = "total" | "input" | "output" | "loops"
type SortDir = "asc" | "desc"

const TAG_COLORS = ["#6366f1", "#10b981", "#8b5cf6", "#3b82f6", "#14b8a6", "#ec4899", "#f59e0b", "#ef4444"]

const TIME_RANGES: { id: TimeRange; labelKey: string }[] = [
  { id: "today", labelKey: "timeRange.today" },
  { id: "7d", labelKey: "timeRange.7d" },
  { id: "30d", labelKey: "timeRange.30d" },
  { id: "all", labelKey: "timeRange.all" },
]

function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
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
  const [timeRange, setTimeRange] = useState<TimeRange>("30d")
  const [sortField, setSortField] = useState<SortField>("total")
  const [sortDir, setSortDir] = useState<SortDir>("desc")
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  useEffect(() => {
    getMemberTokenUsage().then(r => setMemberUsage(r.members)).finally(() => setLoading(false))
  }, [])

  const filtered = useMemo(() => {
    const now = Date.now()
    const cutoff = timeRange === "today" ? now - 86400000
      : timeRange === "7d" ? now - 7 * 86400000
      : timeRange === "30d" ? now - 30 * 86400000
      : 0

    if (cutoff === 0) return memberUsage

    return memberUsage.map(m => {
      const loops = m.loops.filter(l => l.lastModified >= cutoff)
      if (loops.length === 0) return null
      const inputTokens = loops.reduce((s, l) => s + l.tokens.input, 0)
      const outputTokens = loops.reduce((s, l) => s + l.tokens.output, 0)
      const totalTokens = loops.reduce((s, l) => s + l.tokens.input + l.tokens.output + l.tokens.cacheRead + l.tokens.cacheCreation, 0)
      const tags: Record<string, number> = {}
      for (const l of loops) for (const t of l.tags) tags[t] = (tags[t] ?? 0) + 1
      return { ...m, loops, loopCount: loops.length, inputTokens, outputTokens, totalTokens, tags }
    }).filter(Boolean) as MemberTokenUsage[]
  }, [memberUsage, timeRange])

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
      {/* Time range filter */}
      <div className="flex items-center gap-0.5">
        {TIME_RANGES.map(tr => (
          <button
            key={tr.id}
            type="button"
            onClick={() => setTimeRange(tr.id)}
            className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors ${
              timeRange === tr.id
                ? "bg-white border border-gray-200 text-gray-900 shadow-sm"
                : "text-gray-500 hover:text-gray-700"
            }`}
          >
            {i18nT(tr.labelKey)}
          </button>
        ))}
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

      {/* Tool / skill / MCP usage (from /api/admin/usage-stats). */}
      <ToolSkillUsageSection timeRange={timeRange} />
    </div>
  )
}

function timeRangeSince(tr: TimeRange): number | undefined {
  const now = Date.now()
  if (tr === "today") return now - 86400000
  if (tr === "7d") return now - 7 * 86400000
  if (tr === "30d") return now - 30 * 86400000
  return undefined
}

function CountRows({ data, empty }: { data: Record<string, number>; empty: string }) {
  const rows = Object.entries(data).sort((a, b) => b[1] - a[1])
  const max = rows.length ? rows[0][1] : 0
  if (rows.length === 0) return <div className="px-3 py-3 text-[12px] text-gray-400 italic">{empty}</div>
  return (
    <div className="divide-y divide-gray-100">
      {rows.map(([name, count]) => (
        <div key={name} className="px-3 py-1.5 flex items-center gap-2">
          <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0" title={name}>{name}</span>
          <div className="w-20 h-1.5 bg-gray-100 rounded overflow-hidden shrink-0">
            <div className="h-full bg-gray-600" style={{ width: max ? `${(count / max) * 100}%` : "0%" }} />
          </div>
          <span className="text-[12px] tabular-nums text-gray-900 w-12 text-right shrink-0">{count}</span>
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

/** Tool / skill / MCP usage, scanned from each loop's message log. Shares the
 *  panel's time range; refetches when it changes. */
function ToolSkillUsageSection({ timeRange }: { timeRange: TimeRange }) {
  const [stats, setStats] = useState<UsageStats | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    setLoading(true)
    getUsageStats({ since: timeRangeSince(timeRange) })
      .then((r) => { if (alive) setStats(r) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [timeRange])

  const skillsByModule = useMemo(() => {
    const m: Record<string, { name: string; count: number }[]> = {}
    for (const s of stats?.skills ?? []) (m[s.module] ??= []).push({ name: s.name, count: s.count })
    return m
  }, [stats])

  return (
    <div className="pt-4 mt-2 border-t border-gray-200 space-y-3">
      <div className="flex items-baseline justify-between">
        <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider">工具 / 技能 / MCP 用量</div>
        {stats && <span className="text-[11px] text-gray-400">扫描 {stats.loopsScanned} loop · {stats.toolCalls} 次调用</span>}
      </div>
      {loading && !stats ? (
        <div className="text-[12px] text-gray-400 py-4 text-center">加载工具/技能用量…</div>
      ) : !stats ? (
        <div className="text-[12px] text-red-500 py-2">加载失败（需要 admin 权限）</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <Card title="内置工具" sub={`${Object.keys(stats.tools).length} 项`}>
            <CountRows data={stats.tools} empty="窗口内无工具调用" />
          </Card>
          <Card title="MCP（按 server）" sub={`${Object.keys(stats.mcpByServer).length} 个`}>
            <CountRows data={stats.mcpByServer} empty="窗口内无 MCP 调用" />
          </Card>
          <Card title="各模块技能用量" sub={`${stats.skills.length} 个被调用`}>
            {stats.skills.length === 0 ? (
              <div className="px-3 py-3 text-[12px] text-gray-400 italic">窗口内无技能调用</div>
            ) : (
              Object.entries(skillsByModule)
                .sort((a, b) => b[1].reduce((s, x) => s + x.count, 0) - a[1].reduce((s, x) => s + x.count, 0))
                .map(([mod, items]) => (
                  <div key={mod} className="border-b border-gray-100 last:border-0">
                    <div className="px-3 py-1.5 bg-gray-50/60 text-[11px] font-medium text-gray-500">{mod} · 合计 {items.reduce((s, x) => s + x.count, 0)}</div>
                    {items.sort((a, b) => b.count - a.count).map((it) => (
                      <div key={it.name} className="px-3 py-1.5 flex items-center gap-2">
                        <span className="text-[12px] text-gray-700 font-mono truncate flex-1 min-w-0">{it.name}</span>
                        <span className="text-[12px] tabular-nums text-gray-900 w-12 text-right">{it.count}</span>
                      </div>
                    ))}
                  </div>
                ))
            )}
          </Card>
          <Card title="未使用的技能" sub={`${stats.unusedSkills.length} 个`}>
            {stats.unusedSkills.length === 0 ? (
              <div className="px-3 py-3 text-[12px] text-gray-400 italic">无（或未定义任何技能）</div>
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
