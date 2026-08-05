import { useState, useEffect, useCallback } from "react"
import { useTranslation } from "react-i18next"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Check, AlertCircle, Copy, Plus } from "lucide-react"
import copyToClipboard from "copy-to-clipboard"
import { cn } from "@/lib/utils"
import {
  listAdminUsers,
  activateAdminUser,
  setAdminUserRole,
  deleteAdminUser,
  resetAdminUserPassword,
  getServeConfig,
  setServeConfig,
  getWorkspaceSettings,
  updateWorkspaceSettings,
  getAdminPresets,
  testProviderConnection,
  normalizePresetModel,
  type AdminUser,
  type ModelEntry,
  type ProviderPreset,
} from "@/api"
import {
  ProviderCardEditor,
  parseHeaderRows,
  serializeHeaderRows,
  OPENAI_COMPAT_URL_RE,
  type HeaderRow,
  type ProviderCardValue,
} from "@/components/settings/ProviderCardEditor"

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

// ────────────────────────────────────────────────────────────────────────────
// Team / workspace provider editor (admin-only)
//
// Rebuilt to reuse the shared ProviderCardEditor. The team↔personal secrecy
// asymmetry lives in the adapter below: workspace API keys are stored server
// side (never returned), so the draft carries a plaintext `apiKey` with
// keyDirty/hasKey semantics — only a freshly-typed key (keyDirty) is sent on
// save, and an untouched provider keeps its stored key via the server merge.
// No drag reorder here (team ordering is not user-sortable), so we omit
// dragHandleProps.
// ────────────────────────────────────────────────────────────────────────────

type WorkspaceProviderDraft = {
  models: ModelEntry[]
  baseUrl: string
  enabled: boolean
  apiKey: string
  keyDirty: boolean
  hasKey: boolean
  bearerAuth: boolean
  customHeaders: HeaderRow[]
}

type WorkspaceDraft = {
  default: string
  providers: Record<string, WorkspaceProviderDraft>
}

export function WorkspacePanel() {
  const { t: i18nT } = useTranslation()
  const [draft, setDraft] = useState<WorkspaceDraft | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [newName, setNewName] = useState("")
  const [adding, setAdding] = useState(false)
  const [providerPresets, setProviderPresets] = useState<ProviderPreset[]>([])

  useEffect(() => {
    getAdminPresets().then((d) => setProviderPresets(d.providerPresets)).catch(() => {})
  }, [])

  useEffect(() => {
    setLoading(true)
    setErr(null)
    getWorkspaceSettings().then((w) => {
      const next: WorkspaceDraft = { default: w.default ?? "", providers: {} }
      for (const [name, prov] of Object.entries(w.providers)) {
        next.providers[name] = {
          models: prov.models?.map((m) => ({
            id: m.id,
            enabled: m.enabled !== false,
            ...(m.maxContextTokens && m.maxContextTokens > 0 ? { maxContextTokens: m.maxContextTokens } : {}),
          })) ?? [],
          baseUrl: prov.baseUrl ?? "",
          enabled: prov.enabled !== false,
          apiKey: "",
          keyDirty: false,
          hasKey: prov.hasKey ?? false,
          bearerAuth: prov.authScheme === "bearer",
          customHeaders: parseHeaderRows(prov.customHeaders ?? ""),
        }
      }
      setDraft(next)
    }).catch((e) => {
      setErr(e?.message ?? "load failed")
    }).finally(() => setLoading(false))
  }, [])

  const names = draft ? Object.keys(draft.providers) : []

  const updateProv = (name: string, patch: Partial<WorkspaceProviderDraft>) => {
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

  const renameProvider = (oldName: string, nextName: string) => {
    const nm = nextName.trim()
    if (!nm || nm === oldName || nm === "default") return
    let warnReEnterKey = false
    setDraft((d) => {
      if (!d || !d.providers[oldName]) return d
      if (d.providers[nm]) return d
      const { [oldName]: prov, ...rest } = d.providers
      let newDefault = d.default
      if (d.default === oldName) newDefault = nm
      else if (d.default.startsWith(`${oldName}/`)) newDefault = nm + d.default.slice(oldName.length)
      // Workspace keys are server-side and never exposed to the client, so a
      // stored key can't be carried across the rename. Drop the "stored"
      // indicator and force re-entry under the new name before saving.
      if (prov.hasKey && !prov.keyDirty) warnReEnterKey = true
      return { ...d, default: newDefault, providers: { ...rest, [nm]: { ...prov, hasKey: false } } }
    })
    if (warnReEnterKey) setErr(i18nT("settings.providerRenamed", { oldName, newName: nm }))
  }

  const addProvider = () => {
    const n = newName.trim()
    if (!n) return
    if (draft?.providers[n]) { setErr(i18nT("auto.components.dialog.AdminDialog.provider_name_already_exists")); return }
    setDraft((d) => {
      if (!d) return d
      return { ...d, providers: { ...d.providers, [n]: {
        models: [], baseUrl: "", enabled: true, apiKey: "", keyDirty: false, hasKey: false, bearerAuth: false, customHeaders: [],
      } } }
    })
    setNewName("")
    setAdding(false)
    setErr(null)
  }

  const save = async () => {
    if (!draft) return
    for (const [name, p] of Object.entries(draft.providers)) {
      if (OPENAI_COMPAT_URL_RE.test(p.baseUrl)) {
        setErr(`${name}: ${i18nT("settings.openaiCompatWarn")}`)
        return
      }
    }
    setSaving(true); setErr(null)
    try {
      const out: Record<string, { models: ModelEntry[]; baseUrl: string; enabled: boolean; apiKey?: string; authScheme?: "bearer"; customHeaders?: string }> = {}
      for (const [name, p] of Object.entries(draft.providers)) {
        const models: ModelEntry[] = p.models
          .filter((m) => m.id.trim())
          .map((m) => ({
            id: m.id.trim(),
            ...(m.enabled === false ? { enabled: false } : {}),
            ...(m.maxContextTokens && m.maxContextTokens > 0 ? { maxContextTokens: m.maxContextTokens } : {}),
          }))
        const customHeaders = serializeHeaderRows(p.customHeaders)
        out[name] = {
          models,
          baseUrl: p.baseUrl.trim(),
          enabled: p.enabled,
          ...(p.bearerAuth ? { authScheme: "bearer" as const } : {}),
          ...(customHeaders ? { customHeaders } : {}),
        }
        // Only send a freshly-typed key; an untouched provider keeps its stored
        // key via the server-side merge (saveWorkspaceConfig falls back to the
        // existing apiKey when the field is empty/omitted).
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
      {/* Enterprise: Anthropic-only protocol notice. */}
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-2">
        <AlertCircle size={16} className="text-amber-700 mt-0.5 shrink-0" />
        <div className="text-[13px] text-amber-900 flex-1">
          <div className="font-medium">{i18nT("settings.anthropicOnlyTitle")}</div>
          <div className="text-[12px] text-amber-800/90 mt-0.5">{i18nT("settings.anthropicOnlyDesc")}</div>
        </div>
      </div>

      {names.map((name) => {
        const p = draft.providers[name]
        // Adapt the team plaintext draft into the storage-agnostic value the
        // shared ProviderCardEditor renders. apiKeyStored=hasKey (server-side),
        // apiKeyInput=the freshly-typed plaintext key (empty = keep stored).
        const value: ProviderCardValue = {
          baseUrl: p.baseUrl,
          bearerAuth: p.bearerAuth,
          customHeaders: p.customHeaders,
          models: p.models.map((m) => ({ id: m.id, enabled: m.enabled !== false, ...(m.maxContextTokens ? { maxContextTokens: m.maxContextTokens } : {}) })),
          enabled: p.enabled,
          apiKeyStored: p.hasKey,
          apiKeyInput: p.apiKey,
          defaultModelId: draft.default.startsWith(`${name}/`) ? draft.default.slice(name.length + 1) : undefined,
        }
        return (
          <div key={name} className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <ProviderCardEditor
              name={name}
              value={value}
              onChange={(patch) => {
                const provPatch: Partial<WorkspaceProviderDraft> = {}
                if (patch.baseUrl !== undefined) provPatch.baseUrl = patch.baseUrl
                if (patch.bearerAuth !== undefined) provPatch.bearerAuth = patch.bearerAuth
                if (patch.customHeaders !== undefined) provPatch.customHeaders = patch.customHeaders
                if (patch.enabled !== undefined) provPatch.enabled = patch.enabled
                if (patch.apiKeyInput !== undefined) { provPatch.apiKey = patch.apiKeyInput; provPatch.keyDirty = true }
                if (patch.models !== undefined) provPatch.models = patch.models
                if (Object.keys(provPatch).length > 0) updateProv(name, provPatch)
                if ("defaultModelId" in patch) {
                  const dm = patch.defaultModelId
                  setDraft((d) => d ? { ...d, default: dm ? `${name}/${dm}` : "" } : d)
                }
              }}
              onRename={(nv) => renameProvider(name, nv)}
              onRemove={() => remove(name)}
              onTestModel={async (modelId) => {
                const newKey = p.apiKey.trim()
                return newKey
                  ? await testProviderConnection(p.baseUrl, newKey, modelId)
                  : await testProviderConnection(p.baseUrl, "", modelId, name, "workspace")
              }}
            />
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
                      enabled: true,
                      apiKey: "",
                      keyDirty: false,
                      hasKey: false,
                      bearerAuth: false,
                      customHeaders: [],
                    },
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
          <Button size="sm" onClick={addProvider}>add</Button>
          <Button variant="ghost" size="sm" onClick={() => { setAdding(false); setNewName("") }}>cancel</Button>
        </div>
      ) : (
        <button
          onClick={() => setAdding(true)}
          className="self-start text-xs text-gray-500 hover:text-gray-900 inline-flex items-center gap-1"
        >
          <Plus size={12} />{i18nT("auto.components.dialog.AdminDialog.add_custom_provider")}
        </button>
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
