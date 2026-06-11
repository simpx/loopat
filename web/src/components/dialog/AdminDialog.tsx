import { useState, useEffect, useCallback } from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { Plus, Trash2, Check, AlertCircle } from "lucide-react"

const inputClass = "w-full px-2.5 py-1.5 border border-gray-300 rounded text-[13px] outline-none bg-white focus:border-gray-900 focus:ring-1 focus:ring-gray-900 transition-colors disabled:bg-gray-50 disabled:text-gray-400"

// OpenAI-compat endpoints (e.g. DashScope /compatible-mode/v1) speak the
// OpenAI Chat Completions shape, not Anthropic's Messages API — they will
// fail both the connection test and at runtime. Block client-side before
// any fetch fires. (Enterprise constraint: loopat-inner only ships Anthropic.)
const OPENAI_COMPAT_URL_RE = /\/compatible-mode\/v\d+/
const OPENAI_COMPAT_WARN = "URL 看起来是 OpenAI 兼容端点，loopat 只支持 Anthropic Messages API"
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
  getGitProvider,
  saveGitProvider,
  testGitProviderConnection,
  keyscanGitHost,
  getAdminPresets,
  normalizePresetModel,
  type AdminUser,
  type WorkspaceSettings,
  type ModelEntry,
  type GitProviderSettings,
  type GitProviderKind,
  type ProviderPreset,
} from "@/api"

type Tab = "users" | "workspace" | "serve" | "git"

export function AdminDialog({
  open,
  onClose,
  currentUserId,
}: {
  open: boolean
  onClose: () => void
  currentUserId: string
}) {
  const [tab, setTab] = useState<Tab>("users")

  if (!open) return null

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent
        className="max-w-[95vw] sm:max-w-[760px] h-[85vh] sm:h-[80vh] p-0 gap-0 overflow-hidden flex flex-col"
        showCloseButton
      >
        <DialogHeader className="px-4 sm:px-6 pt-4 sm:pt-5 pb-0 shrink-0">
          <DialogTitle>Admin</DialogTitle>
          <DialogDescription className="sr-only">
            Workspace administration — manage users and shared configuration.
          </DialogDescription>
        </DialogHeader>

        <div className="flex gap-0 px-4 sm:px-6 pt-4 border-b border-gray-200 shrink-0">
          <TabButton active={tab === "users"} onClick={() => setTab("users")}>Users</TabButton>
          <TabButton active={tab === "workspace"} onClick={() => setTab("workspace")}>Workspace</TabButton>
          <TabButton active={tab === "serve"} onClick={() => setTab("serve")}>Workspace Serve</TabButton>
          <TabButton active={tab === "git"} onClick={() => setTab("git")}>Git Provider</TabButton>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5">
          {tab === "users" ? (
            <UsersPanel currentUserId={currentUserId} />
          ) : tab === "workspace" ? (
            <WorkspacePanel />
          ) : tab === "serve" ? (
            <ServePanel />
          ) : (
            <GitProviderPanel />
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
  const [users, setUsers] = useState<AdminUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [busyId, setBusyId] = useState<string | null>(null)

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
    if (!confirm(`Reset ${u.id}'s password to "123456"?`)) return
    setBusyId(u.id); setError("")
    try {
      const r = await resetAdminUserPassword(u.id, "123456")
      if (!r.ok) { setError(r.error ?? "reset failed"); return }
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
              <th className="text-left font-medium py-2 pr-2">User</th>
              <th className="text-left font-medium py-2 pr-2">Role</th>
              <th className="text-left font-medium py-2 pr-2">Status</th>
              <th className="text-left font-medium py-2 pr-2">Created</th>
              <th className="text-right font-medium py-2 pl-2">Actions</th>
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
                      <Button size="xs" onClick={() => activate(u.id)} disabled={busy}>
                        Activate
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => toggleRole(u)}
                      disabled={busy || lastAdmin}
                      title={lastAdmin ? "cannot demote the last admin" : undefined}
                    >
                      {u.role === "admin" ? "Demote" : "Promote"}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => resetPwd(u)}
                      disabled={busy}
                      title={`Reset ${u.id}'s password to 123456`}
                    >
                      Reset pwd
                    </Button>
                    <button
                      type="button"
                      onClick={() => remove(u)}
                      disabled={busy || isMe || lastAdmin}
                      title={
                        isMe ? "cannot delete yourself"
                        : lastAdmin ? "cannot delete the last admin"
                        : undefined
                      }
                      className="text-xs text-gray-500 hover:text-red-500 disabled:text-gray-300 disabled:cursor-not-allowed px-1.5"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              )
            })}
            {users.length === 0 && (
              <tr><td colSpan={5} className="text-center py-8 text-gray-400 text-sm">no users</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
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
  }>
}

export function WorkspacePanel() {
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
      setErr(`已重命名 "${oldName}" → "${newName}"。Workspace API key 不能跨重命名转移，请在保存前重新填 "${newName}" 的 API Key。`)
    }
    setEditingProvName(null)
  }

  const addProvider = () => {
    const n = newName.trim()
    if (!n) return
    if (draft?.providers[n]) { setErr("provider name already exists"); return }
    setDraft((d) => {
      if (!d) return d
      return { ...d, providers: { ...d.providers, [n]: {
        models: [], baseUrl: "", apiKey: "", keyDirty: false, hasKey: false, enabled: true,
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
        setErr(`${name}: ${OPENAI_COMPAT_WARN}`)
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
        }
        if (p.keyDirty && p.apiKey.trim()) out[name].apiKey = p.apiKey.trim()
      }
      const ok = await updateWorkspaceSettings({ providers: out, default: draft.default })
      if (!ok) { setErr("save failed"); return }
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
          <div className="font-medium">只支持 Anthropic 协议</div>
          <div className="text-[12px] text-amber-800/90 mt-0.5">
            请求按 Messages API 发出（POST <code className="font-mono">/v1/messages</code>，带 <code className="font-mono">x-api-key</code> + <code className="font-mono">anthropic-version</code> 头）。OpenAI 兼容端点（如百炼 <code className="font-mono">/compatible-mode/v1</code>）连接测试和 runtime 都会失败。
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
                    title="click to rename"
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
                remove
              </button>
            </div>

            {/* Fields */}
            <div className="p-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                <Labeled label="Base URL">
                  <input
                    value={p.baseUrl}
                    onChange={(e) => updateProv(name, { baseUrl: e.target.value })}
                    placeholder="https://api.example.com"
                    className={inputClass}
                  />
                  {OPENAI_COMPAT_URL_RE.test(p.baseUrl) && (
                    <div className="mt-1 text-[11px] text-amber-700 flex items-start gap-1">
                      <AlertCircle size={11} className="mt-0.5 shrink-0" />
                      <span>{OPENAI_COMPAT_WARN}</span>
                    </div>
                  )}
                </Labeled>
                <Labeled label="Max context tokens">
                  <input
                    type="number"
                    value={p.maxContextTokens ?? ""}
                    onChange={(e) => updateProv(name, { maxContextTokens: e.target.value ? Number(e.target.value) : undefined })}
                    placeholder="auto"
                    className={inputClass}
                  />
                </Labeled>
                <Labeled label={p.hasKey && !p.keyDirty ? "API Key (set — type to overwrite)" : "API Key"} className="sm:col-span-2">
                  <input
                    type="password"
                    value={p.apiKey}
                    onChange={(e) => updateProv(name, { apiKey: e.target.value, keyDirty: true })}
                    placeholder={p.hasKey && !p.keyDirty ? "•••••• stored" : "API key"}
                    className={inputClass}
                  />
                </Labeled>
              </div>

              {/* Model list */}
              <div className="border-t border-gray-100 pt-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
                    Models ({p.models.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setAddingModel((a) => ({ ...a, [name]: !isAddingModel }))}
                    className="text-[11px] text-gray-500 hover:text-gray-900 inline-flex items-center gap-1 transition-colors"
                  >
                    <Plus size={11} /> add model
                  </button>
                </div>

                {isAddingModel && (
                  <div className="flex items-center gap-1.5 mb-2">
                    <input
                      autoFocus
                      value={newModelName[name] ?? ""}
                      onChange={(e) => setNewModelName((a) => ({ ...a, [name]: e.target.value }))}
                      onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) addModel(name); if (e.key === "Escape") setAddingModel((a) => ({ ...a, [name]: false })) }}
                      placeholder="model ID (e.g. claude-sonnet-4-20250514)"
                      className={cn(inputClass, "flex-1 text-[11px]")}
                    />
                    <Button size="xs" onClick={() => addModel(name)}>add</Button>
                    <Button variant="ghost" size="xs" onClick={() => setAddingModel((a) => ({ ...a, [name]: false }))}>cancel</Button>
                  </div>
                )}

                {p.models.length === 0 && !isAddingModel && (
                  <div className="text-[11px] text-gray-400 italic py-2">no models — add one above</div>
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
                        title={isDefaultModel ? "current default model" : "set as default model"}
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
                            title="click to edit model ID"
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
                        title="max context tokens (empty = auto)"
                      />
                      {/* Test button */}
                      <button
                        type="button"
                        onClick={async () => {
                          const newKey = p.apiKey.trim()
                          const tk = `${name}::${m.id}`
                          if (OPENAI_COMPAT_URL_RE.test(p.baseUrl)) {
                            setTestingModel((t) => ({ ...t, [tk]: "error" }))
                            setTestError((t) => ({ ...t, [tk]: OPENAI_COMPAT_WARN }))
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
                        title={tmErr || (p.apiKey.trim() ? "test connection" : p.hasKey ? "test connection" : "enter an API key first")}
                      >
                        {tmState === "ok" ? "OK" : tmState === "error" ? "FAIL" : tmState === "testing" ? "..." : "test"}
                      </button>
                      <button
                        type="button"
                        onClick={() => removeModel(name, m.id)}
                        className="text-gray-300 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                        title="remove model"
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
            placeholder="provider name"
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
          <Plus size={12} /> add custom provider
        </button>
      )}

      <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-gray-100">
        {err && <span className="text-xs text-red-600">{err}</span>}
        {saved && !err && <span className="text-xs text-emerald-700 flex items-center gap-1"><Check size={12} /> saved</span>}
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? "saving…" : "save providers"}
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
      if (!ok) { setError("save failed"); return }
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
          <h3 className="text-sm font-semibold text-gray-800">Standard Serve</h3>
          <Switch checked={serveEnabled} onCheckedChange={setServeEnabled} size="sm" />
        </div>
        <p className="text-xs text-gray-400 mb-3">
          Subdomain-based sharing via <code className="bg-gray-50 px-1 rounded">alias.domain</code> URLs.
        </p>

        {serveEnabled && (
          <div className="flex flex-col gap-3 pl-1">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Domain Suffix</label>
              <input type="text" value={domain} onChange={(e) => setDomainState(e.target.value)} placeholder="nip.io" className={inputClass} />
              <p className="text-[11px] text-gray-400 mt-0.5">
                URL: <code className="bg-gray-50 px-1 rounded">&lt;alias&gt;{baseUrl}</code>
              </p>
            </div>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={https} onCheckedChange={setServeHttps} size="sm" /> HTTPS
              </label>
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={withPort} onCheckedChange={setServeWithPort} size="sm" /> Show port in URL
              </label>
            </div>
            {withPort && (
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Display Port</label>
                <input type="number" value={displayPort} onChange={(e) => setServeDisplayPort(parseInt(e.target.value, 10) || 7788)} placeholder="7788" className={inputClass} />
              </div>
            )}
          </div>
        )}
      </section>

      {/* ── Dynamic Port ── */}
      <section className="border-t border-gray-200 pt-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-gray-800">Dynamic Port</h3>
          <Switch checked={dynEnabled} onCheckedChange={setDynEnabled} size="sm" />
        </div>
        <p className="text-xs text-gray-400 mb-3">
          Direct TCP/UDP port forwarding — no domain needed. Access via <code className="bg-gray-50 px-1 rounded">host:port</code>.
        </p>

        {dynEnabled && (
          <div className="flex flex-col gap-3 pl-1">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Domain / IP (optional)</label>
              <input type="text" value={dynDomain} onChange={(e) => setDynDomain(e.target.value)} placeholder={ip || "auto-detect IP"} className={inputClass} />
              <p className="text-[11px] text-gray-400 mt-0.5">
                Leave empty to auto-detect. Access URL: <code className="bg-gray-50 px-1 rounded">{(dynDomain || ip || "&lt;ip&gt;")}:&lt;external-port&gt;</code>
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Port Range</label>
              <input type="text" value={dynPortRange} onChange={(e) => setDynPortRange(e.target.value)} placeholder="10000-20000" className={inputClass} />
            </div>
            <div className="flex items-center gap-4">
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={dynUdpEnabled} onCheckedChange={setDynUdpEnabled} size="sm" /> Enable UDP
              </label>
              <label className="flex items-center gap-2 text-xs text-gray-700">
                <Switch checked={dynStaticEnabled} onCheckedChange={setDynStaticEnabled} size="sm" /> Enable static file serving
              </label>
            </div>
          </div>
        )}
      </section>

      {/* ── Ephemeral Port ── */}
      <section className="border-t border-gray-200 pt-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-gray-800">Ephemeral Port</h3>
          <Switch checked={ephEnabled} onCheckedChange={setEphEnabled} size="sm" />
        </div>
        <p className="text-xs text-gray-400 mb-3">
          Per-loop random host port via <code className="bg-gray-50 px-1 rounded">podman -p :inner</code>.
          The kernel picks an unused port on each loop container start — the URL changes after every restart.
          Recommended when you don't need a stable URL and want zero port-conflict risk.
        </p>

        {ephEnabled && (
          <div className="flex flex-col gap-3 pl-1">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Domain / IP (optional)</label>
              <input type="text" value={ephDomain} onChange={(e) => setEphDomain(e.target.value)} placeholder={ip || "auto-detect IP"} className={inputClass} />
              <p className="text-[11px] text-gray-400 mt-0.5">
                Leave empty to auto-detect. Access URL: <code className="bg-gray-50 px-1 rounded">{(ephDomain || ip || "&lt;ip&gt;")}:&lt;random&gt;</code>
              </p>
            </div>
          </div>
        )}
      </section>

      <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-200">
        {error && <span className="text-xs text-red-500">{error}</span>}
        {saved && !error && <span className="text-xs text-emerald-700 flex items-center gap-1"><Check size={12} /> saved</span>}
        <Button onClick={handleSave} disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  )
}

// ── Git Provider panel ──
//
// Enterprise (loopat-inner) feature. Workspace-wide git provider used to
// auto-provision a personal repo for each new user under a shared group/org.
// Single provider per workspace (admin picks antcode OR github). Token field
// uses the same write-only pattern as AI provider apiKey: GET hides the value,
// PUT with empty token preserves it. Wired to server/src/git-providers.ts +
// managed-repo.ts.

type GitDraft = {
  kind: GitProviderKind
  apiBase: string
  groupPath: string
  token: string                 // freshly typed; "" means "don't change"
  tokenDirty: boolean
  hasToken: boolean             // server reports — drives placeholder
  repoNameTemplate: string
  deployKeyTitle: string
  sshHost: string
  sshUser: string
  knownHostsEntry: string
}

const ANTCODE_DEFAULTS = {
  apiBase: "https://code.alibaba-inc.com/api",
  // SSH host is a different alias than the API host — antcode returns clone
  // URLs like `git@gitlab.alibaba-inc.com:...`, so this must match.
  sshHost: "gitlab.alibaba-inc.com",
  sshUser: "git",
}

function emptyDraft(kind: GitProviderKind): GitDraft {
  return {
    kind,
    apiBase: ANTCODE_DEFAULTS.apiBase,
    groupPath: "",
    token: "",
    tokenDirty: false,
    hasToken: false,
    repoNameTemplate: "{username}",
    deployKeyTitle: "loopat-{username}",
    sshHost: ANTCODE_DEFAULTS.sshHost,
    sshUser: ANTCODE_DEFAULTS.sshUser,
    knownHostsEntry: "",
  }
}

export function GitProviderPanel() {
  const [draft, setDraft] = useState<GitDraft | null>(null)
  const [saved, setSaved] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [keyscanning, setKeyscanning] = useState(false)
  const [error, setError] = useState("")
  const [info, setInfo] = useState("")

  useEffect(() => {
    setLoading(true)
    setError("")
    getGitProvider().then((p) => {
      if (!p) {
        setDraft(emptyDraft("antcode"))
        setSaved(false)
      } else {
        setSaved(true)
        setDraft({
          kind: p.kind,
          apiBase: p.apiBase,
          groupPath: p.groupPath,
          token: "",
          tokenDirty: false,
          hasToken: p.hasToken,
          repoNameTemplate: p.repoNameTemplate,
          deployKeyTitle: p.deployKeyTitle,
          sshHost: p.sshHost,
          sshUser: p.sshUser,
          knownHostsEntry: p.knownHostsEntry ?? "",
        })
      }
    }).catch((e) => {
      setError(e?.message ?? "load failed")
    }).finally(() => setLoading(false))
  }, [])

  const patch = (p: Partial<GitDraft>) => setDraft((d) => d ? { ...d, ...p } : d)

  async function handleSave() {
    if (!draft) return
    setSaving(true); setError(""); setInfo("")
    try {
      const { tokenDirty, hasToken, ...rest } = draft
      const r = await saveGitProvider({
        ...rest,
        token: tokenDirty ? draft.token : "",   // empty = preserve existing
        knownHostsEntry: draft.knownHostsEntry.trim() || undefined,
      })
      if (!r.ok) { setError(r.error ?? "save failed"); return }
      patch({ token: "", tokenDirty: false, hasToken: hasToken || tokenDirty })
      setSaved(true)
      setInfo("Saved.")
    } catch (e: any) {
      setError(e?.message ?? "save failed")
    } finally {
      setSaving(false)
    }
  }

  async function handleTest() {
    setTesting(true); setError(""); setInfo("")
    try {
      const r = await testGitProviderConnection()
      if (r.ok) setInfo("Connection OK — token authenticates and group is visible.")
      else setError(r.error ?? "test failed")
    } catch (e: any) {
      setError(e?.message ?? "test failed")
    } finally {
      setTesting(false)
    }
  }

  async function handleKeyscan() {
    if (!draft) return
    const host = draft.sshHost.trim()
    if (!host) { setError("Set SSH host first"); return }
    setKeyscanning(true); setError(""); setInfo("")
    try {
      const r = await keyscanGitHost(host)
      if (r.ok) {
        patch({ knownHostsEntry: r.entry })
        setInfo(`Fetched ${r.entry.split("\n").length} key(s) from ${host}.`)
      } else {
        setError(r.error)
      }
    } catch (e: any) {
      setError(e?.message ?? "keyscan failed")
    } finally {
      setKeyscanning(false)
    }
  }

  if (loading || !draft) return <div className="text-sm text-gray-500">Loading…</div>

  return (
    <div className="flex flex-col gap-4 min-h-full">
      <p className="text-xs text-gray-500">
        When set, registering users can opt into a managed personal repo under{" "}
        <code className="bg-gray-50 px-1 rounded">{draft.groupPath || "<group>"}</code>.
        The server uses the token to create the repo and attach a deploy key
        with push access. Token is stored on the host and never shown to non-admins.
      </p>
      {saved ? (
        <p className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded px-3 py-1.5">
          Git Provider 配置保存后不可移除。如需更换，请修改各字段后重新保存。
        </p>
      ) : (
        <p className="text-xs text-blue-600 bg-blue-50 border border-blue-200 rounded px-3 py-1.5">
          首次保存后该配置将不可移除，请确认各字段填写正确。
        </p>
      )}

      <Labeled label="Kind">
        <div className="px-3 py-1.5 text-[13px] rounded border bg-gray-50 text-gray-700 border-gray-200 inline-block">
          Aone Code
        </div>
      </Labeled>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Labeled label="API base">
          <input
            type="text"
            className={inputClass}
            value={draft.apiBase}
            onChange={(e) => patch({ apiBase: e.target.value })}
          />
        </Labeled>
        <Labeled label="Group path">
          <input
            type="text"
            className={inputClass}
            placeholder="dashscope/loopat-users"
            value={draft.groupPath}
            onChange={(e) => patch({ groupPath: e.target.value })}
          />
        </Labeled>
      </div>

      <Labeled label={`Service-account token ${draft.hasToken ? "(configured — leave blank to keep)" : ""}`}>
        <input
          type="password"
          className={inputClass}
          placeholder={draft.hasToken ? "•••••••• (saved)" : "paste token"}
          value={draft.token}
          onChange={(e) => patch({ token: e.target.value, tokenDirty: true })}
        />
      </Labeled>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Labeled label="Repo name template">
          <input
            type="text"
            className={inputClass}
            value={draft.repoNameTemplate}
            onChange={(e) => patch({ repoNameTemplate: e.target.value })}
          />
        </Labeled>
        <Labeled label="Deploy key title template">
          <input
            type="text"
            className={inputClass}
            value={draft.deployKeyTitle}
            onChange={(e) => patch({ deployKeyTitle: e.target.value })}
          />
        </Labeled>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Labeled label="SSH host">
          <input
            type="text"
            className={inputClass}
            value={draft.sshHost}
            onChange={(e) => patch({ sshHost: e.target.value })}
          />
        </Labeled>
        <Labeled label="SSH user">
          <input
            type="text"
            className={inputClass}
            value={draft.sshUser}
            onChange={(e) => patch({ sshUser: e.target.value })}
          />
        </Labeled>
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-medium text-gray-500">known_hosts entry (one ssh-keyscan line)</span>
          <button
            type="button"
            onClick={handleKeyscan}
            disabled={keyscanning || !draft.sshHost.trim()}
            className="text-[11px] px-2 py-0.5 rounded border border-gray-300 bg-white text-gray-700 hover:border-gray-500 disabled:opacity-50 disabled:cursor-not-allowed"
            title={!draft.sshHost.trim() ? "Set SSH host first" : `Run ssh-keyscan against ${draft.sshHost}`}
          >
            {keyscanning ? "Fetching…" : "Fetch from host"}
          </button>
        </div>
        <textarea
          className={`${inputClass} font-mono text-[11px] min-h-[60px]`}
          placeholder={`${draft.sshHost} ssh-ed25519 AAAA...`}
          value={draft.knownHostsEntry}
          onChange={(e) => patch({ knownHostsEntry: e.target.value })}
        />
      </div>

      <div className="flex items-center justify-between gap-3 pt-2 border-t border-gray-200">
        <div className="text-xs">
          {error && <span className="text-red-500">{error}</span>}
          {info && !error && <span className="text-gray-600">{info}</span>}
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={handleTest} disabled={testing || !draft.hasToken} title={!draft.hasToken ? "Save the token first, then test" : undefined}>
            {testing ? "Testing…" : "Test Connection"}
          </Button>
          <Button onClick={handleSave} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </div>
  )
}
