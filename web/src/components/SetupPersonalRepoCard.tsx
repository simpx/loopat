/**
 * First-thing-after-login card shown when the user hasn't imported their
 * personal repo yet. Explains loopat's "no database" data model and links
 * to Settings → Personal Repo.
 *
 * Dismiss is localStorage-only (`loopat:setupPersonalRepoDismissed`). There's
 * no per-user persistence here on purpose: without a personal repo there's
 * nowhere to store per-user state. The user can still operate loopat using
 * the workspace's shared provider keys; "skip" means "let me explore for now,
 * I'll come back if I need my own credentials."
 *
 * Once imported (personal.imported === true), this card hides naturally
 * regardless of the dismiss flag.
 */
import { useNavigate } from "react-router-dom"
import { Trans, useTranslation } from "react-i18next"

const DISMISS_KEY = "loopat:setupPersonalRepoDismissed"

export function isSetupPersonalRepoDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === "1"
  } catch {
    return false
  }
}

export function SetupPersonalRepoCard({
  onDismiss,
  hideSkip,
}: {
  onDismiss: () => void
  // Hard-gate mode (provider requires onboarding): no "skip" — the personal
  // repo is mandatory because the required keys live in its vault.
  hideSkip?: boolean
}) {
  const navigate = useNavigate()
  const { t } = useTranslation()

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, "1")
    } catch {}
    onDismiss()
  }

  return (
    <div className="max-w-2xl mx-auto mt-12 px-6 py-8 rounded-lg border border-gray-200 bg-white shadow-sm">
      <div className="text-2xl mb-2">{t("setupPersonalRepo.welcome")}</div>
      <p className="text-sm text-gray-600 leading-relaxed mb-3">
        <Trans i18nKey="setupPersonalRepo.intro" components={{ b: <b /> }} />
      </p>
      <p className="text-sm text-gray-600 leading-relaxed mb-3">
        <Trans i18nKey="setupPersonalRepo.dataModel" components={{ b: <b /> }} />
      </p>
      <p className="text-sm text-gray-600 leading-relaxed mb-5">
        {t("setupPersonalRepo.steps")}
      </p>
      <div className="flex items-center gap-3">
        <button
          onClick={() => navigate("/settings/personal-repo")}
          className="px-4 h-9 rounded text-sm bg-gray-900 text-white hover:bg-gray-700"
        >
          {t("setupPersonalRepo.configure")}
        </button>
        {!hideSkip && (
          <button
            onClick={dismiss}
            className="text-xs text-gray-500 hover:text-gray-700"
          >
            {t("setupPersonalRepo.skip")}
          </button>
        )}
      </div>
      <p className="mt-4 text-[11px] text-gray-400 leading-relaxed">
        {t("setupPersonalRepo.skipNote")}
      </p>
    </div>
  )
}
