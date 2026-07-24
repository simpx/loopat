/**
 * DingTalk robot → Loopat connection management.
 *
 * These bindings are managed by the configured agent gateway; this UI drives them through Loopat's
 * own proxy (/api/dingtalk-bindings), which signs + injects X-Loopat-User-Id.
 * The browser never holds upstream AK/SK. The binding's loopatToken is
 * auto-generated server-side, so there's no token field here.
 */
import { useEffect, useState } from "react"
import {
  listDingTalkBindings, createDingTalkBinding, updateDingTalkBinding,
  deleteDingTalkBinding, testDingTalkBinding, setDingTalkBindingEnabled,
  listProfiles, getA2A,
  type DingTalkBinding,
} from "../../api"
import { useTranslation } from "react-i18next"

/** Parse the stored JSON-array string '["default"]' → string[]. */
function parseProfiles(raw: string | null): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []
  } catch {
    return []
  }
}

function parseRepos(raw: string | null | undefined): string[] {
  return raw?.split(",").map((repo) => repo.trim()).filter(Boolean) ?? []
}

export function mergeRepoOptions(available: string[], selected: string[]): string[] {
  return [...new Set([...available, ...selected])]
}

type FormState = {
  id: number | null            // null = creating
  name: string
  dingtalkClientId: string
  dingtalkClientSecret: string
  description: string
  profiles: string[]
  repos: string[]
  vault: string
}

const EMPTY_FORM: FormState = {
  id: null, name: "", dingtalkClientId: "", dingtalkClientSecret: "",
  description: "", profiles: [], repos: [], vault: "",
}

export function DingTalkBindingSection({ onTokensChanged }: { onTokensChanged?: () => void }) {
  const { t: i18nT } = useTranslation()
  const [bindings, setBindings] = useState<DingTalkBinding[]>([])
  const [loading, setLoading] = useState(true)
  const [availProfiles, setAvailProfiles] = useState<string[]>([])
  const [availRepos, setAvailRepos] = useState<string[]>([])
  const [availVaults, setAvailVaults] = useState<string[]>([])
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)   // transient result hint
  const [deleteConfirm, setDeleteConfirm] = useState<number | null>(null)   // bindingId pending delete confirm

  const load = async () => {
    setLoading(true)
    try {
      const [list, ps, a2a] = await Promise.all([listDingTalkBindings(), listProfiles(), getA2A()])
      setBindings(list)
      setAvailProfiles(ps.map((p) => p.name))
      setAvailRepos(a2a?.availableRepos ?? [])
      setAvailVaults(a2a?.availableVaults ?? [])
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])

  const reset = () => { setForm(EMPTY_FORM); setNotice(null) }

  const toggleProfile = (p: string) =>
    setForm((f) => ({ ...f, profiles: f.profiles.includes(p) ? f.profiles.filter((x) => x !== p) : [...f.profiles, p] }))

  const toggleRepo = (repo: string) =>
    setForm((f) => ({ ...f, repos: f.repos.includes(repo) ? f.repos.filter((x) => x !== repo) : [...f.repos, repo] }))

  const repoOptions = mergeRepoOptions(availRepos, form.repos)

  const submit = async () => {
    // Create: name/AppKey/AppSecret all required.
    // Edit: AppSecret may be blank (= unchanged); only name/AppKey required.
    const requireSecret = !form.id
    if (!form.name.trim() || !form.dingtalkClientId.trim() || (requireSecret && !form.dingtalkClientSecret.trim())) {
      setNotice(requireSecret ? i18nT("auto.components.settings.DingTalkBindingSection.name_appkey_appsecret_required") : i18nT("auto.components.settings.DingTalkBindingSection.name_appkey_required"))
      return
    }
    setBusy(true); setNotice(null)
    try {
      if (form.id) {
        const patch: Parameters<typeof updateDingTalkBinding>[1] = {
          name: form.name.trim(),
          description: form.description,
          dingtalkClientId: form.dingtalkClientId.trim(),
          loopatProfiles: form.profiles,
          loopatVault: form.vault,
          loopatRepo: form.repos.join(","),
        }
        if (form.dingtalkClientSecret.trim()) patch.dingtalkClientSecret = form.dingtalkClientSecret
        const ok = await updateDingTalkBinding(form.id, patch)
        setNotice(ok ? i18nT("auto.components.settings.DingTalkBindingSection.updated") : i18nT("auto.components.settings.DingTalkBindingSection.update_failed"))
      } else {
        const res = await createDingTalkBinding({
          name: form.name.trim(),
          dingtalkClientId: form.dingtalkClientId.trim(),
          dingtalkClientSecret: form.dingtalkClientSecret,
          description: form.description || undefined,
          loopatProfiles: form.profiles,
          loopatVault: form.vault || undefined,
          loopatRepo: form.repos.join(",") || undefined,
        })
        if (res.binding) {
          setNotice(i18nT("auto.components.settings.DingTalkBindingSection.created"))
          onTokensChanged?.()   // refresh the token list above (auto-gen'd token)
        } else {
          const orphan = res.tokenOrphaned
            ? i18nT("auto.components.settings.DingTalkBindingSection.token_orphaned", { label: res.orphanedTokenLabel ?? "" })
            : ""
          setNotice(res.error
            ? i18nT("auto.components.settings.DingTalkBindingSection.create_failed", { error: res.error, orphan })
            : i18nT("auto.components.settings.DingTalkBindingSection.create_failed_short", { orphan }))
          if (orphan) onTokensChanged?.()
        }
      }
      reset()
      await load()
    } finally {
      setBusy(false)
    }
  }

  const onEdit = (b: DingTalkBinding) => {
    setForm({
      id: b.id,
      name: b.name,
      dingtalkClientId: b.dingtalkClientId ?? "",
      dingtalkClientSecret: "",   // masked/hidden; leave blank = unchanged
      description: b.description ?? "",
      profiles: parseProfiles(b.loopatProfiles),
      repos: parseRepos(b.loopatRepo),
      vault: b.loopatVault ?? "",
    })
    setNotice(null)
  }

  const onDelete = async (b: DingTalkBinding) => {
    setBusy(true)
    try {
      const res = await deleteDingTalkBinding(b.id, false)
      if (!res.ok) {
        setNotice(i18nT("auto.components.settings.DingTalkBindingSection.delete_failed"))
      } else if (res.revokeStatus === "no_mapping") {
        setNotice(i18nT("auto.components.settings.DingTalkBindingSection.deleted_no_token_mapping_found_for_this_c"))
      } else if (res.revokeStatus === "revoke_failed") {
        setNotice(i18nT("auto.components.settings.DingTalkBindingSection.deleted_but_the_auto_generated_api_token"))
      } else {
        setNotice(i18nT("auto.components.settings.DingTalkBindingSection.deleted_its_api_token_was_revoked"))
      }
      onTokensChanged?.()   // refresh the token list above (revoked token)
      setDeleteConfirm(null)
      await load()
    } finally {
      setBusy(false)
    }
  }

  const onTest = async (b: DingTalkBinding) => {
    setBusy(true); setNotice(null)
    try {
      const r = await testDingTalkBinding(b.id)
      if (!r) { setNotice(i18nT("auto.components.settings.DingTalkBindingSection.test_failed")); return }
      const parts: string[] = []
      parts.push(`Loopat: ${r.loopatOk ? "✓" : "✗"} ${r.loopatDetail}`)
      if (r.dingtalkOk !== null) parts.push(`DingTalk: ${r.dingtalkOk ? "✓" : "✗"} ${r.dingtalkDetail}`)
      setNotice(parts.join(" ｜ "))
    } finally {
      setBusy(false)
    }
  }

  const onToggle = async (b: DingTalkBinding) => {
    setBusy(true)
    try {
      const ok = await setDingTalkBindingEnabled(b.id, !b.enabled)
      setNotice(ok ? (b.enabled ? i18nT("auto.components.settings.DingTalkBindingSection.disabled") : i18nT("auto.components.settings.DingTalkBindingSection.enabled")) : i18nT("auto.components.settings.DingTalkBindingSection.operation_failed"))
      await load()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-3 space-y-3">
      <div className="text-[13px] font-medium text-gray-800">{i18nT("auto.components.settings.DingTalkBindingSection.dingtalk_robot_connections")}</div>
      <p className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.settings.DingTalkBindingSection.connect_a_dingtalk_robot_to_your_loopat_ac")}</p>

      {/* list */}
      {loading ? (
        <div className="text-[11px] text-gray-400">{i18nT("auto.components.settings.DingTalkBindingSection.loading")}</div>
      ) : bindings.length === 0 ? (
        <div className="text-[11px] text-gray-400 italic">{i18nT("auto.components.settings.DingTalkBindingSection.no_connections_yet")}</div>
      ) : (
        <div className="space-y-2">
          {bindings.map((b) => (
            <div key={b.id} className="rounded border border-gray-200 px-3 py-2 space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-[12px] font-medium text-gray-800 flex-1 truncate">{b.name}</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded ${b.enabled ? "bg-green-100 text-green-700" : "bg-gray-100 text-gray-500"}`}>
                  {b.enabled ? i18nT("auto.components.settings.DingTalkBindingSection.status_enabled") : i18nT("auto.components.settings.DingTalkBindingSection.status_disabled")}
                </span>
              </div>
              <div className="text-[10px] text-gray-500 flex flex-wrap gap-x-3 gap-y-0.5">
                <span>{i18nT("auto.components.settings.DingTalkBindingSection.appkey_label")} <code className="bg-gray-50 px-1 rounded">{b.dingtalkClientId || "—"}</code></span>
                <span>{i18nT("auto.components.settings.DingTalkBindingSection.token_label")} <code className="bg-gray-50 px-1 rounded">{b.loopatToken || "—"}</code></span>
                {parseProfiles(b.loopatProfiles).length > 0 && (
                  <span>{i18nT("auto.components.settings.DingTalkBindingSection.profiles_label")} {parseProfiles(b.loopatProfiles).join(", ")}</span>
                )}
                {parseRepos(b.loopatRepo).length > 0 && (
                  <span>{i18nT("auto.components.settings.DingTalkBindingSection.repos_label")} {parseRepos(b.loopatRepo).join(", ")}</span>
                )}
                {b.loopatVault && <span>{i18nT("auto.components.settings.DingTalkBindingSection.vault_label")} {b.loopatVault}</span>}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                <button onClick={() => onTest(b)} disabled={busy} className="text-[11px] h-6 px-2 rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-50">{i18nT("auto.components.settings.DingTalkBindingSection.test")}</button>
                <button onClick={() => onToggle(b)} disabled={busy} className="text-[11px] h-6 px-2 rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-50">{b.enabled ? i18nT("auto.components.settings.DingTalkBindingSection.disable") : i18nT("auto.components.settings.DingTalkBindingSection.enable")}</button>
                <button onClick={() => onEdit(b)} disabled={busy} className="text-[11px] h-6 px-2 rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-50">{i18nT("auto.components.settings.DingTalkBindingSection.edit")}</button>
                {deleteConfirm === b.id ? (
                  <>
                    <button onClick={() => onDelete(b)} disabled={busy} className="text-[11px] h-6 px-2 rounded text-red-600 hover:text-red-800 font-medium disabled:opacity-50">{i18nT("auto.components.settings.DingTalkBindingSection.confirm")}</button>
                    <button onClick={() => setDeleteConfirm(null)} disabled={busy} className="text-[11px] h-6 px-2 rounded text-gray-400 hover:text-gray-600 disabled:opacity-50">{i18nT("auto.components.settings.DingTalkBindingSection.cancel_delete")}</button>
                  </>
                ) : (
                  <button onClick={() => setDeleteConfirm(b.id)} disabled={busy} className="text-[11px] h-6 px-2 rounded border border-red-200 text-red-600 hover:bg-red-50 disabled:opacity-50">{i18nT("auto.components.settings.DingTalkBindingSection.delete")}</button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* create / edit form */}
      <div className="border-t border-gray-100 pt-3 space-y-2">
        <div className="text-[11px] font-medium text-gray-600">{form.id ? i18nT("auto.components.settings.DingTalkBindingSection.edit_id", { id: form.id }) : i18nT("auto.components.settings.DingTalkBindingSection.new_connection")}</div>
        <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={i18nT("auto.components.settings.DingTalkBindingSection.name_e_g_frontend_bot")}
          className="w-full h-8 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500" />
        <input value={form.dingtalkClientId} onChange={(e) => setForm({ ...form, dingtalkClientId: e.target.value })} placeholder={i18nT("auto.components.settings.DingTalkBindingSection.dingtalk_appkey_robotcode_auto_equals_it")}
          className="w-full h-8 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500" />
        <input value={form.dingtalkClientSecret} onChange={(e) => setForm({ ...form, dingtalkClientSecret: e.target.value })} placeholder={form.id ? i18nT("auto.components.settings.DingTalkBindingSection.appsecret_leave_empty_to_keep") : i18nT("auto.components.settings.DingTalkBindingSection.dingtalk_appsecret")}
          className="w-full h-8 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500" />
        <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder={i18nT("auto.components.settings.DingTalkBindingSection.description_optional_100_chars")}
          className="w-full h-8 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500" />

        <div className="space-y-1">
          <div className="text-[11px] text-gray-500">{i18nT("auto.components.settings.DingTalkBindingSection.profiles")}</div>
          {availProfiles.length === 0 ? (
            <div className="text-[11px] text-gray-400 italic">{i18nT("auto.components.settings.DingTalkBindingSection.no_profiles_in_your_knowledge_repo")}</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {availProfiles.map((p) => (
                <button key={p} onClick={() => toggleProfile(p)}
                  className={`text-[11px] px-2 h-6 rounded border ${form.profiles.includes(p) ? "bg-gray-900 text-white border-gray-900" : "bg-white text-gray-600 border-gray-300 hover:bg-gray-50"}`}>
                  {p}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-1">
          <div className="text-[11px] text-gray-500">{i18nT("auto.components.settings.DingTalkBindingSection.repos")}</div>
          {repoOptions.length === 0 ? (
            <div className="text-[11px] text-gray-400 italic">{i18nT("auto.components.settings.DingTalkBindingSection.no_repos_configured")}</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {repoOptions.map((repo) => (
                <button key={repo} onClick={() => toggleRepo(repo)}
                  className={`text-[11px] px-2 h-6 rounded border ${form.repos.includes(repo) ? "bg-gray-900 text-white border-gray-900" : "bg-white text-gray-600 border-gray-300 hover:bg-gray-50"}`}>
                  {repo}{!availRepos.includes(repo) ? ` (${i18nT("auto.components.settings.DingTalkBindingSection.repo_unavailable")})` : ""}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] text-gray-500">{i18nT("auto.components.settings.DingTalkBindingSection.vault")}</span>
          <select value={form.vault} onChange={(e) => setForm({ ...form, vault: e.target.value })}
            className="h-7 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500">
            <option value="">{i18nT("auto.components.settings.DingTalkBindingSection.default_vault")}</option>
            {availVaults.filter((v) => v !== "default").map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <button onClick={submit} disabled={busy}
            className="h-8 px-3 rounded text-xs bg-gray-900 hover:bg-gray-800 text-white disabled:opacity-50">
            {busy ? "…" : form.id ? i18nT("auto.components.settings.DingTalkBindingSection.save") : i18nT("auto.components.settings.DingTalkBindingSection.create")}
          </button>
          {form.id && <button onClick={reset} className="text-[11px] text-gray-500 hover:text-gray-800">{i18nT("auto.components.settings.DingTalkBindingSection.cancel")}</button>}
        </div>
      </div>

      {notice && (
        <div className="text-[11px] text-gray-600 bg-gray-50 border border-gray-200 rounded px-2 py-1.5 whitespace-pre-wrap">{notice}</div>
      )}
    </div>
  )
}
