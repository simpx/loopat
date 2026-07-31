/**
 * A2A (Agent-to-Agent) settings: this account exposed as an A2A agent.
 * Edit the agent card (name/description), pick the default profiles + vault
 * that A2A-created loops use, and (re)generate the service key.
 */
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Switch } from "@/components/ui/switch"
import { useClipboard } from "@/lib/useClipboard"
import {
  getA2A,
  saveA2A,
  regenA2AKey,
  createA2AToken,
  updateA2AToken,
  deleteA2AToken,
  type A2ASettings,
  type A2ATokenView,
  type A2ASkill,
  type A2ARequiredRequestField,
  type ProfileEntry,
} from "../../api"

const REQUIRED_REQUEST_FIELD_OPTIONS: Array<{
  field: A2ARequiredRequestField
  labelKey: string
}> = [
  { field: "message.contextId", labelKey: "required_context_id" },
  { field: "message.metadata.source", labelKey: "required_source" },
  { field: "message.metadata.user.nickname", labelKey: "required_nickname" },
  { field: "message.metadata.user.staffId", labelKey: "required_staff_id" },
]

function ProfileTierBadge({ tier }: { tier: "workspace" | "personal" }) {
  const color = tier === "personal" ? "text-violet-600" : "text-gray-400"
  return <span className={`ml-1 text-[9px] uppercase tracking-wide ${color}`}>{tier === "personal" ? "p" : "w"}</span>
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const { copied, copy } = useClipboard()
  return (
    <div className="flex items-center gap-2">
      <span className="text-[11px] text-gray-500 w-20 shrink-0">{label}</span>
      <code className="flex-1 min-w-0 truncate bg-white border border-gray-200 rounded px-2 py-1 text-[10px] font-mono">{value}</code>
      <button
        onClick={() => copy(value)}
        className="text-[11px] text-gray-500 hover:text-gray-800 shrink-0"
      >
        {copied ? "copied" : "copy"}
      </button>
    </div>
  )
}

export function A2ASection() {
  const { t: i18nT } = useTranslation()
  const [a2a, setA2A] = useState<A2ASettings | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [profiles, setProfiles] = useState<string[]>([])
  const [vault, setVault] = useState("")
  const [repo, setRepo] = useState("")
  const [a2aRouterEnabled, setA2ARouterEnabled] = useState(false)
  const [a2aRouterRolloutPercent, setA2ARouterRolloutPercent] = useState(100)
  const [skills, setSkills] = useState<A2ASkill[]>([])
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [newKey, setNewKey] = useState<string | null>(null)
  const [keyBusy, setKeyBusy] = useState(false)

  function clampPercent(value: number) {
    return Math.max(0, Math.min(100, Number.isFinite(value) ? Math.floor(value) : 0))
  }

  const load = async () => {
    const r = await getA2A()
    if (!r) return
    setA2A(r)
    setName(r.card.name)
    setDescription(r.card.description)
    setProfiles(r.profiles)
    setVault(r.vault)
    setRepo(r.repo ?? "")
    setA2ARouterEnabled(r.a2aRouterEnabled === true)
    setA2ARouterRolloutPercent(clampPercent(r.a2aRouterRolloutPercent ?? 100))
    setSkills(r.card.skills ?? [])
  }
  useEffect(() => { load() }, [])

  const updateSkill = (i: number, patch: Partial<A2ASkill>) =>
    setSkills((cur) => cur.map((s, idx) => idx === i ? { ...s, ...patch } : s))
  const addSkill = () =>
    setSkills((cur) => [...cur, { id: `skill_${cur.length + 1}`, name: "", description: "", tags: [], streaming: true }])
  const removeSkill = (i: number) => setSkills((cur) => cur.filter((_, idx) => idx !== i))

  const toggleProfile = (p: string) =>
    setProfiles((cur) => (cur.includes(p) ? cur.filter((x) => x !== p) : [...cur, p]))

  const save = async () => {
    setSaving(true)
    try {
      const ok = await saveA2A({ card: { name, description, skills }, profiles, vault, repo, a2aRouterEnabled, a2aRouterRolloutPercent })
      if (ok) {
        setSavedFlash(true)
        setTimeout(() => setSavedFlash(false), 1500)
        load()
      } else {
        // saveA2A returned false on non-OK HTTP — surface a minimal hint
        // without a global toast (this section is its own self-contained card).
        console.warn(i18nT("auto.components.settings.A2ASection.a2asection_savea2a_returned_not_ok"))
      }
    } catch (e) {
      console.error(i18nT("auto.components.settings.A2ASection.a2asection_save_failed"), e)
    } finally {
      setSaving(false)
    }
  }

  const regenKey = async () => {
    setKeyBusy(true)
    const token = await regenA2AKey()
    setKeyBusy(false)
    if (token) { setNewKey(token); load() }
  }

  if (!a2a) return null

  // Defensive: tolerate older backends that don't return availableRepos.
  const availableRepos = a2a.availableRepos ?? []

  return (
    <div className="rounded-lg border border-gray-200 bg-white px-4 py-3 space-y-3">
      <div className="text-[13px] font-medium text-gray-800">{i18nT("auto.components.settings.A2ASection.a2a_agent_to_agent")}</div>
      <p className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.settings.A2ASection.this_account_is_exposed_as_a_standard_a2a")}</p>

      <div className="space-y-1.5">
        <CopyRow label={i18nT("auto.components.settings.A2ASection.agent_card")} value={a2a.cardUrl} />
        <CopyRow label={i18nT("auto.components.settings.A2ASection.endpoint")} value={a2a.endpoint} />
      </div>

      {/* Card editor */}
      <div className="border-t border-gray-100 pt-3 space-y-2">
        <div className="text-[11px] font-medium text-gray-600">{i18nT("auto.components.settings.A2ASection.agent_card_2")}</div>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={i18nT("auto.components.settings.A2ASection.agent_name_default_loopat_agent")}
          className="w-full h-8 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500"
        />
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={i18nT("auto.components.settings.A2ASection.description_shown_to_orchestrators_what_t")}
          rows={2}
          className="w-full px-2 py-1 rounded border border-gray-300 text-[12px] resize-none focus:outline-none focus:border-gray-500"
        />

        {/* Skills editor */}
        <div className="flex items-center justify-between pt-1">
          <span className="text-[11px] text-gray-500">{i18nT("auto.components.settings.A2ASection.skills")}<span className="text-gray-400">{i18nT("a2a.skillsHint")}</span>
          </span>
          <button onClick={addSkill} className="text-[11px] px-2 h-6 rounded border border-gray-300 text-gray-700 hover:bg-gray-50">{i18nT("auto.components.settings.A2ASection.skill")}</button>
        </div>
        {skills.length === 0 ? (
          <div className="text-[11px] text-gray-400 italic">{i18nT("a2a.noCustomSkills")}</div>
        ) : (
          <div className="space-y-1.5">
            {skills.map((sk, i) => (
              <div key={i} className="rounded border border-gray-200 p-2 space-y-1.5">
                <div className="flex gap-1.5">
                  <input value={sk.id} onChange={(e) => updateSkill(i, { id: e.target.value })} placeholder={i18nT("auto.components.settings.A2ASection.id_e_g_cs_qa")}
                    className="w-32 h-7 px-1.5 rounded border border-gray-200 text-[11px] font-mono focus:outline-none focus:border-gray-400" />
                  <input value={sk.name} onChange={(e) => updateSkill(i, { name: e.target.value })} placeholder="name"
                    className="flex-1 h-7 px-1.5 rounded border border-gray-200 text-[11px] focus:outline-none focus:border-gray-400" />
                  <button onClick={() => removeSkill(i)} className="text-[11px] text-red-600 hover:text-red-700 px-1">remove</button>
                </div>
                <textarea value={sk.description} onChange={(e) => updateSkill(i, { description: e.target.value })} placeholder={i18nT("auto.components.settings.A2ASection.what_this_skill_does")}
                  rows={2} className="w-full px-1.5 py-1 rounded border border-gray-200 text-[11px] resize-none focus:outline-none focus:border-gray-400" />
                <div className="flex items-center gap-3">
                  <input value={(sk.tags ?? []).join(", ")} onChange={(e) => updateSkill(i, { tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) })}
                    placeholder={i18nT("auto.components.settings.A2ASection.tags_comma_separated")} className="flex-1 h-6 px-1.5 rounded border border-gray-200 text-[11px] focus:outline-none focus:border-gray-400" />
                  <label className="flex items-center gap-1 text-[11px] text-gray-600 shrink-0">
                    <input type="checkbox" checked={sk.streaming !== false} onChange={(e) => updateSkill(i, { streaming: e.target.checked })} />
                    streaming
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Default profiles + vault */}
      <div className="border-t border-gray-100 pt-3 space-y-2">
        <div className="text-[11px] font-medium text-gray-600">{i18nT("auto.components.settings.A2ASection.loops_created_via_a2a_use")}</div>
        <div>
          <div className="text-[11px] text-gray-500 mb-1">{i18nT("auto.components.settings.A2ASection.profiles")}</div>
          {a2a.availableProfiles.length === 0 ? (
            <div className="text-[11px] text-gray-400 italic">{i18nT("auto.components.settings.A2ASection.no_profiles_in_your_knowledge_repo")}</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {a2a.availableProfiles.map((p) => (
                <button
                  key={`${p.tier}:${p.name}`}
                  onClick={() => toggleProfile(p.name)}
                  className={`text-[11px] px-2 h-6 rounded border ${
                    profiles.includes(p.name)
                      ? "bg-gray-900 text-white border-gray-900"
                      : "bg-white text-gray-600 border-gray-300 hover:bg-gray-50"
                  }`}
                  title={p.description}
                >
                  {p.name}
                  <ProfileTierBadge tier={p.tier} />
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-gray-500">{i18nT("auto.components.settings.A2ASection.vault")}</span>
          <select
            value={vault}
            onChange={(e) => setVault(e.target.value)}
            className="h-7 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500"
          >
            <option value="">default</option>
            {a2a.availableVaults.filter((v) => v !== "default").map((v) => (
              <option key={v} value={v}>{v}</option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-gray-500">{i18nT("auto.components.settings.A2ASection.repo")}</span>
          <select
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            className="h-7 px-2 rounded border border-gray-300 text-[12px] focus:outline-none focus:border-gray-500"
          >
            <option value="">none</option>
            {availableRepos.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="border-t border-gray-100 pt-3">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-gray-600">{i18nT("a2a.router")}</div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-gray-400">{i18nT("a2a.routerHint")}</p>
          </div>
          <Switch checked={a2aRouterEnabled} onCheckedChange={setA2ARouterEnabled} size="sm" />
        </div>
        <div className="mt-2 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-gray-600">{i18nT("a2a.routerRollout")}</div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-gray-400">{i18nT("a2a.routerRolloutHint")}</p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              value={a2aRouterRolloutPercent}
              onChange={(e) => setA2ARouterRolloutPercent(clampPercent(Number(e.target.value)))}
              disabled={!a2aRouterEnabled}
              className="w-16 h-7 px-1.5 rounded border border-gray-200 text-[12px] text-right disabled:bg-gray-50 disabled:text-gray-400 focus:outline-none focus:border-gray-500"
            />
            <span className="text-[11px] text-gray-400">%</span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3 pt-1">
        <button
          onClick={save}
          disabled={saving}
          className="text-[12px] px-3 h-8 rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40"
        >
          {saving ? "Saving…" : i18nT("auto.components.settings.A2ASection.save")}
        </button>
        {savedFlash && <span className="text-[11px] text-green-700">saved</span>}
      </div>

      {/* Key */}
      <div className="border-t border-gray-100 pt-3 space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-medium text-gray-600">{i18nT("auto.components.settings.A2ASection.service_key")}{a2a.hasKey ? <span className="text-green-700">{i18nT("auto.components.settings.A2ASection.set")}</span> : <span className="text-amber-700">{i18nT("auto.components.settings.A2ASection.none")}</span>}
          </div>
          <button
            onClick={regenKey}
            disabled={keyBusy}
            className="text-[11px] px-2 h-6 rounded border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40"
          >
            {keyBusy ? "…" : a2a.hasKey ? "regenerate" : "generate"}
          </button>
        </div>
        <p className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.settings.A2ASection.the_orchestrator_presents_this_token")}<code className="bg-gray-100 px-1 rounded text-[10px]">{i18nT("auto.components.settings.A2ASection.authorization_bearer")}</code>{i18nT("auto.components.settings.A2ASection.to_call_your_agent_calls_run_as_you_wi")}</p>
        {newKey && (
          <div className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 space-y-1">
            <div className="text-[11px] text-amber-800">{i18nT("auto.components.settings.A2ASection.copy_now_shown_once")}</div>
            <CopyRow label={i18nT("auto.components.settings.A2ASection.key")} value={newKey} />
          </div>
        )}
      </div>

      {/* Per-token profiles: each token can drive a different profile/vault */}
      <TokenManager
        tokens={a2a.tokens ?? []}
        availableProfiles={a2a.availableProfiles}
        availableVaults={a2a.availableVaults}
        endpoint={a2a.endpoint}
        onChanged={load}
      />
    </div>
  )
}

/** Multiple A2A tokens, each with its own profile/vault override (falls back to
 *  the user-level defaults above when left empty). */
function TokenManager({
  tokens,
  availableProfiles,
  availableVaults,
  endpoint,
  onChanged,
}: {
  tokens: A2ATokenView[]
  availableProfiles: ProfileEntry[]
  availableVaults: string[]
  endpoint: string
  onChanged: () => void
}) {
  const { t: i18nT } = useTranslation()
  const [newLabel, setNewLabel] = useState("")
  const [busy, setBusy] = useState(false)
  const [revealed, setRevealed] = useState<{ label: string; token: string } | null>(null)

  const create = async () => {
    if (busy) return
    setBusy(true)
    const r = await createA2AToken({ label: newLabel.trim() || "a2a-token" })
    setBusy(false)
    if (r) { setRevealed({ label: newLabel.trim() || "a2a-token", token: r.token }); setNewLabel(""); onChanged() }
  }

  return (
    <div className="border-t border-gray-100 pt-3 space-y-2">
      <div className="text-[11px] font-medium text-gray-600">{i18nT("auto.components.settings.A2ASection.per_token_profiles")}<span className="ml-1 font-normal text-gray-400">{i18nT("a2a.tokenProfilesHint")}</span>
      </div>

      <div className="flex gap-2">
        <input
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          placeholder={i18nT("auto.components.settings.A2ASection.new_token_label_e_g_customer_service")}
          className="flex-1 text-[12px] px-2 h-7 rounded border border-gray-200 focus:outline-none focus:border-gray-400"
        />
        <button onClick={create} disabled={busy}
          className="text-[11px] px-2.5 h-7 rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40">
          {busy ? "..." : i18nT("auto.components.settings.A2ASection.token")}
        </button>
      </div>

      {revealed && (
        <div className="rounded border border-amber-200 bg-amber-50 px-2 py-1.5 space-y-1">
          <div className="text-[11px] text-amber-800">token「{revealed.label}{i18nT("auto.components.settings.A2ASection.copy_now_shown_once_2")}</div>
          <CopyRow label={i18nT("auto.components.settings.A2ASection.token_2")} value={revealed.token} />
        </div>
      )}

      {tokens.length === 0 ? (
        <div className="text-[11px] text-gray-400 italic">{i18nT("auto.components.settings.A2ASection.no_tokens_yet")}</div>
      ) : (
        <div className="space-y-2">
          {tokens.map((t) => (
            <TokenRow key={t.tokenId} token={t} availableProfiles={availableProfiles} availableVaults={availableVaults} endpoint={endpoint} onChanged={onChanged} />
          ))}
        </div>
      )}
    </div>
  )
}

function TokenRow({
  token,
  availableProfiles,
  availableVaults,
  endpoint,
  onChanged,
}: {
  token: A2ATokenView
  availableProfiles: ProfileEntry[]
  availableVaults: string[]
  endpoint: string
  onChanged: () => void
}) {
  const { t: i18nT } = useTranslation()
  const [open, setOpen] = useState(false)
  const [profiles, setProfiles] = useState<string[]>(token.profiles ?? [])
  const [vault, setVault] = useState(token.vault ?? "")
  const [cardName, setCardName] = useState(token.card?.name ?? "")
  const [cardDesc, setCardDesc] = useState(token.card?.description ?? "")
  const [cardSkills, setCardSkills] = useState<A2ASkill[]>(token.card?.skills ?? [])
  const [requiredRequestFields, setRequiredRequestFields] = useState<A2ARequiredRequestField[]>(token.requiredRequestFields ?? [])
  const [busy, setBusy] = useState(false)
  const card = { name: cardName, description: cardDesc, skills: cardSkills }
  const cardDirty = JSON.stringify(card) !== JSON.stringify({ name: token.card?.name ?? "", description: token.card?.description ?? "", skills: token.card?.skills ?? [] })
  const requiredFieldsDirty = JSON.stringify([...requiredRequestFields].sort()) !== JSON.stringify([...(token.requiredRequestFields ?? [])].sort())
  const dirty = JSON.stringify([...profiles].sort()) !== JSON.stringify([...(token.profiles ?? [])].sort()) || vault !== (token.vault ?? "") || cardDirty || requiredFieldsDirty

  const toggle = (p: string) => setProfiles((cur) => cur.includes(p) ? cur.filter((x) => x !== p) : [...cur, p])
  const toggleRequiredField = (field: A2ARequiredRequestField) =>
    setRequiredRequestFields((cur) => cur.includes(field) ? cur.filter((x) => x !== field) : [...cur, field])
  const save = async () => {
    setBusy(true)
    await updateA2AToken(token.tokenId, { profiles, vault, card, requiredRequestFields })
    setBusy(false)
    onChanged()
  }
  const remove = async () => { if (!confirm(`Delete token「${token.label}」?`)) return; setBusy(true); await deleteA2AToken(token.tokenId); setBusy(false); onChanged() }
  const updSkill = (i: number, patch: Partial<A2ASkill>) => setCardSkills((cur) => cur.map((s, idx) => idx === i ? { ...s, ...patch } : s))
  const addSkill = () => setCardSkills((cur) => [...cur, { id: `skill_${cur.length + 1}`, name: "", description: "", tags: [], streaming: true }])
  const rmSkill = (i: number) => setCardSkills((cur) => cur.filter((_, idx) => idx !== i))
  const cardUrl = `${endpoint}/token/${token.tokenId}/agent-card.json`

  // Collapsed summary of the saved (not in-progress) config.
  const summary =
    (token.card?.name ? `card: ${token.card.name} · ` : "") +
    (token.profiles && token.profiles.length ? token.profiles.join(", ") : i18nT("auto.components.settings.A2ASection.default_profile")) +
    (token.vault ? ` · vault ${token.vault}` : "") +
    (token.requiredRequestFields?.length ? ` · required ${token.requiredRequestFields.length}` : "")

  return (
    <div className="rounded border border-gray-200">
      {/* Header row — click to expand */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between px-2.5 py-1.5 hover:bg-gray-50 text-left"
      >
        <span className="flex items-center gap-2 min-w-0">
          <span className={`text-gray-400 text-[10px] transition-transform ${open ? "rotate-90" : ""}`}>▶</span>
          <span className="text-[12px] font-medium text-gray-700 shrink-0">{token.label}</span>
          <span className="text-[10px] text-gray-400 truncate">{summary}</span>
        </span>
        <span className="flex items-center gap-2 shrink-0">
          {dirty && <span className="text-[10px] text-amber-600">{i18nT("common.unsaved")}</span>}
          <span className="text-[10px] text-gray-400">{open ? i18nT("common.collapse") : i18nT("common.configure")}</span>
        </span>
      </button>

      {open && (
        <div className="px-2.5 pb-2 pt-1 space-y-1.5 border-t border-gray-100">
          <div className="flex flex-wrap gap-1">
            {availableProfiles.length === 0 ? (
              <span className="text-[11px] text-gray-400 italic">{i18nT("auto.components.settings.A2ASection.no_profiles_in_knowledge_repo")}</span>
            ) : availableProfiles.map((p) => (
              <button key={`${p.tier}:${p.name}`} onClick={() => toggle(p.name)}
                title={p.description}
                className={profiles.includes(p.name)
                  ? "text-[11px] px-2 h-6 rounded border border-gray-800 bg-gray-800 text-white"
                  : "text-[11px] px-2 h-6 rounded border border-gray-200 text-gray-600 hover:bg-gray-50"}>
                {p.name}
                <ProfileTierBadge tier={p.tier} />
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-gray-400">vault</span>
              <select value={vault} onChange={(e) => setVault(e.target.value)}
                className="text-[11px] px-1.5 h-6 rounded border border-gray-200">
                <option value="">(default)</option>
                {availableVaults.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
              <span className="text-[10px] text-gray-400">{profiles.length === 0 ? i18nT("a2a.useDefaultProfile") : i18nT("a2a.profileCount", { count: profiles.length })}</span>
            </div>
            <div className="flex items-center gap-2">
              {dirty && <button onClick={save} disabled={busy} className="text-[11px] px-2 h-6 rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40">{busy ? "..." : "save"}</button>}
              <button onClick={remove} disabled={busy} className="text-[11px] text-red-600 hover:text-red-700">delete</button>
            </div>
          </div>

          <div className="border-t border-gray-100 pt-1.5 space-y-1">
            <div className="text-[10px] font-medium text-gray-500">
              {i18nT("auto.components.settings.A2ASection.required_request_fields")}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
              {REQUIRED_REQUEST_FIELD_OPTIONS.map(({ field, labelKey }) => (
                <label key={field} className="flex items-start gap-1.5 text-[10px] text-gray-600">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={requiredRequestFields.includes(field)}
                    onChange={() => toggleRequiredField(field)}
                  />
                  <span>
                    <code>{field}</code>
                    <span className="block text-gray-400">
                      {i18nT(`auto.components.settings.A2ASection.${labelKey}`)}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <div className="text-[10px] text-gray-400">
              {i18nT("auto.components.settings.A2ASection.required_request_fields_hint")}
            </div>
          </div>

          {/* Per-token agent card — this token exposes its own agent identity */}
          <div className="border-t border-gray-100 pt-1.5 space-y-1.5">
            <div className="text-[10px] font-medium text-gray-500">{i18nT("auto.components.settings.A2ASection.agent_card_此_token_对外身份_留空则用用户级_card")}</div>
            <input value={cardName} onChange={(e) => setCardName(e.target.value)} placeholder={i18nT("auto.components.settings.A2ASection.card_name_e_g_sre_诊断助手")}
              className="w-full h-6 px-1.5 rounded border border-gray-200 text-[11px] focus:outline-none focus:border-gray-400" />
            <textarea value={cardDesc} onChange={(e) => setCardDesc(e.target.value)} placeholder={i18nT("auto.components.settings.A2ASection.description_这个_agent_对外能干啥")} rows={2}
              className="w-full px-1.5 py-1 rounded border border-gray-200 text-[11px] resize-none focus:outline-none focus:border-gray-400" />
            <div className="flex items-center justify-between">
              <span className="text-[10px] text-gray-400">skills</span>
              <button onClick={addSkill} className="text-[10px] px-1.5 h-5 rounded border border-gray-200 text-gray-600 hover:bg-gray-50">{i18nT("auto.components.settings.A2ASection.skill")}</button>
            </div>
            {cardSkills.map((sk, i) => (
              <div key={i} className="flex items-center gap-1">
                <input value={sk.id} onChange={(e) => updSkill(i, { id: e.target.value })} placeholder="id"
                  className="w-24 h-5 px-1 rounded border border-gray-200 text-[10px] font-mono" />
                <input value={sk.name} onChange={(e) => updSkill(i, { name: e.target.value })} placeholder="name"
                  className="flex-1 h-5 px-1 rounded border border-gray-200 text-[10px]" />
                <label className="flex items-center gap-0.5 text-[10px] text-gray-500"><input type="checkbox" checked={sk.streaming !== false} onChange={(e) => updSkill(i, { streaming: e.target.checked })} />{i18nT("auto.components.settings.A2ASection.流式")}</label>
                <button onClick={() => rmSkill(i)} className="text-[10px] text-red-500">×</button>
              </div>
            ))}
            <div className="text-[10px] text-gray-400 break-all">{i18nT("auto.components.settings.A2ASection.card_url")}<code className="bg-gray-50 px-1 rounded">{cardUrl}</code></div>
          </div>
        </div>
      )}
    </div>
  )
}
