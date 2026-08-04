import { useState, useEffect, useCallback } from "react"
import { useTranslation } from "react-i18next"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { Plus, Trash2, Check, AlertCircle, Copy } from "lucide-react"
import copyToClipboard from "copy-to-clipboard"

const inputClass = "w-full px-2.5 py-1.5 border border-gray-300 rounded text-[13px] outline-none bg-white focus:border-gray-900 focus:ring-1 focus:ring-gray-900 transition-colors disabled:bg-gray-50 disabled:text-gray-400"

// Generate a random password for admin-initiated resets. The server enforces
// PASSWORD_MIN_LENGTH=8 (see server/src/auth.ts validatePassword), so the old
// "123456" default was rejected and resets always failed. 16 chars from a
// look-alike-safe alphabet passes validation and is easy to copy by hand.
// Uses crypto.getRandomValues — Math.random() is not cryptographically sound.
function generateRandomPassword(length = 16): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
  const arr = new Uint32Array(length)
  crypto.getRandomValues(arr)
  let out = ""
  for (let i = 0; i < length; i++) out += chars[arr[i] % chars.length]
  return out
}

// OpenAI-compat endpoints (e.g. DashScope /compatible-mode/v1) speak the
// OpenAI Chat Completions shape, not Anthropic's Messages API — they will
// fail both the connection test and at runtime. Block client-side before
// any fetch fires. (Enterprise constraint: loopat-inner only ships Anthropic.)
const OPENAI_COMPAT_URL_RE = /\/compatible-mode\/v\d+/
import {
  listAdminUsers,
  activateAdminUser,
  setAdminUserRole,
  deleteAdminUser,
  resetAdminUserPassword,
  getWorkspaceSettings,
  updateWorkspaceSettings,
  getServeConfig,
  setServeConfig,
  testProviderConnection,
  getAdminPresets,
  normalizePresetModel,
  type AdminUser,
  type WorkspaceSettings,
  type ModelEntry,
  type ProviderPreset,
} from "@/api"

type Tab = "users" | "workspace" | "serve"

export function AdminDialog({
  open,
  onClose,
  currentUserId,
}: {
  open: boolean
  onClose: () => void
  currentUserId: string
}) {
  const { t: i18nT } = useTranslation()
  const [tab, setTab] = useState<Tab>("users")

  if (!open) return null

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent
        className="max-w-[95vw] sm:max-w-[760px] h-[85vh] sm:h-[80vh] p-0 gap-0 overflow-hidden flex flex-col"
        showCloseButton
      >
        <DialogHeader className="px-4 sm:px-6 pt-4 sm:pt-5 pb-0 shrink-0">
          <DialogTitle>{i18nT("auto.components.dialog.AdminDialog.admin")}</DialogTitle>
          <DialogDescription className="sr-only">{i18nT("auto.components.dialog.AdminDialog.workspace_administration_manage_users_an")}</DialogDescription>
        </DialogHeader>

        <div className="flex gap-0 px-4 sm:px-6 pt-4 border-b border-gray-200 shrink-0">
          <TabButton active={tab === "users"} onClick={() => setTab("users")}>{i18nT("auto.components.dialog.AdminDialog.users")}</TabButton>
          <TabButton active={tab === "workspace"} onClick={() => setTab("workspace")}>{i18nT("auto.components.dialog.AdminDialog.workspace")}</TabButton>
          <TabButton active={tab === "serve"} onClick={() => setTab("serve")}>{i18nT("auto.components.dialog.AdminDialog.workspace_serve")}</TabButton>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5">
          {tab === "users" ? (
            <UsersPanel currentUserId={currentUserId} />
          ) : tab === "workspace" ? (
            <WorkspacePanel />
          ) : (
            <ServePanel />
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`px-3 sm:px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
        active
          ? "border-gray-900 text-gray-900"
          : "border-transparent text-gray-500 hover:text-gray-700"
      }`}
    >
      {children}
    </button>
  )
}

export function UsersPanel({ currentUserId }: { currentUserId: string }) {
  const { t: i18nT } = useTranslation()
  const [users, setUsers] = useState<AdminUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [busyId, setBusyId] = useState<string | null>(null)
  const [resetResult, setResetResult] = useState<{ userId: string; password: string } | null>(null)

  const reload = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const list = await listAdminUsers()
      setUsers(list)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { reload() }, [reload])

  const sorted = [...users].sort((a, b) => {
    if (a.status !== b.status) return a.status === "pending" ? -1 : 1
    return b.createdAt.localeCompare(a.createdAt)
  })

  const adminCount = users.filter((u) => u.role === "admin").length

  async function activate(id: string) {
    setBusyId(id); setError("")
    try {
      const r = await activateAdminUser(id)
      if (!r.ok) { setError(r.error ?? "activate failed"); return }
      await reload()
    } finally { setBusyId(null) }
  }

  async function toggleRole(u: AdminUser) {
    const next = u.role === "admin" ? "member" : "admin"
    setBusyId(u.id); setError("")
    try {
      const r = await setAdminUserRole(u.id, next)
      if (!r.ok) { setError(r.error ?? "role change failed"); return }
      await reload()
    } finally { setBusyId(null) }
  }

  async function resetPwd(u: AdminUser) {
    if (!confirm(`${i18nT("auto.components.dialog.AdminDialog.reset_pwd_random_confirm")}\n\n${u.id}`)) return
    setBusyId(u.id); setError("")
    try {
      const newPassword = generateRandomPassword()
      const r = await resetAdminUserPassword(u.id, newPassword)
      if (!r.ok) { setError(r.error ?? "reset failed"); return }
      // Show the new password in a dialog with a copy button — alert() text
      // can't be selected/copied in many browsers. The plaintext is not
      // persisted client-side; the server only stores the scrypt hash.
      setResetResult({ userId: u.id, password: newPassword })
    } finally { setBusyId(null) }
  }

  async function remove(u: AdminUser) {
    if (!confirm(`Delete user ${u.id}? Entry in users.json will be removed; personal/${u.id}/ on disk is preserved.`)) return
    setBusyId(u.id); setError("")
    try {
      const r = await deleteAdminUser(u.id)
      if (!r.ok) { setError(r.error ?? "delete failed"); return }
      await reload()
    } finally { setBusyId(null) }
  }

  if (loading) return <div className="text-sm text-gray-400 py-8 text-center">Loading…</div>

  return (
    <div className="flex flex-col gap-3">
      {error && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">
          {error}
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-gray-500 border-b border-gray-200">
            <tr>
              <th className="text-left font-medium py-2 pr-2">{i18nT("auto.components.dialog.AdminDialog.user")}</th>
              <th className="text-left font-medium py-2 pr-2">{i18nT("auto.components.dialog.AdminDialog.role")}</th>
              <th className="text-left font-medium py-2 pr-2">{i18nT("auto.components.dialog.AdminDialog.status")}</th>
              <th className="text-left font-medium py-2 pr-2">{i18nT("auto.components.dialog.AdminDialog.created")}</th>
              <th className="text-right font-medium py-2 pl-2">{i18nT("auto.components.dialog.AdminDialog.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((u) => {
              const isMe = u.id === currentUserId
              const lastAdmin = u.role === "admin" && adminCount <= 1
              const busy = busyId === u.id
              return (
                <tr key={u.id} className="border-b border-gray-100 last:border-b-0">
                  <td className="py-2 pr-2">
                    <span className="font-medium text-gray-900">{u.id}</span>
                    {isMe && <span className="ml-1.5 text-[10px] text-gray-400">(you)</span>}
                  </td>
                  <td className="py-2 pr-2">
                    <RoleBadge role={u.role} />
                  </td>
                  <td className="py-2 pr-2">
                    <StatusBadge status={u.status} />
                  </td>
                  <td className="py-2 pr-2 text-xs text-gray-500">
                    {u.createdAt.slice(0, 10)}
                  </td>
                  <td className="py-2 pl-2 text-right space-x-1">
                    {u.status === "pending" && (
                      <Button size="xs" onClick={() => activate(u.id)} disabled={busy}>{i18nT("auto.components.dialog.AdminDialog.activate")}</Button>
                    )}
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => toggleRole(u)}
                      disabled={busy || lastAdmin}
                      title={lastAdmin ? i18nT("auto.components.dialog.AdminDialog.cannot_demote_the_last_admin") : undefined}
                    >
                      {u.role === "admin" ? i18nT("auto.components.dialog.AdminDialog.demote") : i18nT("auto.components.dialog.AdminDialog.promote")}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => resetPwd(u)}
                      disabled={busy}
                      title={`Reset ${u.id}'s password to a new random password`}
                    >{i18nT("auto.components.dialog.AdminDialog.reset_pwd")}</Button>
                    <button
                      type="button"
                      onClick={() => remove(u)}
                      disabled={busy || isMe || lastAdmin}
                      title={
                        isMe ? i18nT("auto.components.dialog.AdminDialog.cannot_delete_yourself")
                        : lastAdmin ? i18nT("auto.components.dialog.AdminDialog.cannot_delete_the_last_admin")
                        : undefined
                      }
                      className="text-xs text-gray-500 hover:text-red-500 disabled:text-gray-300 disabled:cursor-not-allowed px-1.5"
                    >{i18nT("auto.components.dialog.AdminDialog.delete")}</button>
                  </td>
                </tr>
              )
            })}
            {users.length === 0 && (
              <tr><td colSpan={5} className="text-center py-8 text-gray-400 text-sm">{i18nT("auto.components.dialog.AdminDialog.no_users")}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <ResetResultDialog result={resetResult} onClose={() => setResetResult(null)} t={i18nT} />
    </div>
  )
}

function ResetResultDialog({
  result,
  onClose,
  t,
}: {
  result: { userId: string; password: string } | null
  onClose: () => void
  t: (k: string) => string
}) {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle')
  useEffect(() => { if (!result) setCopyState('idle') }, [result])
  if (!result) return null
  const copy = () => {
    // copy-to-clipboard handles non-secure contexts (http://IP) internally
    // via a hidden textarea + execCommand fallback — navigator.clipboard
    // alone is undefined there and silently fails.
    const ok = copyToClipboard(result.password)
    setCopyState(ok ? 'ok' : 'fail')
    setTimeout(() => setCopyState('idle'), 2400)
  }
  const K = "auto.components.dialog.AdminDialog."
  return (
    <Dialog open={!!result} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent className="max-w-[95vw] sm:max-w-[480px] p-0 gap-0 overflow-hidden flex flex-col" showCloseButton={false}>
        <DialogHeader className="px-4 sm:px-6 pt-4 sm:pt-5 pb-0 shrink-0">
          <DialogTitle>{t(`${K}reset_pwd_title`)}</DialogTitle>
          <DialogDescription className="sr-only">{t(`${K}reset_pwd_subtitle`)}</DialogDescription>
        </DialogHeader>
        <div className="p-4 sm:p-6 flex flex-col gap-3">
          <p className="text-[13px] text-gray-700 leading-relaxed">{t(`${K}reset_pwd_subtitle`)}</p>
          <div className="flex items-stretch gap-2">
            <code
              className="flex-1 min-w-0 px-3 py-2 bg-gray-50 border border-gray-200 rounded font-mono text-[14px] text-gray-900 select-all break-all leading-6"
            >{result.password}</code>
            <Button
              size="sm"
              onClick={copy}
              variant={copyState === 'fail' ? 'outline' : 'default'}
              className={`shrink-0 self-center ${copyState === 'fail' ? 'text-red-600 border-red-300 hover:bg-red-50' : copyState === 'ok' ? 'bg-emerald-600 hover:bg-emerald-700' : ''}`}
            >
              {copyState === 'ok'
                ? <><Check size={14} className="mr-1" />{t(`${K}reset_pwd_copied`)}</>
                : copyState === 'fail'
                ? <><AlertCircle size={14} className="mr-1" />{t(`${K}reset_pwd_copy_failed`)}</>
                : <><Copy size={14} className="mr-1" />{t(`${K}reset_pwd_copy`)}</>}
            </Button>
          </div>
          <p className="text-[11px] text-gray-400">{t(`${K}reset_pwd_select_hint`)}</p>
          <div className="flex justify-end pt-2 border-t border-gray-100">
            <Button size="sm" variant="outline" onClick={onClose}>{t(`${K}reset_pwd_close`)}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function RoleBadge({ role }: { role: "admin" | "member" }) {
  const cls = role === "admin"
    ? "bg-violet-50 text-violet-700 border-violet-200"
    : "bg-gray-50 text-gray-600 border-gray-200"
  return (
    <span className={`inline-block text-[10px] px-1.5 py-0.5 rounded border ${cls}`}>{role}</span>
  )
}

function StatusBadge({ status }: { status: "active" | "pending" }) {
  const cls = status === "active"
    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
    : "bg-amber-50 text-amber-700 border-amber-200"
  return (
    <span className={`inline-block text-[10px] px-1.5 py-0.5 rounded border ${cls}`}>{status}</span>
  )
}

// ── Workspace settings panel — matches the personal ProvidersSection UI ──

/** One editable custom-header row. On-disk/env format stays a verbatim
 *  `Name: value` block (see ProviderConfigDisk.customHeaders); parsed to rows
 *  for editing and serialized back on save. Mirrors SettingsPage. */
type HeaderRow = { name: string; value: string }

function parseHeaderRows(s: string): HeaderRow[] {
  return (s ?? "")
    .split("\n")
    .map(l => { const i = l.indexOf(":"); return i >= 0 ? { name: l.slice(0, i).trim(), value: l.slice(i + 1).trim() } : { name: l.trim(), value: "" } })
    .filter(r => r.name)
}

function serializeHeaderRows(rows: HeaderRow[]): string {
  return rows
    .map(r => ({ name: r.name.trim(), value: r.value.trim() }))
    .filter(r => r.name)
    .map(r => `${r.name}: ${r.value}`)
    .join("\n")
}

type WorkspaceDraft = {
  default: string
  providers: Record<string, {
    models: ModelEntry[]
    baseUrl: string
    maxContextTokens?: number
    apiKey: string
    keyDirty: boolean
    hasKey: boolean
    enabled: boolean
    customHeaders: HeaderRow[]
  }>
}

export function WorkspacePanel() {
  const { t: i18nT } = useTranslation()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [draft, setDraft] = useState<WorkspaceDraft | null>(null)
  const [newName, setNewName] = useState("")
  const [adding, setAdding] = useState(false)
  const [newModelName, setNewModelName] = useState<Record<string, string>>({})
  const [addingModel, setAddingModel] = useState<Record<string, boolean>>({})
  const [editingProvName, setEditingProvName] = useState<string | null>(null)
  const [provRenameValue, setProvRenameValue] = useState("")
  const [editingModelKey, setEditingModelKey] = useState<string | null>(null)
  const [newModelIdValue, setNewModelIdValue] = useState("")
  const [testingModel, setTestingModel] = useState<Record<string, string>>({})
  const [testError, setTestError] = useState<Record<string, string>>({})
  const [providerPresets, setProviderPresets] = useState<ProviderPreset[]>([])

  useEffect(() => { getAdminPresets().then(d => setProviderPresets(d.providerPresets)).catch(() => {}) }, [])

  useEffect(() => {
    setLoading(true)
    setErr(null)
    getWorkspaceSettings().then((w) => {
      const next: WorkspaceDraft = { default: w.default ?? "", providers: {} }
      for (const [name, prov] of Object.entries(w.providers)) {
        next.providers[name] = {
          models: (prov as any).models?.map((m: any) => ({
            id: m.id,
            enabled: m.enabled !== false,
            ...(m.maxContextTokens && m.maxContextTokens > 0 ? { maxContextTokens: m.maxContextTokens } : {}),
          })) ?? [],
          baseUrl: prov.baseUrl ?? "",
          maxContextTokens: (prov as any).maxContextTokens || undefined,
          apiKey: "",
          keyDirty: false,
          hasKey: prov.hasKey ?? false,
          enabled: (prov as any).enabled !== false,
          customHeaders: parseHeaderRows((prov as any).customHeaders ?? ""),
        }
      }
      setDraft(next)
    }).catch((e) => {
      setErr(e?.message ?? "load failed")
    }).finally(() => setLoading(false))
  }, [])

  const names = draft ? Object.keys(draft.providers) : []

  const updateProv = (name: string, patch: Partial<WorkspaceDraft["providers"][string]>) => {
    setDraft((d) => {
      if (!d || !d.providers[name]) return d
      return { ...d, providers: { ...d.providers, [name]: { ...d.providers[name], ...patch } } }
    })
  }

  const addHeader = (provName: string) => {
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      const rows = [...d.providers[provName].customHeaders, { name: "", value: "" }]
      return { ...d, providers: { ...d.providers, [provName]: { ...d.providers[provName], customHeaders: rows } } }
    })
  }

  const updateHeader = (provName: string, idx: number, patch: Partial<HeaderRow>) => {
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      const rows = d.providers[provName].customHeaders.map((h, i) => i === idx ? { ...h, ...patch } : h)
      return { ...d, providers: { ...d.providers, [provName]: { ...d.providers[provName], customHeaders: rows } } }
    })
  }

  const removeHeader = (provName: string, idx: number) => {
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      const rows = d.providers[provName].customHeaders.filter((_, i) => i !== idx)
      return { ...d, providers: { ...d.providers, [provName]: { ...d.providers[provName], customHeaders: rows } } }
    })
  }

  const remove = (name: string) => {
    setDraft((d) => {
      if (!d) return d
      const { [name]: _, ...rest } = d.providers
      const clearDefault = d.default === name || d.default.startsWith(`${name}/`)
      return { ...d, providers: rest, default: clearDefault ? "" : d.default }
    })
  }

  const updateModel = (provName: string, modelId: string, patch: Partial<ModelEntry>) => {
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      const models = d.providers[provName].models.map(m =>
        m.id === modelId ? { ...m, ...patch } : m,
      )
      return { ...d, providers: { ...d.providers, [provName]: { ...d.providers[provName], models } } }
    })
  }

  const toggleModel = (provName: string, modelId: string) => {
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      const models = d.providers[provName].models.map(m =>
        m.id === modelId ? { ...m, enabled: !m.enabled } : m,
      )
      return { ...d, providers: { ...d.providers, [provName]: { ...d.providers[provName], models } } }
    })
  }

  const removeModel = (provName: string, modelId: string) => {
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      const models = d.providers[provName].models.filter(m => m.id !== modelId)
      const clearDefault = d.default === `${provName}/${modelId}`
      return { ...d, default: clearDefault ? "" : d.default, providers: { ...d.providers, [provName]: { ...d.providers[provName], models } } }
    })
  }

  const addModel = (provName: string) => {
    const id = (newModelName[provName] ?? "").trim()
    if (!id) return
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      if (d.providers[provName].models.some(m => m.id === id)) return d
      return {
        ...d,
        providers: {
          ...d.providers,
          [provName]: {
            ...d.providers[provName],
            models: [...d.providers[provName].models, { id, enabled: true }],
          },
        },
      }
    })
    setNewModelName((p) => ({ ...p, [provName]: "" }))
    setAddingModel((p) => ({ ...p, [provName]: false }))
  }

  const renameModel = (provName: string, oldId: string) => {
    const newId = newModelIdValue.trim()
    if (!newId || newId === oldId) { setEditingModelKey(null); return }
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      if (d.providers[provName].models.some(m => m.id === newId)) return d
      const models = d.providers[provName].models.map(m =>
        m.id === oldId ? { ...m, id: newId } : m,
      )
      const prevDefault = d.default === `${provName}/${oldId}` ? `${provName}/${newId}` : d.default
      return { ...d, default: prevDefault, providers: { ...d.providers, [provName]: { ...d.providers[provName], models } } }
    })
    setEditingModelKey(null)
  }

  const renameProvider = (oldName: string) => {
    const newName = provRenameValue.trim()
    if (!newName || newName === oldName || newName === "default") { setEditingProvName(null); return }
    let warnReEnterKey = false
    setDraft((d) => {
      if (!d || !d.providers[oldName]) return d
      if (d.providers[newName]) return d
      const { [oldName]: prov, ...rest } = d.providers
      let newDefault = d.default
      if (d.default === oldName) {
        newDefault = newName
      } else if (d.default.startsWith(`${oldName}/`)) {
        newDefault = newName + d.default.slice(oldName.length)
      }
      // Workspace API keys are stored server-side and never exposed to the
      // client — so we can't carry the existing ${VAR} ref forward through
      // a rename. Drop the "stored" indicator and force the user to re-enter
      // the key under the new name before saving.
      if (prov.hasKey && !prov.keyDirty) warnReEnterKey = true
      const renamed = { ...prov, hasKey: false }
      return { ...d, default: newDefault, providers: { ...rest, [newName]: renamed } }
    })
    if (warnReEnterKey) {
      setErr(i18nT("settings.providerRenamed", { oldName, newName }))
    }
    setEditingProvName(null)
  }

  const addProvider = () => {
    const n = newName.trim()
    if (!n) return
    if (draft?.providers[n]) { setErr(i18nT("auto.components.dialog.AdminDialog.provider_name_already_exists")); return }
    setDraft((d) => {
      if (!d) return d
      return { ...d, providers: { ...d.providers, [n]: {
        models: [], baseUrl: "", apiKey: "", keyDirty: false, hasKey: false, enabled: true, customHeaders: [],
      } } }
    })
    setNewName("")
    setAdding(false)
    setErr(null)
  }

  const save = async () => {
    if (!draft) return
    // Client-side guard: refuse to save OpenAI-compat URLs. (Enterprise: Anthropic-only.)
    for (const [name, p] of Object.entries(draft.providers)) {
      if (OPENAI_COMPAT_URL_RE.test(p.baseUrl)) {
        setErr(`${name}: ${i18nT("settings.openaiCompatWarn")}`)
        return
      }
    }
    setSaving(true); setErr(null)
    try {
      const out: Record<string, any> = {}
      for (const [name, p] of Object.entries(draft.providers)) {
        const models = p.models
          .filter(m => m.id.trim())
          .map(m => ({
            id: m.id.trim(),
            ...(m.enabled ? {} : { enabled: false }),
            ...(m.maxContextTokens && m.maxContextTokens > 0 ? { maxContextTokens: m.maxContextTokens } : {}),
          }))
        out[name] = {
          models,
          baseUrl: p.baseUrl,
          enabled: p.enabled,
          ...(p.maxContextTokens && p.maxContextTokens > 0 ? { maxContextTokens: p.maxContextTokens } : {}),
          ...(serializeHeaderRows(p.customHeaders) ? { customHeaders: serializeHeaderRows(p.customHeaders) } : {}),
        }
        if (p.keyDirty && p.apiKey.trim()) out[name].apiKey = p.apiKey.trim()
      }
      const res = await updateWorkspaceSettings({ providers: out, default: draft.default })
      if (!res.ok) { setErr(res.error ?? i18nT("auto.components.dialog.AdminDialog.save_failed")); return }
      setSaved(true)
      setTimeout(() => setSaved(false), 2500)
      setDraft((d) => {
        if (!d) return d
        const next = { ...d, providers: { ...d.providers } }
        for (const k of Object.keys(next.providers)) {
          const wasDirty = next.providers[k].keyDirty
          next.providers[k] = { ...next.providers[k], keyDirty: false, apiKey: "", hasKey: wasDirty || next.providers[k].hasKey }
        }
        return next
      })
    } catch (e: any) {
      setErr(e?.message ?? "save failed")
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <div className="text-[12px] text-gray-400 italic py-12 text-center">loading…</div>
  if (!draft) return null

  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-2">
        <AlertCircle size={16} className="text-amber-700 mt-0.5 shrink-0" />
        <div className="text-[13px] text-amber-900 flex-1">
          <div className="font-medium">{i18nT("settings.anthropicOnlyTitle")}</div>
          <div className="text-[12px] text-amber-800/90 mt-0.5">
            {i18nT("settings.anthropicOnlyDesc")}
          </div>
        </div>
      </div>
      {names.map((name) => {
        const p = draft.providers[name]
        const isAddingModel = addingModel[name] ?? false
        const hasKey = p.hasKey || p.apiKey.trim() !== ""
        return (
          <div key={name} className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            {/* Provider header */}
            <div className="flex items-center gap-3 px-4 py-2.5 bg-gray-50/50 border-b border-gray-100">
              <label className="flex items-center gap-2.5 flex-1 min-w-0 select-none">
                <Switch
                  checked={p.enabled}
                  onCheckedChange={(v) => hasKey ? updateProv(name, { enabled: v }) : undefined}
                  disabled={!hasKey}
                  size="sm"
                />
                {editingProvName === name ? (
                  <input
                    autoFocus
                    value={provRenameValue}
                    onChange={(e) => setProvRenameValue(e.target.value)}
                    onBlur={() => renameProvider(name)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) renameProvider(name)
                      if (e.key === "Escape") setEditingProvName(null)
                    }}
                    className={cn(inputClass, "text-[13px] font-semibold flex-1 min-w-0")}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => { setEditingProvName(name); setProvRenameValue(name) }}
                    className={`text-[13px] font-semibold truncate text-left hover:underline ${p.enabled ? "text-gray-900" : "text-gray-400"}`}
                    title={i18nT("auto.components.dialog.AdminDialog.click_to_rename")}
                  >
                    {name}
                  </button>
                )}
                {!p.enabled && (
                  <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-400 font-medium shrink-0">disabled</span>
                )}
              </label>
              <button
                type="button"
                onClick={() => remove(name)}
                className="text-[11px] text-gray-400 hover:text-red-500 transition-colors shrink-0"
              >
                {i18nT("auto.components.dialog.AdminDialog.remove_provider")}
              </button>
            </div>

            {/* Fields */}
            <div className="p-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                <Labeled label={i18nT("auto.components.dialog.AdminDialog.base_url")}>
                  <input
                    value={p.baseUrl}
                    onChange={(e) => updateProv(name, { baseUrl: e.target.value })}
                    placeholder="https://api.example.com"
                    className={inputClass}
                  />
                  {OPENAI_COMPAT_URL_RE.test(p.baseUrl) && (
                    <div className="mt-1 text-[11px] text-amber-700 flex items-start gap-1">
                      <AlertCircle size={11} className="mt-0.5 shrink-0" />
                      <span>{i18nT("settings.openaiCompatWarn")}</span>
                    </div>
                  )}
                </Labeled>
                <Labeled label={i18nT("auto.components.dialog.AdminDialog.max_context_tokens")}>
                  <input
                    type="number"
                    value={p.maxContextTokens ?? ""}
                    onChange={(e) => updateProv(name, { maxContextTokens: e.target.value ? Number(e.target.value) : undefined })}
                    placeholder="auto"
                    className={inputClass}
                  />
                </Labeled>
                <Labeled label={p.hasKey && !p.keyDirty ? i18nT("auto.components.dialog.AdminDialog.api_key_set_type_to_overwrite") : i18nT("auto.components.dialog.AdminDialog.api_key")} className="sm:col-span-2">
                  <input
                    type="password"
                    // new-password stops the browser password manager from
                    // autofilling the *login* password into this field — which
                    // would silently fire onChange, set keyDirty, and overwrite
                    // the provider apiKey in config.json with the user's
                    // password → every loop then 403s "invalid api-key".
                    autoComplete="new-password"
                    name={`apiKey-${name}`}
                    value={p.apiKey}
                    onChange={(e) => updateProv(name, { apiKey: e.target.value, keyDirty: true })}
                    placeholder={p.hasKey && !p.keyDirty ? i18nT("auto.components.dialog.AdminDialog.stored") : i18nT("auto.components.dialog.AdminDialog.api_key_2")}
                    className={inputClass}
                  />
                </Labeled>
                <Labeled label={i18nT("auto.components.dialog.AdminDialog.custom_headers")} className="sm:col-span-2">
                  {p.customHeaders.length > 0 && (
                    <div className="flex flex-col gap-1.5 mb-1.5">
                      {p.customHeaders.map((h, i) => (
                        <div key={i} className="flex items-center gap-1.5">
                          <input
                            value={h.name}
                            onChange={(e) => updateHeader(name, i, { name: e.target.value })}
                            placeholder={i18nT("auto.components.dialog.AdminDialog.header_name")}
                            spellCheck={false}
                            className={`${inputClass} font-mono flex-1`}
                          />
                          <span className="text-gray-400 text-[13px] shrink-0">:</span>
                          <input
                            value={h.value}
                            onChange={(e) => updateHeader(name, i, { value: e.target.value })}
                            placeholder={i18nT("auto.components.dialog.AdminDialog.header_value")}
                            spellCheck={false}
                            className={`${inputClass} font-mono flex-1`}
                          />
                          <button
                            type="button"
                            onClick={() => removeHeader(name, i)}
                            className="text-gray-300 hover:text-red-500 transition-colors shrink-0 p-1"
                            title={i18nT("auto.components.dialog.AdminDialog.remove_header")}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => addHeader(name)}
                    className="text-[11px] text-gray-500 hover:text-gray-900 inline-flex items-center gap-1 transition-colors"
                  >
                    <Plus size={11} />{i18nT("auto.components.dialog.AdminDialog.add_header")}
                  </button>
                </Labeled>
              </div>

              {/* Model list */}
              <div className="border-t border-gray-100 pt-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">{i18nT("auto.components.dialog.AdminDialog.models")}{p.models.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setAddingModel((a) => ({ ...a, [name]: !isAddingModel }))}
                    className="text-[11px] text-gray-500 hover:text-gray-900 inline-flex items-center gap-1 transition-colors"
                  >
                    <Plus size={11} />{i18nT("auto.components.dialog.AdminDialog.add_model")}</button>
                </div>

                {isAddingModel && (
                  <div className="flex items-center gap-1.5 mb-2">
                    <input
                      autoFocus
                      value={newModelName[name] ?? ""}
                      onChange={(e) => setNewModelName((a) => ({ ...a, [name]: e.target.value }))}
                      onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) addModel(name); if (e.key === "Escape") setAddingModel((a) => ({ ...a, [name]: false })) }}
                      placeholder={i18nT("auto.components.dialog.AdminDialog.model_id_e_g_claude_sonnet_4_20250514")}
                      className={cn(inputClass, "flex-1 text-[11px]")}
                    />
                    <Button size="xs" onClick={() => addModel(name)}>add</Button>
                    <Button variant="ghost" size="xs" onClick={() => setAddingModel((a) => ({ ...a, [name]: false }))}>cancel</Button>
                  </div>
                )}

                {p.models.length === 0 && !isAddingModel && (
                  <div className="text-[11px] text-gray-400 italic py-2">{i18nT("auto.components.dialog.AdminDialog.no_models_add_one_above")}</div>
                )}
                <div className="-mx-1">
                  {p.models.map((m) => {
                    const isDefaultModel = draft.default === `${name}/${m.id}`
                    const editKey = `${name}::${m.id}`
                    const isEditing = editingModelKey === editKey
                    const tmState = testingModel[`${name}::${m.id}`]
                    const tmErr = testError[`${name}::${m.id}`]
                    return (
                    <div key={m.id} className="flex items-center gap-1.5 px-1 py-1.5 rounded group hover:bg-gray-50 transition-colors">
                      {/* Default model star */}
                      <button
                        type="button"
                        onClick={() => setDraft((d) => d ? { ...d, default: isDefaultModel ? "" : `${name}/${m.id}` } : d)}
                        className={`shrink-0 text-[13px] leading-none transition-colors ${isDefaultModel ? "text-amber-500" : "text-gray-200 hover:text-amber-400"}`}
                        title={isDefaultModel ? i18nT("auto.components.dialog.AdminDialog.current_default_model") : i18nT("auto.components.dialog.AdminDialog.set_as_default_model")}
                      >
                        ★
                      </button>
                      <label className="flex items-center shrink-0 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={m.enabled !== false}
                          onChange={() => toggleModel(name, m.id)}
                          className="h-3.5 w-3.5 rounded border-gray-300 text-gray-900 accent-gray-900"
                        />
                      </label>
                      <div className="flex-1 min-w-0 flex items-center gap-1">
                        {isEditing ? (
                          <input
                            autoFocus
                            value={newModelIdValue}
                            onChange={(e) => setNewModelIdValue(e.target.value)}
                            onBlur={() => renameModel(name, m.id)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.nativeEvent.isComposing) renameModel(name, m.id)
                              if (e.key === "Escape") setEditingModelKey(null)
                            }}
                            className={cn(inputClass, "text-[11px] flex-1 min-w-0")}
                          />
                        ) : (
                          <code
                            className={`text-[12px] truncate cursor-pointer hover:bg-gray-100 px-0.5 rounded ${
                              m.enabled !== false ? "text-gray-700" : "text-gray-300 line-through"
                            }`}
                            onClick={() => { setEditingModelKey(editKey); setNewModelIdValue(m.id) }}
                            title={i18nT("auto.components.dialog.AdminDialog.click_to_edit_model_id")}
                          >
                            {m.id}
                          </code>
                        )}
                        {m.enabled === false && (
                          <span className="text-[9px] text-gray-300 font-medium shrink-0">off</span>
                        )}
                      </div>
                      <input
                        type="number"
                        value={m.maxContextTokens ?? ""}
                        onChange={(e) => updateModel(name, m.id, { maxContextTokens: e.target.value ? Number(e.target.value) : undefined })}
                        placeholder="auto"
                        className={`w-24 px-1.5 py-0.5 border border-gray-200 rounded text-[10px] outline-none focus:border-gray-400 shrink-0 ${m.maxContextTokens ? "" : "opacity-0 group-hover:opacity-100 transition-opacity"}`}
                        title={i18nT("auto.components.dialog.AdminDialog.max_context_tokens_empty_auto")}
                      />
                      {/* Test button */}
                      <button
                        type="button"
                        onClick={async () => {
                          const newKey = p.apiKey.trim()
                          const tk = `${name}::${m.id}`
                          if (OPENAI_COMPAT_URL_RE.test(p.baseUrl)) {
                            setTestingModel((t) => ({ ...t, [tk]: "error" }))
                            setTestError((prev) => ({ ...prev, [tk]: i18nT("settings.openaiCompatWarn") }))
                            setTimeout(() => {
                              setTestingModel((t) => { const { [tk]: _, ...rest } = t; return rest })
                              setTestError((t) => { const { [tk]: _, ...rest } = t; return rest })
                            }, 4000)
                            return
                          }
                          if (!newKey && !p.hasKey) {
                            setTestingModel((t) => ({ ...t, [tk]: "error" }))
                            setTestError((t) => ({ ...t, [tk]: "enter an API key first" }))
                            setTimeout(() => {
                              setTestingModel((t) => { const { [tk]: _, ...rest } = t; return rest })
                              setTestError((t) => { const { [tk]: _, ...rest } = t; return rest })
                            }, 3000)
                            return
                          }
                          setTestingModel((t) => ({ ...t, [tk]: "testing" }))
                          setTestError((t) => ({ ...t, [tk]: "" }))
                          try {
                            const result = newKey
                              ? await testProviderConnection(p.baseUrl, newKey, m.id)
                              : await testProviderConnection(p.baseUrl, "", m.id, name, "workspace")
                            setTestingModel((t) => ({ ...t, [tk]: result.ok ? "ok" : "error" }))
                            if (!result.ok) setTestError((t) => ({ ...t, [tk]: result.error ?? "unknown error" }))
                          } catch (e: any) {
                            setTestingModel((t) => ({ ...t, [tk]: "error" }))
                            setTestError((t) => ({ ...t, [tk]: e?.message ?? "connection failed" }))
                          }
                          setTimeout(() => {
                            setTestingModel((t) => { const { [tk]: _, ...rest } = t; return rest })
                            setTestError((t) => { const { [tk]: _, ...rest } = t; return rest })
                          }, 4000)
                        }}
                        disabled={tmState === "testing" || (!p.hasKey && !p.apiKey.trim())}
                        className={`shrink-0 text-[9px] px-1 py-0 rounded transition-colors ${
                          !p.hasKey && !p.apiKey.trim() ? "opacity-0 group-hover:opacity-100 text-gray-300" :
                          tmState === "ok" ? "bg-emerald-100 text-emerald-700" :
                          tmState === "error" ? "bg-red-100 text-red-700" :
                          tmState === "testing" ? "bg-gray-100 text-gray-400 animate-pulse" :
                          "text-gray-400 hover:text-gray-700 opacity-0 group-hover:opacity-100"
                        }`}
                        title={tmErr || (p.apiKey.trim() ? i18nT("auto.components.dialog.AdminDialog.test_connection") : p.hasKey ? i18nT("auto.components.dialog.AdminDialog.test_connection") : i18nT("auto.components.dialog.AdminDialog.enter_an_api_key_first"))}
                      >
                        {tmState === "ok" ? i18nT("auto.components.dialog.AdminDialog.ok") : tmState === "error" ? i18nT("auto.components.dialog.AdminDialog.fail") : tmState === "testing" ? "..." : "test"}
                      </button>
                      <button
                        type="button"
                        onClick={() => removeModel(name, m.id)}
                        className="text-gray-300 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                        title={i18nT("auto.components.dialog.AdminDialog.remove_model")}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
        )
      })}

      {/* Preset provider shortcuts */}
      <div className="flex flex-wrap items-center gap-1.5">
        {providerPresets.filter((p) => !draft.providers[p.name]).map((p) => (
          <button
            key={p.name}
            type="button"
            onClick={() => {
              setDraft((d) => {
                if (!d || d.providers[p.name]) return d
                return {
                  ...d,
                  providers: {
                    ...d.providers,
                    [p.name]: {
                      models: p.models.map((m) => { const n = normalizePresetModel(m); return { id: n.id, enabled: true } }),
                      baseUrl: p.baseUrl,
                      apiKey: "",
                      keyDirty: false,
                      hasKey: false,
                      enabled: true,
                      customHeaders: [],
                    } satisfies WorkspaceDraft["providers"][string],
                  },
                }
              })
            }}
            className="px-2 py-0.5 rounded border border-gray-200 bg-white text-[10px] text-gray-500 hover:text-gray-900 hover:border-gray-400 transition-colors"
            title={`Add ${p.name} preset`}
          >
            + {p.name}
          </button>
        ))}
      </div>

      {adding ? (
        <div className="flex items-center gap-2">
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) addProvider(); if (e.key === "Escape") setAdding(false) }}
            placeholder={i18nT("auto.components.dialog.AdminDialog.provider_name")}
            className={cn(inputClass, "flex-1")}
          />
          <button onClick={addProvider} className="px-2.5 h-7 rounded bg-gray-900 text-white text-xs hover:bg-gray-700">add</button>
          <button onClick={() => { setAdding(false); setNewName("") }} className="text-xs text-gray-400 hover:text-gray-700">cancel</button>
        </div>
      ) : (
        <button
          onClick={() => setAdding(true)}
          className="self-start text-xs text-gray-500 hover:text-gray-900 inline-flex items-center gap-1"
        >
          <Plus size={12} />{i18nT("auto.components.dialog.AdminDialog.add_custom_provider")}</button>
      )}

      <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-gray-100">
        {err && <span className="text-xs text-red-600">{err}</span>}
        {saved && !err && <span className="text-xs text-emerald-700 flex items-center gap-1"><Check size={12} /> saved</span>}
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? "saving…" : i18nT("auto.components.dialog.AdminDialog.save_providers")}
        </Button>
      </div>
    </div>
  )
}

function Labeled({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <label className={`flex flex-col gap-1 ${className ?? ""}`}>
      <span className="text-[11px] font-medium text-gray-500">{label}</span>
      {children}
    </label>
  )
}

// ── Workspace Serve panel ──

export function ServePanel() {
  const { t: i18nT } = useTranslation()
  // Standard serve
  const [serveEnabled, setServeEnabled] = useState(true)
  const [domain, setDomainState] = useState("")
  const [ip, setServeIp] = useState("")
  const [baseUrl, setServeBaseUrl] = useState("")
  const [withPort, setServeWithPort] = useState(false)
  const [https, setServeHttps] = useState(false)
  const [displayPort, setServeDisplayPort] = useState(7788)
  // Dynamic port
  const [dynEnabled, setDynEnabled] = useState(false)
  const [dynDomain, setDynDomain] = useState("")
  const [dynPortRange, setDynPortRange] = useState("10000-20000")
  const [dynUdpEnabled, setDynUdpEnabled] = useState(false)
  const [dynStaticEnabled, setDynStaticEnabled] = useState(false)
  // Ephemeral port
  const [ephEnabled, setEphEnabled] = useState(false)
  const [ephDomain, setEphDomain] = useState("")
  // UI
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    getServeConfig().then((d) => {
      setServeEnabled(d.serveEnabled)
      setDomainState(d.domain)
      setServeIp(d.ip)
      setServeBaseUrl(d.baseUrl)
      setServeWithPort(d.withPort ?? false)
      setServeHttps(d.https ?? false)
      setServeDisplayPort(d.displayPort ?? 7788)
      setDynEnabled(d.serveDynamicEnabled)
      setDynDomain(d.serveDynamicDomain)
      setDynPortRange(d.serveDynamicPortRange)
      setDynUdpEnabled(d.serveDynamicUdpEnabled)
      setDynStaticEnabled(d.serveDynamicStaticEnabled)
      setEphEnabled(d.serveEphemeralEnabled ?? false)
      setEphDomain(d.serveEphemeralDomain ?? "")
    }).catch((e) => {
      setError(e?.message ?? "load failed")
    })
  }, [])

  async function handleSave() {
    setSaving(true); setError("")
    try {
      const ok = await setServeConfig({
        serveEnabled,
        domain: domain.trim(),
        withPort,
        https,
        displayPort,
        serveDynamicEnabled: dynEnabled,
        serveDynamicDomain: dynDomain.trim(),
        serveDynamicPortRange: dynPortRange.trim(),
        serveDynamicUdpEnabled: dynUdpEnabled,
        serveDynamicStaticEnabled: dynStaticEnabled,
        serveEphemeralEnabled: ephEnabled,
        serveEphemeralDomain: ephDomain.trim(),
      })
      if (!ok) { setError(i18nT("auto.components.dialog.AdminDialog.save_failed")); return }
      setSaved(true)
      setTimeout(() => setSaved(false), 2500)
      const d = await getServeConfig()
      setServeEnabled(d.serveEnabled)
      setDomainState(d.domain)
      setServeIp(d.ip)
      setServeBaseUrl(d.baseUrl)
      setServeWithPort(d.withPort)
      setServeHttps(d.https)
      setServeDisplayPort(d.displayPort)
      setDynEnabled(d.serveDynamicEnabled)
      setDynDomain(d.serveDynamicDomain)
      setDynPortRange(d.serveDynamicPortRange)
      setDynUdpEnabled(d.serveDynamicUdpEnabled)
      setDynStaticEnabled(d.serveDynamicStaticEnabled)
      setEphEnabled(d.serveEphemeralEnabled ?? false)
      setEphDomain(d.serveEphemeralDomain ?? "")
    } catch (e: any) {
      setError(e?.message ?? "save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-6 min-h-full">
      {/* ── Standard Serve ── */}
      <section>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-gray-800">{i18nT("auto.components.dialog.AdminDialog.standard_serve")}</h3>
          <Switch checked={serveEnabled} onCheckedChange={setServeEnabled} size="sm" />
        </div>
        <p className="text-xs text-gray-400 mb-3">{i18nT("auto.components.dialog.AdminDialog.subdomain_based_sharing_via")}<code className="bg-gray-50 px-1 rounded">alias.domain</code> URLs.
        </p>

        {serveEnabled && (
          <div className="flex flex-col gap-3 pl-1">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">{i18nT("auto.components.dialog.AdminDialog.domain_suffix")}</label>
              <input type="text" value={domain} onChange={(e) => setDomainState(e.target.value)} placeholder="nip.io" className={inputClass} />
              <p className="text-[11px] text-gray-400 mt-0.5">
                URL: <code className="bg-gray-50 px-1 rounded">&lt;alias&gt;{baseUrl}</code>
              </p>
            </div>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={https} onCheckedChange={setServeHttps} size="sm" />{i18nT("auto.components.dialog.AdminDialog.https")}</label>
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={withPort} onCheckedChange={setServeWithPort} size="sm" />{i18nT("auto.components.dialog.AdminDialog.show_port_in_url")}</label>
            </div>
            {withPort && (
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">{i18nT("auto.components.dialog.AdminDialog.display_port")}</label>
                <input type="number" value={displayPort} onChange={(e) => setServeDisplayPort(parseInt(e.target.value, 10) || 7788)} placeholder="7788" className={inputClass} />
              </div>
            )}
          </div>
        )}
      </section>

      {/* ── Dynamic Port ── */}
      <section className="border-t border-gray-200 pt-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-gray-800">{i18nT("auto.components.dialog.AdminDialog.dynamic_port")}</h3>
          <Switch checked={dynEnabled} onCheckedChange={setDynEnabled} size="sm" />
        </div>
        <p className="text-xs text-gray-400 mb-3">{i18nT("auto.components.dialog.AdminDialog.direct_tcp_udp_port_forwarding_no_domain")}<code className="bg-gray-50 px-1 rounded">host:port</code>.
        </p>

        {dynEnabled && (
          <div className="flex flex-col gap-3 pl-1">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">{i18nT("auto.components.dialog.AdminDialog.domain_ip_optional")}</label>
              <input type="text" value={dynDomain} onChange={(e) => setDynDomain(e.target.value)} placeholder={ip || i18nT("auto.components.dialog.AdminDialog.auto_detect_ip")} className={inputClass} />
              <p className="text-[11px] text-gray-400 mt-0.5">{i18nT("auto.components.dialog.AdminDialog.leave_empty_to_auto_detect_access_url")}<code className="bg-gray-50 px-1 rounded">{(dynDomain || ip || "&lt;ip&gt;")}:&lt;external-port&gt;</code>
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">{i18nT("auto.components.dialog.AdminDialog.port_range")}</label>
              <input type="text" value={dynPortRange} onChange={(e) => setDynPortRange(e.target.value)} placeholder="10000-20000" className={inputClass} />
            </div>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={dynUdpEnabled} onCheckedChange={setDynUdpEnabled} size="sm" />{i18nT("auto.components.dialog.AdminDialog.enable_udp")}</label>
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={dynStaticEnabled} onCheckedChange={setDynStaticEnabled} size="sm" />{i18nT("auto.components.dialog.AdminDialog.enable_static_file_serving")}</label>
            </div>
          </div>
        )}
      </section>

      {/* ── Ephemeral Port ── */}
      <section className="border-t border-gray-200 pt-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-gray-800">{i18nT("auto.components.dialog.AdminDialog.ephemeral_port")}</h3>
          <Switch checked={ephEnabled} onCheckedChange={setEphEnabled} size="sm" />
        </div>
        <p className="text-xs text-gray-400 mb-3">{i18nT("auto.components.dialog.AdminDialog.per_loop_random_host_port_via")}<code className="bg-gray-50 px-1 rounded">{i18nT("auto.components.dialog.AdminDialog.podman_p_inner")}</code>{i18nT("auto.components.dialog.AdminDialog.the_kernel_picks_an_unused_port_on_each")}</p>

        {ephEnabled && (
          <div className="flex flex-col gap-3 pl-1">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">{i18nT("auto.components.dialog.AdminDialog.domain_ip_optional")}</label>
              <input type="text" value={ephDomain} onChange={(e) => setEphDomain(e.target.value)} placeholder={ip || i18nT("auto.components.dialog.AdminDialog.auto_detect_ip")} className={inputClass} />
              <p className="text-[11px] text-gray-400 mt-0.5">{i18nT("auto.components.dialog.AdminDialog.leave_empty_to_auto_detect_access_url")}<code className="bg-gray-50 px-1 rounded">{(ephDomain || ip || "&lt;ip&gt;")}:&lt;random&gt;</code>
              </p>
            </div>
          </div>
        )}
      </section>

      <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-200">
        {error && <span className="text-xs text-red-500">{error}</span>}
        {saved && !error && <span className="text-xs text-emerald-700 flex items-center gap-1"><Check size={12} /> saved</span>}
        <Button onClick={handleSave} disabled={saving}>
          {saving ? "Saving…" : i18nT("auto.components.dialog.AdminDialog.save")}
        </Button>
      </div>
    </div>
  )
}
