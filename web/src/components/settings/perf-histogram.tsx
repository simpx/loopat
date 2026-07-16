/**
 * Duration distribution histogram (SVG) — shared by tool-perf and latency views.
 *
 * PerfHistogram: inline (no modal wrapper), accepts custom bins.
 * PerfDistModal: modal wrapper around PerfHistogram (for click-through from
 * tool-perf list rows).
 *
 * Default 10 bins for TTFT/tool-duration (0-50ms ... 10s+).
 * TTLT_BINS: wider span for turn-level TTLT (0-500ms ... 30min+).
 * Click any bar to drill down into 10 equal sub-bins.
 */
import { useState } from "react"

export type Bin = { label: string; min: number; max: number }

export const DEFAULT_BINS: Bin[] = [
  { label: "0-50ms", min: 0, max: 50 },
  { label: "50-100ms", min: 50, max: 100 },
  { label: "100-200ms", min: 100, max: 200 },
  { label: "200-500ms", min: 200, max: 500 },
  { label: "500ms-1s", min: 500, max: 1000 },
  { label: "1-2s", min: 1000, max: 2000 },
  { label: "2-3s", min: 2000, max: 3000 },
  { label: "3-5s", min: 3000, max: 5000 },
  { label: "5-10s", min: 5000, max: 10000 },
  { label: "10s+", min: 10000, max: Infinity },
]

/** Wider bins for TTLT (turn-level, may have long tasks up to 30min+). */
export const TTLT_BINS: Bin[] = [
  { label: "0-500ms", min: 0, max: 500 },
  { label: "500ms-1s", min: 500, max: 1000 },
  { label: "1-5s", min: 1000, max: 5000 },
  { label: "5-10s", min: 5000, max: 10000 },
  { label: "10-30s", min: 10000, max: 30000 },
  { label: "30-60s", min: 30000, max: 60000 },
  { label: "1-3min", min: 60000, max: 180000 },
  { label: "3-10min", min: 180000, max: 600000 },
  { label: "10-30min", min: 600000, max: 1800000 },
  { label: "30min+", min: 1800000, max: Infinity },
]

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return "—"
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}min`
}

/** Drill down: split one bin into 10 equal sub-bins. For open-ended bins
 *  (max=Infinity), use fixed wider sub-bins based on the bin's min value. */
export function drillDown(bin: Bin): Bin[] {
  if (bin.max === Infinity) {
    if (bin.min >= 1800000) {  // 30min+ → 30min-1h / ... / 7d+
      return [
        { label: "30min-1h", min: 1800000, max: 3600000 },
        { label: "1-2h", min: 3600000, max: 7200000 },
        { label: "2-4h", min: 7200000, max: 14400000 },
        { label: "4-8h", min: 14400000, max: 28800000 },
        { label: "8-12h", min: 28800000, max: 43200000 },
        { label: "12h-1d", min: 43200000, max: 86400000 },
        { label: "1-2d", min: 86400000, max: 172800000 },
        { label: "2-7d", min: 172800000, max: 604800000 },
        { label: "7-30d", min: 604800000, max: 2592000000 },
        { label: "30d+", min: 2592000000, max: Infinity },
      ]
    }
    // 10s+ (default)
    return [
      { label: "10-20s", min: 10000, max: 20000 },
      { label: "20-40s", min: 20000, max: 40000 },
      { label: "40-60s", min: 40000, max: 60000 },
      { label: "1-2min", min: 60000, max: 120000 },
      { label: "2-5min", min: 120000, max: 300000 },
      { label: "5-10min", min: 300000, max: 600000 },
      { label: "10-30min", min: 600000, max: 1800000 },
      { label: "30min-1h", min: 1800000, max: 3600000 },
      { label: "1-6h", min: 3600000, max: 21600000 },
      { label: "6h+", min: 21600000, max: Infinity },
    ]
  }
  const step = (bin.max - bin.min) / 10
  return Array.from({ length: 10 }, (_, i) => {
    const lo = bin.min + i * step
    const hi = bin.min + (i + 1) * step
    return { label: `${fmtMs(lo)}-${fmtMs(hi)}`, min: lo, max: hi }
  })
}

export function rateBarColor(rate: number | undefined): string {
  if (rate == null || Number.isNaN(rate)) return "bg-gray-400"
  if (rate >= 0.95) return "bg-emerald-500"
  if (rate >= 0.8) return "bg-amber-500"
  return "bg-red-500"
}

export type PerfLookup = Record<string, { count: number; successRate: number; p50: number | null; p95: number | null; successCount: number }>

/** Inline histogram (no modal wrapper). Accepts custom bins. */
export function PerfHistogram({ name, durations, count, successCount, bins: customBins }: {
  name: string
  durations: number[]
  count: number
  successCount: number
  bins?: Bin[]
}) {
  const [drillIdx, setDrillIdx] = useState<number | null>(null)
  const baseBins = customBins ?? DEFAULT_BINS
  const bins = drillIdx != null ? drillDown(baseBins[drillIdx]) : baseBins
  const counts = bins.map((b) => durations.filter((d) => d >= b.min && d < b.max).length)
  const total = durations.length
  const maxCount = Math.max(...counts, 1)
  const W = 820, padL = 40, padR = 20, padB = 35, padT = 20, barW = 62, gap = 10
  const plotW = W - padL - padR
  const plotH = 280
  const H = padT + plotH + padB
  const sorted = [...durations].sort((a, b) => a - b)
  const p50 = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : null
  const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : null
  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-[13px] font-medium text-gray-800">{name}</span>
      </div>
      <div className="text-[11px] text-gray-500 mb-3 flex gap-4">
        <span>samples {total}</span>
        <span>P50 {fmtMs(p50)}</span>
        <span>P95 {fmtMs(p95)}</span>
      </div>
      {total === 0 ? (
        <div className="text-[12px] text-gray-400 italic py-8 px-12">No data available</div>
      ) : (
        <svg width="100%" viewBox={`0 0 ${W} ${H}`} className="block max-w-full" preserveAspectRatio="xMidYMid meet">
          <text x={2} y={padT + 4} className="text-[10px] fill-gray-400">share</text>
          {bins.map((b, i) => {
            const pct = total ? counts[i] / total : 0
            const barH = (counts[i] / maxCount) * plotH
            const x = padL + i * (barW + gap)
            const y = padT + plotH - barH
            return (
              <g key={b.label} className="cursor-pointer" onClick={() => setDrillIdx(drillIdx == null ? i : null)}>
                <rect x={x} y={y} width={barW} height={barH} fill={drillIdx == null ? "#4b5563" : "#6b7280"} rx={2} />
                <text x={x + barW / 2} y={y - 3} textAnchor="middle" className="text-[11px] fill-gray-700">{counts[i]} ({(pct * 100).toFixed(0)}%)</text>
                <text x={x} y={padT + plotH + 18} textAnchor="middle" className="text-[12px] fill-gray-600">{fmtMs(b.min)}</text>
                {i === bins.length - 1 && (
                  <text x={x + barW} y={padT + plotH + 18} textAnchor="middle" className="text-[12px] fill-gray-600">{b.max === Infinity ? b.label : fmtMs(b.max)}</text>
                )}
                <line x1={x} y1={padT + plotH} x2={x} y2={padT + plotH + 4} stroke="#9ca3af" />
                {i === bins.length - 1 && (
                  <line x1={x + barW} y1={padT + plotH} x2={x + barW} y2={padT + plotH + 4} stroke="#9ca3af" />
                )}
              </g>
            )
          })}
          <line x1={padL} y1={padT + plotH} x2={padL + plotW} y2={padT + plotH} stroke="#e5e7eb" />
          <text x={padL + plotW / 2} y={H - 2} textAnchor="middle" className="text-[10px] fill-gray-400">duration</text>
        </svg>
      )}
      <div className="text-[11px] text-gray-400 mt-2 flex items-center gap-3">
        <span>X: duration | Y: share</span>
        {drillIdx != null ? (
          <button onClick={() => setDrillIdx(null)} className="text-gray-600 hover:text-gray-900 underline">← back to overview</button>
        ) : (
          <span className="text-gray-400">click a bar to drill down</span>
        )}
      </div>
    </div>
  )
}

/** Modal wrapper around PerfHistogram (for click-through from tool-perf rows). */
export function PerfDistModal({ name, durations, count, successCount, onClose, bins }: {
  name: string
  durations: number[]
  count: number
  successCount: number
  onClose: () => void
  bins?: Bin[]
}) {
  return (
    <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50" onClick={onClose}>
      <div className="bg-white rounded-lg p-4 shadow-xl w-full max-w-[1100px]" onClick={(e) => e.stopPropagation()}>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-[16px] leading-none mb-2">✕</button>
        <PerfHistogram name={name} durations={durations} count={count} successCount={successCount} bins={bins} />
      </div>
    </div>
  )
}
