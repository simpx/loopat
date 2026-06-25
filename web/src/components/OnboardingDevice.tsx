/**
 * GitHub device-flow login. Asks the server for a code, shows it, opens the
 * verification page, polls until the user approves — then hands the token to
 * the personal-repo picker (pick existing / create new / paste crypt key). When
 * the repo is imported, re-checks the gate to advance.
 */
import { useEffect, useRef, useState } from "react"
import { Trans, useTranslation } from "react-i18next"
import { deviceStart, devicePoll, getOnboarding, type OnboardingStatus } from "../api"
import { PersonalRepoPanel } from "./dialog/PersonalRepoPanel"

// navigator.clipboard is undefined over http://<ip> (non-secure context); fall
// back to a hidden textarea + execCommand so copy works there too.
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true }
  } catch {}
  try {
    const ta = document.createElement("textarea")
    ta.value = text; ta.style.position = "fixed"; ta.style.left = "-9999px"
    document.body.appendChild(ta); ta.focus(); ta.select()
    const ok = document.execCommand("copy"); document.body.removeChild(ta); return ok
  } catch { return false }
}

export function OnboardingDevice({
  show,
  onAdvance,
}: {
  show: { title: string; description?: string }
  onAdvance: (next: OnboardingStatus) => void
}) {
  const { t } = useTranslation()
  const [code, setCode] = useState<{ user_code: string; verification_uri: string; device_code: string; interval: number } | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [error, setError] = useState("")
  const [waiting, setWaiting] = useState(false)
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)

  const start = async () => {
    setError("")
    const r = await deviceStart()
    if ("error" in r) { setError(r.error); return }
    setCode(r)
    setWaiting(true)
    // Don't auto-jump — show the code first, let the user open GitHub when ready.
    poll(r.device_code, r.interval)
  }

  const poll = (deviceCode: string, interval: number) => {
    timer.current = window.setTimeout(async () => {
      const r = await devicePoll(deviceCode)
      if (r.status === "ok") { setWaiting(false); setToken(r.token); return }
      if (r.status === "error") { setWaiting(false); setError(r.error); return }
      const next = r.status === "slow_down" ? interval + 5 : interval
      poll(deviceCode, next)
    }, interval * 1000)
  }

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  // Logged in → hand off to the existing repo picker (token prefilled).
  if (token) {
    return (
      <div className="max-w-2xl mx-auto mt-12 px-6 py-8 rounded-lg border border-gray-200 bg-white shadow-sm">
        <div className="text-2xl mb-4">{t("onboarding.selectPersonalRepo")}</div>
        <PersonalRepoPanel initialToken={token} onDone={() => getOnboarding().then((s) => s && onAdvance(s))} />
      </div>
    )
  }

  return (
    <div className="max-w-2xl mx-auto mt-12 px-6 py-8 rounded-lg border border-gray-200 bg-white shadow-sm">
      <div className="text-2xl mb-2">{show.title}</div>
      {show.description && <p className="text-sm text-gray-600 leading-relaxed mb-5">{show.description}</p>}

      {!code ? (
        <button onClick={start} className="px-4 h-9 rounded text-sm bg-gray-900 text-white hover:bg-gray-700">
          {t("onboarding.loginWithGitHub")}
        </button>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-gray-600">{t("onboarding.step1CopyCode")}</p>
          <div className="flex items-center gap-3">
            <code className="text-2xl font-mono tracking-widest bg-gray-50 border border-gray-200 rounded px-4 py-2">{code.user_code}</code>
            <button
              onClick={async () => { if (await copyText(code.user_code)) { setCopied(true); setTimeout(() => setCopied(false), 1500) } }}
              className="text-xs text-gray-500 hover:text-gray-800"
            >
              {copied ? t("common.copied") : t("common.copy")}
            </button>
          </div>
          <p className="text-sm text-gray-600">
            <Trans i18nKey="onboarding.step2Authorize" components={{ b: <b /> }} />
          </p>
          <a
            href={code.verification_uri}
            target="_blank"
            rel="noreferrer"
            className="w-fit px-4 h-9 inline-flex items-center rounded text-sm bg-gray-900 text-white hover:bg-gray-700"
          >
            {t("onboarding.openGitHubAuth")}
          </a>
          {waiting && <p className="text-xs text-gray-400">{t("onboarding.waitingAuth")}</p>}
        </div>
      )}

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
    </div>
  )
}
