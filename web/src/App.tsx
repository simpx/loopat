/**
 * Top-level shell. Single workspace per loopat instance — no workspace
 * prefix in URL, no workspace switcher. The header just shows the
 * workspace name fetched once from /api/health (which is basename of
 * LOOPAT_HOME, server-side).
 */
import { useEffect, useState, type FormEvent } from "react"
import { MessageCircle, RefreshCw, X, Sun, Moon } from "lucide-react"
import { BrowserRouter, Routes, Route, Navigate, NavLink, Outlet, useNavigate, useMatch, useLocation } from "react-router-dom"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useWorkspaceState, type WorkspaceState } from "./state"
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
import { AuthPage } from "./pages/AuthPage"
import { FloatingDm } from "./components/FloatingDm"
import { SetupPersonalRepoCard, isSetupPersonalRepoDismissed } from "./components/SetupPersonalRepoCard"
import { getServerWorkspace, getVersion, getBuildInfo, linkKanbanLoop, getPersonalStatus, changePassword, type PersonalStatus } from "./api"
import { useChatUnreadTitle } from "./useChatUnreadTitle"
import { ThemeProvider, useTheme } from "./theme"

const TABS = [
  { id: "loop", label: "Loop", icon: "⑂" },

  { id: "kanban", label: "Focus", icon: "◎" },
  { id: "context", label: "Context", icon: "⌘" },
  { id: "chat", label: "Chat", icon: <MessageCircle size={14} /> },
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
  const navigate = useNavigate()
  const location = useLocation()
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
  const onLoopRoute = !!useMatch("/loop/:id")
  const onChatRoute = location.pathname.startsWith("/chat")
  // Anonymous viewers on a loop URL get the "shared" experience: no header,
  // no tabs, no login affordance, no dialogs. The page itself enforces
  // meta.public via server gating; if it's not public the page renders its
  // own "unavailable" state.
  const shareMode = !loggedIn && onLoopRoute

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

  // Cmd/Ctrl+Shift+L opens New Loop dialog. Chrome doesn't bind this combo,
  // and it doesn't collide with the app's other shortcuts (Cmd/Ctrl+S save,
  // Cmd/Ctrl+K model picker).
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

  if (shareMode) {
    return (
      <div className="h-full w-full bg-white text-gray-900">
        <Outlet />
      </div>
    )
  }

  // Anyone not on a (shared) loop URL must be logged in. Show the login page
  // as the entire screen — no header, no tabs, no nav. Successful login
  // re-renders the Shell with the normal chrome.
  if (!loggedIn) {
    return <AuthPage />
  }

  const handleCreate = async (opts: { title: string; repo?: string; profiles?: string[]; vault?: string }) => {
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
      <header className="h-12 shrink-0 border-b border-gray-200 bg-white flex items-center px-2 md:px-4 gap-2 md:gap-4">
        <div className="flex items-center gap-2 px-1 md:px-2 h-8 shrink-0 cursor-pointer" title={`workspace: ${workspaceName}`} onClick={() => { window.location.href = "/" }}>
          <span className="text-lg leading-none">🧶</span>
          <span className="hidden md:inline text-sm text-gray-900 font-medium">{workspaceName}</span>
        </div>
        <nav className="flex items-center gap-0.5 md:gap-1">
          {TABS.map((t) => (
            <NavLink
              key={t.id}
              to={`/${t.id}`}
              className={({ isActive }) =>
                isActive
                  ? "px-2 md:px-3 h-8 rounded text-sm bg-gray-900 text-white flex items-center gap-1.5"
                  : "px-2 md:px-3 h-8 rounded text-sm text-gray-600 hover:bg-gray-100 flex items-center gap-1.5"
              }
            >
              <span className="opacity-70">{t.icon}</span>
              <span className="hidden md:inline">{t.label}</span>
            </NavLink>
          ))}
        </nav>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => ws.setNewLoopDialogOpen(true)}
          className="flex items-center gap-1 md:gap-1.5 px-2 md:px-3 h-8 rounded text-sm bg-gray-900 text-white hover:bg-gray-700"
          title="create new loop (⇧⌘L / Ctrl+Shift+L)"
        >
          <span className="text-base leading-none">+</span>
          <span className="hidden md:inline">New Loop</span>
        </button>
        <button
          type="button"
          onClick={toggleTheme}
          className="flex items-center justify-center w-8 h-8 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
          title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
        >
          {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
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
                >
                  Settings
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false)
                      navigate("/admin/system")
                    }}
                    className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                    title="server version + activity + pull latest code"
                  >
                    Platform
                  </button>
                )}
                {isAdmin && (
                  <button
                    type="button"
                    onClick={async () => {
                      setMenuOpen(false)
                      try {
                        const m = await ws.createLoop({
                          title: "cross-loop distill",
                          profiles: ["default"],
                          mountAllLoops: true,
                          knowledgeRw: true,
                        })
                        navigate(`/loop/${m.id}`)
                      } catch (e: any) {
                        alert(e?.message ?? "create failed")
                      }
                    }}
                    className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                    title="New loop with /loopat/loops/ mounted read-only — read every loop's chat/workdir for distill"
                  >
                    Cross-loop distill
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    setChangePwdOpen(true)
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                >
                  Change Password
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false)
                    setAboutOpen(true)
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                >
                  About
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    setMenuOpen(false)
                    await ws.logout()
                    navigate("/loop")
                  }}
                  className="w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100"
                >
                  Logout
                </button>
              </div>
            </>
          )}
        </div>
      </header>
      {showUpdateBanner && (
        <div className="shrink-0 bg-gradient-to-r from-blue-50 to-indigo-50 border-b border-blue-200 flex items-center px-4 py-2.5 gap-2.5">
          <RefreshCw className="w-4 h-4 text-blue-500 shrink-0" />
          <span className="text-sm text-blue-700">
            New version available
            <span className="text-blue-400 ml-1 text-xs">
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
          >
            Update
          </button>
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
            aria-label="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      <main className="flex-1 min-h-0 min-w-0 overflow-hidden">
        <Outlet />
      </main>
      {ws.newLoopDialogOpen && (
        <NewLoopDialog onClose={() => ws.setNewLoopDialogOpen(false)} onCreate={handleCreate} initialTitle={ws.newLoopDialogTitle} />
      )}
      <AboutDialog open={aboutOpen} onClose={() => setAboutOpen(false)} />
      {changePwdOpen && <ChangePasswordDialog onClose={() => setChangePwdOpen(false)} />}
      {/* Floating DM bubble — hidden on /chat where the full surface is already up. */}
      {!onChatRoute && <FloatingDm me={me} />}
    </div>
  )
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

  // Pre-onboarding: no personal repo yet. Skip is a localStorage flag — the
  // user can fall through to operate loopat with workspace-shared keys.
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
  return (
    <div className="h-full w-full flex flex-col items-center justify-center text-gray-500 gap-3">
      <div>no loops yet</div>
      {loggedIn ? (
        <button
          onClick={onNew}
          className="px-3 h-8 rounded text-sm bg-gray-900 text-white hover:bg-gray-700"
        >
          + New Loop
        </button>
      ) : (
        <div className="text-xs text-gray-400">log in to create one</div>
      )}
    </div>
  )
}

function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const [oldPwd, setOldPwd] = useState("")
  const [newPwd, setNewPwd] = useState("")
  const [confirmPwd, setConfirmPwd] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError(null)
    if (!oldPwd || !newPwd || !confirmPwd) { setError("All fields are required"); return }
    if (newPwd !== confirmPwd) { setError("New passwords do not match"); return }
    setBusy(true)
    try {
      const r = await changePassword(oldPwd, newPwd)
      if (!r.ok) { setError(r.error ?? "change failed"); return }
      setSuccess(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[380px] mx-4 bg-white rounded-md shadow-xl border border-gray-200 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <span className="text-sm font-semibold text-gray-900">Change Password</span>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700 px-1" aria-label="close">
            ✕
          </button>
        </div>
        {success ? (
          <div className="flex flex-col gap-3">
            <div className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">
              Password changed successfully.
            </div>
            <button type="button" onClick={onClose} className="self-end px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700">
              Close
            </button>
          </div>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-gray-700 font-medium">Current password</span>
              <input
                type="password"
                value={oldPwd}
                onChange={(e) => setOldPwd(e.target.value)}
                autoFocus
                autoComplete="current-password"
                className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-gray-700 font-medium">New password</span>
              <input
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                autoComplete="new-password"
                className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-gray-700 font-medium">Confirm new password</span>
              <input
                type="password"
                value={confirmPwd}
                onChange={(e) => setConfirmPwd(e.target.value)}
                autoComplete="new-password"
                className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
              />
            </label>
            {error && (
              <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">
                {error}
              </div>
            )}
            <button
              type="submit"
              disabled={busy || !oldPwd || !newPwd || !confirmPwd}
              className="px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
            >
              {busy ? "Changing…" : "Change Password"}
            </button>
          </form>
        )}
      </div>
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
              <Route path="/loop" element={<LoopRedirect />} />
              {/* Dual-mode: logged-in → full LoopPage with chrome; anonymous →
                  read-only share view (server gates by meta.public). Shell
                  drops the chrome when anonymous. */}
              <Route path="/loop/:id" element={<LoopPage />} />
              <Route path="/topic/:name" element={<TopicView />} />
              <Route path="/kanban" element={<Navigate to="/kanban/default" replace />} />
              <Route path="/kanban/:board" element={<KanbanPage />} />
              <Route path="/context" element={<Navigate to="/context/knowledge" replace />} />
              <Route path="/context/:sub" element={<ContextPage />} />
              <Route path="/chat" element={<ChatPage />} />
              <Route path="/chat/:convId" element={<ChatPage />} />
              <Route path="/settings" element={<Navigate to="/settings/personal-repo" replace />} />
              <Route path="/settings/:tab" element={<SettingsPage />} />
              <Route path="/admin/system" element={<AdminSystemPage />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </TooltipProvider>
    </ThemeProvider>
  )
}
