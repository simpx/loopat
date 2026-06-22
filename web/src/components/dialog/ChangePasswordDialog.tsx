import { useState, type FormEvent } from "react"
import { changePassword } from "../../api"
import { useTranslation } from "react-i18next"

export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const { t: i18nT } = useTranslation()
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
    if (!oldPwd || !newPwd || !confirmPwd) { setError(i18nT("auto.components.dialog.ChangePasswordDialog.all_fields_are_required")); return }
    if (newPwd !== confirmPwd) { setError(i18nT("auto.components.dialog.ChangePasswordDialog.new_passwords_do_not_match")); return }
    setBusy(true)
    try {
      const r = await changePassword(oldPwd, newPwd)
      if (!r.ok) { setError(r.error ?? i18nT("auto.components.dialog.ChangePasswordDialog.change_failed")); return }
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
          <span className="text-sm font-semibold text-gray-900">{i18nT("auto.components.dialog.ChangePasswordDialog.change_password")}</span>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700 px-1" aria-label="close">
            ✕
          </button>
        </div>
        {success ? (
          <div className="flex flex-col gap-3">
            <div className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-3 py-2">{i18nT("auto.components.dialog.ChangePasswordDialog.password_changed_successfully")}</div>
            <button type="button" onClick={onClose} className="self-end px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700">{i18nT("auto.components.dialog.ChangePasswordDialog.close")}</button>
          </div>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-gray-700 font-medium">{i18nT("auto.components.dialog.ChangePasswordDialog.current_password")}</span>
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
              <span className="text-xs text-gray-700 font-medium">{i18nT("auto.components.dialog.ChangePasswordDialog.new_password")}</span>
              <input
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                autoComplete="new-password"
                className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-gray-700 font-medium">{i18nT("auto.components.dialog.ChangePasswordDialog.confirm_new_password")}</span>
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
              {busy ? "Changing…" : i18nT("auto.components.dialog.ChangePasswordDialog.change_password")}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
