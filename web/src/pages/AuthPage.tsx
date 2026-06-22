import { useState, useEffect, type FormEvent } from "react"
import { useTranslation } from "react-i18next"
import { useWorkspace } from "../ctx"
import { getExternalAuthStatus, type ExternalAuthStatus } from "../api"

type Mode = "login" | "register"

/**
 * Login / register. Registration only creates the account — personal repo
 * setup lives in onboarding (and later Settings → Personal Repo), so every new
 * user goes through the same create/import flow. The SetupPersonalRepoCard
 * nudges new users there after they land. Keeping auth lean avoids duplicating
 * the repo-picker UI in two places.
 */
export function AuthPage({ onClose }: { onClose?: () => void } = {}) {
  const { t: i18nT } = useTranslation()
  const { t } = useTranslation()
  const ws = useWorkspace()
  const [mode, setMode] = useState<Mode>("login")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingNotice, setPendingNotice] = useState<string | null>(null)
  const [extAuth, setExtAuth] = useState<ExternalAuthStatus | null>(null)

  useEffect(() => {
    // Probe for an external auth provider once on mount. No auth required.
    getExternalAuthStatus().then(setExtAuth).catch(() => {})
  }, [])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError(null)
    setBusy(true)
    try {
      if (mode === "login") {
        const r = await ws.login(username.trim().toLowerCase(), password)
        if (r.error) setError(r.error)
        else if (onClose) onClose()
        return
      }
      const r = await ws.register({
        username: username.trim().toLowerCase(),
        password,
      })
      if (r.error) {
        setError(r.error)
        return
      }
      // Pending account: no session was issued — show a notice and bounce
      // back to the login tab. They can't proceed until an admin activates.
      if (r.user && r.user.status === "pending") {
        setPendingNotice(t("auth.accountPending", { id: r.user.id }))
        setMode("login")
        setPassword("")
        return
      }
      if (onClose) onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={
        onClose
          ? "fixed inset-0 z-50 bg-black/30 flex items-center justify-center"
          : "h-full w-full flex items-center justify-center bg-gray-50"
      }
      onClick={onClose ? () => onClose() : undefined}
    >
      <div
        className="w-full max-w-[420px] mx-4 bg-white rounded-md shadow-xl border border-gray-200 p-4 md:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 mb-5">
          <span className="text-xl leading-none">🧶</span>
          <span className="text-base font-semibold text-gray-900">loopat</span>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="ml-auto text-gray-400 hover:text-gray-700 px-1"
              aria-label="close"
            >
              ✕
            </button>
          )}
        </div>

        <div className="flex border-b border-gray-200 mb-5">
          {(["login", "register"] as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => {
                setMode(m)
                setError(null)
                setPendingNotice(null)
              }}
              className={
                mode === m
                  ? "px-3 py-2 text-sm border-b-2 border-gray-900 text-gray-900 font-medium"
                  : "px-3 py-2 text-sm text-gray-500 hover:text-gray-800"
              }
            >
              {m === "login" ? i18nT("auto.pages.AuthPage.login") : i18nT("auto.pages.AuthPage.register")}
            </button>
          ))}
        </div>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <Field label={i18nT("auto.pages.AuthPage.username")} hint="lowercase a-z 0-9 _ - · 1-32 chars">
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="simpx"
              autoFocus
              autoComplete="username"
              className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
            />
          </Field>
          <Field label={i18nT("auto.pages.AuthPage.password")}>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
            />
          </Field>
          {pendingNotice && !error && (
            <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
              {pendingNotice}
            </div>
          )}
          {error && (
            <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">
              {error}
            </div>
          )}
          <button
            type="submit"
            disabled={busy || !username || !password}
            className="px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
          >
            {busy ? (mode === "login" ? i18nT("auto.pages.AuthPage.logging_in") : "registering…") : mode === "login" ? i18nT("auto.pages.AuthPage.login") : i18nT("auto.pages.AuthPage.register")}
          </button>
          {/* External SSO button — shown only when an extension provider
              declares externalAuth. Label comes from the API (no hardcoded
              provider names in core). The link hits /api/auth/external/start
              which builds the IdP redirect URL server-side. */}
          {extAuth?.enabled && (
            <>
              <div className="flex items-center gap-2 my-1">
                <div className="flex-1 h-px bg-gray-200" />
                <span className="text-xs text-gray-400">or</span>
                <div className="flex-1 h-px bg-gray-200" />
              </div>
              <a
                href={extAuth.startUrl}
                className="block px-3 h-9 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50 flex items-center justify-center no-underline"
              >
                {extAuth.label}
              </a>
            </>
          )}
        </form>
      </div>
    </div>
  )
}

function Field({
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
