import { useState, type FormEvent } from "react"
import { changePassword } from "../../api"

export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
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
