/**
 * Full-screen Settings page — the UX-friendly editor for
 * `personal/<user>/.loopat/config.json`. Sections: Providers, Shell, MCP,
 * Personal Repo. Env vars and home mounts are no longer declared here —
 * they're conventional, derived from `vaults/<v>/envs/*` and
 * `vaults/<v>/mounts/home/*` filesystem layout.
 *
 * Gating: everything except Personal Repo is grayed out until the user
 * has both `personalRepo` set AND `imported: true` (per /api/personal/status).
 * The Personal Repo section embeds the existing PersonalRepoPanel so users
 * can complete setup in place.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate, useParams } from "react-router-dom"
import {
  getPersonalStatus,
  refreshPersonalDisk,
  savePersonalDisk,
  writeVaultEnv,
  testProviderConnection,
  getWorkspaceSettings,
  updateWorkspaceSettings,
  getPersonalVaultValue,
  listApiTokens,
  createApiToken,
  revokeApiToken,
  type PersonalConfigDisk,
  type ProviderDisk,
  type RefExistsMap,
  type ModelEntry,
  type ApiTokenEntry,
  type WorkspaceSettings,
} from "../api"
import { PersonalRepoPanel } from "../components/dialog/PersonalRepoPanel"
import { A2ASection } from "../components/settings/A2ASection"
import { SchedulesSection } from "../components/settings/SchedulesSection"
import { DingTalkBindingSection } from "../components/settings/DingTalkBindingSection"
// Enterprise admin panels: AdminUsagePanel is an enterprise-only token/member aggregate view.
import { UsersPanel, ServePanel } from "../components/dialog/AdminDialog"
// NOTE: WorkspacePanel (formerly re-exported here as AdminWorkspacePanel) is
// no longer rendered — team providers are now edited via the per-card "share
// to team" switch inside ProvidersSection. The component itself is kept in
// AdminDialog.tsx to make rollback trivial.
import { ClaudeConfigPanel } from "../components/settings/ClaudeConfigPanel"
import { MiseConfigPanel } from "../components/settings/MiseConfigPanel"
import { PresetsPanel } from "../components/settings/PresetsPanel"
import { AdminUsagePanel } from "../components/settings/AdminUsagePanel"
import { ToolUsagePanel } from "../components/settings/ToolUsagePanel"
import { getProviderPresets, normalizePresetModel, type ProviderPreset } from "../api"
import { TokenUsagePage } from "./TokenUsagePage"
import { useWorkspace } from "@/ctx"
import { ArrowLeft, Plus, Trash2, RefreshCw, Check, AlertCircle, Lock, FileCode2, Search, User, Cpu, Terminal, Layers, BarChart3, Users, Globe, Share2, KeyRound, Copy, Wrench, Bookmark, GripVertical, Clock, ChevronDown, ChevronRight } from "lucide-react"
import { DndContext, closestCenter, PointerSensor, TouchSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core"
import { SortableContext, useSortable, arrayMove, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { useClipboard } from "@/lib/useClipboard"

const inputClass = "w-full px-2.5 py-1.5 border border-gray-300 rounded text-[13px] outline-none bg-white focus:border-gray-900 focus:ring-1 focus:ring-gray-900 transition-colors disabled:bg-gray-50 disabled:text-gray-400"
const inputClassSm = "w-full px-2 py-1 border border-gray-300 rounded text-[11px] outline-none bg-white focus:border-gray-900 focus:ring-1 focus:ring-gray-900 transition-colors"

// OpenAI-compat endpoints (e.g. DashScope /compatible-mode/v1) speak the
// OpenAI Chat Completions shape, not Anthropic's Messages API — they will
// fail both the connection test and at runtime. Block client-side before
// any fetch fires. (Enterprise: Anthropic-only enforcement.)
const OPENAI_COMPAT_URL_RE = /\/compatible-mode\/v\d+/

/** Mirror of server `providerEnvVarName` — keep the two in sync.
 *  "Anthropic" → "ANTHROPIC_API_KEY"; "DeepSeek" → "DEEPSEEK_API_KEY". */
function providerEnvVarName(providerName: string): string {
  const sanitized = providerName.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase()
  return `${sanitized || "PROVIDER"}_API_KEY`
}

type TabId = "personal-repo" | "providers" | "claude-config" | "mise-config" | "token-usage" | "api-tokens" | "schedules" | "admin-users" | "admin-workspace" | "admin-serve" | "admin-presets" | "admin-usage" | "admin-tool-usage"

const TABS: { id: TabId; labelKey: string; gated: boolean; descriptionKey: string; icon: typeof User }[] = [
  { id: "personal-repo", labelKey: "settingsPage.tabs.personalRepo.label",          gated: false, descriptionKey: "settingsPage.tabs.personalRepo.description", icon: User },
  { id: "providers",     labelKey: "settingsPage.tabs.providers.label",           gated: true,  descriptionKey: "settingsPage.tabs.providers.description",     icon: Cpu },
  { id: "claude-config", labelKey: "settingsPage.tabs.claudeConfig.label",          gated: true,  descriptionKey: "settingsPage.tabs.claudeConfig.description", icon: Layers },
  { id: "mise-config",   labelKey: "settingsPage.tabs.miseConfig.label",            gated: true,  descriptionKey: "settingsPage.tabs.miseConfig.description", icon: Wrench },
  { id: "token-usage",   labelKey: "settingsPage.tabs.tokenUsage.label",            gated: false, descriptionKey: "settingsPage.tabs.tokenUsage.description",icon: BarChart3 },
  { id: "api-tokens",     labelKey: "settingsPage.tabs.apiTokens.label",            gated: false, descriptionKey: "settingsPage.tabs.apiTokens.description", icon: KeyRound },
  { id: "schedules",      labelKey: "settingsPage.tabs.schedules.label",                gated: false, descriptionKey: "settingsPage.tabs.schedules.description", icon: Clock },
  { id: "admin-users",    labelKey: "settingsPage.tabs.users.label",                 gated: false, descriptionKey: "settingsPage.tabs.users.description", icon: Users },
  // NOTE: admin-workspace tab was removed. Team-level providers are now edited
  // via a per-card "share to team" switch inside the personal Providers tab
  // (admin only). The AdminWorkspacePanel component (aka WorkspacePanel in
  // AdminDialog.tsx) is intentionally kept in the codebase for easy rollback.
  { id: "admin-serve",    labelKey: "settingsPage.tabs.shareArtifactServe.label",   gated: false, descriptionKey: "settingsPage.tabs.shareArtifactServe.description",   icon: Share2 },
  { id: "admin-presets",  labelKey: "settingsPage.tabs.presets.label",                gated: false, descriptionKey: "settingsPage.tabs.presets.description", icon: Bookmark },
  // Enterprise: token/member aggregate usage overview.
  { id: "admin-usage",    labelKey: "settingsPage.tabs.usageOverview.label",          gated: false, descriptionKey: "settingsPage.tabs.usageOverview.description",   icon: BarChart3 },
  // Tool / skill / MCP / CLI usage overview.
  { id: "admin-tool-usage", labelKey: "settingsPage.tabs.toolUsageOverview.label",    gated: false, descriptionKey: "settingsPage.tabs.toolUsageOverview.description", icon: Wrench },
]

// ────────────────────────────────────────────────────────────────────────────
// Page shell
// ────────────────────────────────────────────────────────────────────────────

export function SettingsPage() {
  const { t: i18nT } = useTranslation()
  const navigate = useNavigate()
  const ws = useWorkspace()
  const isAdmin = ws.currentUser?.role === "admin"
  const { tab } = useParams<{ tab: string }>()
  const active = (TABS.some((tabItem) => tabItem.id === tab) ? tab : "personal-repo") as TabId

  const [loading, setLoading] = useState(true)
  const [statusReady, setStatusReady] = useState(false)
  const [statusReason, setStatusReason] = useState<string>("")
  const [disk, setDisk] = useState<PersonalConfigDisk | null>(null)
  const [refExists, setRefExists] = useState<RefExistsMap>({})

  const refresh = useCallback(async () => {
    setLoading(true)
    const [status, diskRes] = await Promise.all([getPersonalStatus(), refreshPersonalDisk()])
    const ready = !!status && !!status.personalRepo && status.imported
    setStatusReady(ready)
    setStatusReason(
      !status || !status.personalRepo
        ? i18nT("auto.pages.SettingsPage.no_personal_repo_configured")
        : !status.imported
          ? i18nT("auto.pages.SettingsPage.personal_repo_not_imported_yet")
          : "",
    )
    if (diskRes) {
      setDisk(diskRes.disk)
      setRefExists(diskRes.refExists)
    }
    setLoading(false)
  }, [])

  // Pull + read happen in one backend request so they cannot be split across
  // different process-local personal checkouts by the load balancer.
  useEffect(() => {
    refresh()
  }, [refresh])

  // If the active tab is gated and personal repo isn't ready, bounce to the
  // personal-repo tab so users see the unlock path instead of a dead pane.
  useEffect(() => {
    if (!loading && !statusReady && TABS.find((tabItem) => tabItem.id === active)?.gated && !active.startsWith("admin-")) {
      navigate(`/settings/personal-repo`, { replace: true })
    }
  }, [loading, statusReady, active, navigate])

  const activeMeta = TABS.find((tabItem) => tabItem.id === active) ?? TABS[0]
  const isGatedAndLocked = activeMeta.gated && !statusReady && !active.startsWith("admin-")
  const ActiveIcon = activeMeta.icon

  const [search, setSearch] = useState("")
  const visibleTabs = TABS.filter((tabItem) => {
    if (tabItem.id.startsWith("admin-") && !isAdmin) return false
    return true
  })
  const regularTabs = visibleTabs.filter((tabItem) => !tabItem.id.startsWith("admin-"))
  const adminTabs = visibleTabs.filter((tabItem) => tabItem.id.startsWith("admin-"))

  const filteredTabs = search.trim() === ""
    ? visibleTabs
    : visibleTabs.filter((tabItem) =>
        i18nT(tabItem.labelKey).toLowerCase().includes(search.toLowerCase()) ||
        i18nT(tabItem.descriptionKey).toLowerCase().includes(search.toLowerCase()) ||
        tabItem.id.toLowerCase().includes(search.toLowerCase())
      )

  return (
    <div className="h-full overflow-hidden bg-gray-50 flex flex-col">
      <header className="shrink-0 border-b border-gray-200 bg-white px-4 sm:px-6 h-12 hidden sm:flex items-center gap-3">
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="w-8 h-8 flex items-center justify-center rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100"
          title="back"
        >
          <ArrowLeft size={16} />
        </button>
        <h1 className="text-[15px] font-semibold text-gray-900">{i18nT("auto.pages.SettingsPage.settings")}</h1>
        <div className="flex-1" />
        {(isAdmin || active !== "providers") && (
          <button
            type="button"
            onClick={() => navigate("/context/personal?file=.loopat/config.json&edit=1")}
            className="h-7 px-2.5 rounded text-xs border border-gray-200 hover:bg-gray-100 text-gray-700 flex items-center gap-1.5"
            title={i18nT("auto.pages.SettingsPage.open_raw_config_json_in_context_tab")}
          >
            <FileCode2 size={12} />
            <span className="hidden sm:inline">{i18nT("auto.pages.SettingsPage.edit_raw_config_json")}</span>
          </button>
        )}
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="h-7 px-2.5 rounded text-xs border border-gray-200 hover:bg-gray-100 text-gray-700 flex items-center gap-1.5 disabled:opacity-50"
          title="reload"
        >
          <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
          <span className="hidden sm:inline">reload</span>
        </button>
      </header>

      <div className="flex-1 min-h-0 flex flex-col sm:flex-row">
        {/* tab nav: horizontal on mobile, vertical sidebar on desktop */}
        <nav className="sm:w-56 shrink-0 sm:border-r border-b sm:border-b-0 border-gray-200 bg-white flex flex-col">
          {/* search */}
          <div className="hidden sm:block px-3 py-3 border-b border-gray-100">
            <div className="relative">
              <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={i18nT("auto.pages.SettingsPage.search_settings")}
                className="w-full pl-7 pr-2 py-1.5 text-[12px] border border-gray-200 rounded outline-none focus:border-gray-400 bg-gray-50 focus:bg-white"
              />
            </div>
          </div>
          <ul className="flex sm:flex-col gap-0.5 sm:gap-0 p-2 sm:py-2 overflow-x-auto sm:overflow-x-visible">
            {search.trim()
              ? filteredTabs.map((tabItem) => {
                  const isActive = tabItem.id === active
                  const locked = tabItem.gated && !loading && !statusReady
                  const Icon = tabItem.icon
                  return (
                    <li key={tabItem.id} className="shrink-0 sm:px-1">
                      <button
                        type="button"
                        onClick={() => navigate(`/settings/${tabItem.id}`)}
                        className={
                          "w-full text-left px-2.5 py-1.5 rounded text-[13px] flex items-center gap-2 transition-colors whitespace-nowrap " +
                          (isActive ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-600 hover:bg-gray-50 hover:text-gray-900")
                        }
                      >
                        <Icon size={14} className={`shrink-0 ${isActive ? "text-gray-600" : "text-gray-400"}`} />
                        <span className="flex-1 truncate">{i18nT(tabItem.labelKey)}</span>
                        {locked && <span title="locked"><Lock size={11} className="text-gray-400 shrink-0" /></span>}
                      </button>
                    </li>
                  )
                })
              : (
                <>
                  {regularTabs.map((tabItem) => {
                    const isActive = tabItem.id === active
                    const locked = tabItem.gated && !loading && !statusReady
                    const Icon = tabItem.icon
                    return (
                      <li key={tabItem.id} className="shrink-0 sm:px-1">
                        <button
                          type="button"
                          onClick={() => navigate(`/settings/${tabItem.id}`)}
                          className={
                            "w-full text-left px-2.5 py-1.5 rounded text-[13px] flex items-center gap-2 transition-colors whitespace-nowrap " +
                            (isActive ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-600 hover:bg-gray-50 hover:text-gray-900")
                          }
                        >
                          <Icon size={14} className={`shrink-0 ${isActive ? "text-gray-600" : "text-gray-400"}`} />
                          <span className="flex-1 truncate">{i18nT(tabItem.labelKey)}</span>
                          {locked && <span title="locked"><Lock size={11} className="text-gray-400 shrink-0" /></span>}
                        </button>
                      </li>
                    )
                  })}
                  {adminTabs.length > 0 && (
                    <>
                      <li className="px-3 pt-3 pb-1 text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
                        {i18nT("auto.pages.SettingsPage.admin_settings")}
                      </li>
                      {adminTabs.map((tabItem) => {
                        const isActive = tabItem.id === active
                        const Icon = tabItem.icon
                        return (
                          <li key={tabItem.id} className="shrink-0 sm:px-1">
                            <button
                              type="button"
                              onClick={() => navigate(`/settings/${tabItem.id}`)}
                              className={
                                "w-full text-left px-2.5 py-1.5 rounded text-[13px] flex items-center gap-2 transition-colors whitespace-nowrap " +
                                (isActive ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-600 hover:bg-gray-50 hover:text-gray-900")
                              }
                            >
                              <Icon size={14} className={`shrink-0 ${isActive ? "text-gray-600" : "text-gray-400"}`} />
                              <span className="flex-1 truncate">{i18nT(tabItem.labelKey)}</span>
                            </button>
                          </li>
                        )
                      })}
                    </>
                  )}
                </>
              )
            }
            {filteredTabs.length === 0 && (
              <li className="px-3 py-2 text-[11px] text-gray-400 italic">{i18nT("auto.pages.SettingsPage.no_match")}</li>
            )}
          </ul>
        </nav>

        {/* tab content */}
        <main className="flex-1 min-w-0 min-h-0 overflow-auto">
          <div className="max-w-4xl mx-auto px-4 sm:px-6 py-5">
            {loading && !disk ? (
              <div className="text-[13px] text-gray-400 italic py-12 text-center">loading…</div>
            ) : (
              <>
                <div className="mb-4">
                  <h2 className="text-base font-semibold text-gray-900 flex items-center gap-2">
                    <ActiveIcon size={18} className="text-gray-400" />
                    {i18nT(activeMeta.labelKey)}
                  </h2>
                  <p className="text-xs text-gray-500 mt-0.5">{i18nT(activeMeta.descriptionKey)}</p>
                </div>

                {isGatedAndLocked && (
                  <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-2">
                    <AlertCircle size={16} className="text-amber-700 mt-0.5 shrink-0" />
                    <div className="text-[13px] text-amber-900 flex-1">
                      <div className="font-medium">{i18nT("auto.pages.SettingsPage.set_up_your_personal_repo_first")}</div>
                      <div className="text-[12px] text-amber-800/90 mt-0.5">
                        {i18nT("auto.pages.SettingsPage.these_settings_live_in_your_personal_repo")}
                        <button onClick={() => navigate("/settings/personal-repo")} className="underline">{i18nT("auto.pages.SettingsPage.personal_repo")}</button>
                        {i18nT("auto.pages.SettingsPage.tab_this_section_will_unlock_automaticall")}
                        <span className="text-amber-700/70"> ({statusReason})</span>
                      </div>
                    </div>
                  </div>
                )}

                <div className="relative">
                  {isGatedAndLocked && (
                    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white/60 backdrop-blur-[1px] rounded-lg">
                      <Lock size={24} className="text-gray-300" />
                      <span className="text-[13px] text-gray-500 font-medium">{i18nT("auto.pages.SettingsPage.set_up_your_personal_repo_first")}</span>
                    </div>
                  )}
                  <div className={isGatedAndLocked ? "opacity-30" : ""}>
                  {active === "personal-repo" && (
                    <div className="rounded-lg border border-gray-200 bg-white p-5"><PersonalRepoPanel onDone={refresh} /></div>
                  )}
                  {active === "providers" && (
                    <ProvidersSection
                      disk={disk}
                      refExists={refExists}
                      onSaved={(next) => {
                        setDisk(next.disk)
                        setRefExists(next.refExists)
                      }}
                      disabled={isGatedAndLocked}
                      showWorkspaceProviders={!isAdmin}
                      canManageProviders={true}
                      isAdmin={isAdmin}
                    />
                  )}
                  {active === "claude-config" && (
                    <ClaudeConfigPanel disabled={isGatedAndLocked} />
                  )}
                  {active === "mise-config" && (
                    <MiseConfigPanel disabled={isGatedAndLocked} />
                  )}
                  {active === "token-usage" && (
                    <TokenUsagePage />
                  )}
                  {active === "api-tokens" && (
                    <ApiTokensSection />
                  )}
                  {active === "schedules" && (
                    <SchedulesSection isAdmin={isAdmin} />
                  )}
                  {active === "admin-users" && (
                    <div className="rounded-lg border border-gray-200 bg-white p-5"><UsersPanel currentUserId={ws.currentUser?.id ?? ""} /></div>
                  )}
                  {/* NOTE: admin-workspace tab removed; AdminWorkspacePanel import
                       intentionally kept to make rollback a one-line diff. */}
                  {active === "admin-serve" && (
                    <div className="rounded-lg border border-gray-200 bg-white p-5"><ServePanel /></div>
                  )}
                  {active === "admin-presets" && (
                    <PresetsPanel />
                  )}
                  {active === "admin-usage" && (
                    <AdminUsagePanel />
                  )}
                  {active === "admin-tool-usage" && (
                    <ToolUsagePanel />
                  )}
                </div>
                </div>
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  )
}

// ────────────────────────────────────────────────────────────────────────────
// Providers
// ────────────────────────────────────────────────────────────────────────────

/** One editable custom-header row. The on-disk/env format stays a verbatim
 *  `Name: value` block (one per line) — see ProviderConfigDisk.customHeaders —
 *  so we parse it into rows for editing and serialize back on save. */
type HeaderRow = { name: string; value: string }

/** Stored `Name: value` block → editable rows. Split on the FIRST colon (same
 *  rule the SDK/gateway use); drop blank or nameless lines. */
function parseHeaderRows(s: string): HeaderRow[] {
  return (s ?? "")
    .split("\n")
    .map(l => { const i = l.indexOf(":"); return i >= 0 ? { name: l.slice(0, i).trim(), value: l.slice(i + 1).trim() } : { name: l.trim(), value: "" } })
    .filter(r => r.name)
}

/** Editable rows → on-disk `Name: value` block, dropping empty-name rows. This
 *  is the exact string buildLoopEnv forwards as ANTHROPIC_CUSTOM_HEADERS. */
function serializeHeaderRows(rows: HeaderRow[]): string {
  return rows
    .map(r => ({ name: r.name.trim(), value: r.value.trim() }))
    .filter(r => r.name)
    .map(r => `${r.name}: ${r.value}`)
    .join("\n")
}

type ProvidersDraft = {
  default: string
  providers: Record<string, {
    models: ModelEntry[]
    baseUrl: string
    /** Preserved for backward-compat round-trip; no longer editable via UI. */
    maxContextTokens: string
    enabled: boolean
    apiKeyNewValue: string
    apiKeyStored: boolean
    bearerAuth: boolean
    customHeaders: HeaderRow[]
    apiKeyRef?: string
  }>
}

function ProvidersSection({ disk, refExists, onSaved, disabled, showWorkspaceProviders, canManageProviders = true, isAdmin = false }: {
  disk: PersonalConfigDisk | null
  refExists: RefExistsMap
  onSaved: (next: { disk: PersonalConfigDisk; refExists: RefExistsMap }) => void
  disabled?: boolean
  showWorkspaceProviders?: boolean
  canManageProviders?: boolean
  isAdmin?: boolean
}) {
  const { t: i18nT } = useTranslation()
  const [draft, setDraft] = useState<ProvidersDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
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
  const [providerOrder, setProviderOrder] = useState<string[]>([])
  const [workspaceSettings, setWorkspaceSettings] = useState<WorkspaceSettings | null>(null)
  const [tierHintOpen, setTierHintOpen] = useState(false)
  // Per-provider transient state for the admin-only "share to team" switch.
  // `shareBusy` toggles the switch's spinner while the PUT/refresh is in-flight;
  // `shareError` surfaces the server's error (e.g. apiKey too short) inline
  // under the switch so admins don't have to guess why a share failed.
  const [shareBusy, setShareBusy] = useState<Record<string, boolean>>({})
  const [shareError, setShareError] = useState<Record<string, string>>({})
  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 5 } }),
  )

  useEffect(() => {
    getProviderPresets().then(d => setProviderPresets(d.providerPresets)).catch(() => {})
  }, [])

  useEffect(() => {
    if (!showWorkspaceProviders && !isAdmin) return
    getWorkspaceSettings().then(setWorkspaceSettings).catch(() => setWorkspaceSettings(null))
  }, [showWorkspaceProviders, isAdmin])

  useEffect(() => {
    if (!disk) { setDraft({ default: "", providers: {} }); setProviderOrder([]); return }
    const next: ProvidersDraft = { default: "", providers: {} }
    const order: string[] = []
    for (const [name, val] of Object.entries(disk.providers)) {
      if (name === "default") {
        if (typeof val === "string") next.default = val
        continue
      }
      if (val && typeof val === "object") {
        const p = val as ProviderDisk
        const refInfo = refExists[`providers.${name}.apiKey`]
        next.providers[name] = {
          models: (p.models && p.models.length > 0)
            ? p.models.map(m => typeof m === "string"
                ? { id: m, enabled: true }
                : { id: m.id, enabled: m.enabled !== false, ...(m.maxContextTokens ? { maxContextTokens: m.maxContextTokens } : {}) })
            : (p.model ? [{ id: p.model, enabled: true }] : []),
          baseUrl: p.baseUrl ?? "",
          maxContextTokens: p.maxContextTokens ? String(p.maxContextTokens) : "",
          enabled: p.enabled !== false,
          apiKeyNewValue: "",
          apiKeyStored: !!refInfo?.exists,
          bearerAuth: p.authScheme === "bearer",
          customHeaders: parseHeaderRows(p.customHeaders ?? ""),
          apiKeyRef: p.apiKey,
        }
        order.push(name)
      }
    }
    setDraft(next)
    setProviderOrder(order)
  }, [disk, refExists])

  const names = providerOrder.filter(n => draft?.providers[n])

  const updateProv = (name: string, patch: Partial<ProvidersDraft["providers"][string]>) => {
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
    setProviderOrder((o) => o.filter(n => n !== name))
  }

  // Build a single-provider payload compatible with updateWorkspaceSettings.
  // Team config stores apiKey as plaintext (unlike personal, which stores
  // `${VAR}` refs); the caller supplies the resolved plaintext so this helper
  // stays UI-only. Empty apiKey is omitted so a follow-up "share" (that we
  // couldn't resolve) doesn't overwrite an existing team key with "".
  const buildProviderPayloadFromDraft = (
    name: string,
    apiKey: string,
  ): { model?: string; models?: ModelEntry[]; baseUrl: string; apiKey?: string; enabled?: boolean; maxContextTokens?: number; customHeaders?: string; authScheme?: "bearer" } | null => {
    const p = draft?.providers[name]
    if (!p) return null
    const models: ModelEntry[] = p.models
      .filter(m => m.id.trim())
      .map(m => ({
        id: m.id.trim(),
        ...(m.enabled === false ? { enabled: false } : {}),
        ...(m.maxContextTokens && m.maxContextTokens > 0 ? { maxContextTokens: m.maxContextTokens } : {}),
      }))
    const customHeaders = serializeHeaderRows(p.customHeaders)
    return {
      baseUrl: p.baseUrl.trim(),
      ...(apiKey ? { apiKey } : {}),
      ...(p.bearerAuth ? { authScheme: "bearer" as const } : {}),
      ...(customHeaders ? { customHeaders } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...(p.maxContextTokens ? { maxContextTokens: Number(p.maxContextTokens) } : {}),
      ...(p.enabled ? {} : { enabled: false }),
    } as any
  }

  // Admin-only: share a personal provider to team config. Reads current team
  // config (so we don't accidentally drop OTHER shared providers with a
  // full-replace PUT), resolves the personal apiKey plaintext via the caller's
  // own vault, then writes the merged team providers. Sets shareBusy/error so
  // the toggling Switch reflects progress inline.
  const pushProviderToTeam = async (name: string): Promise<boolean> => {
    setShareBusy(b => ({ ...b, [name]: true }))
    setShareError(e => ({ ...e, [name]: "" }))
    try {
      // Resolve plaintext apiKey from personal vault. If the user just typed a
      // new key but hasn't hit Save yet, prefer that live value over the vault
      // read (which would still show the old value until Save persists it).
      const p = draft?.providers[name]
      if (!p) { setShareError(e => ({ ...e, [name]: "provider not found" })); return false }
      const varName = providerEnvVarName(name)
      const liveKey = p.apiKeyNewValue.trim()
      const apiKey = liveKey || (p.apiKeyStored ? await getPersonalVaultValue(varName) : "")
      // Merge with existing team providers; buildProviderPayloadFromDraft
      // shapes the entry the way the PUT expects.
      const current = await getWorkspaceSettings().catch(() => null)
      const providersOut: Record<string, { model?: string; models?: ModelEntry[]; baseUrl: string; apiKey?: string; enabled?: boolean }> = {}
      if (current?.providers) {
        for (const [n, prov] of Object.entries(current.providers)) {
          if (n === name) continue
          providersOut[n] = {
            models: prov.models,
            baseUrl: prov.baseUrl,
            enabled: prov.enabled,
            // Omit apiKey so the server-side merge preserves existing team keys
            // (saveWorkspaceConfig falls back to existingProv.apiKey when
            // incoming.apiKey is falsy).
          }
        }
      }
      const payload = buildProviderPayloadFromDraft(name, apiKey)
      if (!payload) { setShareError(e => ({ ...e, [name]: "provider not found" })); return false }
      providersOut[name] = payload
      const res = await updateWorkspaceSettings({ providers: providersOut, default: current?.default })
      if (!res.ok) {
        setShareError(e => ({ ...e, [name]: res.error ?? "share failed" }))
        return false
      }
      // Refresh so isSharedProvider(name) below flips to true.
      const refreshed = await getWorkspaceSettings().catch(() => null)
      if (refreshed) setWorkspaceSettings(refreshed)
      return true
    } catch (e: any) {
      setShareError(er => ({ ...er, [name]: e?.message ?? "share failed" }))
      return false
    } finally {
      setShareBusy(b => ({ ...b, [name]: false }))
    }
  }

  // Admin-only: remove a provider from team config. Full-replace PUT semantics
  // means we must send the remaining team providers explicitly (dropping the
  // one being unshared); otherwise saveWorkspaceConfig would keep the old set.
  const unshareProviderFromTeam = async (name: string): Promise<boolean> => {
    setShareBusy(b => ({ ...b, [name]: true }))
    setShareError(e => ({ ...e, [name]: "" }))
    try {
      const current = await getWorkspaceSettings().catch(() => null)
      if (!current) return false
      const providersOut: Record<string, { model?: string; models?: ModelEntry[]; baseUrl: string; apiKey?: string; enabled?: boolean }> = {}
      for (const [n, prov] of Object.entries(current.providers)) {
        if (n === name) continue
        providersOut[n] = { models: prov.models, baseUrl: prov.baseUrl, enabled: prov.enabled }
      }
      // If team default pointed at the removed provider, clear it.
      const nextDefault = current.default && (current.default === name || current.default.startsWith(`${name}/`))
        ? ""
        : current.default
      const res = await updateWorkspaceSettings({ providers: providersOut, default: nextDefault })
      if (!res.ok) {
        setShareError(er => ({ ...er, [name]: res.error ?? "unshare failed" }))
        return false
      }
      const refreshed = await getWorkspaceSettings().catch(() => null)
      if (refreshed) setWorkspaceSettings(refreshed)
      return true
    } catch (e: any) {
      setShareError(er => ({ ...er, [name]: e?.message ?? "unshare failed" }))
      return false
    } finally {
      setShareBusy(b => ({ ...b, [name]: false }))
    }
  }

  // Admin-only orphan clone: team has a provider the admin's personal config
  // doesn't. Copy the team entry into personal draft so admin can take over
  // editing. apiKey is intentionally NOT copied — GET /api/settings/workspace
  // never returns plaintext keys — admin has to re-enter it, which then flows
  // back to team on next share/save. Model list, baseUrl, enabled state are
  // preserved so the admin sees a familiar starting point.
  const cloneOrphanToPersonal = (name: string) => {
    if (!workspaceSettings?.providers[name]) return
    const prov = workspaceSettings.providers[name]
    setDraft((d) => {
      if (!d) return d
      if (d.providers[name]) return d
      return {
        ...d,
        providers: {
          ...d.providers,
          [name]: {
            models: prov.models.map(m => ({ id: m.id, enabled: m.enabled !== false, ...(m.maxContextTokens ? { maxContextTokens: m.maxContextTokens } : {}) })),
            baseUrl: prov.baseUrl ?? "",
            maxContextTokens: "",
            enabled: prov.enabled !== false,
            apiKeyNewValue: "",
            apiKeyStored: false,
            bearerAuth: false,
            customHeaders: [],
          },
        },
      }
    })
    setProviderOrder((o) => o.includes(name) ? o : [...o, name])
  }

  const toggleModel = (provName: string, modelId: string) => {
    setDraft((d) => {
      if (!d || !d.providers[provName]) return d
      const models = d.providers[provName].models.map(m =>
        m.id === modelId ? { ...m, enabled: !(m.enabled !== false) } : m,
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
    setDraft((d) => {
      if (!d || !d.providers[oldName]) return d
      if (d.providers[newName]) return d
      const { [oldName]: prov, ...rest } = d.providers
      // Update default: if default starts with "oldName/" or equals oldName, rewrite to newName
      let newDefault = d.default
      if (d.default === oldName) {
        newDefault = newName
      } else if (d.default.startsWith(`${oldName}/`)) {
        newDefault = newName + d.default.slice(oldName.length)
      }
      return { ...d, default: newDefault, providers: { ...rest, [newName]: prov } }
    })
    setProviderOrder((o) => o.map(n => n === oldName ? newName : n))
    setEditingProvName(null)
  }

  const addProvider = () => {
    const n = newName.trim()
    if (!n) return
    if (n === "default") { setErr(i18nT("auto.pages.SettingsPage.default_is_reserved")); return }
    setDraft((d) => {
      if (!d) return d
      if (d.providers[n]) return d
      return { ...d, providers: { ...d.providers, [n]: {
        models: [], baseUrl: "", maxContextTokens: "", enabled: true,
        apiKeyNewValue: "", apiKeyStored: false, bearerAuth: false, customHeaders: [],
      } } }
    })
    setProviderOrder((o) => o.includes(n) ? o : [...o, n])
    setNewName("")
    setAdding(false)
    setErr(null)
  }

  const save = async () => {
    if (!draft) return
    // Client-side guard: refuse to save OpenAI-compat URLs. (Enterprise: Anthropic-only.)
    for (const n of providerOrder) {
      const p = draft.providers[n]
      if (p && OPENAI_COMPAT_URL_RE.test(p.baseUrl)) {
        setErr(`${n}: ${i18nT("settings.openaiCompatWarn")}`)
        return
      }
    }
    setSaving(true)
    setErr(null)
    // Each provider derives a deterministic env var name: ANTHROPIC → ANTHROPIC_API_KEY etc.
    // If the user typed a new value, write it to vault envs/<VAR>; the apiKey
    // field becomes "${VAR}" so config.json never carries the literal value.
    for (const [name, p] of Object.entries(draft.providers)) {
      if (!p.apiKeyNewValue.trim()) continue
      const varName = providerEnvVarName(name)
      const r = await writeVaultEnv(varName, p.apiKeyNewValue.trim())
      if (!r.ok) { setErr(`apiKey write failed for "${name}": ${r.error}`); setSaving(false); return }
    }
    const providersOut: Record<string, ProviderDisk | string> = {}
    if (draft.default) providersOut.default = draft.default
    for (const name of providerOrder) {
      const p = draft.providers[name]
      if (!p) continue
      const models: ModelEntry[] = p.models
        .filter(m => m.id.trim())
        .map(m => ({
          id: m.id.trim(),
          ...(m.enabled === false ? { enabled: false } : {}),
          ...(m.maxContextTokens && m.maxContextTokens > 0 ? { maxContextTokens: m.maxContextTokens } : {}),
        }))
      // If the user typed a new value we just wrote it to `${providerEnvVarName(name)}`
      // above — point apiKey there. Otherwise keep the on-disk ref so a rename
      // doesn't disconnect the provider from its existing vault env file.
      const apiKey = p.apiKeyNewValue.trim()
        ? `\${${providerEnvVarName(name)}}`
        : (p.apiKeyRef ?? `\${${providerEnvVarName(name)}}`)
      const customHeaders = serializeHeaderRows(p.customHeaders)
      providersOut[name] = {
        baseUrl: p.baseUrl.trim(),
        apiKey,
        ...(p.bearerAuth ? { authScheme: "bearer" as const } : {}),
        ...(customHeaders ? { customHeaders } : {}),
        ...(models.length > 0 ? { models } : {}),
        ...(p.maxContextTokens ? { maxContextTokens: Number(p.maxContextTokens) } : {}),
        ...(p.enabled ? {} : { enabled: false }),
      }
    }
    const r = await savePersonalDisk({ providers: providersOut })
    if (!r.ok) {
      setErr(r.conflict
        ? "The personal remote conflicts with this edit. Resolve it in Settings → Personal repo (take remote, or in a loop), then save again."
        : r.needsPull
          ? "The personal remote moved while saving. Save again to retry."
          : r.error)
      setSaving(false)
      return
    }
    // The same response contains the exact post-push disk from the process that
    // performed the write; do not issue a load-balanced GET that may be stale.
    onSaved({ disk: r.disk, refExists: r.refExists })
    setSaving(false)
    setSaved(true)
    setTimeout(() => setSaved(false), 2500)

    // Admin-only follow-up: for every provider that's currently shared to team
    // (name-match against workspaceSettings), re-push its fresh state so team
    // config tracks personal config on every save. We don't await these before
    // clearing the saving flag — the personal save has already succeeded, and
    // per-card shareBusy/shareError already convey per-provider progress.
    if (isAdmin && workspaceSettings) {
      const sharedNames = Object.keys(workspaceSettings.providers).filter(n => providersOut[n])
      for (const name of sharedNames) {
        // Fire-and-forget; pushProviderToTeam sets shareError on failure.
        void pushProviderToTeam(name)
      }
    }
  }

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    setProviderOrder((prev) => {
      const oldIdx = prev.indexOf(active.id as string)
      const newIdx = prev.indexOf(over.id as string)
      if (oldIdx < 0 || newIdx < 0) return prev
      return arrayMove(prev, oldIdx, newIdx)
    })
  }

  if (!draft) return null

  const workspaceNames = workspaceSettings ? Object.keys(workspaceSettings.providers) : []
  const effectiveDefault = draft.default || workspaceSettings?.default || ""

  return (
    <div className="flex flex-col gap-3">
      {/* Enterprise: Anthropic-only protocol notice. */}
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-2">
        <AlertCircle size={16} className="text-amber-700 mt-0.5 shrink-0" />
        <div className="text-[13px] text-amber-900 flex-1">
          <div className="font-medium">{i18nT("settings.anthropicOnlyTitle")}</div>
          <div className="text-[12px] text-amber-800/90 mt-0.5">
            {i18nT("settings.anthropicOnlyDesc")}
          </div>
        </div>
      </div>
      {/* Per-tier model override notice: collapsible, default collapsed. By
          default every CC tier follows the composer-selected model; advanced
          users can pin tiers via env vars. */}
      <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
        <button
          type="button"
          onClick={() => setTierHintOpen((o) => !o)}
          className="flex items-center gap-2 w-full text-left"
        >
          <AlertCircle size={16} className="text-gray-500 shrink-0" />
          <span className="text-[13px] font-medium text-gray-700 flex-1">{i18nT("auto.pages.SettingsPage.per_tier_model_overrides")}</span>
          {tierHintOpen
            ? <ChevronDown size={15} className="text-gray-400 shrink-0" />
            : <ChevronRight size={15} className="text-gray-400 shrink-0" />}
        </button>
        {tierHintOpen && (
          <div className="text-[12px] text-gray-600 mt-2 pl-6">
            {i18nT("auto.pages.SettingsPage.per_tier_model_overrides_desc")}
            <a
              href="https://docs.claude.com/en/docs/claude-code/settings#environment-variables"
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              {i18nT("auto.pages.SettingsPage.per_tier_model_overrides_docs")}
            </a>
            {i18nT("auto.pages.SettingsPage.per_tier_model_overrides_suffix")}<code className="rounded bg-gray-200/70 px-1 py-0.5 font-mono text-[11px] text-gray-800">ANTHROPIC_DEFAULT_SONNET_MODEL</code>, <code className="rounded bg-gray-200/70 px-1 py-0.5 font-mono text-[11px] text-gray-800">CLAUDE_CODE_SUBAGENT_MODEL</code>{i18nT("auto.pages.SettingsPage.per_tier_model_overrides_suffix2")}
          </div>
        )}
      </div>
      {showWorkspaceProviders && workspaceSettings && workspaceNames.length > 0 && (
        <section className="rounded-lg border border-blue-200 bg-blue-50/40 overflow-hidden">
          <div className="flex items-start gap-2 border-b border-blue-100 bg-blue-50/70 px-4 py-3">
            <Lock size={14} className="mt-0.5 shrink-0 text-blue-600" />
            <div className="min-w-0 flex-1">
              <h3 className="text-[13px] font-semibold text-gray-900">{i18nT("settingsPage.providers.workspaceTitle")}</h3>
              <p className="mt-0.5 text-[11px] text-gray-600">{i18nT("settingsPage.providers.workspaceReadOnlyDescription")}</p>
            </div>
            <span className="shrink-0 rounded-full border border-blue-200 bg-white px-2 py-0.5 text-[10px] font-medium text-blue-700">
              {i18nT("settingsPage.providers.readOnly")}
            </span>
          </div>
          <div className="divide-y divide-blue-100">
            {workspaceNames.map((name) => {
              const provider = workspaceSettings.providers[name]
              const providerReady = provider.enabled && provider.hasKey
              return (
                <div key={name} className="bg-white/70 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className={`text-[13px] font-semibold ${providerReady ? "text-gray-900" : "text-gray-400"}`}>{name}</span>
                    <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                      {i18nT("settingsPage.providers.managedByAdmin")}
                    </span>
                    <span className={`ml-auto text-[10px] ${providerReady ? "text-emerald-700" : "text-gray-400"}`}>
                      {providerReady
                        ? i18nT("settingsPage.providers.available")
                        : i18nT("settingsPage.providers.unavailable")}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10px] text-gray-400" title={provider.baseUrl}>{provider.baseUrl}</div>
                  <div className="mt-2 -mx-1">
                    {provider.models.map((model, index) => {
                      const selector = `${name}/${model.id}`
                      const targetsModel = (raw: string) => raw === selector || (raw === name && index === 0)
                      const isDefaultModel = targetsModel(effectiveDefault)
                      const isExplicitDefault = targetsModel(draft.default)
                      const isWorkspaceDefault = targetsModel(workspaceSettings.default)
                      const canSelect = providerReady && model.enabled !== false
                      return (
                        <div key={model.id} className="flex items-center gap-2 rounded px-1 py-1.5">
                          <button
                            type="button"
                            disabled={!canSelect}
                            aria-pressed={isDefaultModel}
                            onClick={() => setDraft((current) => current ? {
                              ...current,
                              default: isExplicitDefault ? "" : selector,
                            } : current)}
                            className={`shrink-0 text-[13px] leading-none transition-colors disabled:cursor-not-allowed ${
                              isDefaultModel
                                ? "text-amber-500"
                                : canSelect
                                  ? "text-gray-200 hover:text-amber-400"
                                  : "text-gray-200"
                            }`}
                            title={isDefaultModel
                              ? i18nT("auto.pages.SettingsPage.current_default_model")
                              : canSelect
                                ? i18nT("auto.pages.SettingsPage.set_as_default_model")
                                : i18nT("settingsPage.providers.unavailable")}
                          >
                            ★
                          </button>
                          <code className={`min-w-0 flex-1 truncate text-[12px] ${canSelect ? "text-gray-700" : "text-gray-300 line-through"}`}>
                            {model.id}
                          </code>
                          {isWorkspaceDefault && (
                            <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500">
                              {i18nT("settingsPage.providers.workspaceDefault")}
                            </span>
                          )}
                          {model.maxContextTokens && model.maxContextTokens > 0 && (
                            <span className="shrink-0 text-[10px] tabular-nums text-gray-400">{model.maxContextTokens}</span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}
      {canManageProviders && (<>
      <DndContext sensors={dndSensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <SortableContext items={names} strategy={verticalListSortingStrategy}>
      {names.map((name) => {
        const p = draft.providers[name]
        const isAddingModel = addingModel[name] ?? false
        const hasKey = p.apiKeyStored || p.apiKeyNewValue.trim() !== ""
        return (
          <SortableProviderCard key={name} id={name}>
            {(dragHandleProps) => (<>
            {/* Provider header */}
            <div className="flex items-center gap-3 px-4 py-2.5 bg-gray-50/50 border-b border-gray-100">
              <button type="button" className="shrink-0 cursor-grab text-gray-300 hover:text-gray-500 active:cursor-grabbing touch-none" {...dragHandleProps} title={i18nT("auto.pages.SettingsPage.drag_to_reorder")}>
                <GripVertical size={14} />
              </button>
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
                    title={i18nT("auto.pages.SettingsPage.click_to_rename")}
                  >
                    {name}
                  </button>
                )}
                {!p.enabled && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-400 font-medium shrink-0">disabled</span>
                )}
              </label>
              {isAdmin && (() => {
                const isShared = !!workspaceSettings?.providers[name]
                const busy = !!shareBusy[name]
                const errMsg = shareError[name]
                return (
                  <div className="flex flex-col items-end gap-0.5 shrink-0">
                    <label className="flex items-center gap-1.5 select-none" title={i18nT("settingsPage.providers.shareToTeamTitle")}>
                      <span className={`text-[11px] ${isShared ? "text-emerald-700" : "text-gray-500"}`}>
                        {isShared ? i18nT("settingsPage.providers.sharedToTeam") : i18nT("settingsPage.providers.shareToTeam")}
                      </span>
                      <Switch
                        checked={isShared}
                        size="sm"
                        disabled={busy}
                        onCheckedChange={(v) => { if (v) void pushProviderToTeam(name); else void unshareProviderFromTeam(name) }}
                      />
                    </label>
                    {errMsg && (
                      <span className="text-[10px] text-red-600 max-w-[240px] text-right truncate" title={errMsg}>{errMsg}</span>
                    )}
                  </div>
                )
              })()}
              <button
                type="button"
                onClick={() => remove(name)}
                className="text-[11px] text-gray-400 hover:text-red-500 transition-colors shrink-0"
              >
                {i18nT("auto.pages.SettingsPage.remove_provider")}
              </button>
            </div>

            {/* Fields */}
            <div className="p-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                <Labeled label={i18nT("auto.pages.SettingsPage.base_url")} className="sm:col-span-2">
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
                <Labeled label={p.apiKeyStored ? i18nT("auto.pages.SettingsPage.api_key_set_type_to_overwrite") : i18nT("auto.pages.SettingsPage.api_key")} className="sm:col-span-2">
                  <input
                    type="password"
                    value={p.apiKeyNewValue}
                    onChange={(e) => updateProv(name, { apiKeyNewValue: e.target.value })}
                    placeholder={p.apiKeyStored ? i18nT("auto.pages.SettingsPage.stored_encrypted_in_vault") : i18nT("auto.pages.SettingsPage.paste_api_key")}
                    className={inputClass}
                    autoComplete="new-password"
                    data-1p-ignore
                    data-lpignore="true"
                    data-form-type="other"
                  />
                </Labeled>
                <Labeled label={i18nT("auto.pages.SettingsPage.auth_header")} className="sm:col-span-2">
                  <label className="flex items-center gap-2 select-none text-[12px] text-gray-600">
                    <Switch
                      checked={p.bearerAuth}
                      onCheckedChange={(v) => updateProv(name, { bearerAuth: v })}
                      size="sm"
                    />
                    {i18nT("auto.pages.SettingsPage.send_key_as")}<code className="text-[11px]">{i18nT("auto.pages.SettingsPage.authorization_bearer")}</code>{i18nT("auto.pages.SettingsPage.for_anthropic_compatible_gateways")}
                  </label>
                </Labeled>
                <Labeled label={i18nT("auto.pages.SettingsPage.custom_headers")} className="sm:col-span-2">
                  {p.customHeaders.length > 0 && (
                    <div className="flex flex-col gap-1.5 mb-1.5">
                      {p.customHeaders.map((h, i) => (
                        <div key={i} className="flex items-center gap-1.5">
                          <input
                            value={h.name}
                            onChange={(e) => updateHeader(name, i, { name: e.target.value })}
                            placeholder={i18nT("auto.pages.SettingsPage.header_name")}
                            spellCheck={false}
                            className={`${inputClass} font-mono flex-1`}
                          />
                          <span className="text-gray-400 text-[13px] shrink-0">:</span>
                          <input
                            value={h.value}
                            onChange={(e) => updateHeader(name, i, { value: e.target.value })}
                            placeholder={i18nT("auto.pages.SettingsPage.header_value")}
                            spellCheck={false}
                            className={`${inputClass} font-mono flex-1`}
                          />
                          <button
                            type="button"
                            onClick={() => removeHeader(name, i)}
                            className="text-gray-300 hover:text-red-500 transition-colors shrink-0 p-1"
                            title={i18nT("auto.pages.SettingsPage.remove_header")}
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
                    <Plus size={11} />{i18nT("auto.pages.SettingsPage.add_header")}
                  </button>
                </Labeled>
              </div>

              {/* Model list */}
              <div className="border-t border-gray-100 pt-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
                    {i18nT("auto.pages.SettingsPage.models")}{p.models.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setAddingModel((a) => ({ ...a, [name]: !isAddingModel }))}
                    className="text-[11px] text-gray-500 hover:text-gray-900 inline-flex items-center gap-1 transition-colors"
                  >
                    <Plus size={11} />{i18nT("auto.pages.SettingsPage.add_model")}
                  </button>
                </div>

                {isAddingModel && (
                  <div className="flex items-center gap-1.5 mb-2">
                    <input
                      autoFocus
                      value={newModelName[name] ?? ""}
                      onChange={(e) => setNewModelName((a) => ({ ...a, [name]: e.target.value }))}
                      onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) addModel(name); if (e.key === "Escape") setAddingModel((a) => ({ ...a, [name]: false })) }}
                      placeholder={i18nT("auto.pages.SettingsPage.model_id_e_g_claude_sonnet_4_20250514")}
                      className={cn(inputClass, "flex-1 text-[11px]")}
                    />
                    <Button size="xs" onClick={() => addModel(name)}>add</Button>
                    <Button variant="ghost" size="xs" onClick={() => setAddingModel((a) => ({ ...a, [name]: false }))}>cancel</Button>
                  </div>
                )}

                {p.models.length === 0 && !isAddingModel && (
                  <div className="text-[11px] text-gray-400 italic py-2">{i18nT("auto.pages.SettingsPage.no_models_add_one_above")}</div>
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
                        title={isDefaultModel ? i18nT("auto.pages.SettingsPage.current_default_model") : i18nT("auto.pages.SettingsPage.set_as_default_model")}
                      >
                        ★
                      </button>
                      {/* Per-model enable toggle (enterprise). */}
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
                            title={i18nT("auto.pages.SettingsPage.click_to_edit_model_id")}
                          >
                            {m.id}
                          </code>
                        )}
                        {m.enabled === false && (
                          <span className="text-[10px] text-gray-300 font-medium shrink-0">off</span>
                        )}
                      </div>
                      <select
                        value={m.id.endsWith("[1m]") ? "1m" : "200k"}
                        onChange={(e) => {
                          const baseId = m.id.replace(/\[1m\]$/, "")
                          const newId = e.target.value === "1m" ? `${baseId}[1m]` : baseId
                          const newCtx = e.target.value === "1m" ? 1_000_000 : 200_000
                          if (newId !== m.id) {
                            setDraft((d) => {
                              if (!d || !d.providers[name]) return d
                              const models = d.providers[name].models.map(x =>
                                x.id === m.id ? { ...x, id: newId, maxContextTokens: newCtx } : x,
                              )
                              const newDefault = d.default === `${name}/${m.id}` ? `${name}/${newId}` : d.default
                              return { ...d, default: newDefault, providers: { ...d.providers, [name]: { ...d.providers[name], models } } }
                            })
                          }
                        }}
                        className="shrink-0 w-16 px-1 py-0.5 bg-white border border-gray-200 rounded text-[11px] text-gray-600 outline-none focus:border-gray-400 cursor-pointer"
                      >
                        <option value="1m">1M</option>
                        <option value="200k">200K</option>
                      </select>
                      <div className="relative shrink-0">
                        <button
                        type="button"
                        onClick={async () => {
                          const newKey = p.apiKeyNewValue.trim()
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
                          if (!newKey && !p.apiKeyStored) {
                            setTestingModel((t) => ({ ...t, [tk]: "error" }))
                            setTestError((t) => ({ ...t, [tk]: i18nT("settings.enterApiKeyFirst") }))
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
                              : await testProviderConnection(p.baseUrl, "", m.id, name, "personal")
                            setTestingModel((t) => ({ ...t, [tk]: result.ok ? "ok" : "error" }))
                            if (!result.ok) setTestError((t) => ({ ...t, [tk]: result.error ?? i18nT("settings.unknownError") }))
                          } catch (e: any) {
                            setTestingModel((t) => ({ ...t, [tk]: "error" }))
                            setTestError((t) => ({ ...t, [tk]: e?.message ?? i18nT("settings.connectionFailed") }))
                          }
                          setTimeout(() => {
                            setTestingModel((t) => { const { [tk]: _, ...rest } = t; return rest })
                            setTestError((t) => { const { [tk]: _, ...rest } = t; return rest })
                          }, 4000)
                        }}
                        disabled={tmState === "testing" || (!p.apiKeyStored && !p.apiKeyNewValue.trim())}
                        className={`shrink-0 text-[10px] px-1 py-0 rounded transition-colors ${
                          !p.apiKeyStored && !p.apiKeyNewValue.trim() ? "opacity-0 group-hover:opacity-100 text-gray-300" :
                          tmState === "ok" ? "bg-emerald-100 text-emerald-700" :
                          tmState === "error" ? "bg-red-100 text-red-700" :
                          tmState === "testing" ? "bg-gray-100 text-gray-400 animate-pulse" :
                          "text-gray-400 hover:text-gray-700 opacity-0 group-hover:opacity-100"
                        }`}
                        title={p.apiKeyNewValue.trim() ? i18nT("auto.pages.SettingsPage.test_connection") : p.apiKeyStored ? i18nT("auto.pages.SettingsPage.test_connection") : i18nT("auto.pages.SettingsPage.enter_an_api_key_first")}
                      >
                        {tmState === "ok" ? i18nT("auto.pages.SettingsPage.ok") : tmState === "error" ? i18nT("auto.pages.SettingsPage.fail") : tmState === "testing" ? "..." : i18nT("auto.pages.SettingsPage.test_connection")}
                      </button>
                      {tmState === "error" && tmErr && (
                        <div className="absolute bottom-full right-0 mb-1 w-80 max-w-sm px-2 py-1.5 rounded bg-red-50 border border-red-200 text-red-700 text-[11px] leading-tight z-50 shadow-md break-words whitespace-normal">
                          {tmErr}
                        </div>
                      )}
                      </div>
                      <button
                        type="button"
                        onClick={() => removeModel(name, m.id)}
                        className="text-gray-300 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                        title={i18nT("auto.pages.SettingsPage.remove_model")}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </>)}
          </SortableProviderCard>
        )
      })}
      </SortableContext>
      </DndContext>

      {/* Admin-only: team-config providers that don't exist in this admin's
          personal draft. Historically these arise when a previous admin (or the
          initial template) populated team config, but the current admin never
          had a personal copy. Clone lets the admin take over editing; apiKey
          is intentionally left blank because GET /api/settings/workspace never
          returns plaintext keys. */}
      {isAdmin && workspaceSettings && (() => {
        const orphans = Object.keys(workspaceSettings.providers).filter(n => !draft.providers[n])
        if (orphans.length === 0) return null
        return (
          <section className="rounded-lg border border-amber-200 bg-amber-50/40 overflow-hidden">
            <div className="flex items-start gap-2 border-b border-amber-100 bg-amber-50/70 px-4 py-3">
              <AlertCircle size={14} className="mt-0.5 shrink-0 text-amber-700" />
              <div className="min-w-0 flex-1">
                <h3 className="text-[13px] font-semibold text-gray-900">{i18nT("settingsPage.providers.orphanTeamTitle")}</h3>
                <p className="mt-0.5 text-[11px] text-gray-600">{i18nT("settingsPage.providers.orphanTeamDescription")}</p>
              </div>
            </div>
            <div className="divide-y divide-amber-100">
              {orphans.map((name) => {
                const prov = workspaceSettings.providers[name]
                return (
                  <div key={name} className="flex items-center gap-3 bg-white/70 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-semibold text-gray-900 truncate">{name}</div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-gray-400" title={prov.baseUrl}>{prov.baseUrl}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => cloneOrphanToPersonal(name)}
                      className="shrink-0 rounded border border-amber-300 bg-white px-2 py-1 text-[11px] text-amber-800 hover:bg-amber-50"
                    >
                      {i18nT("settingsPage.providers.cloneToPersonal")}
                    </button>
                  </div>
                )
              })}
            </div>
          </section>
        )
      })()}

      {/* Fallback order hint */}
      {names.length > 1 && (
        <div className="text-[11px] text-gray-400 px-1 flex items-center gap-1">
          <GripVertical size={10} className="inline shrink-0" />
          {i18nT("auto.pages.SettingsPage.drag_to_reorder_when_a_provider_is_unava")}
        </div>
      )}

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
                      maxContextTokens: "",
                      enabled: true,
                      apiKeyNewValue: "",
                      apiKeyStored: false,
                      bearerAuth: false,
                      customHeaders: [],
                    },
                  },
                }
              })
              setProviderOrder((o) => o.includes(p.name) ? o : [...o, p.name])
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
            placeholder={i18nT("auto.pages.SettingsPage.provider_name")}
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
          <Plus size={12} />{i18nT("auto.pages.SettingsPage.add_custom_provider")}
        </button>
      )}
      </>)}

      <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-gray-100">
        {err && <span className="text-xs text-red-600">{err}</span>}
        {saved && !err && <span className="text-xs text-emerald-700 flex items-center gap-1"><Check size={12} /> saved</span>}
        <Button size="sm" onClick={save} disabled={saving || disabled}>
          {saving
            ? "saving…"
            : canManageProviders
              ? i18nT("auto.pages.SettingsPage.save_providers")
              : i18nT("settingsPage.providers.saveDefault")}
        </Button>
      </div>

    </div>
  )
}

function SortableProviderCard({ id, children }: { id: string; children: (dragHandleProps: Record<string, unknown>) => ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id })
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : undefined,
  }
  return (
    <div ref={setNodeRef} style={style} className="bg-white border border-gray-200 rounded-lg overflow-hidden transition-shadow hover:shadow-sm">
      {children({ ...attributes, ...listeners })}
    </div>
  )
}

function Labeled({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={`flex flex-col gap-1 ${className ?? ""}`}>
      <span className="text-[11px] font-medium text-gray-500">{label}</span>
      {children}
    </label>
  )
}


// ────────────────────────────────────────────────────────────────────────────
// Shell
// ────────────────────────────────────────────────────────────────────────────

const SHELL_PRESETS: Array<{ value: string; labelKey: string; descriptionKey: string }> = [
  { value: "",                  labelKey: "settingsPage.shell.default.label",      descriptionKey: "settingsPage.shell.default.description" },
  { value: "fish",              labelKey: "settingsPage.shell.fish.label",                descriptionKey: "settingsPage.shell.fish.description" },
  { value: "zsh",               labelKey: "settingsPage.shell.zsh.label",                 descriptionKey: "settingsPage.shell.zsh.description" },
]

function ApiTokensSection() {
  const { t: i18nT } = useTranslation()
  const [tokens, setTokens] = useState<ApiTokenEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [label, setLabel] = useState("")
  const [creating, setCreating] = useState(false)
  const [newToken, setNewToken] = useState<string | null>(null)
  const { copied, copy } = useClipboard(2000)
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    const list = await listApiTokens()
    setTokens(list)
    setLoading(false)
  }, [])

  useEffect(() => { refresh() }, [refresh])

  const handleCreate = async () => {
    if (creating) return
    setCreating(true)
    setError(null)
    const result = await createApiToken(label.trim() || "default")
    setCreating(false)
    if (result) {
      setNewToken(result.token)
      setLabel("")
      refresh()
    } else {
      setError(i18nT("auto.pages.SettingsPage.failed_to_create_token"))
    }
  }

  const handleRevoke = async (tokenId: string) => {
    setError(null)
    const ok = await revokeApiToken(tokenId)
    setDeleteConfirm(null)
    if (ok) refresh()
    else setError(i18nT("auto.pages.SettingsPage.failed_to_revoke_token"))
  }

  const handleCopy = () => {
    if (newToken) copy(newToken)
  }

  return (
    <div className="space-y-4">
      {/* Error banner */}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[12px] text-red-700 flex items-center gap-2">
          <AlertCircle size={14} /> {error}
        </div>
      )}

      {/* new token reveal banner */}
      {newToken && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4">
          <div className="flex items-center gap-2 mb-2">
            <Check size={14} className="text-emerald-600" />
            <span className="text-[13px] font-medium text-emerald-900">{i18nT("auto.pages.SettingsPage.token_created_copy_it_now_it_won_t_be_s")}</span>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 text-[12px] bg-white border border-emerald-200 rounded px-3 py-2 font-mono text-gray-800 select-all break-all">
              {newToken}
            </code>
            <button
              type="button"
              onClick={handleCopy}
              className="shrink-0 h-8 px-3 rounded text-xs border border-emerald-300 hover:bg-emerald-100 text-emerald-800 flex items-center gap-1.5"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? "copied" : "copy"}
            </button>
          </div>
          <button
            type="button"
            onClick={() => setNewToken(null)}
            className="mt-2 text-[11px] text-emerald-700 hover:text-emerald-900 underline"
          >
            dismiss
          </button>
        </div>
      )}

      {/* docs link */}
      <div className="rounded-lg border border-gray-200 bg-white px-4 py-3 flex items-center justify-between">
        <div>
          <h3 className="text-[13px] font-medium text-gray-900">{i18nT("auto.pages.SettingsPage.loop_api_documentation")}</h3>
          <p className="text-[11px] text-gray-500 mt-0.5">
            {i18nT("auto.pages.SettingsPage.interactive_reference_for_the_endpoints_th")}
          </p>
        </div>
        <a
          href="/api/v1/docs"
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 inline-flex items-center gap-1.5 h-8 px-3 rounded text-[12px] border border-gray-300 hover:bg-gray-50 text-gray-700"
        >
          {i18nT("auto.pages.SettingsPage.open_docs")}
        </a>
      </div>

      {/* token list */}
      <div className="rounded-lg border border-gray-200 bg-white">
        <div className="px-4 py-3 border-b border-gray-100">
          <h3 className="text-[13px] font-medium text-gray-900">{i18nT("auto.pages.SettingsPage.your_tokens")}</h3>
          <p className="text-[11px] text-gray-500 mt-0.5">
            {i18nT("auto.pages.SettingsPage.external_programs_use_these_tokens_to_call")}
          </p>
        </div>

        {loading ? (
          <div className="px-4 py-8 text-center text-[12px] text-gray-400 italic">loading…</div>
        ) : tokens.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-gray-400">
            {i18nT("auto.pages.SettingsPage.no_api_tokens_yet_create_one_below")}
          </div>
        ) : (
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-gray-100 text-left text-[11px] text-gray-500 uppercase tracking-wider">
                <th className="px-4 py-2 font-medium">{i18nT("auto.pages.SettingsPage.label")}</th>
                <th className="px-4 py-2 font-medium">{i18nT("auto.pages.SettingsPage.token")}</th>
                <th className="px-4 py-2 font-medium">{i18nT("auto.pages.SettingsPage.created")}</th>
                <th className="px-4 py-2 font-medium w-10"></th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.tokenId} className="border-b border-gray-50 hover:bg-gray-50">
                  <td className="px-4 py-2.5 text-gray-900">{t.label}</td>
                  <td className="px-4 py-2.5 font-mono text-[12px] text-gray-500">{t.tokenId}</td>
                  <td className="px-4 py-2.5 text-gray-500 text-[12px]">{new Date(t.createdAt).toLocaleDateString()}</td>
                  <td className="px-4 py-2.5">
                    {deleteConfirm === t.tokenId ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleRevoke(t.tokenId)}
                          className="text-[11px] text-red-600 hover:text-red-800 font-medium"
                        >
                          confirm
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteConfirm(null)}
                          className="text-[11px] text-gray-400 hover:text-gray-600"
                        >
                          cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setDeleteConfirm(t.tokenId)}
                        className="w-7 h-7 flex items-center justify-center rounded text-gray-400 hover:text-red-600 hover:bg-red-50"
                        title={i18nT("auto.pages.SettingsPage.revoke_token")}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* create form */}
      <div className="rounded-lg border border-gray-200 bg-white p-4">
        <h3 className="text-[13px] font-medium text-gray-900 mb-2">{i18nT("auto.pages.SettingsPage.create_new_token")}</h3>
        <div className="flex items-center gap-2">
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={i18nT("auto.pages.SettingsPage.label_e_g_dingtalk_bot")}
            className="flex-1 px-2.5 py-1.5 border border-gray-300 rounded text-[13px] outline-none bg-white focus:border-gray-900 focus:ring-1 focus:ring-gray-900"
            onKeyDown={(e) => e.key === "Enter" && handleCreate()}
          />
          <button
            type="button"
            onClick={handleCreate}
            disabled={creating}
            className="h-8 px-3 rounded text-xs bg-gray-900 hover:bg-gray-800 text-white flex items-center gap-1.5 disabled:opacity-50"
          >
            <Plus size={12} />
            {creating ? "creating…" : i18nT("auto.pages.SettingsPage.create_token")}
          </button>
        </div>
      </div>

      {/* usage hint */}
      <div className="rounded-lg border border-gray-100 bg-gray-50 px-4 py-3">
        <p className="text-[11px] text-gray-500 leading-relaxed">
          <strong className="text-gray-700">Usage:</strong>{i18nT("auto.pages.SettingsPage.pass_the_token_as")}{" "}
          <code className="bg-white border border-gray-200 rounded px-1 py-0.5 text-[10px]">{i18nT("auto.pages.SettingsPage.authorization_bearer_lt_token_gt")}</code>{" "}
          {i18nT("auto.pages.SettingsPage.when_calling")}{" "}
          <code className="bg-white border border-gray-200 rounded px-1 py-0.5 text-[10px]">{i18nT("auto.pages.SettingsPage.post_api_runtime_v1_turn_stream")}</code>
          {i18nT("auto.pages.SettingsPage.the_request_will_run_under_your_identity")}
        </p>
      </div>

      <DingTalkBindingSection onTokensChanged={refresh} />

      <A2ASection />
    </div>
  )
}
