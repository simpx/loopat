/**
 * Scheduled tasks (定时任务): list / create / enable / run / delete.
 * A task fires a prompt on a schedule — into a fresh loop (a recurring job) or,
 * if a loopId is given, continuing an existing loop.
 */
import { useEffect, useState } from "react"
import {
  listSchedules, createSchedule, updateSchedule, deleteSchedule, runScheduleNow,
  type ScheduledTask, type Schedule,
} from "../../api"

function describe(s: Schedule): string {
  if (s.kind === "once") return `一次性 · ${new Date(s.at).toLocaleString()}`
  if (s.kind === "interval") return `每 ${s.everyMinutes} 分钟`
  if (s.kind === "daily") return `每天 ${s.time}${s.days && s.days.length ? ` (周${s.days.join(",")})` : ""}`
  if (s.kind === "cron") return `cron: ${s.expr}`
  return ""
}

export function SchedulesSection() {
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [showNew, setShowNew] = useState(false)
  const load = () => listSchedules().then(setTasks)
  useEffect(() => { load() }, [])

  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-3 space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-[13px] font-medium text-gray-800">定时任务 / Scheduled tasks</div>
        <button onClick={() => setShowNew((v) => !v)} className="text-[12px] px-2.5 h-7 rounded bg-gray-900 text-white hover:bg-gray-700">
          {showNew ? "取消" : "+ 新建"}
        </button>
      </div>
      <p className="text-[11px] text-gray-500 leading-relaxed">
        按计划自动在 loop 里跑一个 prompt——可新建独立 loop（周期作业）或续跑指定 loop。无人值守、bypassPermissions。
      </p>

      {showNew && <NewTaskForm onCreated={() => { setShowNew(false); load() }} />}

      {tasks.length === 0 ? (
        <div className="text-[11px] text-gray-400 italic">还没有定时任务</div>
      ) : (
        <div className="space-y-1.5">
          {tasks.map((t) => <TaskRow key={t.id} task={t} onChanged={load} />)}
        </div>
      )}
    </div>
  )
}

function NewTaskForm({ onCreated }: { onCreated: () => void }) {
  const [label, setLabel] = useState("")
  const [prompt, setPrompt] = useState("")
  const [loopId, setLoopId] = useState("")
  const [kind, setKind] = useState<Schedule["kind"]>("interval")
  const [at, setAt] = useState("")
  const [everyMinutes, setEvery] = useState(60)
  const [time, setTime] = useState("09:00")
  const [expr, setExpr] = useState("0 9 * * *")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const buildSchedule = (): Schedule => {
    if (kind === "once") return { kind, at: at ? new Date(at).toISOString() : new Date(Date.now() + 60000).toISOString() }
    if (kind === "interval") return { kind, everyMinutes }
    if (kind === "daily") return { kind, time }
    return { kind: "cron", expr }
  }
  const submit = async () => {
    if (!prompt.trim() || busy) return
    setBusy(true); setErr(null)
    const r = await createSchedule({ label: label.trim() || undefined, prompt: prompt.trim(), loopId: loopId.trim() || undefined, schedule: buildSchedule() })
    setBusy(false)
    if (!r.ok) { setErr(r.error ?? "创建失败"); return }
    onCreated()
  }

  return (
    <div className="rounded border border-gray-200 p-2.5 space-y-2">
      <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="名称（可选）"
        className="w-full h-7 px-2 rounded border border-gray-200 text-[12px] focus:outline-none focus:border-gray-400" />
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="到点要跑的 prompt（必填）" rows={2}
        className="w-full px-2 py-1 rounded border border-gray-200 text-[12px] resize-none focus:outline-none focus:border-gray-400" />
      <input value={loopId} onChange={(e) => setLoopId(e.target.value)} placeholder="目标 loopId（留空=每次新建 loop）"
        className="w-full h-7 px-2 rounded border border-gray-200 text-[11px] font-mono focus:outline-none focus:border-gray-400" />
      <div className="flex items-center gap-2 flex-wrap">
        <select value={kind} onChange={(e) => setKind(e.target.value as Schedule["kind"])}
          className="text-[12px] h-7 px-1.5 rounded border border-gray-200">
          <option value="interval">每隔</option>
          <option value="daily">每天</option>
          <option value="cron">cron</option>
          <option value="once">一次性</option>
        </select>
        {kind === "interval" && (
          <span className="flex items-center gap-1 text-[12px]">
            每 <input type="number" min={1} value={everyMinutes} onChange={(e) => setEvery(parseInt(e.target.value) || 1)} className="w-16 h-7 px-1.5 rounded border border-gray-200 text-[12px]" /> 分钟
          </span>
        )}
        {kind === "daily" && (
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="h-7 px-1.5 rounded border border-gray-200 text-[12px]" />
        )}
        {kind === "cron" && (
          <input value={expr} onChange={(e) => setExpr(e.target.value)} placeholder="min hour dom mon dow" className="flex-1 h-7 px-2 rounded border border-gray-200 text-[12px] font-mono" />
        )}
        {kind === "once" && (
          <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className="h-7 px-1.5 rounded border border-gray-200 text-[12px]" />
        )}
      </div>
      {err && <div className="text-[11px] text-red-600 break-all">{err}</div>}
      <div className="flex justify-end">
        <button onClick={submit} disabled={!prompt.trim() || busy} className="text-[12px] px-3 h-7 rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40">
          {busy ? "..." : "创建"}
        </button>
      </div>
    </div>
  )
}

function TaskRow({ task, onChanged }: { task: ScheduledTask; onChanged: () => void }) {
  const [busy, setBusy] = useState(false)
  const toggle = async () => { setBusy(true); await updateSchedule(task.id, { enabled: !task.enabled }); setBusy(false); onChanged() }
  const run = async () => { setBusy(true); await runScheduleNow(task.id); setBusy(false); onChanged() }
  const remove = async () => { if (!confirm(`删除定时任务「${task.label}」?`)) return; setBusy(true); await deleteSchedule(task.id); setBusy(false); onChanged() }

  return (
    <div className="rounded border border-gray-200 px-2.5 py-2 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 min-w-0">
          <span className={`inline-block w-1.5 h-1.5 rounded-full ${task.enabled ? "bg-green-500" : "bg-gray-300"}`} />
          <span className="text-[12px] font-medium text-gray-700 shrink-0">{task.label}</span>
          <span className="text-[11px] text-gray-400 truncate">{describe(task.schedule)}{task.loopId ? " · 续跑指定 loop" : " · 新建 loop"}</span>
        </span>
        <span className="flex items-center gap-2 shrink-0 text-[11px]">
          <button onClick={run} disabled={busy} className="text-gray-600 hover:text-gray-900">run now</button>
          <button onClick={toggle} disabled={busy} className="text-gray-600 hover:text-gray-900">{task.enabled ? "停用" : "启用"}</button>
          <button onClick={remove} disabled={busy} className="text-red-600 hover:text-red-700">删除</button>
        </span>
      </div>
      <div className="text-[11px] text-gray-500 truncate">› {task.prompt}</div>
      <div className="text-[10px] text-gray-400 flex gap-3 flex-wrap">
        {task.nextRunAt && task.enabled && <span>下次 {new Date(task.nextRunAt).toLocaleString()}</span>}
        {task.lastRunAt && <span>上次 {new Date(task.lastRunAt).toLocaleString()}{task.lastError ? ` · 失败:${task.lastError}` : " · ok"}</span>}
      </div>
    </div>
  )
}
