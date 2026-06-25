import { useEffect, useState } from "react"
import {
  deletePersonalVault,
  exportPersonalCryptKey,
  getPersonalStatus,
  importPersonal,
  setupPersonalGithub,
  listPersonalRepos,
  pullPersonalVault,
  pushPersonalVault,
  type PersonalStatus,
} from "@/api"
import { ArrowUp, ArrowDown, AlertTriangle, Check, X } from "lucide-react"
import { useClipboard } from "@/lib/useClipboard"
import { useTranslation } from "react-i18next"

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
  const { t: i18nT } = useTranslation()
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
  const [step, setStep] = useState<"token" | "repo" | "confirm">("token")
  const [ghLogin, setGhLogin] = useState("")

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
        setError(r.error ?? i18nT("auto.components.dialog.PersonalRepoPanel.import_failed"))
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
          setGhError(i18nT("auto.components.dialog.PersonalRepoPanel.this_repo_already_has_a_loopat_vault_pa"))
        } else {
          setGhError(r.error ?? i18nT("auto.components.dialog.PersonalRepoPanel.setup_failed"))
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
        setGhError(res.error ?? i18nT("auto.components.dialog.PersonalRepoPanel.invalid_token"))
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
  const ghProviderLabel = ghProvider === "github" ? i18nT("auto.components.dialog.PersonalRepoPanel.github") : ghProvider
  const ghRepoExists = ghRepos.some((r) => r.name === ghRepoName.trim())
  const ghRepoWebUrl =
    ghLogin && ghRepoName.trim()
      ? `${(status?.gitHost?.baseUrl ?? "https://github.com").replace(/\/+$/, "")}/${ghLogin}/${ghRepoName.trim()}`
      : null

  if (loading) {
    return <div className="text-sm text-gray-400 py-8 text-center">loading…</div>
  }
  if (!status) {
    return <div className="text-sm text-red-600">{i18nT("auto.components.dialog.PersonalRepoPanel.failed_to_load_status")}</div>
  }

  // ── Backup screen (auto-init succeeded; force ack before closing) ──
  if (backupKey) {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-col items-center text-center gap-2 py-1">
          <div className="flex items-center justify-center w-10 h-10 rounded-full bg-emerald-100">
            <Check size={20} className="text-emerald-600" />
          </div>
          <div className="text-sm font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.your_personal_repo_is_ready")}</div>
        </div>
        <div className="text-sm font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.one_last_thing_back_up_your_git_crypt_ke")}</div>
        <div className="text-xs text-gray-600 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.the_symmetric_key_below_decrypts_everythin")}{" "}
          <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/vaults/</code>{i18nT("auto.components.dialog.PersonalRepoPanel.it_s_already_stored_on_this_host_but")}<b>{i18nT("auto.components.dialog.PersonalRepoPanel.save_your_own_copy")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.if_this_host_dies_and_you_don_t_have_it")}</div>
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
          <b>Suggested:</b>{i18nT("auto.components.dialog.PersonalRepoPanel.stash_this_in_your_password_manager_1pass")}</div>
        <div className="text-[11px] text-gray-500 leading-relaxed bg-gray-50 border border-gray-200 rounded p-2">
          <b>{i18nT("auto.components.dialog.PersonalRepoPanel.sharing_the_vault_across_loopat_accounts")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.when_this_personal_repo_is_bound_to_additi")}{" "}
          <code className="text-[11px] bg-white px-1 rounded">.loopat/vaults/</code>{i18nT("auto.components.dialog.PersonalRepoPanel.the_deploy_ssh_key_alone_only_grants_git")}</div>
        {ghRepoWebUrl && (
          <a
            href={ghRepoWebUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-blue-600 hover:underline break-all w-fit"
          >{i18nT("auto.components.dialog.PersonalRepoPanel.your_personal_repo")}{ghRepoWebUrl} ↗
          </a>
        )}
        <div className="text-[11px] text-emerald-700 leading-relaxed bg-emerald-50 border border-emerald-200 rounded p-2">
          <b>Next:</b>{i18nT("auto.components.dialog.PersonalRepoPanel.if_your_providers_need_api_keys_add_them")}{" "}
          <b>{i18nT("auto.components.dialog.PersonalRepoPanel.settings_providers")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.to_start_chatting")}</div>
        <label className="flex items-center gap-2 text-xs text-gray-700">
          <input
            type="checkbox"
            checked={backupAck}
            onChange={(e) => setBackupAck(e.target.checked)}
            className="accent-gray-900"
          />{i18nT("auto.components.dialog.PersonalRepoPanel.i_ve_saved_this_key_somewhere_safe")}</label>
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
        >{i18nT("auto.components.dialog.PersonalRepoPanel.done")}</button>
      </div>
    )
  }

  if (status.imported) {
    return <ImportedPanel status={status} />
  }

  if (!status.publicKey) {
    return (
      <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-2 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.no_deploy_key_available_the_server_is_pr")}{" "}
        <code className="text-[11px] bg-white px-1 rounded">openssh-client</code>{i18nT("auto.components.dialog.PersonalRepoPanel.install_it_and_reopen_this_panel")}</div>
    )
  }

  const steps = ["token", "repo", "confirm"] as const
  const stepIdx = steps.indexOf(step)

  return (
    <div className="flex flex-col gap-3">
      {/* wizard progress */}
      <div className="flex items-center gap-2 text-[11px] mb-1">
        {[
          { k: "token", label: i18nT("auto.components.dialog.PersonalRepoPanel.token") },
          { k: "repo", label: i18nT("auto.components.dialog.PersonalRepoPanel.repository") },
          { k: "confirm", label: i18nT("auto.components.dialog.PersonalRepoPanel.confirm") },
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
        <div className="text-sm text-gray-400 py-8 text-center">{i18nT("auto.components.dialog.PersonalRepoPanel.loading_your_repos")}</div>
      )}

      {/* ── Step 1: token ── */}
      {step === "token" && !initialToken && (
        <div className="flex flex-col gap-3">
          <div className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.paste_your")}{ghProviderLabel}{i18nT("auto.components.dialog.PersonalRepoPanel.token_loopat_will_list_your_repos_so_you")}</div>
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
              >{i18nT("auto.components.dialog.PersonalRepoPanel.where_do_i_get_a_token")}</a>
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
            {ghBusy ? i18nT("auto.components.dialog.PersonalRepoPanel.loading_repos") : i18nT("auto.components.dialog.PersonalRepoPanel.next")}
          </button>

          {ghProvider === "github" && (
          <>
          <div className="text-[11px] text-gray-400 text-center">{i18nT("auto.components.dialog.PersonalRepoPanel.or_set_up_a_deploy_key_manually")}</div>

      <div className="text-xs text-gray-600 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.three_steps")}<ol className="list-decimal pl-5 mt-1 space-y-1 text-gray-600">
          <li>{i18nT("auto.components.dialog.PersonalRepoPanel.create_a")}<b>{i18nT("auto.components.dialog.PersonalRepoPanel.fresh_empty")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.private_repo_no_readme_no")}{" "}
            <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/</code>).
          </li>
          <li>{i18nT("auto.components.dialog.PersonalRepoPanel.add_the_public_key_below_to_that_repo")}<ul className="list-disc pl-5 mt-1 space-y-1 text-gray-500">
              <li>
                <b className="text-gray-600">{i18nT("auto.components.dialog.PersonalRepoPanel.github")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.settings_deploy_keys_add_deploy_key")}{" "}
                <b>{i18nT("auto.components.dialog.PersonalRepoPanel.allow_write_access")}</b>.
              </li>
              <li>
                <b className="text-gray-600">{i18nT("auto.components.dialog.PersonalRepoPanel.code_alibaba_inc_com_internal")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.add_it_as_an_ssh_key_at")}{" "}
                <a
                  href="https://code.alibaba-inc.com/profile/keys"
                  target="_blank"
                  rel="noreferrer"
                  className="text-gray-700 underline hover:text-gray-900"
                >
                  code.alibaba-inc.com/profile/keys
                </a>{i18nT("auto.components.dialog.PersonalRepoPanel.aone_s_repo_level_deploy_keys_are_read_o")}</li>
            </ul>
          </li>
          <li>{i18nT("auto.components.dialog.PersonalRepoPanel.put_the_repo_url_here_and_continue")}</li>
        </ol>
        <div className="mt-2 text-[11px] text-gray-500">{i18nT("auto.components.dialog.PersonalRepoPanel.loopat_will_run")}<code className="bg-gray-100 px-1 rounded">{i18nT("auto.components.dialog.PersonalRepoPanel.git_crypt_init")}</code>{" "}{i18nT("auto.components.dialog.PersonalRepoPanel.inside_your_repo_for_you_and_push_the_encr")}</div>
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
        <span className="text-xs text-gray-700 font-medium">{i18nT("auto.components.dialog.PersonalRepoPanel.repo_url")}</span>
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
          <span>{i18nT("auto.components.dialog.PersonalRepoPanel.recovery_i_already_have_a_git_crypt_key_f")}</span>
          <span className="text-gray-400">{recoveryOpen ? "▾" : "▸"}</span>
        </button>
        {recoveryOpen && (
          <div className="px-2.5 pb-2.5 text-[11px] text-gray-600 leading-relaxed border-t border-gray-200">
            <p className="mt-2">{i18nT("auto.components.dialog.PersonalRepoPanel.use_this_if_you_re_re_importing_an_existin")}</p>
            <textarea
              value={cryptKey}
              onChange={(e) => setCryptKey(e.target.value)}
              rows={3}
              placeholder={i18nT("auto.components.dialog.PersonalRepoPanel.base64_git_crypt_key")}
              className="mt-2 w-full px-2 py-1.5 text-[11px] font-mono border border-gray-300 rounded outline-none focus:border-gray-500 resize-none"
            />
            <p className="mt-1 text-gray-500">{i18nT("auto.components.dialog.PersonalRepoPanel.paste_the_value_you_saved_from_back_up_yo")}{" "}
              <code className="bg-gray-100 px-1 rounded">{i18nT("auto.components.dialog.PersonalRepoPanel.git_crypt_export_key")}</code>{" "}{i18nT("auto.components.dialog.PersonalRepoPanel.if_you_originally_set_the_repo_up_by_hand")}</p>
          </div>
        )}
      </div>

      {exposedFiles.length > 0 && (
        <div className="text-xs bg-red-50 border border-red-300 rounded p-2.5 leading-relaxed">
          <div className="font-semibold text-red-700 mb-1">{i18nT("auto.components.dialog.PersonalRepoPanel.your_secrets_are_exposed")}</div>
          <div className="text-red-700 mb-1.5">{i18nT("auto.components.dialog.PersonalRepoPanel.the_following_files_appear_in_git_as")}<b>plaintext</b>{i18nT("auto.components.dialog.PersonalRepoPanel.anyone_with_repo_access_can_already_read")}</div>
          <ul className="font-mono text-[10.5px] text-red-800 bg-white/60 rounded p-1.5 max-h-24 overflow-auto">
            {exposedFiles.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
          <ol className="list-decimal pl-4 text-red-700 space-y-0.5 mt-2">
            <li>
              <b>{i18nT("auto.components.dialog.PersonalRepoPanel.rotate")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.the_leaked_secrets_immediately_the_old_o")}</li>
            <li>{i18nT("auto.components.dialog.PersonalRepoPanel.create_a_fresh_empty_repo_and_point_loopat")}</li>
          </ol>
        </div>
      )}

      {notClean && exposedFiles.length === 0 && (
        <div className="text-xs bg-amber-50 border border-amber-300 rounded p-2.5 leading-relaxed text-amber-800">
          <div className="font-semibold mb-0.5">{i18nT("auto.components.dialog.PersonalRepoPanel.this_repo_isn_t_a_clean_slate")}</div>
          <div>{error}</div>
          <div className="mt-1.5 text-amber-700">{i18nT("auto.components.dialog.PersonalRepoPanel.two_options_point_at_a_fresh_empty_repo")}<i>{i18nT("auto.components.dialog.PersonalRepoPanel.recovery")}</i>{i18nT("auto.components.dialog.PersonalRepoPanel.above_and_paste_the_crypt_key")}</div>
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
            : i18nT("auto.components.dialog.PersonalRepoPanel.continue")}
        </button>
      </div>
      </>
      )}
        </div>
      )}

      {/* ── Step 2: pick a repository ── */}
      {step === "repo" && (
        <div className="flex flex-col gap-3">
          <div className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.pick_one_of_your_repos_or_type_a_new_name")}</div>
          <div className="flex flex-col gap-1 max-h-52 overflow-auto border border-gray-200 rounded p-1">
            {ghRepos.length === 0 && (
              <div className="text-[11px] text-gray-400 px-2 py-4 text-center">{i18nT("auto.components.dialog.PersonalRepoPanel.no_existing_repos_found_type_a_name_belo")}</div>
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
            <span className="text-[11px] text-gray-500">{i18nT("auto.components.dialog.PersonalRepoPanel.or_type_a_new_repo_name")}</span>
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
                {ghRepoName.trim() ? (ghRepoExists ? i18nT("auto.components.dialog.PersonalRepoPanel.use_existing") : i18nT("auto.components.dialog.PersonalRepoPanel.will_create")) : ""}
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
            >{i18nT("auto.components.dialog.PersonalRepoPanel.back")}</button>
            <button
              type="button"
              onClick={() => {
                setGhError(null)
                setStep("confirm")
              }}
              disabled={!ghRepoName.trim()}
              className="flex-1 px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
            >{i18nT("auto.components.dialog.PersonalRepoPanel.next")}</button>
          </div>
        </div>
      )}

      {/* ── Step 3: confirm what's about to happen ── */}
      {step === "confirm" && (
        <div className="flex flex-col gap-3">
          <div className="border border-gray-200 rounded p-3 text-xs text-gray-700 leading-relaxed flex flex-col gap-2">
            {ghRepoExists ? (
              <>
                <div className="font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.use_existing_repo")}</div>
                <div>{i18nT("auto.components.dialog.PersonalRepoPanel.loopat_will_use_your_existing_repo")}{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">{ghRepoName.trim()}</code>{i18nT("auto.components.dialog.PersonalRepoPanel.and_create_a_git_crypt_encrypted")}{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/</code>{i18nT("auto.components.dialog.PersonalRepoPanel.vault_inside_it_the_repo_should_be_a_clea")}{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat</code>{i18nT("auto.components.dialog.PersonalRepoPanel.vault_you_ll_be_asked_for_its_git_crypt_ke")}</div>
              </>
            ) : (
              <>
                <div className="font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.create_new_repo")}</div>
                <div>{i18nT("auto.components.dialog.PersonalRepoPanel.loopat_will_create_a_new_private")}{ghProviderLabel}{i18nT("auto.components.dialog.PersonalRepoPanel.repo_named")}{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">{ghRepoName.trim()}</code>{i18nT("auto.components.dialog.PersonalRepoPanel.then_initialize_a_git_crypt_encrypted")}{" "}
                  <code className="text-[11px] bg-gray-100 px-1 rounded">.loopat/</code>{i18nT("auto.components.dialog.PersonalRepoPanel.vault_and_push_it_your_secrets_stay_encry")}</div>
              </>
            )}
            <div className="text-[11px] text-gray-500">{i18nT("auto.components.dialog.PersonalRepoPanel.you_ll_get_a_one_time_git_crypt_key_to_bac")}</div>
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
              placeholder={i18nT("auto.components.dialog.PersonalRepoPanel.git_crypt_key_this_repo_already_has_a_l")}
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
            >{i18nT("auto.components.dialog.PersonalRepoPanel.back")}</button>
            <button
              type="button"
              onClick={submitGithub}
              disabled={ghBusy}
              className="flex-1 px-3 h-9 text-sm rounded bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-50"
            >
              {ghBusy ? i18nT("auto.components.dialog.PersonalRepoPanel.setting_up") : ghRepoExists ? i18nT("auto.components.dialog.PersonalRepoPanel.use_this_repo") : i18nT("auto.components.dialog.PersonalRepoPanel.create_set_up")}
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
  const { t: i18nT } = useTranslation()
  type Action = null | "export" | "delete" | "pull" | "push" | "showkey"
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

  return (
    <div className="flex flex-col gap-3">
      <div className="text-sm text-gray-700">{i18nT("auto.components.dialog.PersonalRepoPanel.imported")}{" "}
        <code className="text-[11px] bg-gray-100 px-1 py-0.5 rounded">
          {status.personalRepo ?? i18nT("auto.components.dialog.PersonalRepoPanel.unknown_remote")}
        </code>
        .
      </div>
      <div className="text-[11px] text-gray-400 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.sync_your_personal_vault_with_the_remote_r")}</div>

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
        />
      ) : action === "push" ? (
        <PullPushResultFlow
          type="push"
          result={pushResult}
          onDone={() => setAction(null)}
          onRetry={handlePush}
          onPullAndRetry={handlePullThenPush}
        />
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
              <ArrowDown size={12} />{i18nT("auto.components.dialog.PersonalRepoPanel.pull")}</button>
            <button
              type="button"
              onClick={handlePush}
              className="flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
            >
              <ArrowUp size={12} />{i18nT("auto.components.dialog.PersonalRepoPanel.push")}</button>
          </div>
          {(status.vaultKeys?.length ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => setAction("showkey")}
              className="w-full text-left px-2.5 py-1.5 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
            >{i18nT("auto.components.dialog.PersonalRepoPanel.show_vault_ssh_keys_for_team_repos")}</button>
          )}
          <button
            type="button"
            onClick={() => setAction("export")}
            className="w-full text-left px-2.5 py-1.5 text-[11px] text-gray-700 border border-gray-200 rounded hover:bg-gray-50"
          >{i18nT("auto.components.dialog.PersonalRepoPanel.show_export_git_crypt_key_requires_pass")}</button>
          <button
            type="button"
            onClick={() => setAction("delete")}
            className="w-full text-left px-2.5 py-1.5 text-[11px] text-red-700 border border-red-200 rounded hover:bg-red-50"
          >{i18nT("auto.components.dialog.PersonalRepoPanel.delete_personal_vault_requires_password")}</button>
        </div>
      )}
    </div>
  )
}

function ForcePullButton({ onRetry }: { onRetry: () => void }) {
  const { t: i18nT } = useTranslation()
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
      <button disabled className="flex-1 px-3 h-8 text-sm rounded bg-red-700 text-white opacity-50">{i18nT("auto.components.dialog.PersonalRepoPanel.force_pulling")}</button>
    )
  }

  if (confirming) {
    return (
      <div className="flex gap-2">
        <button
          onClick={handleForcePull}
          className="flex-1 px-3 h-8 text-sm rounded bg-red-700 text-white hover:bg-red-800"
        >{i18nT("auto.components.dialog.PersonalRepoPanel.confirm_discard_all_local_changes")}</button>
        <button
          onClick={() => setConfirming(false)}
          className="px-3 h-8 text-sm rounded border border-gray-200 text-gray-600 hover:bg-gray-100"
        >{i18nT("auto.components.dialog.PersonalRepoPanel.cancel")}</button>
      </div>
    )
  }

  return (
    <div className="flex gap-2">
      <button
        onClick={() => setConfirming(true)}
        className="flex-1 px-3 h-8 text-sm rounded bg-amber-600 text-white hover:bg-amber-700"
      >{i18nT("auto.components.dialog.PersonalRepoPanel.discard_changes_force_pull")}</button>
      <button
        onClick={onRetry}
        className="px-3 h-8 text-sm rounded bg-red-700 text-white hover:bg-red-800"
      >{i18nT("auto.components.dialog.PersonalRepoPanel.retry")}</button>
    </div>
  )
}

function PullPushResultFlow({
  type,
  result,
  onDone,
  onRetry,
  onPullAndRetry,
}: {
  type: "pull" | "push"
  result: { ok: boolean; error?: string; conflict?: boolean; files?: string[]; conflicts?: string[]; needsStash?: boolean; needsPull?: boolean; message?: string } | null
  onDone: () => void
  onRetry: () => void
  onPullAndRetry?: () => void
}) {
  const { t: i18nT } = useTranslation()
  const [showConflicts, setShowConflicts] = useState(false)

  if (!result) {
    return (
      <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
        <div className="text-xs font-semibold text-gray-900">
          {type === "pull" ? i18nT("auto.components.dialog.PersonalRepoPanel.pulling_from_remote") : i18nT("auto.components.dialog.PersonalRepoPanel.pushing_to_remote")}
        </div>
      </div>
    )
  }

  if (result.ok) {
    return (
      <div className="flex flex-col gap-2 border border-emerald-200 bg-emerald-50 rounded p-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold text-emerald-800">
          <Check size={14} />
          {type === "pull" ? i18nT("auto.components.dialog.PersonalRepoPanel.pulled_successfully") : i18nT("auto.components.dialog.PersonalRepoPanel.pushed_successfully")}
        </div>
        <div className="text-xs text-emerald-700 leading-relaxed">
          {type === "pull"
            ? i18nT("auto.components.dialog.PersonalRepoPanel.your_local_vault_is_now_up_to_date_with_th")
            : i18nT("auto.components.dialog.PersonalRepoPanel.your_changes_have_been_pushed_to_the_remot")}
        </div>
        <button
          type="button"
          onClick={onDone}
          className="self-end px-3 h-8 text-sm rounded bg-emerald-700 text-white hover:bg-emerald-800"
        >{i18nT("auto.components.dialog.PersonalRepoPanel.done")}</button>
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
        {hasConflict ? i18nT("auto.components.dialog.PersonalRepoPanel.held_back_conflicts_with_remote") : type === "pull" ? i18nT("auto.components.dialog.PersonalRepoPanel.pull_failed") : i18nT("auto.components.dialog.PersonalRepoPanel.push_failed")}
      </div>

      {hasConflict && (
        <>
          <div className="text-xs text-red-800 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.your_change_conflicts_with_the_remote_so")}<b>{i18nT("auto.components.dialog.PersonalRepoPanel.kept_not_lost")}</b>{i18nT("auto.components.dialog.PersonalRepoPanel.either_take_the_remote_discard_this_edi")}</div>
          <button
            type="button"
            onClick={() => setShowConflicts(!showConflicts)}
            className="text-left text-[11px] text-red-700 underline"
          >
            {showConflicts ? i18nT("auto.components.dialog.PersonalRepoPanel.hide") : i18nT("auto.components.dialog.PersonalRepoPanel.show")}{i18nT("auto.components.dialog.PersonalRepoPanel.conflicting_files")}{result.files!.length})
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
        <div className="text-xs text-red-800 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.remote_moved_again_while_pushing_just_try")}</div>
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
            >{i18nT("auto.components.dialog.PersonalRepoPanel.retry")}</button>
          )}
          <button
            type="button"
            onClick={onDone}
            className="px-3 h-8 text-sm rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
          >{i18nT("auto.components.dialog.PersonalRepoPanel.close")}</button>
        </div>
      </div>
    </div>
  )
}

/** Reveal the personal repo's SSH *public* (deploy) key for re-pasting into the
 *  git host. The public key is non-secret — no password gate, unlike the
 *  git-crypt private key export. */
function ShowPublicKeyFlow({ vaultKeys, onDone }: { vaultKeys: { vault: string; publicKey: string }[]; onDone: () => void }) {
  const { t: i18nT } = useTranslation()
  const [copied, setCopied] = useState<string | null>(null)
  const copy = async (vault: string, pub: string) => {
    if (await copyText(pub)) {
      setCopied(vault)
      setTimeout(() => setCopied(null), 1500)
    }
  }
  return (
    <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
      <div className="text-xs font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.vault_ssh_keys_for_team_repos")}</div>
      <div className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.register_these_on_the_git_host_that_hosts")}<b>team</b>{i18nT("auto.components.dialog.PersonalRepoPanel.repos_knowledge_notes_repos_a_loop")}<i>personal</i>{i18nT("auto.components.dialog.PersonalRepoPanel.repo_only")}</div>
      {vaultKeys.length === 0 && <div className="text-[11px] text-gray-400">{i18nT("auto.components.dialog.PersonalRepoPanel.no_vault_keys_yet")}</div>}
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
      >{i18nT("auto.components.dialog.PersonalRepoPanel.close")}</button>
    </div>
  )
}

function ExportKeyFlow({ onDone }: { onDone: () => void }) {
  const { t: i18nT } = useTranslation()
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
        <div className="text-xs font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.git_crypt_key")}</div>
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
        <div className="text-[11px] text-gray-500 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.treat_it_like_a_password_anyone_with_thi")}<code className="bg-gray-100 px-1 rounded">.loopat/vaults/</code>.
        </div>
        <button
          type="button"
          onClick={onDone}
          className="self-end px-3 h-8 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >{i18nT("auto.components.dialog.PersonalRepoPanel.close")}</button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
      <div className="text-xs font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.confirm_password_to_reveal_the_key")}</div>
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
          {busy ? "verifying…" : i18nT("auto.components.dialog.PersonalRepoPanel.reveal")}
        </button>
        <button
          type="button"
          onClick={onDone}
          disabled={busy}
          className="px-3 h-8 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >{i18nT("auto.components.dialog.PersonalRepoPanel.cancel")}</button>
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
  const { t: i18nT } = useTranslation()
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
        setError(r.error ?? i18nT("auto.components.dialog.PersonalRepoPanel.wrong_password"))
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
      setError(r.error ?? i18nT("auto.components.dialog.PersonalRepoPanel.delete_failed"))
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <div className="flex flex-col gap-2 border border-gray-200 rounded p-2.5">
        <div className="text-sm font-semibold text-gray-900">{i18nT("auto.components.dialog.PersonalRepoPanel.vault_deleted")}</div>
        <div className="text-xs text-gray-600 leading-relaxed">
          {done.dataLost ? (
            <span className="text-red-700">{i18nT("auto.components.dialog.PersonalRepoPanel.unsynced_changes_were_discarded_the_vault")}</span>
          ) : done.synced ? (
            i18nT("auto.components.dialog.PersonalRepoPanel.synced_to_remote_and_deleted_you_can_re_i")
          ) : (
            i18nT("auto.components.dialog.PersonalRepoPanel.vault_deleted_you_can_re_import_any_time")
          )}
        </div>
        <button
          type="button"
          onClick={reload}
          className="self-end px-3 h-8 text-sm rounded bg-gray-900 text-white hover:bg-gray-700"
        >{i18nT("auto.components.dialog.PersonalRepoPanel.done")}</button>
      </div>
    )
  }

  if (dataLoss) {
    const allAcked = ack1 && ack2 && ack3
    return (
      <div className="flex flex-col gap-2 border border-red-300 bg-red-50 rounded p-2.5">
        <div className="text-sm font-semibold text-red-800">{i18nT("auto.components.dialog.PersonalRepoPanel.sync_failed_data_will_be_lost")}</div>
        <div className="text-xs text-red-800 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.loopat_couldn_t_push_your_local_changes_to")}{(dataLoss.uncommitted ?? 0) > 0 && (
            <span> {dataLoss.uncommitted}{i18nT("auto.components.dialog.PersonalRepoPanel.uncommitted_file_s")}</span>
          )}
          {(dataLoss.unpushed ?? 0) > 0 && (
            <span> {dataLoss.unpushed}{i18nT("auto.components.dialog.PersonalRepoPanel.unpushed_commit_s")}</span>
          )}
          {dataLoss.hasRemote === false && (
            <span>{i18nT("auto.components.dialog.PersonalRepoPanel.no_remote_is_configured_on_this_vault")}</span>
          )}
        </div>
        <pre className="text-[10.5px] text-red-900 bg-white/60 border border-red-200 rounded p-1.5 overflow-auto max-h-24">
          {dataLoss.syncError}
        </pre>
        <div className="text-xs text-red-800 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.continuing_now_will_permanently_delete_the")}</div>
        <div className="flex flex-col gap-1 mt-1 text-xs text-red-900">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={ack1}
              onChange={(e) => setAck1(e.target.checked)}
              className="mt-0.5 accent-red-700"
            />
            <span>{i18nT("auto.components.dialog.PersonalRepoPanel.i_understand_the_unsynced_changes_will_be")}</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={ack2}
              onChange={(e) => setAck2(e.target.checked)}
              className="mt-0.5 accent-red-700"
            />
            <span>{i18nT("auto.components.dialog.PersonalRepoPanel.i_cannot_recover_them_from_this_host_after")}</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={ack3}
              onChange={(e) => setAck3(e.target.checked)}
              className="mt-0.5 accent-red-700"
            />
            <span>{i18nT("auto.components.dialog.PersonalRepoPanel.i_still_want_to_delete_the_vault_now")}</span>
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
            {busy ? "deleting…" : i18nT("auto.components.dialog.PersonalRepoPanel.delete_anyway")}
          </button>
          <button
            type="button"
            onClick={onDone}
            disabled={busy}
            className="px-3 h-8 text-sm rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
          >{i18nT("auto.components.dialog.PersonalRepoPanel.cancel")}</button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2 border border-red-200 rounded p-2.5">
      <div className="text-xs font-semibold text-red-800">{i18nT("auto.components.dialog.PersonalRepoPanel.delete_personal_vault")}</div>
      <div className="text-[11px] text-gray-600 leading-relaxed">{i18nT("auto.components.dialog.PersonalRepoPanel.removes")}<code className="bg-gray-100 px-1 rounded">personal/{status.userId}/</code>{" "}{i18nT("auto.components.dialog.PersonalRepoPanel.on_this_host_and_forgets_the_git_crypt_key")}{" "}
        <code className="bg-gray-100 px-1 rounded">{status.personalRepo ?? "remote"}</code>{" "}{i18nT("auto.components.dialog.PersonalRepoPanel.first_your_remote_repo_itself_is_not_touc")}</div>
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) submit(false)
        }}
        placeholder={i18nT("auto.components.dialog.PersonalRepoPanel.confirm_password")}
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
          {busy ? "working…" : i18nT("auto.components.dialog.PersonalRepoPanel.sync_delete")}
        </button>
        <button
          type="button"
          onClick={onDone}
          disabled={busy}
          className="px-3 h-8 text-sm rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >{i18nT("auto.components.dialog.PersonalRepoPanel.cancel")}</button>
      </div>
    </div>
  )
}
