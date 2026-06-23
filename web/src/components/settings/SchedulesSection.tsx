/**
 * Scheduled tasks (定时任务): list / create / edit / enable / run / delete.
 * A task fires a prompt on a schedule — into a fresh loop (a recurring job) or,
 * if a loopId is given, continuing an existing loop.
 */
import { useEffect, useState } from "react"
import {
  listSchedules, createSchedule, updateSchedule, deleteSchedule, runScheduleNow,
  type ScheduledTask, type Schedule,
} from "../../api"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"

function describe(s: Schedule, i18nT: TFunction): string {
  if (s.kind === "once") return `${i18nT("auto.components.settings.SchedulesSection.一次性")} · ${new Date(s.at).toLocaleString()}`
  if (s.kind === "interval") return `${i18nT("auto.components.settings.SchedulesSection.每")} ${s.everyMinutes} ${i18nT("auto.components.settings.SchedulesSection.分钟")}`
  if (s.kind === "daily") return `${i18nT("auto.components.settings.SchedulesSection.每天")} ${s.time}${s.days && s.days.length ? ` (${i18nT("auto.components.settings.SchedulesSection.周")}${s.days.join(",")})` : ""}`
  if (s.kind === "cron") return `cron: ${s.expr}`
  return ""
}

// ISO timestamp → datetime-local input value ("YYYY-MM-DDTHH:MM" in local tz)
function isoToLocalInput(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function SchedulesSection() {
  const { t: i18nT } = useTranslation()
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [showNew, setShowNew] = useState(false)
  const load = () => listSchedules().then(setTasks)
  useEffect(() => { load() }, [])

  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-3 space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-[13px] font-medium text-gray-800">{i18nT("auto.components.settings.SchedulesSection.定时任务_scheduled_tasks")}</div>
        <button onClick={() => setShowNew((v) => !v)} className="text-[12px] px-2.5 h-7 rounded bg-gray-900 text-white hover:bg-gray-700">
          {showNew ? i18nT("auto.components.settings.SchedulesSection.取消") : i18nT("auto.components.settings.SchedulesSection.新建")}
        </button>
      </div>
      <p className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.settings.SchedulesSection.按计划自动在_loop_里跑一个_prompt_可新建独立_loop_周期作业_或")}</p>

      {showNew && <TaskForm onDone={() => { setShowNew(false); load() }} onCancel={() => setShowNew(false)} />}

      {tasks.length === 0 ? (
        <div className="text-[11px] text-gray-400 italic">{i18nT("auto.components.settings.SchedulesSection.还没有定时任务")}</div>
      ) : (
        <div className="space-y-1.5">
          {tasks.map((t) => <TaskRow key={t.id} task={t} onChanged={load} />)}
        </div>
      )}
    </div>
  )
}

/**
 * Create+edit form. When `initial` is provided, runs in edit mode (calls
 * updateSchedule, hides the loopId input — switching targets mid-life is an
 * edge case with backend clear-semantics quirks; route through API for that).
 */
function TaskForm({ initial, onDone, onCancel }: { initial?: ScheduledTask; onDone: () => void; onCancel?: () => void }) {
  const { t: i18nT } = useTranslation()
  const editing = !!initial
  const [label, setLabel] = useState(initial?.label ?? "")
  const [prompt, setPrompt] = useState(initial?.prompt ?? "")
  const [loopId, setLoopId] = useState(initial?.loopId ?? "")
  const [kind, setKind] = useState<Schedule["kind"]>(initial?.schedule.kind ?? "interval")
  const [at, setAt] = useState(initial?.schedule.kind === "once" ? isoToLocalInput(initial.schedule.at) : "")
  const [everyMinutes, setEvery] = useState(initial?.schedule.kind === "interval" ? initial.schedule.everyMinutes : 60)
  const [time, setTime] = useState(initial?.schedule.kind === "daily" ? initial.schedule.time : "09:00")
  const [expr, setExpr] = useState(initial?.schedule.kind === "cron" ? initial.schedule.expr : "0 9 * * *")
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
    const r = editing
      ? await updateSchedule(initial!.id, { label: label.trim() || undefined, prompt: prompt.trim(), schedule: buildSchedule() })
      : await createSchedule({ label: label.trim() || undefined, prompt: prompt.trim(), loopId: loopId.trim() || undefined, schedule: buildSchedule() })
    setBusy(false)
    if (!r.ok) {
      setErr(r.error ?? (editing ? i18nT("auto.components.settings.SchedulesSection.保存失败") : i18nT("auto.components.settings.SchedulesSection.创建失败")))
      return
    }
    onDone()
  }

  return (
    <div className="rounded border border-gray-200 p-2.5 space-y-2">
      <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={i18nT("auto.components.settings.SchedulesSection.名称_可选")}
        className="w-full h-7 px-2 rounded border border-gray-200 text-[12px] focus:outline-none focus:border-gray-400" />
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={i18nT("auto.components.settings.SchedulesSection.到点要跑的_prompt_必填")} rows={editing ? 6 : 2}
        className="w-full px-2 py-1 rounded border border-gray-200 text-[12px] resize-y focus:outline-none focus:border-gray-400" />
      {editing ? (
        <div className="text-[11px] text-gray-400">
          {initial!.loopId ? <>{i18nT("auto.components.settings.SchedulesSection.续跑_loop")}<span className="font-mono">{initial!.loopId.slice(0, 8)}</span>{i18nT("auto.components.settings.SchedulesSection.编辑模式下不可改_如需更换请删除后重建")}</> : i18nT("auto.components.settings.SchedulesSection.每次新建_loop")}
        </div>
      ) : (
        <input value={loopId} onChange={(e) => setLoopId(e.target.value)} placeholder={i18nT("auto.components.settings.SchedulesSection.目标_loopid_留空_每次新建_loop")}
          className="w-full h-7 px-2 rounded border border-gray-200 text-[11px] font-mono focus:outline-none focus:border-gray-400" />
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <select value={kind} onChange={(e) => setKind(e.target.value as Schedule["kind"])}
          className="text-[12px] h-7 px-1.5 rounded border border-gray-200">
          <option value="interval">{i18nT("auto.components.settings.SchedulesSection.每隔")}</option>
          <option value="daily">{i18nT("auto.components.settings.SchedulesSection.每天")}</option>
          <option value="cron">cron</option>
          <option value="once">{i18nT("auto.components.settings.SchedulesSection.一次性")}</option>
        </select>
        {kind === "interval" && (
          <span className="flex items-center gap-1 text-[12px]">
            {i18nT("auto.components.settings.SchedulesSection.每")} <input type="number" min={1} value={everyMinutes} onChange={(e) => setEvery(parseInt(e.target.value) || 1)} className="w-16 h-7 px-1.5 rounded border border-gray-200 text-[12px]" />{i18nT("auto.components.settings.SchedulesSection.分钟")}</span>
        )}
        {kind === "daily" && (
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="h-7 px-1.5 rounded border border-gray-200 text-[12px]" />
        )}
        {kind === "cron" && (
          <input value={expr} onChange={(e) => setExpr(e.target.value)} placeholder={i18nT("auto.components.settings.SchedulesSection.min_hour_dom_mon_dow")} className="flex-1 h-7 px-2 rounded border border-gray-200 text-[12px] font-mono" />
        )}
        {kind === "once" && (
          <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className="h-7 px-1.5 rounded border border-gray-200 text-[12px]" />
        )}
      </div>
      {err && <div className="text-[11px] text-red-600 break-all">{err}</div>}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <button onClick={onCancel} disabled={busy} className="text-[12px] px-3 h-7 rounded border border-gray-200 text-gray-600 hover:bg-gray-50">{i18nT("auto.components.settings.SchedulesSection.取消")}</button>
        )}
        <button onClick={submit} disabled={!prompt.trim() || busy} className="text-[12px] px-3 h-7 rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40">
          {busy ? "..." : editing ? i18nT("auto.components.settings.SchedulesSection.保存") : i18nT("auto.components.settings.SchedulesSection.创建")}
        </button>
      </div>
    </div>
  )
}

function TaskRow({ task, onChanged }: { task: ScheduledTask; onChanged: () => void }) {
  const { t: i18nT } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const toggle = async () => { setBusy(true); await updateSchedule(task.id, { enabled: !task.enabled }); setBusy(false); onChanged() }
  const run = async () => { setBusy(true); await runScheduleNow(task.id); setBusy(false); onChanged() }
  const remove = async () => { if (!confirm(i18nT("auto.components.settings.SchedulesSection.删除定时任务", { label: task.label }))) return; setBusy(true); await deleteSchedule(task.id); setBusy(false); onChanged() }

  return (
    <div className="rounded border border-gray-200 px-2.5 py-2 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 min-w-0">
          <span className={`inline-block w-1.5 h-1.5 rounded-full ${task.enabled ? "bg-green-500" : "bg-gray-300"}`} />
          <span className="text-[12px] font-medium text-gray-700 shrink-0">{task.label}</span>
          <span className="text-[11px] text-gray-400 truncate">{describe(task.schedule, i18nT)}{task.loopId ? i18nT("auto.components.settings.SchedulesSection.续跑指定_loop") : i18nT("auto.components.settings.SchedulesSection.新建_loop")}</span>
        </span>
        <span className="flex items-center gap-2 shrink-0 text-[11px]">
          <button onClick={run} disabled={busy} className="text-gray-600 hover:text-gray-900">{i18nT("auto.components.settings.SchedulesSection.run_now")}</button>
          <button onClick={() => setEditing((v) => !v)} disabled={busy} className="text-gray-600 hover:text-gray-900">{editing ? i18nT("auto.components.settings.SchedulesSection.收起") : i18nT("auto.components.settings.SchedulesSection.编辑")}</button>
          <button onClick={toggle} disabled={busy} className="text-gray-600 hover:text-gray-900">{task.enabled ? i18nT("auto.components.settings.SchedulesSection.停用") : i18nT("auto.components.settings.SchedulesSection.启用")}</button>
          <button onClick={remove} disabled={busy} className="text-red-600 hover:text-red-700">{i18nT("auto.components.settings.SchedulesSection.删除")}</button>
        </span>
      </div>
      {!editing && <div className="text-[11px] text-gray-500 truncate">› {task.prompt}</div>}
      <div className="text-[10px] text-gray-400 flex gap-3 flex-wrap">
        {task.nextRunAt && task.enabled && <span>{i18nT("auto.components.settings.SchedulesSection.下次")}{new Date(task.nextRunAt).toLocaleString()}</span>}
        {task.lastRunAt && <span>{i18nT("auto.components.settings.SchedulesSection.上次")}{new Date(task.lastRunAt).toLocaleString()}{task.lastError ? ` · ${i18nT("auto.components.settings.SchedulesSection.失败")}: ${task.lastError}` : i18nT("auto.components.settings.SchedulesSection.ok")}</span>}
      </div>
      {editing && (
        <div className="pt-1">
          <TaskForm initial={task} onDone={() => { setEditing(false); onChanged() }} onCancel={() => setEditing(false)} />
        </div>
      )}
    </div>
  )
}
