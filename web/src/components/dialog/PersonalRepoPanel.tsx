import { useEffect, useState } from "react"
import {
  cancelManagedRepo,
  continueMergePersonal,
  deletePersonalVault,
  exportPersonalCryptKey,
  forcePushPersonalVault,
  getManagedRepoAvailability,
  getPersonalStatus,
  setupVaultKey,
  importPersonal,
  setupPersonalGithub,
  listPersonalRepos,
  pullPersonalVault,
  pushPersonalVault,
  resetPersonalVault,
  retryManagedRepo,
  type PersonalStatus,
} from "@/api"
import { ArrowUp, ArrowDown, AlertTriangle, Check, X } from "lucide-react"
import { useClipboard } from "@/lib/useClipboard"

/**
 * Robust clipboard copy. navigator.clipboard is undefined in non-secure
 * contexts (e.g. dev:host accessed over http://<ip>:port), which silently
 * broke the "copy" buttons. Fall back to a hidden textarea + execCommand,
 * which works there too.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    const ta = document.createElement("textarea")
    ta.value = text
    ta.style.position = "fixed"
    ta.style.left = "-9999px"
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand("copy")
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/**
 * Personal-repo deploy-key flow, rendered as a settings panel.
 *
 * UX model:
 *   - Default: user pastes deploy key into their (empty) GitHub repo, pastes
 *     the repo URL here, hits Continue. Server clones, runs git-crypt init,
 *     pushes the scaffold, hands the freshly-generated key back to us. We
 *     show that key once, force the user to acknowledge they've backed it up,
 *     and then we're done. User never touches the git-crypt CLI.
 *   - Recovery: a collapsed "I already have a git-crypt key" section. Pasting
 *     a base64 key there flips to BYOK — server clones and runs
 *     `git-crypt unlock` instead of `init`. Used for re-importing the same
 *     repo onto a new host, or when host-secrets/ is lost.
 *
 * Hard guarantee from the server: import refuses unless the repo is a
 * "clean slate" — no git-crypt config and no tracked secrets. Anything else
 * the user has to fix outside loopat (rotate + fresh repo).
 */
export function PersonalRepoPanel({ onDone, initialToken }: { onDone?: () => void; initialToken?: string } = {}) {
  const [status, setStatus] = useState<PersonalStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [repoUrl, setRepoUrl] = useState("")
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const [cryptKey, setCryptKey] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [notClean, setNotClean] = useState(false)
  const [exposedFiles, setExposedFiles] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [ghToken, setGhToken] = useState("")
  const [ghRepoName, setGhRepoName] = useState("")
  const [ghCryptKey, setGhCryptKey] = useState("")
  const [ghNeedsCryptKey, setGhNeedsCryptKey] = useState(false)
  const [ghRepos, setGhRepos] = useState<{ name: string; path: string }[]>([])
  const [ghBusy, setGhBusy] = useState(false)
  const [ghError, setGhError] = useState<string | null>(null)
  const [copiedPub, setCopiedPub] = useState(false)
  const [backupKey, setBackupKey] = useState<string | null>(null)
  const [backupCopied, setBackupCopied] = useState(false)
  const [backupAck, setBackupAck] = useState(false)
  const [managedAvailable, setManagedAvailable] = useState<{ available: boolean; kind?: "antcode" | "github"; requiresUserToken?: boolean }>({ available: false })
  const [step, setStep] = useState<"token" | "repo" | "confirm">("token")
  const [ghLogin, setGhLogin] = useState("")

  useEffect(() => {
    let alive = true
    getManagedRepoAvailability().then((r) => {
      if (alive) setManagedAvailable(r)
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  useEffect(() => {
    setError(null)
    setNotClean(false)
    setExposedFiles([])
    setCryptKey("")
    setRecoveryOpen(false)
    setBackupKey(null)
    setBackupAck(false)
    setLoading(true)
    getPersonalStatus()
      .then((s) => {
        setStatus(s)
        setRepoUrl(s?.personalRepo ?? "")
        setGhRepoName(s?.gitHost?.defaultRepo ?? "loopat-personal")
      })
      .finally(() => setLoading(false))
  }, [])

  // Device-flow hand-off: a token was obtained via GitHub login, so skip the
  // paste step — prefill it and jump straight to the repo picker.
  useEffect(() => {
    if (!initialToken || loading) return
    setGhToken(initialToken)
    setGhBusy(true)
    listPersonalRepos(initialToken)
      .then((res) => {
        if (!res.ok) { setGhError(res.error ?? "invalid token"); return }
        setGhRepos(res.repos)
        if (res.login) setGhLogin(res.login)
        setStep("repo")
      })
      .finally(() => setGhBusy(false))
  }, [initialToken, loading])

  const copyPub = async () => {
    if (!status?.publicKey) return
    if (await copyText(status.publicKey)) {
      setCopiedPub(true)
      setTimeout(() => setCopiedPub(false), 1500)
    }
  }

  const copyBackup = async () => {
    if (!backupKey) return
    if (await copyText(backupKey)) {
      setBackupCopied(true)
      setTimeout(() => setBackupCopied(false), 1500)
    }
  }

  const submit = async () => {
    if (busy) return
    setError(null)
    setNotClean(false)
    setExposedFiles([])
    setBusy(true)
    try {
      const url = repoUrl.trim() || undefined
      const key = recoveryOpen && cryptKey.trim() ? cryptKey.trim() : undefined
      const r = await importPersonal(url, key)
      if (!r.ok) {
        setError(r.error ?? "import failed")
        if (r.notClean) setNotClean(true)
        if (r.secretsExposed) setExposedFiles(r.exposedFiles ?? [])
        return
      }
      if (r.autoInitialized && r.cryptKey) {
        // Force the backup acknowledgement screen — user can't dismiss this
        // until they tick "I've saved it"
        setBackupKey(r.cryptKey)
      } else {
        // Recovery path: nothing new to reveal, just close
        const fresh = await getPersonalStatus()
        setStatus(fresh)
      }
    } finally {
      setBusy(false)
    }
  }

  // GitHub token path: loopat creates the repo, registers the deploy key, and
  // clones + git-crypts it — no manual repo creation or deploy-key pasting.
  const submitGithub = async () => {
    if (ghBusy) return
    setGhError(null)
    setGhBusy(true)
    try {
      const r = await setupPersonalGithub(ghToken.trim(), ghRepoName.trim() || undefined, ghCryptKey.trim() || undefined)
      if (!r.ok) {
        if (r.needsCryptKey) {
          setGhNeedsCryptKey(true)
          setGhError("This repo already has a .loopat vault — paste its git-crypt key to unlock it.")
        } else {
          setGhError(r.error ?? "setup failed")
        }
        return
      }
      if (r.autoInitialized && r.cryptKey) {
        setBackupKey(r.cryptKey)
      } else {
        const fresh = await getPersonalStatus()
        setStatus(fresh)
      }
    } finally {
      setGhBusy(false)
    }
  }

  // Wizard nav: token step → fetch the user's repos → repo-picker step.
  const goToRepo = async () => {
    if (ghBusy || !ghToken.trim()) return
    setGhError(null)
    setGhBusy(true)
    try {
      const res = await listPersonalRepos(ghToken.trim())
      if (!res.ok) {
        // bad token → stay on the token step and show the error, instead of
        // advancing to a misleading empty repo picker
        setGhError(res.error ?? "invalid token")
        return
      }
      setGhRepos(res.repos)
      if (res.login) setGhLogin(res.login)
      setStep("repo")
    } finally {
      setGhBusy(false)
    }
  }

  const ghProvider = status?.gitHost?.provider ?? "github"
  const ghProviderLabel = ghProvider === "github" ? "GitHub" : ghProvider
  const ghRepoExists = ghRepos.some((r) => r.name === ghRepoName.trim())
  const ghRepoWebUrl =
    ghLogin && ghRepoName.trim()
      ? `${(status?.gitHost?.baseUrl ?? "https://github.com").replace(/\/+$/, "")}/${ghLogin}/${ghRepoName.trim()}`
      : null

  if (loading) {
    return <div className="text-sm text-gray-400 py-8 text-center">loading…</div>
  }
  if (!status) {
    return <div className="text-sm text-red-600">failed to load status</div>
  }

  // ── Backup screen (auto-init succeeded; force ack before closing) ──
  if (backupKey) {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-col items-center text-center gap-2 py-1">
          <div className="flex items-center justify-center w-10 h-10 rounded-full bg-emerald-100">
            <Check size={20} className="text-emerald-600" />
          </div>
          <div className="text-sm font-semibold text-gray-900">Your personal repo is ready 🎉</div>
        </div>
        <div className="text-sm font-semibold text-gray-900">One last thing — back up your git-crypt key</div>
        <div className="text-xs text-gray-600 leading-relaxed">
          The symmetric key below decrypts everything under{" "}
          <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/vaults/</code>. It's already
          stored on this host, but <b>save your own copy</b> — if this host dies and you don't have
          it, your secrets are unrecoverable.
        </div>
        <div className="relative">
          <textarea
            readOnly
            value={backupKey}
            rows={4}
            className="w-full text-[11px] font-mono text-gray-800 bg-gray-50 border border-gray-200 rounded p-2 outline-none resize-none break-all"
            onClick={(e) => (e.target as HTMLTextAreaElement).select()}
          />
          <button
            type="button"
            onClick={copyBackup}
            className="absolute top-1.5 right-1.5 px-2 py-0.5 text-[11px] rounded bg-white border border-gray-300 text-gray-700 hover:bg-gray-100"
          >
            {backupCopied ? "copied" : "copy"}
          </button>
        </div>
        <div className="text-[11px] text-gray-500 leading-relaxed bg-gray-50 border border-gray-200 rounded p-2">
          <b>Suggested:</b> stash this in your password manager (1Password / Bitwarden / Apple
          Keychain). To later restore on a new host, paste this same value into the
          Recovery field on the new host's Personal repo settings.
        </div>
        <div className="text-[11px] text-gray-500 leading-relaxed bg-gray-50 border border-gray-200 rounded p-2">
          <b>Sharing the vault across loopat accounts:</b> when this personal repo is
          bound to additional loopat users — typically public or bot accounts that
          share a common pool of secrets (e.g. multiple team support bots sharing the
          same LLM API keys and internal credentials) — each of those accounts needs
          this recovery key on import to decrypt or write anything under{" "}
          <code className="text-[11px] bg-white px-1 rounded">.loopat/vaults/</code>.
          The deploy/SSH key alone only grants git access; it does not decrypt the
          vault.
        </div>
        {ghRepoWebUrl && (
          <a
            href={ghRepoWebUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-blue-600 hover:underline break-all w-fit"
          >
            Your personal repo: {ghRepoWebUrl} ↗
          </a>
        )}
        <div className="text-[11px] text-emerald-700 leading-relaxed bg-emerald-50 border border-emerald-200 rounded p-2">
          <b>Next:</b> if your providers need API keys, add them in{" "}
          <b>Settings → Providers</b> to start chatting.
        </div>
        <label className="flex items-center gap-2 text-xs text-gray-700">
          <input
            type="checkbox"
            checked={backupAck}
            onChange={(e) => setBackupAck(e.target.checked)}
            className="accent-gray-900"
          />
          I've saved this key somewhere safe.
        </label>
        <button
          type="button"
          onClick={async () => {
            if (!backupAck) return
            // Refresh our own status first so `imported` flips true and we land
            // on ImportedPanel — otherwise we'd fall back to the stale wizard
            // (still on step "confirm") because onDone only refreshes the parent.
            const fresh = await getPersonalStatus()
            setStatus(fresh)
            setBackupKey(null)
            if (onDone) onDone()
          }}
          disabled={!backupAck}
          className="self-end px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40"
        >
          Done
        </button>
      </div>
    )
  }

  // Managed provisioning still in flight (or failed). Take precedence over
  // the manual deploy-key panel so the user doesn't get a confusing mix of
  // "paste your deploy key" while a worker is creating one for them.
  //
  // BUT only when the user hasn't already imported their personal repo via
  // the manual flow. An existing user who registered managed, hit a hard
  // failure (e.g. wrong group), then set up their own repo manually still
  // carries the stale `managedRepo.state="failed"` record — without this
  // guard they'd be trapped on the failure panel forever even though their
  // repo is fine. Server-side auto-clear (in /api/personal/status) handles
  // the persistence side; this guard keeps the UI sane in the meantime.
  const managed = status.managedRepo
  if (!status.imported && managed && managed.state !== "none" && managed.state !== "ready") {
    return (
      <ManagedStatePanel
        managed={managed}
        requiresUserToken={managedAvailable.requiresUserToken === true}
        onChange={async () => {
          const fresh = await getPersonalStatus()
          setStatus(fresh)
        }}
      />
    )
  }
  if (managed?.state === "ready" && !status.imported) {
    // Managed provisioning is done but the import (clone + git-crypt) hasn't
    // run yet. Same UX as failed: surface a single-click finish.
    return (
      <ManagedReadyPanel
        repoUrl={managed.url ?? status.personalRepo ?? ""}
        onDone={async () => {
          const fresh = await getPersonalStatus()
          setStatus(fresh)
        }}
        setBackupKey={setBackupKey}
      />
    )
  }

  if (status.imported) {
    return <ImportedPanel status={status} />
  }

  if (!status.publicKey) {
    return (
      <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-2 leading-relaxed">
        No deploy key available — the server is probably missing{" "}
        <code className="text-[11px] bg-white px-1 rounded">openssh-client</code>.
        Install it and reopen this panel.
      </div>
    )
  }

  const steps = ["token", "repo", "confirm"] as const
  const stepIdx = steps.indexOf(step)

  return (
    <div className="flex flex-col gap-3">
      {managedAvailable.available && managedAvailable.kind && (
        <>
          <SwitchToManagedCard
            kind={managedAvailable.kind}
            requiresUserToken={managedAvailable.requiresUserToken === true}
            onSwitched={async () => {
              const fresh = await getPersonalStatus()
              setStatus(fresh)
            }}
          />
          <div className="flex items-center gap-2 text-[11px] text-gray-400 uppercase tracking-wide">
            <div className="flex-1 h-px bg-gray-200" />
            <span>or set one up yourself</span>
            <div className="flex-1 h-px bg-gray-200" />
          </div>
        </>
      )}

      {/* wizard progress */}
      <div className="flex items-center gap-2 text-[11px] mb-1">
        {[
          { k: "token", label: "Token" },
          { k: "repo", label: "Repository" },
          { k: "confirm", label: "Confirm" },
        ].map((s, i) => (
          <div key={s.k} className="flex items-center gap-2">
            <span
              className={`flex items-center gap-1.5 ${
                step === s.k ? "text-gray-900 font-medium" : i < stepIdx ? "text-emerald-600" : "text-gray-400"
              }`}
            >
              <span
                className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[9px] ${
                  step === s.k
                    ? "bg-gray-900 text-white"
                    : i < stepIdx
                    ? "bg-emerald-500 text-white"
                    : "bg-gray-200 text-gray-500"
                }`}
              >
                {i < stepIdx ? "✓" : i + 1}
              </span>
              {s.label}
            </span>
            {i < 2 && <span className="text-gray-300">→</span>}
          </div>
        ))}
      </div>

      {/* Device-flow hand-off: token prefilled, repos loading — skip the paste UI. */}
      {step === "token" && initialToken && (
        <div className="text-sm text-gray-400 py-8 text-center">loading your repos…</div>
      )}

      {/* ── Step 1: token ── */}
      {step === "token" && !initialToken && (
        <div className="flex flex-col gap-3">
          <div className="text-[11px] text-gray-500 leading-relaxed">
            Paste your {ghProviderLabel} token. Loopat will list your repos so you can
            pick one (or create a new one), then set everything up with git-crypt —
            no manual repo creation or deploy-key pasting.
          </div>
          <input
            type="password"
            value={ghToken}
            onChange={(e) => setGhToken(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                void goToRepo()
              }
            }}
            placeholder={`${ghProviderLabel} personal access / private token`}
            autoComplete="off"
            className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
          />
          {status.gitHost?.tokenHelp &&
            (/^https?:\/\//.test(status.gitHost.tokenHelp) ? (
              <a
                href={status.gitHost.tokenHelp}
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-blue-600 hover:underline w-fit"
              >
                Where do I get a token? ↗
              </a>
            ) : (
              <div className="text-[11px] text-gray-400 leading-relaxed">{status.gitHost.tokenHelp}</div>
            ))}
          {ghError && (
            <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">{ghError}</div>
          )}
          <button
            type="button"
            onClick={goToRepo}
            disabled={ghBusy || !ghToken.trim()}
            className="px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
          >
            {ghBusy ? "loading repos…" : "Next"}
          </button>

          {ghProvider === "github" && (
          <>
          <div className="text-[11px] text-gray-400 text-center">— or set up a deploy key manually —</div>

      <div className="text-xs text-gray-600 leading-relaxed">
        Three steps:
        <ol className="list-decimal pl-5 mt-1 space-y-1 text-gray-600">
          <li>
            Create a <b>fresh, empty</b> private repo (no README, no{" "}
            <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/</code>).
          </li>
          <li>
            Add the public key below to that repo:
            <ul className="list-disc pl-5 mt-1 space-y-1 text-gray-500">
              <li>
                <b className="text-gray-600">GitHub</b> — Settings → Deploy keys → Add deploy key, tick{" "}
                <b>Allow write access</b>.
              </li>
              <li>
                <b className="text-gray-600">code.alibaba-inc.com (internal)</b> — add it as an SSH key at{" "}
                <a
                  href="https://code.alibaba-inc.com/profile/keys"
                  target="_blank"
                  rel="noreferrer"
                  className="text-gray-700 underline hover:text-gray-900"
                >
                  code.alibaba-inc.com/profile/keys
                </a>
                . Aone's repo-level deploy keys are read-only, so loopat must use an
                account-level SSH key to push.
              </li>
            </ul>
          </li>
          <li>Put the repo URL here and Continue.</li>
        </ol>
        <div className="mt-2 text-[11px] text-gray-500">
          Loopat will run <code className="bg-gray-100 px-1 rounded">git-crypt init</code>{" "}
          inside your repo for you and push the encrypted scaffold. You don't need
          git-crypt installed locally.
        </div>
      </div>

      <div className="relative">
        <textarea
          readOnly
          value={status.publicKey}
          rows={3}
          className="w-full text-[11px] font-mono text-gray-800 bg-gray-50 border border-gray-200 rounded p-2 outline-none resize-none"
          onClick={(e) => (e.target as HTMLTextAreaElement).select()}
        />
        <button
          type="button"
          onClick={copyPub}
          className="absolute top-1.5 right-1.5 px-2 py-0.5 text-[11px] rounded bg-white border border-gray-300 text-gray-700 hover:bg-gray-100"
        >
          {copiedPub ? "copied" : "copy"}
        </button>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-xs text-gray-700 font-medium">Repo URL</span>
        <input
          type="text"
          value={repoUrl}
          onChange={(e) => setRepoUrl(e.target.value)}
          placeholder="git@github.com:you/loopat-personal.git"
          className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
        />
      </label>

      {/* Recovery (BYOK) — collapsed by default */}
      <div className="border border-gray-200 rounded">
        <button
          type="button"
          onClick={() => setRecoveryOpen((v) => !v)}
          className="w-full flex justify-between items-center px-2.5 py-1.5 text-[11px] text-gray-600 hover:bg-gray-50"
        >
          <span>Recovery: I already have a git-crypt key for this repo</span>
          <span className="text-gray-400">{recoveryOpen ? "▾" : "▸"}</span>
        </button>
        {recoveryOpen && (
          <div className="px-2.5 pb-2.5 text-[11px] text-gray-600 leading-relaxed border-t border-gray-200">
            <p className="mt-2">
              Use this if you're re-importing an existing loopat repo onto a new
              host (or this host lost its host-secrets). The repo must already
              have git-crypt configured.
            </p>
            <textarea
              value={cryptKey}
              onChange={(e) => setCryptKey(e.target.value)}
              rows={3}
              placeholder="base64 git-crypt key"
              className="mt-2 w-full px-2 py-1.5 text-[11px] font-mono border border-gray-300 rounded outline-none focus:border-gray-500 resize-none"
            />
            <p className="mt-1 text-gray-500">
              Paste the value you saved from "Back up your git-crypt key" on
              another host (or the base64 of{" "}
              <code className="bg-gray-100 px-1 rounded">git-crypt export-key</code>{" "}
              if you originally set the repo up by hand).
            </p>
          </div>
        )}
      </div>

      {exposedFiles.length > 0 && (
        <div className="text-xs bg-red-50 border border-red-300 rounded p-2.5 leading-relaxed">
          <div className="font-semibold text-red-700 mb-1">
            ⚠️ Your secrets are exposed
          </div>
          <div className="text-red-700 mb-1.5">
            The following files appear in git as <b>plaintext</b>. Anyone with repo
            access can already read them:
          </div>
          <ul className="font-mono text-[10.5px] text-red-800 bg-white/60 rounded p-1.5 max-h-24 overflow-auto">
            {exposedFiles.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
          <ol className="list-decimal pl-4 text-red-700 space-y-0.5 mt-2">
            <li>
              <b>Rotate</b> the leaked secrets immediately — the old ones are burned.
            </li>
            <li>Create a fresh empty repo and point loopat there instead.</li>
          </ol>
        </div>
      )}

      {notClean && exposedFiles.length === 0 && (
        <div className="text-xs bg-amber-50 border border-amber-300 rounded p-2.5 leading-relaxed text-amber-800">
          <div className="font-semibold mb-0.5">This repo isn't a clean slate</div>
          <div>{error}</div>
          <div className="mt-1.5 text-amber-700">
            Two options: point at a fresh empty repo, or — if it's your own
            previous loopat repo — expand <i>Recovery</i> above and paste the
            crypt key.
          </div>
        </div>
      )}

      {error && !notClean && exposedFiles.length === 0 && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">
          {error}
        </div>
      )}

      <div className="flex gap-2 mt-1">
        <button
          type="button"
          onClick={submit}
          disabled={busy || !repoUrl.trim()}
          className="flex-1 px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
        >
          {busy
            ? recoveryOpen && cryptKey.trim()
              ? "unlocking…"
              : "initializing…"
            : "Continue"}
        </button>
      </div>
      </>
      )}
        </div>
      )}

      {/* ── Step 2: pick a repository ── */}
      {step === "repo" && (
        <div className="flex flex-col gap-3">
          <div className="text-[11px] text-gray-500 leading-relaxed">
            Pick one of your repos, or type a new name to create one. Repos with
            "personal" in the name are listed first.
          </div>
          <div className="flex flex-col gap-1 max-h-52 overflow-auto border border-gray-200 rounded p-1">
            {ghRepos.length === 0 && (
              <div className="text-[11px] text-gray-400 px-2 py-4 text-center">
                no existing repos found — type a name below to create one
              </div>
            )}
            {ghRepos.map((r) => {
              const sel = ghRepoName.trim() === r.name
              return (
                <button
                  key={r.path}
                  type="button"
                  onClick={() => setGhRepoName(r.name)}
                  className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded text-left text-xs ${
                    sel ? "bg-gray-900 text-white" : "hover:bg-gray-100 text-gray-700"
                  }`}
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    {sel && <Check size={12} className="shrink-0" />}
                    <span className="truncate font-medium">{r.name}</span>
                    {r.name.includes("personal") && (
                      <span
                        className={`text-[9px] px-1 rounded ${
                          sel ? "bg-white/20" : "bg-emerald-100 text-emerald-700"
                        }`}
                      >
                        personal
                      </span>
                    )}
                  </span>
                  <span className={`text-[10px] truncate ${sel ? "text-white/60" : "text-gray-400"}`}>
                    {r.path}
                  </span>
                </button>
              )
            })}
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-gray-500">or type a new repo name</span>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={ghRepoName}
                onChange={(e) => setGhRepoName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && ghRepoName.trim()) {
                    e.preventDefault()
                    setGhError(null)
                    setStep("confirm")
                  }
                }}
                placeholder="loopat-personal"
                className="flex-1 px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
              />
              <span
                className={`text-[11px] whitespace-nowrap ${
                  ghRepoExists ? "text-gray-500" : "text-emerald-600"
                }`}
              >
                {ghRepoName.trim() ? (ghRepoExists ? "use existing" : "will create") : ""}
              </span>
            </div>
          </label>
          <div className="flex gap-2 mt-1">
            <button
              type="button"
              onClick={() => {
                setStep("token")
                setGhError(null)
              }}
              className="px-3 h-9 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
            >
              Back
            </button>
            <button
              type="button"
              onClick={() => {
                setGhError(null)
                setStep("confirm")
              }}
              disabled={!ghRepoName.trim()}
              className="flex-1 px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* ── Step 3: confirm what's about to happen ── */}
      {step === "confirm" && (
        <div className="flex flex-col gap-3">
          <div className="border border-gray-200 rounded p-3 text-xs text-gray-700 leading-relaxed flex flex-col gap-2">
            {ghRepoExists ? (
              <>
                <div className="font-semibold text-gray-900">Use existing repo</div>
                <div>
                  Loopat will use your existing repo{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">{ghRepoName.trim()}</code> and
                  create a git-crypt-encrypted{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/</code> vault inside it.
                  The repo should be a clean slate — if it already has a{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat</code> vault you'll be
                  asked for its git-crypt key.
                </div>
              </>
            ) : (
              <>
                <div className="font-semibold text-gray-900">Create new repo</div>
                <div>
                  Loopat will create a new private {ghProviderLabel} repo named{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">{ghRepoName.trim()}</code>, then
                  initialize a git-crypt-encrypted{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/</code> vault and push it.
                  Your secrets stay encrypted in git.
                </div>
              </>
            )}
            <div className="text-[11px] text-gray-500">
              You'll get a one-time git-crypt key to back up right after.
            </div>
            {ghRepoExists && ghRepoWebUrl && (
              <a
                href={ghRepoWebUrl}
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-blue-600 hover:underline break-all w-fit"
              >
                {ghRepoWebUrl} ↗
              </a>
            )}
          </div>
          {ghNeedsCryptKey && (
            <textarea
              value={ghCryptKey}
              onChange={(e) => setGhCryptKey(e.target.value)}
              rows={3}
              placeholder="git-crypt key — this repo already has a .loopat vault, paste its key to unlock"
              className="w-full px-2 py-1.5 text-[11px] font-mono border border-gray-300 rounded outline-none focus:border-gray-500 resize-none"
            />
          )}
          {ghError && (
            <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">{ghError}</div>
          )}
          <div className="flex gap-2 mt-1">
            <button
              type="button"
              onClick={() => {
                setStep("repo")
                setGhError(null)
              }}
              disabled={ghBusy}
              className="px-3 h-9 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
            >
              Back
            </button>
            <button
              type="button"
              onClick={submitGithub}
              disabled={ghBusy}
              className="flex-1 px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
            >
              {ghBusy ? "setting up…" : ghRepoExists ? "Use this repo" : "Create & set up"}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Imported state — summary + two destructive-ish actions, both gated behind
 * a password re-prompt (session cookie alone is not enough):
 *
 *   - "Show / export git-crypt key" — reveals the key for off-host backup
 *     or for the Recovery flow on another host.
 *   - "Delete personal vault" — wipes personal/<user>/ and host-secrets/
 *     git-crypt.key. Tries to sync to remote first; if sync fails, requires
 *     three independent acknowledgements that data will be lost.
 */
function ImportedPanel({ status }: { status: PersonalStatus }) {
  type Action = null | "export" | "delete" | "pull" | "push" | "showkey" | "vaultkey"
  const [action, setAction] = useState<Action>(null)
  const [pullResult, setPullResult] = useState<{ ok: boolean; error?: string; conflict?: boolean; files?: string[]; conflicts?: string[]; needsStash?: boolean; message?: string } | null>(null)
  const [pushResult, setPushResult] = useState<{ ok: boolean; error?: string; conflict?: boolean; files?: string[]; needsPull?: boolean; message?: string } | null>(null)

  const handlePull = async () => {
    setAction("pull")
    setPullResult(null)
    const r = await pullPersonalVault()
    setPullResult(r)
  }

  const handlePush = async () => {
    setAction("push")
    setPushResult(null)
    const r = await pushPersonalVault()
    setPushResult(r)
  }

  // Push failed with needsPull → user clicks one button, we run pull + push
  // back-to-back. Without this it's a 3-step manual dance (reload → Pull →
  // Done → Push) that loses context every time.
  const handlePullThenPush = async () => {
    setAction("push")
    setPushResult(null)
    const p = await pullPersonalVault()
    if (!p.ok) {
      // Surface as a push failure with the pull error so the user sees the
      // problem in the same panel they were already looking at.
      setPushResult({
        ok: false,
        error: `pull (before retry) failed: ${p.error ?? "unknown"}`,
        conflict: p.conflict,
        files: p.files,
        needsStash: p.needsStash,
      } as any)
      return
    }
    const r = await pushPersonalVault()
    setPushResult(r)
  }

  // Recovery: after the user resolved conflicts manually (in their loop's
  // shell), commit + push the merged state. Result rolls up into whichever
  // panel was open — typically the pull panel that surfaced the conflict.
  const handleContinueMerge = async () => {
    const r = await continueMergePersonal()
    const payload = r.ok
      ? { ok: true as const, message: r.message }
      : { ok: false as const, error: r.error ?? "continue merge failed" }
    if (action === "push") setPushResult(payload)
    else {
      setAction("pull")
      setPullResult(payload)
    }
  }

  // Recovery: discard remote-only commits, push local HEAD. Destructive —
  // gated by confirm-click in the result panel.
  const handleForcePush = async () => {
    setAction("push")
    setPushResult(null)
    const r = await forcePushPersonalVault()
    setPushResult(r.ok ? { ok: true, message: r.message } : { ok: false, error: r.error })
  }

  // Recovery: discard local changes + commits + merge state, match remote.
  // Universal escape hatch.
  const handleResetToRemote = async () => {
    const r = await resetPersonalVault()
    const payload = r.ok
      ? { ok: true as const, message: r.message }
      : { ok: false as const, error: r.error ?? "reset failed" }
    if (action === "push") setPushResult(payload)
    else {
      setAction("pull")
      setPullResult(payload)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="text-sm text-gray-700">
        Imported{" "}
        <code className="text-[11px] bg-gray-100 px-1 py-0.5 rounded">
          {status.personalRepo ?? "(unknown remote)"}
        </code>
        .
      </div>
      <div className="text-[11px] text-gray-400 leading-relaxed">
        Sync your personal vault with the remote repo.
      </div>

      {action === "export" ? (
        <ExportKeyFlow onDone={() => setAction(null)} />
      ) : action === "delete" ? (
        <DeleteVaultFlow status={status} onDone={() => setAction(null)} />
      ) : action === "pull" ? (
        <PullPushResultFlow
          type="pull"
          result={pullResult}
          onDone={() => setAction(null)}
          onRetry={handlePull}
          onContinueMerge={handleContinueMerge}
          onResetToRemote={handleResetToRemote}
        />
      ) : action === "push" ? (
        <PullPushResultFlow
          type="push"
          result={pushResult}
          onDone={() => setAction(null)}
          onRetry={handlePush}
          onPullAndRetry={handlePullThenPush}
          onForcePush={handleForcePush}
          onContinueMerge={handleContinueMerge}
          onResetToRemote={handleResetToRemote}
        />
      ) : action === "vaultkey" ? (
        <SetupVaultKeyFlow onDone={() => setAction(null)} />
      ) : action === "showkey" ? (
        <ShowPublicKeyFlow vaultKeys={status.vaultKeys ?? []} onDone={() => setAction(null)} />
      ) : (
        <div className="flex flex-col gap-2">
          {/* Pull/Push buttons */}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handlePull}
              className="flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
            >
              <ArrowDown size={12} />
              Pull
            </button>
            <button
              type="button"
              onClick={handlePush}
              className="flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
            >
              <ArrowUp size={12} />
              Push
            </button>
          </div>
          {(status.vaultKeys?.length ?? 0) === 0 && (
            <button
              type="button"
              onClick={() => setAction("vaultkey")}
              className="w-full text-left px-2.5 py-1.5 text-[11px] text-amber-800 border border-amber-300 bg-amber-50 rounded hover:bg-amber-100"
            >
              Set up team SSH key（knowledge / team repos 需要，当前未配置）
            </button>
          )}
          {(status.vaultKeys?.length ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => setAction("showkey")}
              className="w-full text-left px-2.5 py-1.5 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
            >
              Show vault SSH keys (for team repos)
            </button>
          )}
          <button
            type="button"
            onClick={() => setAction("export")}
            className="w-full text-left px-2.5 py-1.5 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
          >
            Show / export git-crypt key (requires password)
          </button>
          <button
            type="button"
            onClick={() => setAction("delete")}
            className="w-full text-left px-2.5 py-1.5 text-[11px] text-red-700 border border-red-200 rounded hover:bg-red-50"
          >
            Delete personal vault (requires password)
          </button>
        </div>
      )}
    </div>
  )
}

/** Team SSH key setup for imported-repo users: paste an Aone Code PAT →
 *  server generates/reuses the keypair, registers it on YOUR Aone account,
 *  writes it into the vault and pushes. PAT is used in-request only. */
function SetupVaultKeyFlow({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [publicKey, setPublicKey] = useState<string | null>(null)
  const submit = async () => {
    if (!token.trim() || busy) return
    setBusy(true); setError(null)
    const r = await setupVaultKey(token.trim())
    setBusy(false)
    if (!r.ok) { setError(r.error ?? "failed"); return }
    setPublicKey(r.publicKey ?? "")
  }
  if (publicKey !== null) {
    return (
      <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
        <div className="text-[12px] text-green-700 font-medium">✓ Team SSH key 已配置并注册到你的 Aone 账号</div>
        <div className="text-[11px] text-gray-500">重新进入任意 loop 后，knowledge / team repos 将自动用这把 key clone。</div>
        <pre className="text-[10px] bg-gray-50 border border-gray-100 rounded p-2 overflow-x-auto whitespace-pre-wrap break-all">{publicKey}</pre>
        <button type="button" onClick={onDone} className="self-end px-2.5 py-1 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50">Done</button>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
      <div className="text-[12px] text-gray-700 font-medium">Set up team SSH key</div>
      <div className="text-[11px] text-gray-500 leading-relaxed">
        你的 vault 还没有 SSH key，knowledge / team repos 无法 clone。粘贴一个
        Aone Code <b>personal access token</b>（code.alibaba-inc.com → 个人设置）；
        loopat 会生成 key 并注册到<b>你的</b> Aone 账号。token 仅本次使用、不会保存。
      </div>
      <input
        type="password"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        placeholder="Aone Code personal access token"
        className="w-full px-2 py-1.5 text-[12px] border border-gray-200 rounded focus:outline-none focus:border-gray-400"
      />
      {error && <div className="text-[11px] text-red-600 break-all">{error}</div>}
      <div className="flex gap-2 justify-end">
        <button type="button" onClick={onDone} className="px-2.5 py-1 text-[11px] text-gray-500 border border-gray-200 rounded hover:bg-gray-50">Cancel</button>
        <button type="button" onClick={submit} disabled={!token.trim() || busy}
          className="px-2.5 py-1 text-[11px] text-white bg-gray-900 rounded hover:bg-gray-700 disabled:opacity-50">
          {busy ? "Setting up…" : "Generate + register"}
        </button>
      </div>
    </div>
  )
}

function ForcePullButton({ onRetry }: { onRetry: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const [forcePulling, setForcePulling] = useState(false)

  const handleForcePull = async () => {
    setForcePulling(true)
    const r = await pullPersonalVault({ force: true })
    setForcePulling(false)
    setConfirming(false)
    // Replace the parent's result with the force pull result
    if (r.ok) {
      onRetry() // Let parent refresh — the successful pull result will show
    }
  }

  if (forcePulling) {
    return (
      <button disabled className="flex-1 px-3 h-8 text-sm rounded bg-red-700 text-white opacity-50">
        Force pulling…
      </button>
    )
  }

  if (confirming) {
    return (
      <div className="flex gap-2">
        <button
          onClick={handleForcePull}
          className="flex-1 px-3 h-8 text-sm rounded bg-red-700 text-white hover:bg-red-800"
        >
          Confirm — discard all local changes
        </button>
        <button
          onClick={() => setConfirming(false)}
          className="px-3 h-8 text-sm rounded border border-gray-200 text-gray-600 hover:bg-gray-100"
        >
          Cancel
        </button>
      </div>
    )
  }

  return (
    <div className="flex gap-2">
      <button
        onClick={() => setConfirming(true)}
        className="flex-1 px-3 h-8 text-sm rounded bg-amber-600 text-white hover:bg-amber-700"
      >
        Discard changes & force pull
      </button>
      <button
        onClick={onRetry}
        className="px-3 h-8 text-sm rounded bg-red-700 text-white hover:bg-red-800"
      >
        Retry
      </button>
    </div>
  )
}

function PullPushResultFlow({
  type,
  result,
  onDone,
  onRetry,
  onPullAndRetry,
  onForcePush,
  onContinueMerge,
  onResetToRemote,
}: {
  type: "pull" | "push"
  result: { ok: boolean; error?: string; conflict?: boolean; files?: string[]; conflicts?: string[]; needsStash?: boolean; needsPull?: boolean; message?: string } | null
  onDone: () => void
  onRetry: () => void
  onPullAndRetry?: () => void
  onForcePush?: () => void
  onContinueMerge?: () => void
  onResetToRemote?: () => void
}) {
  const [showConflicts, setShowConflicts] = useState(false)
  // confirm-by-click state for destructive actions — null = idle, otherwise
  // the action whose Confirm button is currently armed.
  const [armed, setArmed] = useState<null | "forcePush" | "reset">(null)

  if (!result) {
    return (
      <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
        <div className="text-xs font-semibold text-gray-900">
          {type === "pull" ? "Pulling from remote..." : "Pushing to remote..."}
        </div>
      </div>
    )
  }

  if (result.ok) {
    return (
      <div className="flex flex-col gap-2 border border-emerald-200 bg-emerald-50 rounded p-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-emerald-800">
          <Check size={14} />
          {type === "pull" ? "Pulled successfully" : "Pushed successfully"}
        </div>
        <div className="text-xs text-emerald-700 leading-relaxed">
          {type === "pull"
            ? "Your local vault is now up to date with the remote."
            : "Your changes have been pushed to the remote."}
        </div>
        <button
          type="button"
          onClick={onDone}
          className="self-end px-3 h-8 text-sm rounded bg-emerald-700 text-white hover:bg-emerald-800"
        >
          Done
        </button>
      </div>
    )
  }

  // Held-back conflict (rebase couldn't auto-merge) — can happen on pull or push.
  const hasConflict = (result.conflict ?? false) && (result.files?.length ?? 0) > 0
  const needsPull = type === "push" && result.needsPull

  return (
    <div className="flex flex-col gap-2 border border-red-200 bg-red-50 rounded p-2.5">
      <div className="flex items-center gap-2 text-sm font-semibold text-red-800">
        <AlertTriangle size={14} />
        {hasConflict ? "Held back — conflicts with remote" : type === "pull" ? "Pull failed" : "Push failed"}
      </div>

      {hasConflict && (
        <>
          <div className="text-xs text-red-800 leading-relaxed">
            Your change conflicts with the remote, so it wasn't merged — but your
            local edit is <b>kept, not lost</b>. Either take the remote (discard
            this edit) or resolve it by hand / in a loop.
          </div>
          <button
            type="button"
            onClick={() => setShowConflicts(!showConflicts)}
            className="text-left text-[11px] text-red-700 underline"
          >
            {showConflicts ? "Hide" : "Show"} conflicting files ({result.files!.length})
          </button>
          {showConflicts && (
            <ul className="font-mono text-[10.5px] text-red-900 bg-white/60 rounded p-1.5 max-h-24 overflow-auto">
              {result.files!.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
        </>
      )}

      {needsPull && !hasConflict && (
        <div className="text-xs text-red-800 leading-relaxed">
          Remote moved again while pushing. Just try again.
        </div>
      )}

      {!hasConflict && !needsPull && (
        <div className="text-xs text-red-800 leading-relaxed">
          {result.error}
        </div>
      )}

      <div className="flex flex-col gap-1.5 mt-1">
        <div className="flex gap-2">
          {hasConflict ? (
            <ForcePullButton onRetry={onRetry} />
          ) : (
            <button
              type="button"
              onClick={onRetry}
              className="flex-1 px-3 h-8 text-sm rounded bg-red-700 text-white hover:bg-red-800"
            >
              Retry
            </button>
          )}
          <button
            type="button"
            onClick={onDone}
            className="px-3 h-8 text-sm rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
          >
            Close
          </button>
        </div>

        {/* Destructive recovery row */}
        {(needsPull || hasConflict || result.needsStash) && (onForcePush || onResetToRemote) && (
          <div className="flex gap-2 pt-1.5 border-t border-red-200/60">
            {needsPull && onForcePush && (
              armed === "forcePush" ? (
                <button
                  type="button"
                  onClick={() => { setArmed(null); onForcePush() }}
                  className="flex-1 px-2.5 h-7 text-[11px] rounded bg-red-700 text-white hover:bg-red-800"
                >
                  Confirm — overwrite remote
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setArmed("forcePush")}
                  className="flex-1 px-2.5 h-7 text-[11px] rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
                >
                  Force push…
                </button>
              )
            )}
            {onResetToRemote && (
              armed === "reset" ? (
                <button
                  type="button"
                  onClick={() => { setArmed(null); onResetToRemote() }}
                  className="flex-1 px-2.5 h-7 text-[11px] rounded bg-red-700 text-white hover:bg-red-800"
                >
                  Confirm — discard local
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setArmed("reset")}
                  className="flex-1 px-2.5 h-7 text-[11px] rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
                >
                  Reset to remote…
                </button>
              )
            )}
            {armed && (
              <button
                type="button"
                onClick={() => setArmed(null)}
                className="px-2.5 h-7 text-[11px] rounded border border-gray-300 text-gray-700 bg-white hover:bg-gray-50"
              >
                Cancel
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** Reveal the personal repo's SSH *public* (deploy) key for re-pasting into the
 *  git host. The public key is non-secret — no password gate, unlike the
 *  git-crypt private key export. */
function ShowPublicKeyFlow({ vaultKeys, onDone }: { vaultKeys: { vault: string; publicKey: string }[]; onDone: () => void }) {
  const [copied, setCopied] = useState<string | null>(null)
  const copy = async (vault: string, pub: string) => {
    if (await copyText(pub)) {
      setCopied(vault)
      setTimeout(() => setCopied(null), 1500)
    }
  }
  return (
    <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
      <div className="text-xs font-semibold text-gray-900">Vault SSH keys — for team repos</div>
      <div className="text-[11px] text-gray-500 leading-relaxed">
        Register these on the git host that hosts your <b>team</b> repos (knowledge / notes /
        repos). A loop authenticates with its vault's key — one per vault. Public keys, safe to
        share. (The deploy key is separate — it's for your <i>personal</i> repo only.)
      </div>
      {vaultKeys.length === 0 && <div className="text-[11px] text-gray-400">No vault keys yet.</div>}
      {vaultKeys.map((vk) => (
        <div key={vk.vault} className="flex flex-col gap-1">
          <div className="text-[11px] text-gray-600 font-medium">vault: {vk.vault}</div>
          <div className="relative">
            <textarea
              readOnly
              value={vk.publicKey}
              rows={3}
              className="w-full text-[11px] font-mono text-gray-800 bg-gray-50 border border-gray-200 rounded p-2 outline-none resize-none break-all"
              onClick={(e) => (e.target as HTMLTextAreaElement).select()}
            />
            <button
              type="button"
              onClick={() => copy(vk.vault, vk.publicKey)}
              className="absolute top-1.5 right-1.5 px-2 py-0.5 text-[11px] rounded bg-white border border-gray-300 text-gray-700 hover:bg-gray-100"
            >
              {copied === vk.vault ? "copied" : "copy"}
            </button>
          </div>
        </div>
      ))}
      <button
        type="button"
        onClick={onDone}
        className="self-end px-3 h-8 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
      >
        Close
      </button>
    </div>
  )
}

function ExportKeyFlow({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cryptKey, setCryptKey] = useState<string | null>(null)
  const { copied, copy } = useClipboard()

  const submit = async () => {
    if (busy || !password) return
    setError(null)
    setBusy(true)
    try {
      const r = await exportPersonalCryptKey(password)
      if (!r.ok) setError(r.error)
      else setCryptKey(r.cryptKey)
    } finally {
      setBusy(false)
    }
  }

  if (cryptKey) {
    return (
      <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
        <div className="text-xs font-semibold text-gray-900">git-crypt key</div>
        <div className="relative">
          <textarea
            readOnly
            value={cryptKey}
            rows={4}
            className="w-full text-[11px] font-mono text-gray-800 bg-gray-50 border border-gray-200 rounded p-2 outline-none resize-none break-all"
            onClick={(e) => (e.target as HTMLTextAreaElement).select()}
          />
          <button
            type="button"
            onClick={() => cryptKey && copy(cryptKey)}
            className="absolute top-1.5 right-1.5 px-2 py-0.5 text-[11px] rounded bg-white border border-gray-300 text-gray-700 hover:bg-gray-100"
          >
            {copied ? "copied" : "copy"}
          </button>
        </div>
        <div className="text-[11px] text-gray-500 leading-relaxed">
          Treat it like a password — anyone with this key can decrypt everything
          under <code className="bg-gray-100 px-1 rounded">.loopat/vaults/</code>.
        </div>
        <button
          type="button"
          onClick={onDone}
          className="self-end px-3 h-8 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >
          Close
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
      <div className="text-xs font-semibold text-gray-900">
        Confirm password to reveal the key
      </div>
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) submit()
        }}
        autoFocus
        autoComplete="current-password"
        className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
      />
      {error && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">
          {error}
        </div>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={submit}
          disabled={busy || !password}
          className="flex-1 px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
        >
          {busy ? "verifying…" : "Reveal"}
        </button>
        <button
          type="button"
          onClick={onDone}
          disabled={busy}
          className="px-3 h-8 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

type DataLossState = {
  syncError: string
  uncommitted?: number
  unpushed?: number
  hasRemote?: boolean
}

function DeleteVaultFlow({
  status,
  onDone,
}: {
  status: PersonalStatus
  onDone: () => void
}) {
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dataLoss, setDataLoss] = useState<DataLossState | null>(null)
  const [ack1, setAck1] = useState(false)
  const [ack2, setAck2] = useState(false)
  const [ack3, setAck3] = useState(false)
  const [done, setDone] = useState<{ synced: boolean; dataLost: boolean } | null>(null)

  const reload = () => {
    // Refresh top-level state by closing this flow; parent will re-fetch
    // /api/personal/status when the panel remounts.
    onDone()
    setTimeout(() => window.location.reload(), 50)
  }

  const submit = async (force: boolean) => {
    if (busy || !password) return
    setError(null)
    setBusy(true)
    try {
      const r = await deletePersonalVault(password, force)
      if (r.ok) {
        setDone({ synced: r.synced ?? false, dataLost: r.dataLost ?? false })
        return
      }
      if (r.wrongPassword) {
        setError(r.error ?? "wrong password")
        return
      }
      if (r.syncFailed) {
        setDataLoss({
          syncError: (r as any).syncError ?? r.error ?? "unknown sync error",
          uncommitted: r.uncommitted,
          unpushed: r.unpushed,
          hasRemote: r.hasRemote,
        })
        return
      }
      setError(r.error ?? "delete failed")
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
        <div className="text-sm font-semibold text-gray-900">Vault deleted</div>
        <div className="text-xs text-gray-600 leading-relaxed">
          {done.dataLost ? (
            <span className="text-red-700">
              Unsynced changes were discarded. The vault is gone.
            </span>
          ) : done.synced ? (
            "Synced to remote and deleted. You can re-import any time."
          ) : (
            "Vault deleted. You can re-import any time."
          )}
        </div>
        <button
          type="button"
          onClick={reload}
          className="self-end px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700"
        >
          Done
        </button>
      </div>
    )
  }

  if (dataLoss) {
    const allAcked = ack1 && ack2 && ack3
    return (
      <div className="flex flex-col gap-2 border border-red-300 bg-red-50 rounded p-2.5">
        <div className="text-sm font-semibold text-red-800">
          ⚠️ Sync failed — data will be lost
        </div>
        <div className="text-xs text-red-800 leading-relaxed">
          Loopat couldn't push your local changes to the remote.
          {(dataLoss.uncommitted ?? 0) > 0 && (
            <span> {dataLoss.uncommitted} uncommitted file(s).</span>
          )}
          {(dataLoss.unpushed ?? 0) > 0 && (
            <span> {dataLoss.unpushed} unpushed commit(s).</span>
          )}
          {dataLoss.hasRemote === false && (
            <span> No remote is configured on this vault.</span>
          )}
        </div>
        <pre className="text-[10.5px] text-red-900 bg-white/60 border border-red-200 rounded p-1.5 overflow-auto max-h-24">
          {dataLoss.syncError}
        </pre>
        <div className="text-xs text-red-800 leading-relaxed">
          Continuing now will permanently delete the unsynced changes from this
          host. To keep them, cancel and resolve the sync issue first (network,
          deploy-key write access, branch protection).
        </div>
        <div className="flex flex-col gap-1 mt-1 text-xs text-red-900">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={ack1}
              onChange={(e) => setAck1(e.target.checked)}
              className="mt-0.5 accent-red-700"
            />
            <span>I understand the unsynced changes will be deleted.</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={ack2}
              onChange={(e) => setAck2(e.target.checked)}
              className="mt-0.5 accent-red-700"
            />
            <span>I cannot recover them from this host afterwards.</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={ack3}
              onChange={(e) => setAck3(e.target.checked)}
              className="mt-0.5 accent-red-700"
            />
            <span>I still want to delete the vault now.</span>
          </label>
        </div>
        {error && (
          <div className="text-xs text-red-700 bg-white border border-red-200 rounded px-2 py-1.5">
            {error}
          </div>
        )}
        <div className="flex gap-2 mt-1">
          <button
            type="button"
            onClick={() => submit(true)}
            disabled={busy || !allAcked}
            className="flex-1 px-3 h-8 text-sm rounded bg-red-700 text-white hover:bg-red-800 disabled:opacity-40"
          >
            {busy ? "deleting…" : "Delete anyway"}
          </button>
          <button
            type="button"
            onClick={onDone}
            disabled={busy}
            className="px-3 h-8 text-sm rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
          >
            Cancel
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2 border border-red-200 rounded p-2.5">
      <div className="text-xs font-semibold text-red-800">
        Delete personal vault
      </div>
      <div className="text-[11px] text-gray-600 leading-relaxed">
        Removes <code className="bg-gray-100 px-1 rounded">personal/{status.userId}/</code>{" "}
        on this host and forgets the git-crypt key. Loopat will try to push any
        unsynced changes to{" "}
        <code className="bg-gray-100 px-1 rounded">{status.personalRepo ?? "remote"}</code>{" "}
        first. Your remote repo itself is not touched — re-importing later will
        need your saved git-crypt key (Recovery).
      </div>
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) submit(false)
        }}
        placeholder="confirm password"
        autoFocus
        autoComplete="current-password"
        className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500"
      />
      {error && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">
          {error}
        </div>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => submit(false)}
          disabled={busy || !password}
          className="flex-1 px-3 h-8 text-sm rounded bg-red-700 text-white hover:bg-red-800 disabled:opacity-50"
        >
          {busy ? "working…" : "Sync & delete"}
        </button>
        <button
          type="button"
          onClick={onDone}
          disabled={busy}
          className="px-3 h-8 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

/**
 * Live view of an in-flight or failed managed provisioning job. Polls
 * /api/personal/status every 2s while state ∈ {queued, provisioning}; on
 * state=ready/failed it calls onChange so the parent re-renders into the
 * post-provisioning UI. Failure surfaces the worker's error message + a
 * retry button.
 */
function ManagedStatePanel({
  managed,
  requiresUserToken,
  onChange,
}: {
  managed: NonNullable<PersonalStatus["managedRepo"]>
  requiresUserToken: boolean
  onChange: () => Promise<void>
}) {
  const [retrying, setRetrying] = useState(false)
  const [retryPat, setRetryPat] = useState("")
  const [retryError, setRetryError] = useState<string | null>(null)
  const [cancelArmed, setCancelArmed] = useState(false)
  const [cancelBusy, setCancelBusy] = useState(false)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const handleCancelManaged = async () => {
    if (cancelBusy) return
    setCancelError(null)
    setCancelBusy(true)
    try {
      const r = await cancelManagedRepo()
      if (!r.ok) {
        setCancelError(r.error ?? "cancel failed")
        return
      }
      setCancelArmed(false)
      await onChange()
    } finally {
      setCancelBusy(false)
    }
  }
  // antcode + queued = activated but worker hasn't started yet because we
  // need a user-supplied PAT (we don't persist them). Skip polling and
  // render a PAT entry card instead — there's nothing for the worker to
  // pick up until the user submits one.
  const needsTokenToStart = managed.state === "queued" && requiresUserToken
  useEffect(() => {
    if (needsTokenToStart) return
    if (managed.state !== "queued" && managed.state !== "provisioning") return
    let alive = true
    const tick = async () => {
      await onChange()
      if (alive) setTimeout(tick, 2000)
    }
    const id = setTimeout(tick, 2000)
    return () => {
      alive = false
      clearTimeout(id)
    }
  }, [managed.state, needsTokenToStart, onChange])

  if (managed.state === "failed") {
    const retry = async () => {
      if (retrying) return
      setRetryError(null)
      if (requiresUserToken && !retryPat.trim()) {
        setRetryError("Personal access token required to retry")
        return
      }
      setRetrying(true)
      try {
        const r = await retryManagedRepo(requiresUserToken ? retryPat.trim() : undefined)
        if (!r.ok) setRetryError(r.error)
        else setRetryPat("")
        await onChange()
      } finally {
        setRetrying(false)
      }
    }
    return (
      <div className="flex flex-col gap-3">
        <div className="text-sm font-semibold text-gray-900">Managed repo provisioning failed</div>
        <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2.5 leading-relaxed">
          <div className="font-mono text-[10.5px] break-all">{managed.error ?? "unknown error"}</div>
          <div className="mt-1 text-red-600">Attempt {managed.attempt}.</div>
        </div>
        {requiresUserToken && (
          <div className="flex flex-col gap-1">
            <input
              type="password"
              value={retryPat}
              onChange={(e) => setRetryPat(e.target.value)}
              placeholder="Aone Code personal access token"
              autoComplete="off"
              className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500 font-mono"
            />
            <span className="text-[11px] text-gray-500">Required to retry — we don't store PATs across attempts.</span>
            {retryError && (
              <span className="text-[11px] text-red-600">{retryError}</span>
            )}
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {cancelArmed ? (
              <>
                <span className="text-[11px] text-red-700">
                  Drop the managed setup and use your own repo URL instead?
                </span>
                <button
                  type="button"
                  onClick={handleCancelManaged}
                  disabled={cancelBusy}
                  className="px-2 h-7 text-xs rounded bg-red-600 text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {cancelBusy ? "switching…" : "Confirm"}
                </button>
                <button
                  type="button"
                  onClick={() => { setCancelArmed(false); setCancelError(null) }}
                  disabled={cancelBusy}
                  className="px-2 h-7 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-50"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setCancelArmed(true)}
                disabled={retrying || cancelBusy}
                className="px-2 h-7 text-xs rounded border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Use my own repo instead…
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={retry}
            disabled={retrying || cancelBusy}
            className="px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
          >
            {retrying ? "retrying…" : "Retry"}
          </button>
        </div>
        {cancelError && <span className="text-[11px] text-red-600">{cancelError}</span>}
      </div>
    )
  }

  if (needsTokenToStart) {
    const start = async () => {
      if (retrying) return
      setRetryError(null)
      if (!retryPat.trim()) {
        setRetryError("Personal access token required")
        return
      }
      setRetrying(true)
      try {
        const r = await retryManagedRepo(retryPat.trim())
        if (!r.ok) setRetryError(r.error)
        else setRetryPat("")
        await onChange()
      } finally {
        setRetrying(false)
      }
    }
    return (
      <div className="flex flex-col gap-3">
        <div className="text-sm font-semibold text-gray-900">Finish personal repo setup</div>
        <div className="text-xs text-gray-600 leading-relaxed">
          Your account is activated. Paste an Aone Code personal access token to
          finish creating your personal repo — loopat uses it once to register an
          SSH key on your{" "}
          <a
            href="https://code.alibaba-inc.com/profile/account"
            target="_blank"
            rel="noreferrer"
            className="text-gray-900 underline hover:text-gray-700"
          >
            Aone Code account
          </a>{" "}
          and then discards it.
        </div>
        <div className="flex flex-col gap-1">
          <input
            type="password"
            value={retryPat}
            onChange={(e) => setRetryPat(e.target.value)}
            placeholder="Aone Code personal access token"
            autoComplete="off"
            className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500 font-mono"
          />
          <span className="text-[11px] text-gray-500">
            Not stored. The key stays on your account — delete it manually before
            deleting your loopat account.
          </span>
          {retryError && <span className="text-[11px] text-red-600">{retryError}</span>}
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {cancelArmed ? (
              <>
                <span className="text-[11px] text-red-700">
                  Skip managed setup and import your own repo?
                </span>
                <button
                  type="button"
                  onClick={handleCancelManaged}
                  disabled={cancelBusy}
                  className="px-2 h-7 text-xs rounded bg-red-600 text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {cancelBusy ? "switching…" : "Confirm"}
                </button>
                <button
                  type="button"
                  onClick={() => { setCancelArmed(false); setCancelError(null) }}
                  disabled={cancelBusy}
                  className="px-2 h-7 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-50"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setCancelArmed(true)}
                disabled={retrying || cancelBusy}
                className="px-2 h-7 text-xs rounded border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Use my own repo instead…
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={start}
            disabled={retrying || cancelBusy}
            className="px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
          >
            {retrying ? "starting…" : "Start provisioning"}
          </button>
        </div>
        {cancelError && <span className="text-[11px] text-red-600">{cancelError}</span>}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="text-sm font-semibold text-gray-900">Setting up your personal repo</div>
      <div className="text-xs text-gray-600 leading-relaxed">
        Loopat is creating an empty repo on the workspace's git provider,
        wiring the deploy key, and bootstrapping git-crypt.
      </div>
      <div className="text-xs text-gray-700 bg-gray-50 border border-gray-200 rounded p-2.5 flex items-center gap-2">
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-gray-400 animate-pulse" />
        <span>
          {managed.state === "queued"
            ? "Queued — worker will pick this up shortly…"
            : "Provisioning on the git provider…"}
        </span>
      </div>
    </div>
  )
}

/**
 * Opt-in entry to the managed flow from the manual deploy-key panel — for
 * users who registered without checking "let loopat create one for me" and
 * want to switch later. Calls retryManagedRepo() (which has no state guard
 * beyond "not already provisioning"), then bubbles a status refresh so the
 * parent re-routes to ManagedStatePanel.
 */
function SwitchToManagedCard({
  kind,
  requiresUserToken,
  onSwitched,
}: {
  kind: "antcode" | "github"
  requiresUserToken: boolean
  onSwitched: () => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const [pat, setPat] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const providerName = kind === "github" ? "GitHub" : "Aone Code"

  const start = async (token?: string) => {
    if (busy) return
    setError(null)
    setBusy(true)
    try {
      const r = await retryManagedRepo(token)
      if (!r.ok) {
        setError(r.error ?? "switch failed")
        return
      }
      setPat("")
      await onSwitched()
    } finally {
      setBusy(false)
    }
  }

  if (!expanded) {
    return (
      <div className="flex items-center justify-between gap-3 border border-gray-200 rounded p-2.5 bg-gray-50">
        <div className="text-xs text-gray-700 leading-relaxed">
          Let loopat create a fresh repo for you on <b>{providerName}</b> — empty
          repo + deploy key auto-wired.
        </div>
        <button
          type="button"
          onClick={() => {
            if (requiresUserToken) setExpanded(true)
            else start(undefined)
          }}
          disabled={busy}
          className="shrink-0 px-2.5 h-7 text-[11px] rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
        >
          {busy ? "starting…" : "Use managed setup"}
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5 bg-gray-50">
      <div className="text-xs text-gray-700 leading-relaxed">
        Loopat will create a fresh repo for you on <b>{providerName}</b>. Paste an
        Aone Code personal access token — used once to register an SSH key on
        your{" "}
        <a
          href="https://code.alibaba-inc.com/profile/account"
          target="_blank"
          rel="noreferrer"
          className="text-gray-900 underline hover:text-gray-700"
        >
          Aone Code account
        </a>{" "}
        and then discarded.
      </div>
      <input
        type="password"
        value={pat}
        onChange={(e) => setPat(e.target.value)}
        placeholder="Aone Code personal access token"
        autoComplete="off"
        className="w-full px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500 font-mono"
      />
      <span className="text-[11px] text-gray-500">
        Not stored. The key stays on your account — delete it manually before
        deleting your loopat account.
      </span>
      {error && <span className="text-[11px] text-red-600">{error}</span>}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => { setExpanded(false); setError(null); setPat("") }}
          disabled={busy}
          className="px-2.5 h-7 text-xs rounded border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => start(pat.trim())}
          disabled={busy || !pat.trim()}
          className="px-3 h-7 text-xs rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
        >
          {busy ? "starting…" : "Start"}
        </button>
      </div>
    </div>
  )
}

/**
 * Managed provisioning succeeded but the import (clone + git-crypt init)
 * never ran — usually because the user closed the wait panel during register.
 * One-click finish; reuses importPersonal() with no args since personalRepo
 * is already set on the user record server-side.
 */
function ManagedReadyPanel({
  repoUrl,
  onDone,
  setBackupKey,
}: {
  repoUrl: string
  onDone: () => Promise<void>
  setBackupKey: (key: string | null) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // notClean = remote already has git-crypt configured (typically: user
  // deleted vault locally but kept the remote, so re-importing requires
  // the saved git-crypt key). Falls through to a Recovery sub-card.
  const [notClean, setNotClean] = useState(false)
  const [cryptKey, setCryptKey] = useState("")

  const finish = async (key?: string) => {
    if (busy) return
    setError(null)
    setBusy(true)
    try {
      // Pass repoUrl explicitly: when a user switches into managed AFTER
      // pasting a manual URL at register, user.personalRepo on the server
      // still points at the old URL until provisioning overwrites it. Newer
      // provisioning does overwrite, but for already-stuck users in this
      // panel we force the right URL here so server-side setPersonalRepo
      // heals the record (see /api/personal/import line ~1348).
      const r = await importPersonal(repoUrl || undefined, key)
      if (!r.ok) {
        if (r.notClean) setNotClean(true)
        setError(r.error ?? "import failed")
        return
      }
      if (r.autoInitialized && r.cryptKey) {
        setBackupKey(r.cryptKey)
        return
      }
      await onDone()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="text-sm font-semibold text-gray-900">Finish managed repo setup</div>
      <div className="text-xs text-gray-600 leading-relaxed">
        Your repo{" "}
        <code className="text-[11px] bg-gray-100 px-1 py-0.5 rounded break-all">{repoUrl}</code>{" "}
        is ready and the deploy key is wired.{" "}
        {notClean
          ? "It already contains a git-crypt setup from a previous import — paste your saved git-crypt key below to re-import."
          : <>One more click clones it and runs <code className="bg-gray-100 px-1 rounded">git-crypt init</code>.</>}
      </div>
      {notClean && (
        <label className="flex flex-col gap-1">
          <span className="text-xs text-gray-700 font-medium">git-crypt key</span>
          <textarea
            value={cryptKey}
            onChange={(e) => setCryptKey(e.target.value)}
            rows={3}
            placeholder="base64 git-crypt key from your password manager"
            className="w-full px-2 py-1.5 text-[11px] font-mono border border-gray-300 rounded outline-none focus:border-gray-500 resize-none"
          />
          <span className="text-[11px] text-gray-500">
            Saved at "Back up your git-crypt key" when you first set this repo up.
            Lost it? Ask an admin to delete the managed repo so you can start fresh.
          </span>
        </label>
      )}
      {error && (
        <div className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1.5">
          {error}
        </div>
      )}
      <button
        type="button"
        onClick={() => finish(notClean ? cryptKey.trim() || undefined : undefined)}
        disabled={busy || (notClean && !cryptKey.trim())}
        className="self-end px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
      >
        {busy
          ? (notClean ? "unlocking…" : "initializing…")
          : (notClean ? "Unlock & import" : "Finish setup")}
      </button>
    </div>
  )
}
