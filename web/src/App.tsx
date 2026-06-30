/**
 * Top-level shell. Single workspace per loopat instance — no workspace
 * prefix in URL, no workspace switcher. The header just shows the
 * workspace name fetched once from /api/health (which is basename of
 * LOOPAT_HOME, server-side).
 */
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { MessageCircle, RefreshCw, X, Sun, Moon, ArrowLeft, EyeOff, Eye, Languages } from "lucide-react"
import { BrowserRouter, Routes, Route, Navigate, NavLink, Outlet, useNavigate, useMatch, useLocation } from "react-router-dom"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useWorkspaceState, type WorkspaceState } from "./state"
import { setStoredLocale } from "./i18n"
import { WorkspaceCtx, useWorkspace } from "./ctx"
import { NewLoopDialog } from "./components/dialog/NewLoopDialog"
import { AboutDialog } from "./components/dialog/AboutDialog"
import { LoopPage } from "./pages/LoopPage"

import { TopicView } from "./pages/TopicView"
import { ContextPage } from "./pages/ContextPage"
import { KanbanPage } from "./pages/KanbanPage"
import { ChatPage } from "./pages/ChatPage"
import { SettingsPage } from "./pages/SettingsPage"
import { AdminSystemPage } from "./pages/AdminSystemPage"
import { AdminUsagePage } from "./pages/AdminUsagePage"
import { AuthPage } from "./pages/AuthPage"
import { FloatingDm } from "./components/FloatingDm"
import { TabBar } from "./components/TabBar"
import { LoopListPage } from "./pages/LoopListPage"
import { ChatListPage } from "./pages/ChatListPage"
import { MePage } from "./pages/MePage"
import { SetupPersonalRepoCard, isSetupPersonalRepoDismissed } from "./components/SetupPersonalRepoCard"
import { ChangePasswordDialog } from "./components/dialog/ChangePasswordDialog"
import { getServerWorkspace, getVersion, getBuildInfo, linkKanbanLoop, getPersonalStatus, getOnboarding, type PersonalStatus, type OnboardingStatus } from "./api"
import { OnboardingForm } from "./components/OnboardingForm"
import { OnboardingInfo } from "./components/OnboardingInfo"
import { OnboardingDevice } from "./components/OnboardingDevice"
import { useChatUnreadTitle } from "./useChatUnreadTitle"
import { ThemeProvider, useTheme } from "./theme"
import { useIsMobile } from "./lib/useIsMobile"

const TABS = [
  { id: "loop", labelKey: "nav.loop", icon: "⑂" },

  { id: "kanban", labelKey: "nav.focus", icon: "◎" },
  { id: "context", labelKey: "nav.context", icon: "⌘" },
  { id: "chat", labelKey: "nav.chat", icon: <MessageCircle size={14} /> },
] as const

function Layout() {
  const ws = useWorkspaceState()
  return (
    <WorkspaceCtx.Provider value={ws}>
      {ws.authLoading ? null : <Shell ws={ws} />}
    </WorkspaceCtx.Provider>
  )
}

function Shell({ ws }: { ws: WorkspaceState }) {
  const { t: i18nT, i18n } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const isMobile = useIsMobile()
  const [workspaceName, setWorkspaceName] = useState("loopat")
  const [menuOpen, setMenuOpen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [changePwdOpen, setChangePwdOpen] = useState(false)
  const [showUpdateBanner, setShowUpdateBanner] = useState(false)
  const [newVersionCommit, setNewVersionCommit] = useState("")
  const [newVersionTime, setNewVersionTime] = useState("")
  const { theme, toggle: toggleTheme } = useTheme()
  const me = ws.currentUser?.id ?? ""
  const isAdmin = ws.currentUser?.role === "admin"
  const loggedIn = !!ws.currentUser
  const loopMatch = useMatch("/loop/:id")
  const onLoopRoute = !!loopMatch
  const onChatRoute = location.pathname.startsWith("/chat")
  const chatDetailMatch = useMatch("/chat/:convId")
  const onChatDetailRoute = !!chatDetailMatch
  const onSettingsRoute = location.pathname.startsWith("/settings")
  // Anonymous viewers on a loop URL get the "shared" experience: no header,
  // no tabs, no login affordance, no dialogs. The page itself enforces
  // meta.public via server gating; if it's not public the page renders its
  // own "unavailable" state.
  const shareMode = !loggedIn && onLoopRoute
  const showTabBar = isMobile && !shareMode && loggedIn && !onLoopRoute && !onChatDetailRoute
  // Mobile chrome toggle: hides/shows the header toolbar and sidebar rail together.
  const onDetailRoute = !!(onLoopRoute || onChatDetailRoute || onSettingsRoute)
  const [mobileChromeVisible, setMobileChromeVisible] = useState(false)

  // Centered title for loop/chat detail pages on mobile.
  const mobileDetailTitle = onLoopRoute
    ? (ws.loops.find(l => l.id === loopMatch?.params.id)?.title ?? i18nT("auto.App.loop"))
    : onChatDetailRoute ? i18nT("auto.App.chat")
    : null

  useEffect(() => {
    if (shareMode) return
    getServerWorkspace().then((name) => {
      if (name) {
        setWorkspaceName(name)
        // Base title. When logged in, useChatUnreadTitle below re-fires on
        // workspaceName change and either re-sets the same string (no unread)
        // or prefixes "(N) ". The two effects don't fight — last write
        // wins per state change, and the hook always runs after.
        document.title = `${name} · loopat`
      }
    })
  }, [shareMode])

  useChatUnreadTitle(workspaceName, loggedIn && !shareMode, me)

  const DISMISSED_KEY = "loopat:version-dismissed"

  useEffect(() => {
    const handler = (e: Event) => {
      const commit = (e as CustomEvent).detail?.commit as string | undefined
      if (!commit) return
      // Don't show if this version was already dismissed or clicked
      try {
        const dismissed = JSON.parse(localStorage.getItem(DISMISSED_KEY) || "[]") as string[]
        if (dismissed.includes(commit)) return
      } catch {}
      setNewVersionCommit(commit)
      setNewVersionTime(new Date(getBuildInfo().time).toLocaleString())
      setShowUpdateBanner(true)
    }
    window.addEventListener("loopat:version-mismatch", handler)
    return () => window.removeEventListener("loopat:version-mismatch", handler)
  }, [])

  // Listen for "open about" from MePage (mobile TabBar → Me → About link).
  useEffect(() => {
    const handler = () => setAboutOpen(true)
    window.addEventListener("loopat:open-about", handler)
    return () => window.removeEventListener("loopat:open-about", handler)
  }, [])

  useEffect(() => {
    if (shareMode) return
    const build = getBuildInfo()
    getVersion().then((v) => {
      console.log(
        `%cloopat %cserver:%c ${v.branch}@${v.commit.slice(0, 7)} %cbuild:%c ${build.commit.slice(0, 7)} @ ${build.time}`,
        "font-weight:bold",
        "color:#666",
        "color:#61afef",
        "color:#666",
        "color:#98c379",
      )
    })
  }, [shareMode])

  // Cmd/Ctrl+Shift+L opens New Loop dialog.
  useEffect(() => {
    if (shareMode || !loggedIn) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "L" || e.key === "l")) {
        e.preventDefault()
        ws.setNewLoopDialogOpen(true)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [shareMode, loggedIn, ws])

  // Hard onboarding gate — the active provider fully owns the flow (see
  // GitHostProvider.onboarding). loopat just shows what it returns.
  const [onboarding, setOnboarding] = useState<OnboardingStatus | null>(null)
  useEffect(() => {
    if (!loggedIn || shareMode) { setOnboarding(null); return }
    getOnboarding().then(setOnboarding)
  }, [loggedIn, shareMode])
  // While the provider is sending the user to an existing page (a "route"
  // remediation, e.g. the personal-repo setup), poll so the gate advances on its
  // own once the user finishes there (no in-page wiring needed).
  useEffect(() => {
    if (!loggedIn || shareMode || !onboarding || onboarding.done || !onboarding.gated) return
    if (onboarding.show.kind !== "route") return
    const t = setInterval(() => { getOnboarding().then(setOnboarding) }, 3000)
    return () => clearInterval(t)
  }, [loggedIn, shareMode, onboarding])

  if (shareMode) {
    return (
      <div className="h-full w-full bg-white text-gray-900">
        <Outlet context={{ mobileChromeVisible }} />
      </div>
    )
  }

  // Anyone not on a (shared) loop URL must be logged in. Show the login page
  // as the entire screen — no header, no tabs, no nav. Successful login
  // re-renders the Shell with the normal chrome.
  if (!loggedIn) {
    return <AuthPage />
  }

  const handleCreate = async (opts: { title: string; repo?: string; profiles?: string[]; vault?: string; context?: string }) => {
    const m = await ws.createLoop(opts)
    if (ws.kanbanCreateCtx) {
      await linkKanbanLoop(ws.kanbanCreateCtx.board, ws.kanbanCreateCtx.filename, ws.kanbanCreateCtx.cid, m.id)
    }
    ws.setNewLoopDialogOpen(false)
    navigate(`/loop/${m.id}`)
    return m.id
  }

  return (
    <div className="h-full w-full flex flex-col bg-gray-50 text-gray-900">
      <header className="h-12 shrink-0 border-b border-gray-200 bg-white flex items-center px-2 md:px-4 gap-2 md:gap-4 relative">
        {/* Logo: desktop always, mobile hidden */}
        <div className="hidden md:flex items-center gap-2 px-1 md:px-2 h-8 shrink-0 cursor-pointer" title={`workspace: ${workspaceName}`} onClick={() => { window.location.href = "/" }}>
          <span className="text-lg leading-none">🧶</span>
          <span className="text-sm text-gray-900 font-medium">{workspaceName}</span>
        </div>
        {/* Mobile back button: shown on detail pages and settings */}
        {isMobile && (onLoopRoute || onChatDetailRoute || onSettingsRoute) && (
          <button
            type="button"
            onClick={() => {
              if (onLoopRoute) navigate("/loop")
              else if (onChatDetailRoute) navigate("/chat")
              else navigate(-1)
            }}
            className="flex items-center gap-1 px-1 h-8 shrink-0 text-gray-600 hover:text-gray-900"
            aria-label="back"
          >
            <ArrowLeft size={18} />
          </button>
        )}
        {/* Mobile centered: detail title / Settings / 🧶 logo */}
        {isMobile && !shareMode && loggedIn && (
          <div className="absolute left-1/2 -translate-x-1/2 pointer-events-none truncate max-w-[55vw]">
            {onSettingsRoute ? (
              <span className="text-sm font-medium text-gray-700">{i18nT("auto.App.settings")}</span>
            ) : mobileDetailTitle ? (
              <span className="text-sm font-medium text-gray-700">{mobileDetailTitle}</span>
            ) : (
              <span className="text-lg leading-none">🧶</span>
            )}
          </div>
        )}
        <nav className="hidden md:flex items-center gap-0.5 md:gap-1">
          {TABS.map((tab) => (
            <NavLink
              key={tab.id}
              to={`/${tab.id}`}
              className={({ isActive }) =>
                isActive
                  ? "px-2 md:px-3 h-8 rounded text-sm bg-gray-900 text-white flex items-center gap-1.5"
                  : "px-2 md:px-3 h-8 rounded text-sm text-gray-600 hover:bg-gray-100 flex items-center gap-1.5"
              }
            >
              <span className="opacity-70">{tab.icon}</span>
              <span className="hidden md:inline">{i18nT(tab.labelKey)}</span>
            </NavLink>
          ))}
        </nav>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => ws.setNewLoopDialogOpen(true)}
          className="flex items-center gap-1 md:gap-1.5 px-2 md:px-3 h-8 rounded text-sm bg-gray-900 text-white hover:bg-gray-700"
          title={i18nT("auto.App.create_new_loop_l_ctrl_shift_l")}
        >
          <span className="text-base leading-none">+</span>
          <span className="hidden md:inline">{i18nT("auto.App.new_loop")}</span>
        </button>
        <button
          type="button"
          onClick={() => setStoredLocale(i18n.language === "zh-CN" ? "en-US" : "zh-CN")}
          className="hidden md:flex items-center justify-center w-8 h-8 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
          title={i18n.language === "zh-CN" ? i18nT("auto.App.switch_to_english") : i18nT("auto.App.switch_to_chinese")}
        >
          <Languages size={16} />
        </button>
        <button
          type="button"
          onClick={toggleTheme}
          className="hidden md:flex items-center justify-center w-8 h-8 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
          title={theme === "dark" ? i18nT("auto.App.switch_to_light_mode") : i18nT("auto.App.switch_to_dark_mode")}
        >
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
        {/* Mobile chrome toggle: hides/shows header + sidebar rail */}
        {isMobile && onDetailRoute && (
          <button
            type="button"
            onClick={() => setMobileChromeVisible((v) => !v)}
            className="flex items-center justify-center w-8 h-8 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
            title={mobileChromeVisible ? i18nT("auto.App.hide_sidebar_toolbar") : i18nT("auto.App.show_sidebar_toolbar")}
          >
            {mobileChromeVisible ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        )}
        <div className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className="flex items-center gap-1 md:gap-2 px-1 md:px-2 h-8 rounded hover:bg-gray-100"
            title="account"
          >
            <span className="w-6 h-6 rounded-full bg-gray-900 text-white text-xs flex items-center justify-center">
              {me[0]?.toUpperCase() ?? "?"}
            </span>
            <span className="hidden md:inline text-sm text-gray-700">{me}</span>
            <span className="text-gray-400 text-xs">▾</span>
          </button>
          {menuOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
              <div className="absolute right-0 top-full mt-1 z-20 w-40 bg-white border border-gray-200 rounded shadow-md py-1">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    navigate("/settings")
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                >{i18nT("auto.App.settings")}</button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false)
                      navigate("/admin/system")
                    }}
                    className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                    title={i18nT("auto.App.server_version_activity_pull_latest_co")}
                  >{i18nT("auto.App.platform")}</button>
                )}
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false)
                      navigate("/admin/usage")
                    }}
                    className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                    title="工具 / 技能 / MCP 使用量统计"
                  >使用量</button>
                )}
                {isAdmin && (
                  <button
                    type="button"
                    onClick={async () => {
                      setMenuOpen(false)
                      try {
                        const m = await ws.createLoop({
                          title: i18nT("auto.App.cross_loop_distill"),
                          profiles: ["default"],
                          mountAllLoops: true,
                        })
                        navigate(`/loop/${m.id}`)
                      } catch (e: any) {
                        alert(e?.message ?? "create failed")
                      }
                    }}
                    className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                    title={i18nT("auto.App.new_loop_with_loopat_loops_mounted_read")}
                  >{i18nT("auto.App.cross_loop_distill_2")}</button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    setChangePwdOpen(true)
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                >{i18nT("auto.App.change_password")}</button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    setAboutOpen(true)
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                >{i18nT("auto.App.about")}</button>
                <button
                  type="button"
                  onClick={async () => {
                    setMenuOpen(false)
                    await ws.logout()
                    navigate("/loop")
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                >{i18nT("auto.App.logout")}</button>
              </div>
            </>
          )}
        </div>
      </header>
      {showUpdateBanner && (
        <div className="shrink-0 bg-gradient-to-r from-blue-50 to-indigo-50 border-b border-blue-200 flex items-center px-4 py-2.5 gap-2.5">
          <RefreshCw className="w-4 h-4 text-blue-500 shrink-0" />
          <span className="text-sm text-blue-700">{i18nT("auto.App.new_version_available")}<span className="text-blue-400 ml-1 text-xs">
              ({newVersionCommit.slice(0, 7)} {newVersionTime})
            </span>
          </span>
          <button
            type="button"
            className="text-xs font-medium px-2.5 py-1 rounded bg-blue-500 text-white hover:bg-blue-600 cursor-pointer shrink-0"
            onClick={() => {
              try {
                const dismissed = JSON.parse(localStorage.getItem(DISMISSED_KEY) || "[]") as string[]
                dismissed.push(newVersionCommit)
                localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed))
              } catch {}
              window.location.reload()
            }}
          >{i18nT("auto.App.update")}</button>
          <button
            type="button"
            className="ml-auto p-0.5 rounded hover:bg-blue-100 text-blue-400 hover:text-blue-600 cursor-pointer shrink-0"
            onClick={() => {
              try {
                const dismissed = JSON.parse(localStorage.getItem(DISMISSED_KEY) || "[]") as string[]
                dismissed.push(newVersionCommit)
                localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed))
              } catch {}
              setShowUpdateBanner(false)
            }}
            aria-label={i18nT("common.close")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      <main className={`flex-1 min-h-0 min-w-0 overflow-hidden ${showTabBar ? "pb-14" : ""}`}>
        {(() => {
          const ob = onboarding
          // No gate (or done / not logged in) → the normal app.
          if (!(loggedIn && ob && ob.gated && !ob.done)) return <Outlet context={{ mobileChromeVisible }} />
          // Provider wants the user on an existing page → send them there and show
          // the real page; while there we poll so the gate advances when they're done.
          if (ob.show.kind === "route") {
            return location.pathname === ob.show.path ? <Outlet context={{ mobileChromeVisible }} /> : <Navigate to={ob.show.path} replace />
          }
          // Provider wants to show instructions → render them with a re-check button.
          if (ob.show.kind === "info") {
            return <OnboardingInfo show={ob.show} onAdvance={setOnboarding} />
          }
          // Provider wants device-flow login → drive the code/poll dance.
          if (ob.show.kind === "device") {
            return <OnboardingDevice show={ob.show} onAdvance={setOnboarding} />
          }
          // Provider wants an embedded HTML page. Rendered as a same-origin
          // srcdoc iframe WITHOUT a sandbox attribute so that the iframe
          // inherits the parent window's origin — this is required for
          // session cookies (SameSite=Lax) to be sent on relative /api fetches.
          // The provider's HTML must use relative paths (e.g. fetch('/api/…'))
          // and call POST /api/onboarding/done + window.top.location.reload()
          // when finished (see CONTRACT §C4).
          if (ob.show.kind === "embed") {
            return (
              <iframe
                srcDoc={ob.show.html}
                title={ob.show.title}
                className="w-full h-full border-0"
                // No sandbox attribute: iframe must be same-origin so that
                // session cookies are sent on relative /api fetch calls.
              />
            )
          }
          // Provider wants a form → render it; on submit we get the next view.
          return <OnboardingForm form={ob.show} onAdvance={setOnboarding} />
        })()}
      </main>
      {ws.newLoopDialogOpen && (
        <NewLoopDialog onClose={() => ws.setNewLoopDialogOpen(false)} onCreate={handleCreate} initialTitle={ws.newLoopDialogTitle} />
      )}
      <AboutDialog open={aboutOpen} onClose={() => setAboutOpen(false)} />
      {changePwdOpen && <ChangePasswordDialog onClose={() => setChangePwdOpen(false)} />}
      {/* Mobile bottom TabBar — hidden on desktop, share mode, auth page, and detail views. */}
      {showTabBar && <TabBar />}
      {/* Floating DM bubble — hidden on /chat where the full surface is already up. */}
      {!onChatRoute && !isMobile && <FloatingDm me={me} />}
    </div>
  )
}

/** On mobile, /loop shows the list page; on desktop, the existing auto-redirect. */
function LoopRoot() {
  const isMobile = useIsMobile()
  if (isMobile) return <LoopListPage />
  return <LoopRedirect />
}

/** On mobile, /chat shows the conversation list; on desktop, the existing page. */
function ChatRoot() {
  const isMobile = useIsMobile()
  if (isMobile) return <ChatListPage />
  return <ChatPage />
}

function LoopRedirect() {
  // Use the SHARED workspace context, not a fresh useWorkspaceState() — the
  // latter creates an independent state instance that double-bootstraps auth
  // and races against Layout's, sometimes returning currentUser=null on the
  // first render. With the context, authLoading is already false (Layout
  // gates Shell on it) so currentUser is final when this mounts.
  const ws = useWorkspace()
  const [personal, setPersonal] = useState<PersonalStatus | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (!ws.currentUser) return
    getPersonalStatus().then((p) => setPersonal(p))
  }, [ws.currentUser, reloadKey])

  // For logged-in users, wait until the personal fetch resolves before deciding
  // the route, so the first render doesn't fall through to a loop redirect.
  if (ws.currentUser && personal === null) {
    return null
  }

  // Wait for loops to load before checking length or redirecting
  if (ws.loopsLoading) return null

  // Pre-onboarding (non-gated providers): no personal repo yet. Skip is a
  // localStorage flag — the user can fall through to operate loopat with
  // workspace-shared keys. (The HARD onboarding gate for providers that require
  // it lives in Shell, blocking the whole UI.)
  if (
    ws.currentUser &&
    personal &&
    !personal.imported &&
    !isSetupPersonalRepoDismissed()
  ) {
    return <SetupPersonalRepoCard onDismiss={() => setReloadKey((k) => k + 1)} />
  }

  if (ws.loops.length === 0) {
    return <LoopEmpty loggedIn={!!ws.currentUser} onNew={() => ws.setNewLoopDialogOpen(true)} />
  }
  // Prefer the current user's last-opened loop, then their newest loop,
  // then fall back to the first loop in the list.
  const lastLoopId = ws.currentUser?.id
    ? localStorage.getItem(`loopat:lastLoop:${ws.currentUser.id}`)
    : null
  const myLoops = ws.currentUser?.id
    ? ws.loops.filter((l) => l.createdBy === ws.currentUser!.id)
    : []
  const preferredId = (lastLoopId && ws.loops.some((l) => l.id === lastLoopId))
    ? lastLoopId
    : myLoops.length > 0
      ? myLoops[0].id
      : ws.loops[0].id
  return <Navigate to={`/loop/${preferredId}`} replace />
}

function LoopEmpty({ loggedIn, onNew }: { loggedIn: boolean; onNew: () => void }) {
  const { t: i18nT } = useTranslation()
  return (
    <div className="h-full w-full flex flex-col items-center justify-center text-gray-500 gap-3">
      <div>{i18nT("auto.App.no_loops_yet")}</div>
      {loggedIn ? (
        <button
          onClick={onNew}
          className="px-3 h-8 rounded text-sm bg-gray-900 text-white hover:bg-gray-700"
        >{i18nT("auto.App.new_loop_2")}</button>
      ) : (
        <div className="text-xs text-gray-400">{i18nT("auto.App.log_in_to_create_one")}</div>
      )}
    </div>
  )
}

export function App() {
  return (
    <ThemeProvider>
      <TooltipProvider>
        <BrowserRouter>
          <Routes>
            <Route element={<Layout />}>
              <Route path="/" element={<Navigate to="/loop" replace />} />
              <Route path="/loop" element={<LoopRoot />} />
              {/* Dual-mode: logged-in → full LoopPage with chrome; anonymous →
                  read-only share view (server gates by meta.public). Shell
                  drops the chrome when anonymous. */}
              <Route path="/loop/:id" element={<LoopPage />} />
              <Route path="/topic/:name" element={<TopicView />} />
              <Route path="/kanban" element={<Navigate to="/kanban/default" replace />} />
              <Route path="/kanban/:board" element={<KanbanPage />} />
              <Route path="/context" element={<Navigate to="/context/knowledge" replace />} />
              <Route path="/context/:sub" element={<ContextPage />} />
              <Route path="/chat" element={<ChatRoot />} />
              <Route path="/chat/:convId" element={<ChatPage />} />
              <Route path="/me" element={<MePage />} />
              <Route path="/settings" element={<Navigate to="/settings/personal-repo" replace />} />
              <Route path="/settings/:tab" element={<SettingsPage />} />
              <Route path="/admin/system" element={<AdminSystemPage />} />
              <Route path="/admin/usage" element={<AdminUsagePage />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </TooltipProvider>
    </ThemeProvider>
  )
}
