/**
 * MePage — user profile/dashboard tab for the mobile bottom TabBar.
 * Shows user info, personal repo status, quick links, and logout.
 */
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "react-router-dom"
import { User, Settings, Kanban, BarChart3, Key, Moon, Sun, Info, Shield, LogOut, Server, Languages } from "lucide-react"
import { useWorkspace } from "../ctx"
import { getPersonalStatus, type PersonalStatus } from "../api"
import { useTheme } from "../theme"
import { getStoredLocale, setStoredLocale, type Locale, SUPPORTED_LOCALES } from "../i18n"

export function MePage() {
  const { t: i18nT } = useTranslation()
  const { t, i18n } = useTranslation()
  const ws = useWorkspace()
  const navigate = useNavigate()
  const { theme, toggle: toggleTheme } = useTheme()
  const [personal, setPersonal] = useState<PersonalStatus | null>(null)
  const [locale, setLocale] = useState<Locale>(getStoredLocale)

  const toggleLocale = () => {
    const idx = SUPPORTED_LOCALES.indexOf(locale)
    const next = SUPPORTED_LOCALES[(idx + 1) % SUPPORTED_LOCALES.length]!
    setLocale(next)
    setStoredLocale(next)
    void i18n.changeLanguage(next)
  }

  const localeLabel = locale === "zh-CN" ? t("language.zh") : t("language.en")

  const user = ws.currentUser
  const isAdmin = user?.role === "admin"

  useEffect(() => {
    if (user) getPersonalStatus().then(setPersonal)
  }, [user])

  const handleLogout = () => {
    ws.logout()
    navigate("/loop")
  }

  if (!user) {
    return (
      <div className="h-full w-full flex items-center justify-center text-sm text-gray-400">{i18nT("auto.pages.MePage.not_logged_in")}</div>
    )
  }

  return (
    <div className="h-full w-full bg-white overflow-auto">
      {/* User profile header */}
      <div className="px-5 pt-8 pb-4 border-b border-gray-100">
        <div className="flex items-center gap-4">
          <div className="w-14 h-14 rounded-full bg-gray-900 text-white text-xl flex items-center justify-center font-medium">
            {(user.id[0] ?? "?").toUpperCase()}
          </div>
          <div className="min-w-0">
            <div className="text-base font-medium text-gray-900 truncate">{user.id}</div>
            <div className="flex items-center gap-2 mt-0.5">
              <span className="text-xs px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 font-medium">
                {user.role}
              </span>
              <span className="text-xs text-gray-400">{user.status}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Personal repo status */}
      <div className="px-5 py-3 border-b border-gray-100">
        <div className="text-[11px] uppercase tracking-wide text-gray-400 font-medium mb-2">{i18nT("auto.pages.MePage.personal_repo")}</div>
        {personal ? (
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                personal.imported ? "bg-emerald-500" : "bg-yellow-500"
              }`}
            />
            <span className="text-sm text-gray-700">
              {personal.imported ? "connected" : i18nT("auto.pages.MePage.not_configured")}
            </span>
            <button
              onClick={() => navigate("/settings/personal-repo")}
              className="ml-auto text-xs text-blue-600 hover:text-blue-800"
            >{i18nT("auto.pages.MePage.configure")}</button>
          </div>
        ) : (
          <div className="text-sm text-gray-400">loading…</div>
        )}
      </div>

      {/* Quick links */}
      <div className="px-5 py-3 border-b border-gray-100">
        <div className="text-[11px] uppercase tracking-wide text-gray-400 font-medium mb-1">{i18nT("auto.pages.MePage.quick_links")}</div>
        <div className="flex flex-col">
          <MeRow icon={<Settings size={16} />} label={i18nT("auto.pages.MePage.settings")} onClick={() => navigate("/settings")} />
          <MeRow icon={<Kanban size={16} />} label={i18nT("auto.pages.MePage.focus_kanban")} onClick={() => navigate("/kanban")} />
          <MeRow icon={<BarChart3 size={16} />} label={i18nT("auto.pages.MePage.token_usage")} onClick={() => navigate("/settings/token-usage")} />
          <MeRow icon={<Key size={16} />} label={i18nT("auto.pages.MePage.api_tokens")} onClick={() => navigate("/settings/api-tokens")} />
          <MeRow
            icon={theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            label={`Theme: ${theme === "dark" ? i18nT("auto.pages.MePage.dark") : i18nT("auto.pages.MePage.light")}`}
            onClick={toggleTheme}
          />
          <MeRow
            icon={<Languages size={16} />}
            label={`${t("language.label")}: ${localeLabel}`}
            onClick={toggleLocale}
          />
          <MeRow icon={<Info size={16} />} label={i18nT("auto.pages.MePage.about")} onClick={() => window.dispatchEvent(new CustomEvent("loopat:open-about"))} />
        </div>
      </div>

      {/* Admin section */}
      {isAdmin && (
        <div className="px-5 py-3 border-b border-gray-100">
          <div className="text-[11px] uppercase tracking-wide text-gray-400 font-medium mb-1">{i18nT("auto.pages.MePage.admin")}</div>
          <div className="flex flex-col">
            <MeRow icon={<Server size={16} />} label={i18nT("auto.pages.MePage.platform")} onClick={() => navigate("/admin/system")} />
            <MeRow icon={<Shield size={16} />} label={i18nT("auto.pages.MePage.users")} onClick={() => navigate("/settings/admin-users")} />
          </div>
        </div>
      )}

      {/* Logout */}
      <div className="px-5 py-3">
        <button
          onClick={handleLogout}
          className="flex items-center gap-3 w-full px-2 py-2 rounded text-sm text-red-600 hover:bg-red-50"
        >
          <LogOut size={16} />
          <span>{i18nT("auto.pages.MePage.logout")}</span>
        </button>
      </div>
    </div>
  )
}

/** A single row in the Me page quick links list. */
function MeRow(props: { icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className="flex items-center gap-3 px-2 py-2.5 rounded text-sm text-gray-700 hover:bg-gray-50 w-full text-left"
    >
      <span className="text-gray-400 w-5 flex items-center justify-center">{props.icon}</span>
      <span>{props.label}</span>
    </button>
  )
}
