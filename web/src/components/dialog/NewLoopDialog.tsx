/**
 * New Loop dialog. Post-2026-05 profile model: pick zero or more profiles
 * from the workspace (`context/profiles/<name>/`). `base` is implicit and
 * shown as "always on". Empty selection still works (base + personal only).
 *
 * See docs/composition.md for the model.
 */
import { useEffect, useRef, useState, type FormEvent } from "react"
import { getDefaultProfiles, getLoopStats, listProfiles, getContextRepos, listVaults, type LoopStats, type ProfileEntry, type ContextRepoSpec } from "../../api"
import { RepoSelect } from "./RepoSelect"
import { useTranslation } from "react-i18next"

export function NewLoopDialog({
  onClose,
  onCreate,
  initialTitle,
}: {
  onClose: () => void
  onCreate: (opts: { title: string; repo?: string; profiles?: string[]; vault?: string; context?: string }) => Promise<string> | string
  initialTitle?: string
}) {
  const { t: i18nT } = useTranslation()
  const [title, setTitle] = useState(initialTitle ?? "")
  const [repo, setRepo] = useState("")
  const [selectedProfiles, setSelectedProfiles] = useState<Set<string>>(new Set())
  const [defaultProfileNames, setDefaultProfileNames] = useState<string[]>([])
  const [vault, setVault] = useState("default")
  // Context freshness as a git ref. UI default = latest (origin/HEAD).
  const [freshness, setFreshness] = useState<"latest" | "cached" | "custom">("latest")
  const [customRef, setCustomRef] = useState("")
  const [repos, setRepos] = useState<ContextRepoSpec[]>([])
  const [profiles, setProfiles] = useState<ProfileEntry[]>([])
  const [vaults, setVaults] = useState<string[]>([])
  const [stats, setStats] = useState<LoopStats | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    getContextRepos().then((r) => {
      setRepos(r.repos)
      const lastRepo = localStorage.getItem("loopat:newLoop:lastRepo")
      if (lastRepo && r.repos.some((repo) => repo.name === lastRepo)) {
        setRepo(lastRepo)
      }
    })
    // Pre-check the user's default_profiles from personal config (diff style:
    // dialog opens with the user's typical setup, they add/remove from there).
    Promise.all([listProfiles(), getDefaultProfiles()]).then(([allProfiles, defaults]) => {
      setProfiles(allProfiles)
      setDefaultProfileNames(defaults)
      // Only pre-check defaults that actually exist as profiles in the workspace
      const available = new Set(allProfiles.map((p) => p.name))
      // Restore last-used profiles if saved, otherwise fall back to default_profiles
      let saved: string[] | null = null
      try {
        const raw = localStorage.getItem("loopat:newLoop:lastProfiles")
        if (raw) saved = JSON.parse(raw)
      } catch {}
      const basis = Array.isArray(saved) ? saved : defaults
      setSelectedProfiles(new Set(basis.filter((n) => available.has(n) && n !== "base")))
    })
    listVaults().then((vs) => {
      setVaults(vs)
      const lastVault = localStorage.getItem("loopat:newLoop:lastVault")
      if (lastVault && vs.includes(lastVault)) setVault(lastVault)
      else if (vs.includes("default")) setVault("default")
      else if (vs.length > 0) setVault(vs[0])
    })
    inputRef.current?.focus()
  }, [])

  function resetToDefaults() {
    const available = new Set(profiles.map((p) => p.name))
    setSelectedProfiles(new Set(defaultProfileNames.filter((n) => available.has(n) && n !== "base")))
  }

  // Re-fetch loop stats when the selection changes (debounced so toggling
  // multiple checkboxes in quick succession only fires once).
  useEffect(() => {
    setStatsLoading(true)
    const t = setTimeout(() => {
      getLoopStats([...selectedProfiles])
        .then(setStats)
        .finally(() => setStatsLoading(false))
    }, 120)
    return () => clearTimeout(t)
  }, [selectedProfiles])

  const isDirtyFromDefaults = (() => {
    const defaults = new Set(defaultProfileNames.filter((n) => n !== "base"))
    if (defaults.size !== selectedProfiles.size) return true
    for (const d of defaults) if (!selectedProfiles.has(d)) return true
    return false
  })()

  // base is implicit (always-on per server). Show it but make it non-toggleable.
  const baseEntry = profiles.find((p) => p.name === "base")
  const nonBase = profiles.filter((p) => p.name !== "base")

  function toggleProfile(name: string) {
    setSelectedProfiles((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      const context = freshness === "latest" ? "origin/HEAD"
        : freshness === "cached" ? "HEAD"
        : (customRef.trim() || "HEAD")
      await onCreate({
        title: title.trim() || "untitled",
        repo: repo || undefined,
        profiles: selectedProfiles.size > 0 ? [...selectedProfiles] : undefined,
        vault: vault || undefined,
        context,
      })
      try {
        localStorage.setItem("loopat:newLoop:lastRepo", repo)
        localStorage.setItem("loopat:newLoop:lastProfiles", JSON.stringify([...selectedProfiles]))
        localStorage.setItem("loopat:newLoop:lastVault", vault)
      } catch {}
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/30 flex items-end sm:items-center justify-center"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-[880px] sm:mx-4 bg-white rounded-t-xl sm:rounded-md shadow-xl border border-gray-200 flex flex-col h-dvh sm:h-auto sm:max-h-[85vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="shrink-0 px-4 sm:px-5 pt-4 sm:pt-5 pb-3 border-b border-gray-100 flex items-center justify-between">
          <div className="text-base font-semibold text-gray-900">{i18nT("auto.components.dialog.NewLoopDialog.new_loop")}</div>
          <button
            type="button"
            onClick={onClose}
            className="sm:hidden w-8 h-8 flex items-center justify-center rounded-full text-gray-400 hover:text-gray-600 hover:bg-gray-100 -mr-1"
            aria-label="close"
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M4 4l10 10M14 4L4 14" /></svg>
          </button>
        </div>

        {/* Scrollable body */}
        <form id="new-loop-form" onSubmit={submit} className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-4 flex flex-col gap-4">

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <DialogField label={i18nT("auto.components.dialog.NewLoopDialog.repo")} hint={repos.length === 0 ? i18nT("auto.components.dialog.NewLoopDialog.repo_hint_empty") : i18nT("auto.components.dialog.NewLoopDialog.repo_hint_select")}>
            <RepoSelect
              value={repo}
              onChange={setRepo}
              repos={repos.map((r) => ({ name: r.name, remote: r.git || undefined }))}
            />
          </DialogField>

          <DialogField label={i18nT("auto.components.dialog.NewLoopDialog.vault")} hint={i18nT("auto.components.dialog.NewLoopDialog.vault_hint")}>
            <select
              value={vault}
              onChange={(e) => setVault(e.target.value)}
              className="w-full px-3 py-2.5 sm:py-1.5 text-base sm:text-sm border border-gray-300 rounded outline-none focus:border-gray-500 bg-white"
            >
              {vaults.length === 0 && <option value="default">default</option>}
              {vaults.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
            {vaults.length === 0 && (
              <div className="text-[11px] text-gray-400 mt-1">{i18nT("auto.components.dialog.NewLoopDialog.no_vaults_yet_using_default_create_more")}{" "}
                <code className="bg-gray-100 px-1 rounded">personal/.loopat/vaults/&lt;name&gt;/</code>{" "}{i18nT("auto.components.dialog.NewLoopDialog.to_isolate_prod_test_credentials")}</div>
            )}
          </DialogField>
          </div>

          <DialogField
            label={i18nT("auto.components.dialog.NewLoopDialog.profiles")}
            hint={i18nT("auto.components.dialog.NewLoopDialog.profiles_hint")}
          >
            <div className="border border-gray-300 rounded p-2 max-h-44 overflow-y-auto bg-white flex flex-col gap-1">
              {baseEntry && (
                <label className="flex items-start gap-2 px-1.5 py-1 rounded text-sm text-gray-500 cursor-not-allowed bg-gray-50">
                  <input type="checkbox" checked disabled className="mt-0.5" />
                  <span className="flex-1">
                    <span className="font-medium">base</span>
                    <span className="ml-1 text-[11px] text-gray-400">{i18nT("auto.components.dialog.NewLoopDialog.always_on")}</span>
                    {baseEntry.description && (
                      <span className="block text-[11px] text-gray-400 mt-0.5">{baseEntry.description}</span>
                    )}
                  </span>
                </label>
              )}
              {nonBase.map((p) => {
                const checked = selectedProfiles.has(p.name)
                const isDefault = defaultProfileNames.includes(p.name)
                return (
                  <label
                    key={p.name}
                    className={`flex items-start gap-2 px-1.5 py-1 rounded text-sm cursor-pointer hover:bg-gray-50 ${
                      checked ? "bg-blue-50" : ""
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleProfile(p.name)}
                      className="mt-0.5"
                    />
                    <span className="flex-1">
                      <span className="font-medium text-gray-900">{p.name}</span>
                      <span
                        className={`ml-1.5 px-1 py-px text-[10px] rounded ${
                          p.tier === "personal"
                            ? "bg-violet-100 text-violet-700"
                            : "bg-gray-100 text-gray-500"
                        }`}
                        title={p.tier === "personal" ? i18nT("auto.components.dialog.NewLoopDialog.personal_profile_overrides_workspace_same") : i18nT("auto.components.dialog.NewLoopDialog.workspace_profile")}
                      >
                        {p.tier}
                      </span>
                      {isDefault && (
                        <span
                          className="ml-1.5 px-1 py-px text-[10px] rounded bg-gray-200 text-gray-600"
                          title={i18nT("auto.components.dialog.NewLoopDialog.in_your_default_profiles_personal_config")}
                        >
                          default
                        </span>
                      )}
                      {p.description && (
                        <span className="block text-[11px] text-gray-500 mt-0.5">{p.description}</span>
                      )}
                    </span>
                  </label>
                )
              })}
              {nonBase.length === 0 && !baseEntry && (
                <div className="text-[11px] text-gray-400 p-1.5">{i18nT("auto.components.dialog.NewLoopDialog.no_profiles_yet_add_them_under")}{" "}
                  <code className="bg-gray-100 px-1 rounded">knowledge/.loopat/profiles/&lt;name&gt;/.claude/</code>{" "}{i18nT("auto.components.dialog.NewLoopDialog.in_your_knowledge_repo")}</div>
              )}
            </div>
            <div className="flex items-center justify-between mt-1">
              <span className="text-[11px] text-gray-500">
                {selectedProfiles.size > 0
                  ? `${i18nT("auto.components.dialog.NewLoopDialog.selected")}${[...selectedProfiles].join(", ")}`
                  : i18nT("auto.components.dialog.NewLoopDialog.no_profiles_selected_base_personal_only")}
              </span>
              {isDirtyFromDefaults && defaultProfileNames.length > 0 && (
                <button
                  type="button"
                  onClick={resetToDefaults}
                  className="text-[11px] text-gray-500 hover:text-gray-900 underline"
                  title={i18nT("auto.components.dialog.NewLoopDialog.restore_default_profiles_from_your_persona")}
                >{i18nT("auto.components.dialog.NewLoopDialog.reset_to_defaults")}</button>
              )}
            </div>

            {/* Loop preview: total contributions across team + selected profiles.
                Includes plugin internals (skills/agents/MCPs from each enabled plugin's dir). */}
            <div className="mt-1.5 px-1.5 py-1 text-[11px] text-gray-600 bg-gray-50 border border-gray-200 rounded">
              {statsLoading && !stats ? (
                <span className="text-gray-400">{i18nT("auto.components.dialog.NewLoopDialog.computing")}</span>
              ) : stats ? (
                <span title={i18nT("auto.components.dialog.NewLoopDialog.totals_across_team_selected_profiles_t")}>
                  <span className={stats.plugins > 0 ? "" : "text-gray-400"}>{stats.plugins} {i18nT("auto.components.dialog.NewLoopDialog.plugins_unit")}</span>
                  <span className="mx-1 text-gray-300">·</span>
                  <span className={stats.skills > 0 ? "" : "text-gray-400"}>{stats.skills} {i18nT("auto.components.dialog.NewLoopDialog.skills_unit")}</span>
                  <span className="mx-1 text-gray-300">·</span>
                  <span className={stats.agents > 0 ? "" : "text-gray-400"}>{stats.agents} {i18nT("auto.components.dialog.NewLoopDialog.agents_unit")}</span>
                  <span className="mx-1 text-gray-300">·</span>
                  <span className={stats.hooks > 0 ? "" : "text-gray-400"}>{stats.hooks} {i18nT("auto.components.dialog.NewLoopDialog.hooks_unit")}</span>
                  <span className="mx-1 text-gray-300">·</span>
                  <span className={stats.mcpServers > 0 ? "" : "text-gray-400"}>{stats.mcpServers} {i18nT("auto.components.dialog.NewLoopDialog.mcp_servers")}</span>
                  <span className="mx-1 text-gray-300">·</span>
                  <span className={stats.toolchain > 0 ? "" : "text-gray-400"} title={i18nT("auto.components.dialog.NewLoopDialog.mise_toml_tools_entries_deduped_across")}>{stats.toolchain} {i18nT("auto.components.dialog.NewLoopDialog.toolchain_unit")}</span>
                  {statsLoading && <span className="ml-1.5 text-gray-400">·</span>}
                  {statsLoading && <span className="ml-1 text-gray-400">{i18nT("auto.components.dialog.NewLoopDialog.updating")}</span>}
                </span>
              ) : (
                <span className="text-gray-400">—</span>
              )}
            </div>
          </DialogField>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <DialogField label={i18nT("auto.components.dialog.NewLoopDialog.context")} hint={i18nT("auto.components.dialog.NewLoopDialog.context_hint")}>
            <div className="flex gap-2">
              {([
                ["latest", i18nT("auto.components.dialog.NewLoopDialog.latest")],
                ["cached", i18nT("auto.components.dialog.NewLoopDialog.cached")],
                ["custom", i18nT("auto.components.dialog.NewLoopDialog.pin")],
              ] as const).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setFreshness(val)}
                  className={`flex-1 px-3 py-2 rounded-md text-sm font-medium border transition-colors ${
                    freshness === val
                      ? "bg-blue-50 text-blue-700 border-blue-200"
                      : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50 hover:border-gray-300"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="text-[11px] text-gray-500 mt-1.5">
              {freshness === "latest" && i18nT("auto.components.dialog.NewLoopDialog.freshness_latest_desc")}
              {freshness === "cached" && i18nT("auto.components.dialog.NewLoopDialog.freshness_cached_desc")}
              {freshness === "custom" && i18nT("auto.components.dialog.NewLoopDialog.freshness_custom_desc")}
            </div>
            {freshness === "custom" && (
              <input type="text" value={customRef} onChange={(e) => setCustomRef(e.target.value)} placeholder={i18nT("auto.components.dialog.NewLoopDialog.origin_main_a1b2c3d_v1_2")}
                className="mt-1 w-full px-3 py-2 text-sm border border-gray-300 rounded outline-none focus:border-gray-500" />
            )}
          </DialogField>

          <DialogField label={i18nT("auto.components.dialog.NewLoopDialog.name")} hint={i18nT("auto.components.dialog.NewLoopDialog.name_hint")}>
            <input
              ref={inputRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="refactor-gateway"
              className="w-full px-3 py-2.5 sm:py-1.5 text-base sm:text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
            />
          </DialogField>
          </div>
        </form>

        {/* Sticky footer — always visible */}
        <div className="shrink-0 px-4 sm:px-5 py-3 border-t border-gray-100 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 h-11 sm:h-8 text-sm rounded text-gray-700 hover:bg-gray-100 active:bg-gray-200"
          >
            {i18nT("auto.components.dialog.NewLoopDialog.cancel")}
          </button>
          <button
            type="submit"
            form="new-loop-form"
            disabled={busy}
            className="px-6 h-11 sm:h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 active:bg-gray-800 disabled:opacity-50 font-medium"
          >
            {busy ? i18nT("auto.components.dialog.NewLoopDialog.creating") : i18nT("auto.components.dialog.NewLoopDialog.create")}
          </button>
        </div>
      </div>
    </div>
  )
}

function DialogField({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs text-gray-700 font-medium">{label}</span>
      {children}
      {hint && <span className="text-[11px] text-gray-400">{hint}</span>}
    </label>
  )
}
