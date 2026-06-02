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
import { useNavigate, useParams } from "react-router-dom"
import {
  getPersonalStatus,
  getPersonalDisk,
  savePersonalDisk,
  writeVaultEnv,
  pushPersonalVault,
  pullPersonalVault,
  testProviderConnection,
  listApiTokens,
  createApiToken,
  revokeApiToken,
  type PersonalConfigDisk,
  type ProviderDisk,
  type RefExistsMap,
  type ModelEntry,
  type ApiTokenEntry,
} from "../api"
import { PersonalRepoPanel } from "../components/dialog/PersonalRepoPanel"
<<<<<<< HEAD
import { UsersPanel, WorkspacePanel as AdminWorkspacePanel, ServePanel, GitProviderPanel } from "../components/dialog/AdminDialog"
=======
import { A2ASection } from "../components/settings/A2ASection"
import { UsersPanel, WorkspacePanel as AdminWorkspacePanel, ServePanel } from "../components/dialog/AdminDialog"
>>>>>>> upstream/main
import { ClaudeConfigPanel } from "../components/settings/ClaudeConfigPanel"
import { MiseConfigPanel } from "../components/settings/MiseConfigPanel"
import { PresetsPanel } from "../components/settings/PresetsPanel"
import { AdminUsagePanel } from "../components/settings/AdminUsagePanel"
import { getAdminPresets, type ProviderPreset } from "../api"
import { TokenUsagePage } from "./TokenUsagePage"
import { useWorkspace } from "@/ctx"
import { ArrowLeft, Plus, Trash2, RefreshCw, Check, AlertCircle, Lock, FileCode2, Search, User, Cpu, Terminal, Layers, BarChart3, Users, Globe, Share2, KeyRound, Copy, Wrench, GitBranch, Bookmark, GripVertical } from "lucide-react"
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
// any fetch fires.
const OPENAI_COMPAT_URL_RE = /\/compatible-mode\/v\d+/
const OPENAI_COMPAT_WARN = "URL 看起来是 OpenAI 兼容端点,loopat 只支持 Anthropic Messages API"

/** Mirror of server `providerEnvVarName` — keep the two in sync.
 *  "Anthropic" → "ANTHROPIC_API_KEY"; "DeepSeek" → "DEEPSEEK_API_KEY". */
function providerEnvVarName(providerName: string): string {
  const sanitized = providerName.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase()
  return `${sanitized || "PROVIDER"}_API_KEY`
}

type TabId = "personal-repo" | "providers" | "shell" | "claude-config" | "mise-config" | "token-usage" | "api-tokens" | "a2a" | "admin-users" | "admin-workspace" | "admin-serve" | "admin-git-provider" | "admin-presets" | "admin-usage"

const TABS: { id: TabId; label: string; gated: boolean; description: string; icon: typeof User }[] = [
  { id: "personal-repo", label: "Personal Repo",          gated: false, description: "Your private repo carrying credentials + dotfiles.", icon: User },
  { id: "providers",     label: "AI Providers",           gated: true,  description: "Models, base URLs, API keys. Pick a default.",     icon: Cpu },
  { id: "claude-config", label: "Claude Config",          gated: true,  description: "Compose your .claude/ tiers — plugins, MCP servers, settings per tier.", icon: Layers },
  { id: "mise-config",   label: "Mise Config",            gated: true,  description: "Configure mise toolchain tools per tier — mise.toml for each tier.", icon: Wrench },
  { id: "token-usage",   label: "Token Usage",            gated: false, description: "Token consumption across models, loops, and time.",icon: BarChart3 },
  { id: "api-tokens",     label: "API Tokens",            gated: false, description: "Bearer tokens for external programs to drive your loops via the Loop API. See API docs below.", icon: KeyRound },
  { id: "a2a",            label: "A2A",                   gated: false, description: "Expose loopat as a standard A2A agent (JSON-RPC): Agent Card, endpoints, and setup.", icon: Share2 },
  { id: "admin-users",    label: "Users",                 gated: false, description: "Manage workspace members — activate, promote, remove.", icon: Users },
  { id: "admin-workspace",label: "Workspace AI Providers", gated: false, description: "Shared workspace provider configuration.", icon: Globe },
  { id: "admin-serve",    label: "Share Artifact Serve",   gated: false, description: "Public share domain and HTTPS settings.",   icon: Share2 },
  { id: "admin-git-provider", label: "Git Provider",       gated: false, description: "Workspace-wide git provider for auto-provisioning users' personal repos.", icon: GitBranch },
  { id: "admin-presets",  label: "Presets",                gated: false, description: "Manage preset defaults — AI providers and Mise tool suggestions.", icon: Bookmark },
  { id: "admin-usage",    label: "Usage Overview",          gated: false, description: "Token consumption and focus areas by member.",   icon: BarChart3 },
]

// ────────────────────────────────────────────────────────────────────────────
// Page shell
// ────────────────────────────────────────────────────────────────────────────

export function SettingsPage() {
  const navigate = useNavigate()
  const ws = useWorkspace()
  const isAdmin = ws.currentUser?.role === "admin"
  const { tab } = useParams<{ tab: string }>()
  const active = (TABS.some((t) => t.id === tab) ? tab : "personal-repo") as TabId

  const [loading, setLoading] = useState(true)
  const [statusReady, setStatusReady] = useState(false)
  const [statusReason, setStatusReason] = useState<string>("")
  const [disk, setDisk] = useState<PersonalConfigDisk | null>(null)
  const [refExists, setRefExists] = useState<RefExistsMap>({})

  const refresh = useCallback(async () => {
    setLoading(true)
    const [status, diskRes] = await Promise.all([getPersonalStatus(), getPersonalDisk()])
    const ready = !!status && !!status.personalRepo && status.imported
    setStatusReady(ready)
    setStatusReason(
      !status || !status.personalRepo
        ? "no personal repo configured"
        : !status.imported
          ? "personal repo not imported yet"
          : "",
    )
    if (diskRes) {
      setDisk(diskRes.disk)
      setRefExists(diskRes.refExists)
    }
    setLoading(false)
  }, [])

  // On opening Settings, pull personal from the remote once (best-effort) so
  // config edits made on another host show up, then load.
  useEffect(() => {
    pullPersonalVault().catch(() => {}).finally(() => { refresh() })
  }, [refresh])

  // If the active tab is gated and personal repo isn't ready, bounce to the
  // personal-repo tab so users see the unlock path instead of a dead pane.
  useEffect(() => {
    if (!loading && !statusReady && TABS.find((t) => t.id === active)?.gated && !active.startsWith("admin-")) {
      navigate(`/settings/personal-repo`, { replace: true })
    }
  }, [loading, statusReady, active, navigate])

  const activeMeta = TABS.find((t) => t.id === active) ?? TABS[0]
  const isGatedAndLocked = activeMeta.gated && !statusReady && !active.startsWith("admin-")

  const [search, setSearch] = useState("")
  const visibleTabs = TABS.filter((t) => {
    if (t.id.startsWith("admin-") && !isAdmin) return false
    return true
  })
  const regularTabs = visibleTabs.filter((t) => !t.id.startsWith("admin-"))
  const adminTabs = visibleTabs.filter((t) => t.id.startsWith("admin-"))

  const filteredTabs = search.trim() === ""
    ? visibleTabs
    : visibleTabs.filter((t) =>
        t.label.toLowerCase().includes(search.toLowerCase()) ||
        t.description.toLowerCase().includes(search.toLowerCase()) ||
        t.id.toLowerCase().includes(search.toLowerCase()),
      )

  return (
    <div className="h-full overflow-hidden bg-gray-50 flex flex-col">
      <header className="shrink-0 border-b border-gray-200 bg-white px-4 sm:px-6 h-12 flex items-center gap-3">
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="w-8 h-8 flex items-center justify-center rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100"
          title="back"
        >
          <ArrowLeft size={16} />
        </button>
        <h1 className="text-[15px] font-semibold text-gray-900">Settings</h1>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => navigate("/context/personal?file=.loopat/config.json&edit=1")}
          className="h-7 px-2.5 rounded text-xs border border-gray-200 hover:bg-gray-100 text-gray-700 flex items-center gap-1.5"
          title="open raw config.json in Context tab"
        >
          <FileCode2 size={12} />
          <span className="hidden sm:inline">edit raw config.json</span>
        </button>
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
                placeholder="search settings"
                className="w-full pl-7 pr-2 py-1.5 text-[12px] border border-gray-200 rounded outline-none focus:border-gray-400 bg-gray-50 focus:bg-white"
              />
            </div>
          </div>
          <ul className="flex sm:flex-col gap-0.5 sm:gap-0 p-2 sm:py-2 overflow-x-auto sm:overflow-x-visible">
            {search.trim()
              ? filteredTabs.map((t) => {
                  const isActive = t.id === active
                  const locked = t.gated && !loading && !statusReady
                  return (
                    <li key={t.id} className="shrink-0 sm:px-1">
                      <button
                        type="button"
                        onClick={() => navigate(`/settings/${t.id}`)}
                        className={
                          "w-full text-left px-2.5 py-1.5 rounded text-[13px] flex items-center gap-2 transition-colors whitespace-nowrap " +
                          (isActive ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-600 hover:bg-gray-50 hover:text-gray-900")
                        }
                      >
                        <t.icon size={14} className={`shrink-0 ${isActive ? "text-gray-600" : "text-gray-400"}`} />
                        <span className="flex-1 truncate">{t.label}</span>
                        {locked && <span title="locked"><Lock size={11} className="text-gray-400 shrink-0" /></span>}
                      </button>
                    </li>
                  )
                })
              : (
                <>
                  {regularTabs.map((t) => {
                    const isActive = t.id === active
                    const locked = t.gated && !loading && !statusReady
                    return (
                      <li key={t.id} className="shrink-0 sm:px-1">
                        <button
                          type="button"
                          onClick={() => navigate(`/settings/${t.id}`)}
                          className={
                            "w-full text-left px-2.5 py-1.5 rounded text-[13px] flex items-center gap-2 transition-colors whitespace-nowrap " +
                            (isActive ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-600 hover:bg-gray-50 hover:text-gray-900")
                          }
                        >
                          <t.icon size={14} className={`shrink-0 ${isActive ? "text-gray-600" : "text-gray-400"}`} />
                          <span className="flex-1 truncate">{t.label}</span>
                          {locked && <span title="locked"><Lock size={11} className="text-gray-400 shrink-0" /></span>}
                        </button>
                      </li>
                    )
                  })}
                  {adminTabs.length > 0 && (
                    <>
                      <li className="px-3 pt-3 pb-1 text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
                        Admin Settings
                      </li>
                      {adminTabs.map((t) => {
                        const isActive = t.id === active
                        return (
                          <li key={t.id} className="shrink-0 sm:px-1">
                            <button
                              type="button"
                              onClick={() => navigate(`/settings/${t.id}`)}
                              className={
                                "w-full text-left px-2.5 py-1.5 rounded text-[13px] flex items-center gap-2 transition-colors whitespace-nowrap " +
                                (isActive ? "bg-gray-100 text-gray-900 font-medium" : "text-gray-600 hover:bg-gray-50 hover:text-gray-900")
                              }
                            >
                              <t.icon size={14} className={`shrink-0 ${isActive ? "text-gray-600" : "text-gray-400"}`} />
                              <span className="flex-1 truncate">{t.label}</span>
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
              <li className="px-3 py-2 text-[11px] text-gray-400 italic">no match</li>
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
                    <activeMeta.icon size={18} className="text-gray-400" />
                    {activeMeta.label}
                  </h2>
                  <p className="text-xs text-gray-500 mt-0.5">{activeMeta.description}</p>
                </div>

                {isGatedAndLocked && (
                  <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-2">
                    <AlertCircle size={16} className="text-amber-700 mt-0.5 shrink-0" />
                    <div className="text-[13px] text-amber-900 flex-1">
                      <div className="font-medium">Set up your personal repo first</div>
                      <div className="text-[12px] text-amber-800/90 mt-0.5">
                        These settings live in your personal repo. Complete setup in
                        the <button onClick={() => navigate("/settings/personal-repo")} className="underline">Personal Repo</button> tab; this section will unlock automatically.
                        <span className="text-amber-700/70"> ({statusReason})</span>
                      </div>
                    </div>
                  </div>
                )}

                <div className="relative">
                  {isGatedAndLocked && (
                    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white/60 backdrop-blur-[1px] rounded-lg">
                      <Lock size={24} className="text-gray-300" />
                      <span className="text-[13px] text-gray-500 font-medium">Set up your personal repo first</span>
                    </div>
                  )}
                  <div className={isGatedAndLocked ? "opacity-30" : ""}>
                  {active === "personal-repo" && (
                    <div className="rounded-lg border border-gray-200 bg-white p-5"><PersonalRepoPanel onDone={refresh} /></div>
                  )}
                  {active === "providers" && (
                    <ProvidersSection disk={disk} refExists={refExists} onChanged={refresh} disabled={isGatedAndLocked} />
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
                  {active === "a2a" && (
                    <A2ASection />
                  )}
                  {active === "admin-users" && (
                    <div className="rounded-lg border border-gray-200 bg-white p-5"><UsersPanel currentUserId={ws.currentUser?.id ?? ""} /></div>
                  )}
                  {active === "admin-workspace" && (
                    <AdminWorkspacePanel />
                  )}
                  {active === "admin-serve" && (
                    <div className="rounded-lg border border-gray-200 bg-white p-5"><ServePanel /></div>
                  )}
                  {active === "admin-git-provider" && (
                    <div className="rounded-lg border border-gray-200 bg-white p-5"><GitProviderPanel /></div>
                  )}
                  {active === "admin-presets" && (
                    <PresetsPanel />
                  )}
                  {active === "admin-usage" && (
                    <AdminUsagePanel />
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

type ProvidersDraft = {
  default: string
  providers: Record<string, {
    models: ModelEntry[]
    baseUrl: string
    maxContextTokens: string
    enabled: boolean
    apiKeyNewValue: string
    apiKeyStored: boolean
    bearerAuth: boolean
    /** On-disk `${VAR}` template ref preserved verbatim so renames don't lose
     *  the link to the vault env file. `undefined` for brand-new providers. */
    apiKeyRef?: string
  }>
}

function ProvidersSection({ disk, refExists, onChanged, disabled }: {
  disk: PersonalConfigDisk | null
  refExists: RefExistsMap
  onChanged: () => void
  disabled?: boolean
}) {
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
  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 5 } }),
  )

  useEffect(() => { getAdminPresets().then(d => setProviderPresets(d.providerPresets)).catch(() => {}) }, [])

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
            ? p.models.map(m => ({ id: m.id, enabled: m.enabled !== false }))
            : (p.model ? [{ id: p.model, enabled: true }] : []),
          baseUrl: p.baseUrl ?? "",
          maxContextTokens: p.maxContextTokens ? String(p.maxContextTokens) : "",
          enabled: p.enabled !== false,
          apiKeyNewValue: "",
          apiKeyStored: !!refInfo?.exists,
          bearerAuth: p.authScheme === "bearer",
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

  const remove = (name: string) => {
    setDraft((d) => {
      if (!d) return d
      const { [name]: _, ...rest } = d.providers
      const clearDefault = d.default === name || d.default.startsWith(`${name}/`)
      return { ...d, providers: rest, default: clearDefault ? "" : d.default }
    })
    setProviderOrder((o) => o.filter(n => n !== name))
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
      return { ...d, default: newDefault, providers: { ...rest, [newName]: prov } }
    })
    setProviderOrder((o) => o.map(n => n === oldName ? newName : n))
    setEditingProvName(null)
  }

  const addProvider = () => {
    const n = newName.trim()
    if (!n) return
    if (n === "default") { setErr("'default' is reserved"); return }
    setDraft((d) => {
      if (!d) return d
      if (d.providers[n]) return d
      return { ...d, providers: { ...d.providers, [n]: {
        models: [], baseUrl: "", maxContextTokens: "", enabled: true,
        apiKeyNewValue: "", apiKeyStored: false, bearerAuth: false,
      } } }
    })
    setProviderOrder((o) => o.includes(n) ? o : [...o, n])
    setNewName("")
    setAdding(false)
    setErr(null)
  }

  const save = async () => {
    if (!draft) return
    // Client-side guard: refuse to save OpenAI-compat URLs.
    for (const n of providerOrder) {
      const p = draft.providers[n]
      if (p && OPENAI_COMPAT_URL_RE.test(p.baseUrl)) {
        setErr(`${n}: ${OPENAI_COMPAT_WARN}`)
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
          ...(m.enabled ? {} : { enabled: false }),
          ...(m.maxContextTokens && m.maxContextTokens > 0 ? { maxContextTokens: m.maxContextTokens } : {}),
        }))
      // If the user typed a new value we just wrote it to `${providerEnvVarName(name)}`
      // above — point apiKey there. Otherwise keep the on-disk ref so a rename
      // doesn't disconnect the provider from its existing vault env file.
      const apiKey = p.apiKeyNewValue.trim()
        ? `\${${providerEnvVarName(name)}}`
        : (p.apiKeyRef ?? `\${${providerEnvVarName(name)}}`)
      providersOut[name] = {
        baseUrl: p.baseUrl.trim(),
        apiKey,
        ...(p.bearerAuth ? { authScheme: "bearer" as const } : {}),
        ...(models.length > 0 ? { models } : {}),
        ...(p.maxContextTokens ? { maxContextTokens: Number(p.maxContextTokens) } : {}),
        ...(p.enabled ? {} : { enabled: false }),
      }
    }
    const r = await savePersonalDisk({ providers: providersOut })
    if (!r.ok) { setSaving(false); setErr(r.error ?? "save failed"); return }
    // Write-through: personal is a per-user repo — push the change to the remote
    // right away. Best-effort: the save already landed locally; if the remote
    // moved ahead, ask the user to pull rather than failing the save.
    const pushRes = await pushPersonalVault()
    setSaving(false)
    if (!pushRes.ok) {
      setErr(pushRes.conflict
        ? "Saved locally, but it conflicts with the remote — your edit is kept, not lost. Resolve it in Settings → Personal repo (take remote, or in a loop)."
        : pushRes.needsPull
          ? "Saved locally — remote moved while pushing. Save again to retry."
          : `Saved locally, but push to remote failed: ${pushRes.error ?? "unknown"}`)
    }
    setSaved(true)
    setTimeout(() => setSaved(false), 2500)
    onChanged()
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

  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-2">
        <AlertCircle size={16} className="text-amber-700 mt-0.5 shrink-0" />
        <div className="text-[13px] text-amber-900 flex-1">
          <div className="font-medium">只支持 Anthropic 协议</div>
          <div className="text-[12px] text-amber-800/90 mt-0.5">
            请求按 Messages API 发出(POST <code className="font-mono">/v1/messages</code>,带 <code className="font-mono">x-api-key</code> + <code className="font-mono">anthropic-version</code> 头)。OpenAI 兼容端点(如百炼 <code className="font-mono">/compatible-mode/v1</code>)连接测试和 runtime 都会失败。
          </div>
        </div>
      </div>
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
              <button type="button" className="shrink-0 cursor-grab text-gray-300 hover:text-gray-500 active:cursor-grabbing touch-none" {...dragHandleProps} title="drag to reorder">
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
                    title="click to rename"
                  >
                    {name}
                  </button>
                )}
                {!p.enabled && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-400 font-medium shrink-0">disabled</span>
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
                    value={p.maxContextTokens}
                    onChange={(e) => updateProv(name, { maxContextTokens: e.target.value })}
                    placeholder="auto"
                    className={inputClass}
                  />
                </Labeled>
                <Labeled label={p.apiKeyStored ? "API key (set — type to overwrite)" : "API key"} className="sm:col-span-2">
                  <input
                    type="password"
                    value={p.apiKeyNewValue}
                    onChange={(e) => updateProv(name, { apiKeyNewValue: e.target.value })}
                    placeholder={p.apiKeyStored ? "•••••• stored encrypted in vault" : "paste API key"}
                    className={inputClass}
                    autoComplete="new-password"
                    data-1p-ignore
                    data-lpignore="true"
                    data-form-type="other"
                  />
                </Labeled>
                <Labeled label="Auth header" className="sm:col-span-2">
                  <label className="flex items-center gap-2 select-none text-[12px] text-gray-600">
                    <Switch
                      checked={p.bearerAuth}
                      onCheckedChange={(v) => updateProv(name, { bearerAuth: v })}
                      size="sm"
                    />
                    Send key as <code className="text-[11px]">Authorization: Bearer</code> (for Anthropic-compatible gateways)
                  </label>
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
                          <span className="text-[10px] text-gray-300 font-medium shrink-0">off</span>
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
                          const newKey = p.apiKeyNewValue.trim()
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
                          if (!newKey && !p.apiKeyStored) {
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
                              : await testProviderConnection(p.baseUrl, "", m.id, name, "personal")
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
                        disabled={tmState === "testing" || (!p.apiKeyStored && !p.apiKeyNewValue.trim())}
                        className={`shrink-0 text-[10px] px-1 py-0 rounded transition-colors ${
                          !p.apiKeyStored && !p.apiKeyNewValue.trim() ? "opacity-0 group-hover:opacity-100 text-gray-300" :
                          tmState === "ok" ? "bg-emerald-100 text-emerald-700" :
                          tmState === "error" ? "bg-red-100 text-red-700" :
                          tmState === "testing" ? "bg-gray-100 text-gray-400 animate-pulse" :
                          "text-gray-400 hover:text-gray-700 opacity-0 group-hover:opacity-100"
                        }`}
                        title={tmErr || (p.apiKeyNewValue.trim() ? "test connection" : p.apiKeyStored ? "test connection" : "enter an API key first")}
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
          </>)}
          </SortableProviderCard>
        )
      })}
      </SortableContext>
      </DndContext>

      {/* Fallback order hint */}
      {names.length > 1 && (
        <div className="text-[11px] text-gray-400 px-1 flex items-center gap-1">
          <GripVertical size={10} className="inline shrink-0" />
          Drag to reorder — when a provider is unavailable, the next enabled one is used as fallback.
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
                      models: p.models.map((id) => ({ id, enabled: true })),
                      baseUrl: p.baseUrl,
                      maxContextTokens: "",
                      enabled: true,
                      apiKeyNewValue: "",
                      apiKeyStored: false,
                      bearerAuth: false,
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
            placeholder="provider name"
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
          <Plus size={12} /> add custom provider
        </button>
      )}

      <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-gray-100">
        {err && <span className="text-xs text-red-600">{err}</span>}
        {saved && !err && <span className="text-xs text-emerald-700 flex items-center gap-1"><Check size={12} /> saved</span>}
        <Button size="sm" onClick={save} disabled={saving || disabled}>
          {saving ? "saving…" : "save providers"}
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

const SHELL_PRESETS: Array<{ value: string; label: string; description: string }> = [
  { value: "",                  label: "Default (bash)",      description: "POSIX-guaranteed; works everywhere" },
  { value: "fish",              label: "fish",                description: "Friendly interactive shell with autosuggestions" },
  { value: "zsh",               label: "zsh",                 description: "Common default on macOS-style setups" },
]

function A2ASection() {
  const [card, setCard] = useState<any>(null)
  const [status, setStatus] = useState<{ configured: boolean; publicUrl: string | null; consumerKey: string | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const refresh = () => {
    fetch("/.well-known/agent.json").then((r) => (r.ok ? r.json() : null)).then(setCard).catch(() => {})
    fetch("/api/a2a/status").then((r) => (r.ok ? r.json() : null)).then(setStatus).catch(() => setStatus(null))
  }
  useEffect(() => { refresh() }, [])

  const enable = async () => {
    setBusy(true); setErr(null)
    try {
      const r = await fetch("/api/a2a/enable", { method: "POST" })
      if (!r.ok) throw new Error(r.status === 403 ? "需要管理员权限" : `启用失败 (${r.status})`)
      const st = await r.json(); setStatus(st)
      await new Promise((res) => setTimeout(res, 150))
      refresh()
    } catch (e: any) { setErr(e?.message ?? String(e)) } finally { setBusy(false) }
  }
  const disable = async () => {
    setBusy(true); setErr(null)
    try {
      const r = await fetch("/api/a2a/disable", { method: "POST" })
      if (!r.ok) throw new Error(r.status === 403 ? "需要管理员权限" : `停用失败 (${r.status})`)
      setStatus(await r.json())
    } catch (e: any) { setErr(e?.message ?? String(e)) } finally { setBusy(false) }
  }
  const rotate = async () => {
    setBusy(true); setErr(null)
    try {
      const r = await fetch("/api/a2a/rotate", { method: "POST" })
      if (!r.ok) throw new Error(r.status === 403 ? "需要管理员权限" : `轮换失败 (${r.status})`)
      setStatus(await r.json())
    } catch (e: any) { setErr(e?.message ?? String(e)) } finally { setBusy(false) }
  }

  const origin = typeof window !== "undefined" ? window.location.origin : ""
  const pub = status?.publicUrl || (card?.url ? String(card.url).replace(/\/a2a$/, "") : origin)
  const cardUrl = `${pub}/.well-known/agent.json`
  const endpoint = card?.url || `${pub}/a2a`
  const consumerKey = status?.consumerKey ?? ""
  const paste = [
    `# loopat — standard A2A agent`,
    `name: ${card?.name ?? "Loopat Agent"}`,
    `protocol: A2A v${card?.protocolVersion ?? "0.3.0"} (JSON-RPC)`,
    `agentCardUrl: ${cardUrl}`,
    `endpoint: ${endpoint}`,
    `authorization: Bearer ${consumerKey || "<consumer-key>"}`,
    `methods: message/send, message/stream`,
  ].join("\n")
  const copyText = async (text: string): Promise<boolean> => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text); return true
      }
    } catch { /* fall through to legacy path */ }
    try {
      const ta = document.createElement("textarea")
      ta.value = text; ta.setAttribute("readonly", "")
      ta.style.position = "fixed"; ta.style.top = "0"; ta.style.left = "0"; ta.style.opacity = "0"
      document.body.appendChild(ta); ta.focus(); ta.select()
      const ok = document.execCommand("copy")
      document.body.removeChild(ta)
      return ok
    } catch { return false }
  }
  const copyAll = async () => { const ok = await copyText(paste); if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1400) } }

  const configured = status?.configured === true
  const Code = ({ children }: { children: ReactNode }) => (
    <code className="bg-white border border-gray-200 rounded px-1 py-0.5 text-[10px]">{children}</code>
  )

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-[15px] font-semibold text-gray-900">A2A 接入</h2>
        <p className="text-[12px] text-gray-500 mt-1 leading-relaxed">
          把 loopat 暴露为<strong className="text-gray-700">标准 A2A（Agent-to-Agent）</strong>agent，可被任意标准 A2A 客户端（如研小喵 meow-agent-server）发现并调度。协议遵循 A2A spec（JSON-RPC 传输），由 loopat 进程内置提供。
        </p>
      </div>

      {/* status + one-click toggle */}
      <div className="rounded-lg border border-gray-200 bg-white px-4 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className={`inline-flex items-center gap-1 text-[13px] font-medium ${configured ? "text-green-600" : "text-gray-500"}`}>
              {configured ? <Check size={15} /> : <AlertCircle size={15} />}
              {status == null ? "检测中…" : configured ? "已启用" : "未启用"}
            </span>
            {configured && card?.protocolVersion && <span className="text-[11px] text-gray-400">A2A protocol v{card.protocolVersion} · streaming</span>}
          </div>
          {status != null && (configured ? (
            <div className="flex items-center gap-2">
              <button type="button" onClick={rotate} disabled={busy}
                className="h-8 px-3 rounded text-[12px] border border-gray-300 text-gray-600 hover:bg-gray-50 disabled:opacity-50">
                轮换密钥
              </button>
              <button type="button" onClick={disable} disabled={busy}
                className="h-8 px-3 rounded text-[12px] border border-gray-300 text-gray-600 hover:bg-gray-50 disabled:opacity-50">
                {busy ? "处理中…" : "停用"}
              </button>
            </div>
          ) : (
            <button type="button" onClick={enable} disabled={busy}
              className="h-9 px-4 rounded text-[13px] bg-gray-900 hover:bg-gray-800 text-white font-medium disabled:opacity-50">
              {busy ? "启用中…" : "一键启用 A2A"}
            </button>
          ))}
        </div>
        {!configured && status != null && (
          <p className="text-[11px] text-gray-400 mt-2 leading-relaxed">
            一键启用会自动创建一个「服务账号」token 并写入配置、即时生效（无需重启）。所有 A2A 调用以该身份、用你的 providers/keys 运行；turn 以 <Code>bypassPermissions</Code> 执行。
          </p>
        )}
        {err && <p className="text-[11px] text-red-600 mt-2">{err}</p>}
      </div>

      {/* integration info — one-shot paste */}
      {configured && (
        <div className="rounded-lg border border-gray-200 bg-white px-4 py-3">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-[13px] font-medium text-gray-900">接入信息（复制粘贴给对端）</h3>
            <button type="button" onClick={copyAll}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded text-[12px] border border-gray-300 text-gray-700 hover:bg-gray-50">
              {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? "已复制" : "复制全部"}
            </button>
          </div>
          <pre className="bg-gray-900 text-gray-100 rounded-md p-3 text-[11px] leading-relaxed overflow-x-auto whitespace-pre">{paste}</pre>
          <p className="text-[11px] text-gray-400 mt-2 leading-relaxed">
            对端调用 <Code>/a2a</Code> 须带 <Code>Authorization: Bearer &lt;上面的 key&gt;</Code>（AgentCard 已声明该鉴权方式）。标准 A2A 客户端只需 <Code>agentCardUrl</Code> 即可发现全部能力；多轮对话用同一 <Code>contextId</Code> 延续。密钥若泄露，点右上「轮换密钥」即时失效旧 key。
          </p>
        </div>
      )}

      {/* skills */}
      {configured && Array.isArray(card?.skills) && card.skills.length > 0 && (
        <div className="rounded-lg border border-gray-200 bg-white px-4 py-3">
          <h3 className="text-[13px] font-medium text-gray-900 mb-1.5">已声明能力（skills）</h3>
          <ul className="space-y-1.5">
            {card.skills.map((sk: any) => (
              <li key={sk.id} className="text-[11px] text-gray-600">
                <span className="font-medium text-gray-800">{sk.name}</span>
                <span className="text-gray-400"> · {sk.id}</span>
                <div className="text-gray-500">{sk.description}</div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function ApiTokensSection() {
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
      setError("Failed to create token")
    }
  }

  const handleRevoke = async (tokenId: string) => {
    setError(null)
    const ok = await revokeApiToken(tokenId)
    setDeleteConfirm(null)
    if (ok) refresh()
    else setError("Failed to revoke token")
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
            <span className="text-[13px] font-medium text-emerald-900">Token created — copy it now, it won't be shown again</span>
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
          <h3 className="text-[13px] font-medium text-gray-900">Loop API documentation</h3>
          <p className="text-[11px] text-gray-500 mt-0.5">
            Interactive reference for the endpoints these tokens authenticate against.
          </p>
        </div>
        <a
          href="/api/v1/docs"
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 inline-flex items-center gap-1.5 h-8 px-3 rounded text-[12px] border border-gray-300 hover:bg-gray-50 text-gray-700"
        >
          Open docs →
        </a>
      </div>

      {/* token list */}
      <div className="rounded-lg border border-gray-200 bg-white">
        <div className="px-4 py-3 border-b border-gray-100">
          <h3 className="text-[13px] font-medium text-gray-900">Your tokens</h3>
          <p className="text-[11px] text-gray-500 mt-0.5">
            External programs use these tokens to call loopat under your identity — your providers, API keys, and vault.
          </p>
        </div>

        {loading ? (
          <div className="px-4 py-8 text-center text-[12px] text-gray-400 italic">loading…</div>
        ) : tokens.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-gray-400">
            No API tokens yet. Create one below.
          </div>
        ) : (
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-gray-100 text-left text-[11px] text-gray-500 uppercase tracking-wider">
                <th className="px-4 py-2 font-medium">Label</th>
                <th className="px-4 py-2 font-medium">Token</th>
                <th className="px-4 py-2 font-medium">Created</th>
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
                        title="revoke token"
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
        <h3 className="text-[13px] font-medium text-gray-900 mb-2">Create new token</h3>
        <div className="flex items-center gap-2">
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="label (e.g. dingtalk-bot)"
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
            {creating ? "creating…" : "create token"}
          </button>
        </div>
      </div>

      {/* usage hint */}
      <div className="rounded-lg border border-gray-100 bg-gray-50 px-4 py-3">
        <p className="text-[11px] text-gray-500 leading-relaxed">
          <strong className="text-gray-700">Usage:</strong> pass the token as{" "}
          <code className="bg-white border border-gray-200 rounded px-1 py-0.5 text-[10px]">Authorization: Bearer &lt;token&gt;</code>{" "}
          when calling the Loop API. Create a loop with{" "}
          <code className="bg-white border border-gray-200 rounded px-1 py-0.5 text-[10px]">POST /api/v1/loops</code>, then send messages with{" "}
          <code className="bg-white border border-gray-200 rounded px-1 py-0.5 text-[10px]">POST /api/v1/loops/{'{'}id{'}'}/messages</code>.
          Requests run under your identity with your configured providers and API keys.
        </p>
      </div>

      {/* A2A pointer */}
      <div className="rounded-lg border border-gray-100 bg-gray-50 px-4 py-3">
        <p className="text-[11px] text-gray-500 leading-relaxed">
          想把 loopat 作为标准 A2A（Agent-to-Agent）agent 对外提供？见左侧{" "}
          <strong className="text-gray-700">A2A</strong> 标签页：Agent Card、端点与一键启用都在那里。
        </p>
      </div>

      <A2ASection />
    </div>
  )
}
