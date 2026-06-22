import { useState, useEffect } from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { getServeConfig, checkAliasAvailable, getAvailablePort, checkPortAvailable, getCurrentSharePort, type LoopMeta, type ServeConfig } from "../api"
import { Globe, Copy, Check, AlertCircle, Shuffle, RefreshCw } from "lucide-react"
import { useClipboard } from "@/lib/useClipboard"
import { useTranslation } from "react-i18next"

type ShareMode = "static" | "port" | "direct" | "ephemeral"
type TabKey = "standard" | "direct" | "ephemeral"

function initialTab(loop: LoopMeta): TabKey {
  if (loop.shareMode === "ephemeral") return "ephemeral"
  if (loop.shareExternalPort) return "direct"
  return "standard"
}

export function ShareArtifactDialog({ loop, open, onClose, onSaved }: { loop: LoopMeta; open: boolean; onClose: () => void; onSaved?: () => Promise<any> | void }) {
  const { t: i18nT } = useTranslation()
  const [sc, setSc] = useState<ServeConfig | null>(null)
  const [enabled, setEnabled] = useState(loop.shareEnabled ?? false)
  const [mode, setMode] = useState<ShareMode>(
    loop.shareMode === "ephemeral" ? "ephemeral" :
      loop.shareExternalPort ? "direct" :
        (loop.shareMode ?? "static") as ShareMode
  )
  const [alias, setAlias] = useState(loop.shareAlias ?? "")
  const [port, setPort] = useState(loop.sharePort ?? 3000)
  const [externalPort, setExternalPort] = useState(loop.shareExternalPort ?? 10000)
  const [protocol, setProtocol] = useState<"tcp" | "udp" | "static">((loop.shareProtocol as any) ?? "tcp")
  const [aliasAvailable, setAliasAvailable] = useState<boolean | null>(null)
  const [aliasMsg, setAliasMsg] = useState("")
  const { copied, copy: copyUrl } = useClipboard()
  const [saving, setSaving] = useState(false)
  const [idConflict, setIdConflict] = useState(false)
  const [portError, setPortError] = useState("")
  const [portChecking, setPortChecking] = useState(false)
  const [savedMsg, setSavedMsg] = useState("")
  const [error, setError] = useState("")
  const [tab, setTab] = useState<TabKey>(initialTab(loop))
  // Ephemeral live port (polled while dialog is open + ephemeral tab active).
  const [ephLivePort, setEphLivePort] = useState<number | null>(null)

  const shortId = loop.id.slice(0, 8)
  const standardEnabled = !!(sc && sc.serveEnabled)
  const directEnabled = !!(sc && sc.serveDynamicEnabled)
  const ephEnabled = !!(sc && sc.serveEphemeralEnabled)
  const enabledTabsCount = [standardEnabled, directEnabled, ephEnabled].filter(Boolean).length
  const showTabs = enabledTabsCount > 1
  const standardOnly = standardEnabled && !directEnabled && !ephEnabled
  const directOnly = !standardEnabled && directEnabled && !ephEnabled
  const ephOnly = !standardEnabled && !directEnabled && ephEnabled
  const bothOn = standardEnabled && directEnabled  // legacy alias kept for the existing standard/direct tab rendering

  useEffect(() => {
    if (open) {
      getServeConfig().then(setSc)
      setEnabled(loop.shareEnabled ?? false)
      setMode(
        loop.shareMode === "ephemeral" ? "ephemeral" :
          loop.shareExternalPort ? "direct" :
            (loop.shareMode ?? "static") as ShareMode
      )
      setAlias(loop.shareAlias ?? "")
      setPort(loop.sharePort ?? 3000)
      setExternalPort(loop.shareExternalPort ?? 10000)
      setProtocol(loop.shareProtocol ?? "tcp")
      setTab(initialTab(loop))
      setAliasAvailable(null)
      setAliasMsg("")
      setPortError("")
      setEphLivePort(null)
    }
  }, [open, loop])

  // Poll the loop's current host port while the dialog is open and the
  // ephemeral tab is active. Loop restart picks a new port; this loop
  // reflects that without the user manually reloading.
  useEffect(() => {
    if (!open) return
    const isEphTab = ephOnly || (showTabs && tab === "ephemeral")
    if (!isEphTab) return
    if (!loop.shareEnabled || loop.shareMode !== "ephemeral") return
    let stopped = false
    const tick = async () => {
      const r = await getCurrentSharePort(loop.id)
      if (!stopped) setEphLivePort(r.port)
    }
    tick()
    const h = setInterval(tick, 3000)
    return () => { stopped = true; clearInterval(h) }
  }, [open, tab, ephOnly, showTabs, loop.id, loop.shareEnabled, loop.shareMode])

  // Auto-pick port after serve config loads. Only for fresh loops that
  // have never had share enabled — if the user already saved a config
  // (any mode), leave it alone.
  useEffect(() => {
    if (!open || !sc) return
    if (!sc.serveDynamicEnabled) return
    if (loop.shareEnabled && loop.shareExternalPort) return // already configured
    if (!loop.shareEnabled && !loop.shareExternalPort) {
      getAvailablePort().then((r) => {
        if (r.port) setExternalPort(r.port)
      })
    }
  }, [open, sc, loop.shareEnabled, loop.shareExternalPort])

  useEffect(() => {
    if (!open) return
    checkAliasAvailable(shortId, loop.id).then((r) => {
      if (!r.available) { setIdConflict(true); setAliasMsg(`ID "${shortId}" is already in use. Please set an alias.`) }
      else setIdConflict(false)
    })
  }, [open, shortId, loop.id])

  useEffect(() => {
    if (!alias || !open) { setAliasAvailable(null); setAliasMsg(""); return }
    const t = setTimeout(async () => {
      const r = await checkAliasAvailable(alias, loop.id)
      setAliasAvailable(r.available); setAliasMsg(r.reason ?? "")
    }, 300)
    return () => clearTimeout(t)
  }, [alias, open, loop.id])

  // URL building
  const shareHost = mode === "port" ? `${alias || shortId}-${port}` : (alias || shortId)
  const protocolPrefix = sc?.https ? "https" : "http"
  const portSuffix = sc?.withPort ? `:${sc.displayPort}` : ""
  const subdomainUrl = sc?.baseUrl ? `${protocolPrefix}://${shareHost}${sc.baseUrl}${portSuffix}/` : ""

  const dynHost = sc?.serveDynamicDomain || sc?.ip || "<host-ip>"
  const directUrl = protocol === "static"
    ? `http://${dynHost}:${externalPort}`
    : `tcp://${dynHost}:${externalPort}`

  const ephHost = sc?.serveEphemeralDomain || sc?.ip || "<host-ip>"
  const ephProtoPrefix = protocol === "udp" ? "udp" : "tcp"
  const ephUrl = ephLivePort
    ? `${ephProtoPrefix}://${ephHost}:${ephLivePort}`
    : "(no active port — save & wait for container restart)"

  const isDirectTab = directOnly || (showTabs && tab === "direct" && directEnabled && !ephOnly)
  const isEphTab = ephOnly || (showTabs && tab === "ephemeral")
  const shareUrl = isEphTab ? ephUrl : isDirectTab ? directUrl : subdomainUrl

  // Validate external port availability (debounced)
  useEffect(() => {
    if (!open || !isDirectTab) return
    const t = setTimeout(async () => {
      setPortChecking(true)
      const r = await checkPortAvailable(externalPort, loop.id)
      setPortChecking(false)
      if (!r.available) setPortError(r.reason ?? "Port unavailable")
      else setPortError("")
    }, 400)
    return () => clearTimeout(t)
  }, [externalPort, open, mode, loop.id])

  const handleSave = async () => {
    setSaving(true)
    // Final port check on save (direct tab only — ephemeral kernel-picks,
    // standard doesn't need it).
    if (isDirectTab) {
      const r = await checkPortAvailable(externalPort, loop.id)
      if (!r.available) {
        setPortError(r.reason ?? "Port unavailable")
        setSaving(false)
        return
      }
    }
    const patch: Record<string, any> = { shareEnabled: enabled }
    if (enabled) {
      if (isEphTab) {
        // Ephemeral: only need sharePort (internal) + protocol; host port
        // is assigned by kernel on container start.
        patch.shareMode = "ephemeral"
        patch.sharePort = port
        patch.shareProtocol = protocol === "static" ? "tcp" : protocol
        patch.shareAlias = undefined
        patch.shareExternalPort = undefined
      } else if (isDirectTab) {
        patch.shareMode = "port"
        patch.sharePort = port
        patch.shareExternalPort = externalPort
        patch.shareProtocol = protocol
        patch.shareAlias = undefined
      } else {
        patch.shareMode = mode
        patch.shareAlias = alias.trim() || undefined
        if (mode === "port") patch.sharePort = port
        patch.shareExternalPort = undefined
        patch.shareProtocol = undefined
      }
    } else {
      patch.shareMode = undefined; patch.shareAlias = undefined; patch.sharePort = undefined
      // Keep shareExternalPort and shareProtocol — restoring on re-enable
    }
    const r = await fetch(`/api/loops/${loop.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch),
    })
    setSaving(false)
    if (r.ok) {
      setSavedMsg("Saved")
      await onSaved?.()
      setTimeout(() => { setSavedMsg(""); onClose() }, 800)
    } else {
      try { const j = await r.json(); setError(j.error ?? `Save failed (${r.status})`) }
      catch { setError(`Save failed (${r.status})`) }
    }
  }

  const canSave =
    !saving && !portError && !portChecking &&
    (isEphTab
      ? (port >= 1 && port <= 65535)
      : (
          (!isDirectTab || (externalPort >= 1024)) &&
          (!isDirectTab || (port >= 1 || protocol === "static")) &&
          (isDirectTab || mode !== "port" || (!idConflict || alias.trim().length > 0)) &&
          (isDirectTab || mode !== "port" || (port >= 1024))
        ))

  if (!sc) return null

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-md bg-white max-h-[85vh] overflow-y-auto overflow-x-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <Globe size={16} />{i18nT("auto.components.ShareArtifactDialog.share_artifact")}</DialogTitle>
          <DialogDescription className="sr-only">{i18nT("auto.components.ShareArtifactDialog.share_this_artifact_via_a_public_url")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-[13px]">
          {/* Enable toggle */}
          <div className="flex items-center justify-between">
            <span className="text-sm text-gray-700">{i18nT("auto.components.ShareArtifactDialog.enable_sharing")}</span>
            <button
              onClick={() => setEnabled(!enabled)}
              className={`w-10 h-5 rounded-full transition-colors ${enabled ? "bg-blue-600" : "bg-gray-300"}`}
            >
              <div className={`w-4 h-4 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-5" : "translate-x-0.5"}`} />
            </button>
          </div>

          {enabled && (
            <>
              {/* Tabs when more than one serve mode is enabled in workspace config */}
              {showTabs && (
                <div className="flex gap-1.5 border-b border-gray-200 pb-2">
                  {standardEnabled && (
                    <button onClick={() => { setTab("standard"); setMode("static") }}
                      className={`px-3 py-1 text-xs rounded-t ${tab === "standard" ? "bg-blue-50 text-blue-700 font-medium" : "text-gray-500 hover:text-gray-700"}`}>{i18nT("auto.components.ShareArtifactDialog.subdomain")}</button>
                  )}
                  {directEnabled && (
                    <button onClick={() => { setTab("direct"); setMode("direct") }}
                      className={`px-3 py-1 text-xs rounded-t ${tab === "direct" ? "bg-blue-50 text-blue-700 font-medium" : "text-gray-500 hover:text-gray-700"}`}>{i18nT("auto.components.ShareArtifactDialog.direct_port")}</button>
                  )}
                  {ephEnabled && (
                    <button onClick={() => { setTab("ephemeral"); setMode("ephemeral") }}
                      className={`px-3 py-1 text-xs rounded-t ${tab === "ephemeral" ? "bg-blue-50 text-blue-700 font-medium" : "text-gray-500 hover:text-gray-700"}`}>{i18nT("auto.components.ShareArtifactDialog.ephemeral")}</button>
                  )}
                </div>
              )}

              {/* ── Standard (subdomain) modes ── */}
              {(standardOnly || (showTabs && tab === "standard")) && (
                <>
                  <div>
                    <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.share_mode")}</label>
                    <div className="grid grid-cols-2 gap-1.5 mt-1">
                      <button onClick={() => setMode("static")}
                        className={`px-2 py-1.5 text-xs rounded border ${mode === "static" ? "bg-blue-50 border-blue-300 text-blue-700" : "border-gray-200 text-gray-600"}`}>{i18nT("auto.components.ShareArtifactDialog.static_files")}</button>
                      <button onClick={() => setMode("port")}
                        className={`px-2 py-1.5 text-xs rounded border ${mode === "port" ? "bg-blue-50 border-blue-300 text-blue-700" : "border-gray-200 text-gray-600"}`}>{i18nT("auto.components.ShareArtifactDialog.port_proxy")}</button>
                    </div>
                  </div>

                  <div>
                    <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.alias")}{idConflict ? <span className="text-red-500">(required)</span> : "(optional)"}
                    </label>
                    <input value={alias}
                      onChange={(e) => setAlias(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
                      className={`w-full mt-1 px-2 py-1.5 text-sm border rounded outline-none focus:border-gray-300 ${idConflict ? "border-red-300 bg-red-50" : "border-gray-200"}`}
                      placeholder={idConflict ? i18nT("auto.components.ShareArtifactDialog.set_an_alias_to_resolve_conflict") : "my-project"} />
                    {idConflict && <span className="text-[11px] text-red-500 mt-0.5 flex items-center gap-1"><AlertCircle size={11} /> {aliasMsg || `ID "${shortId}" is already in use`}</span>}
                    {!idConflict && aliasAvailable === true && <span className="text-[11px] text-emerald-600 mt-0.5">{i18nT("auto.components.ShareArtifactDialog.available")}</span>}
                    {!idConflict && aliasAvailable === false && <span className="text-[11px] text-red-500 mt-0.5 flex items-center gap-1"><AlertCircle size={11} /> {aliasMsg || i18nT("auto.components.ShareArtifactDialog.already_in_use")}</span>}
                  </div>

                  {mode === "port" && (
                    <div>
                      <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.port_1024_65535")}</label>
                      <input type="number" min={1024} max={65535} value={port}
                        onChange={(e) => setPort(parseInt(e.target.value, 10) || 3000)}
                        className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-200 rounded outline-none focus:border-gray-300" />
                    </div>
                  )}
                </>
              )}

              {/* ── Ephemeral Port mode ── */}
              {isEphTab && (
                <>
                  <div>
                    <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.container_port")}</label>
                    <input type="number" min={1} max={65535} value={port}
                      onChange={(e) => setPort(parseInt(e.target.value, 10) || 3000)}
                      className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-200 rounded outline-none focus:border-gray-300" />
                    <p className="text-[10px] text-gray-400 mt-0.5">{i18nT("auto.components.ShareArtifactDialog.the_port_your_app_listens_on_inside_the_sa")}</p>
                  </div>

                  <div>
                    <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.protocol")}</label>
                    <div className="flex gap-1.5 mt-1">
                      <button onClick={() => setProtocol("tcp")}
                        className={`flex-1 px-2 py-1.5 text-xs rounded border ${protocol === "tcp" ? "bg-blue-50 border-blue-300 text-blue-700" : "border-gray-200 text-gray-600"}`}>{i18nT("auto.components.ShareArtifactDialog.tcp")}</button>
                      <button onClick={() => setProtocol("udp")}
                        className={`flex-1 px-2 py-1.5 text-xs rounded border ${protocol === "udp" ? "bg-blue-50 border-blue-300 text-blue-700" : "border-gray-200 text-gray-600"}`}>{i18nT("auto.components.ShareArtifactDialog.udp")}</button>
                    </div>
                  </div>

                  <div>
                    <label className="text-[11px] text-gray-500 uppercase tracking-wider flex items-center gap-1.5">{i18nT("auto.components.ShareArtifactDialog.current_host_port")}<RefreshCw size={10} className="text-gray-300" />
                    </label>
                    <div className="mt-1 px-2 py-1.5 text-sm bg-gray-50 rounded text-gray-700">
                      {ephLivePort != null ? (
                        <span className="font-mono">{ephLivePort}</span>
                      ) : (
                        <span className="text-gray-400 text-xs">
                          {loop.shareEnabled && loop.shareMode === "ephemeral"
                            ? i18nT("auto.components.ShareArtifactDialog.container_starting_not_running")
                            : i18nT("auto.components.ShareArtifactDialog.save_to_start_port_assigned_by_kernel_o")}
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] text-amber-600 mt-1 flex items-center gap-1">
                      <AlertCircle size={10} />{i18nT("auto.components.ShareArtifactDialog.changes_on_every_loop_restart_saving_also")}</p>
                  </div>
                </>
              )}

              {/* ── Direct Port mode ── */}
              {(directOnly || (showTabs && tab === "direct" && !isEphTab)) && (
                <>
                  <div>
                    <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.external_port")}</label>
                    <div className="flex gap-1.5 mt-1">
                      <input type="number" min={1024} max={65535} value={externalPort}
                        onChange={(e) => setExternalPort(parseInt(e.target.value, 10) || 10000)}
                        className="flex-1 px-2 py-1.5 text-sm border border-gray-200 rounded outline-none focus:border-gray-300" placeholder="10000" />
                      <button
                        onClick={async () => {
                          const r = await getAvailablePort()
                          if (r.port) setExternalPort(r.port)
                        }}
                        className="px-2 py-1.5 rounded border border-gray-200 hover:bg-gray-100 text-gray-500"
                        title={i18nT("auto.components.ShareArtifactDialog.pick_a_random_available_port")}
                      >
                        <Shuffle size={14} />
                      </button>
                    </div>
                    <p className="text-[10px] text-gray-400 mt-0.5">{i18nT("auto.components.ShareArtifactDialog.the_public_port_clients_connect_to")}</p>
                    {portChecking && <span className="text-[11px] text-gray-400 mt-0.5">{i18nT("auto.components.ShareArtifactDialog.checking_availability")}</span>}
                    {portError && <span className="text-[11px] text-red-500 mt-0.5 flex items-center gap-1"><AlertCircle size={11} /> {portError}</span>}
                    {!portChecking && !portError && <span className="text-[11px] text-emerald-600 mt-0.5">{i18nT("auto.components.ShareArtifactDialog.available")}</span>}
                  </div>

                  {protocol !== "static" && (
                    <div>
                      <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.container_port")}</label>
                      <input type="number" min={1} max={65535} value={port}
                        onChange={(e) => setPort(parseInt(e.target.value, 10) || 3000)}
                        className="w-full mt-1 px-2 py-1.5 text-sm border border-gray-200 rounded outline-none focus:border-gray-300" />
                      <p className="text-[10px] text-gray-400 mt-0.5">{i18nT("auto.components.ShareArtifactDialog.the_port_your_app_listens_on_inside_the_sa")}</p>
                    </div>
                  )}

                  <div>
                    <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.protocol")}</label>
                    <div className="flex gap-1.5 mt-1">
                      <button onClick={() => setProtocol("tcp")}
                        className={`flex-1 px-2 py-1.5 text-xs rounded border ${protocol === "tcp" ? "bg-blue-50 border-blue-300 text-blue-700" : "border-gray-200 text-gray-600"}`}>{i18nT("auto.components.ShareArtifactDialog.tcp")}</button>
                      {sc.serveDynamicUdpEnabled && (
                        <button onClick={() => setProtocol("udp")}
                          className={`flex-1 px-2 py-1.5 text-xs rounded border ${protocol === "udp" ? "bg-blue-50 border-blue-300 text-blue-700" : "border-gray-200 text-gray-600"}`}>{i18nT("auto.components.ShareArtifactDialog.udp")}</button>
                      )}
                      {sc.serveDynamicStaticEnabled && (
                        <button onClick={() => setProtocol("static")}
                          className={`flex-1 px-2 py-1.5 text-xs rounded border ${protocol === "static" ? "bg-blue-50 border-blue-300 text-blue-700" : "border-gray-200 text-gray-600"}`}>{i18nT("auto.components.ShareArtifactDialog.static")}</button>
                      )}
                    </div>
                  </div>
                </>
              )}

              {/* Access URL */}
              <div>
                <label className="text-[11px] text-gray-500 uppercase tracking-wider">{i18nT("auto.components.ShareArtifactDialog.access_url")}</label>
                <div className="flex gap-2 mt-1">
                  <code className="w-0 flex-1 px-2 py-1.5 text-xs bg-gray-50 rounded text-gray-700 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" title={shareUrl}>{shareUrl}</code>
                  <button onClick={() => copyUrl(shareUrl)} className="shrink-0 px-2 py-1.5 rounded hover:bg-gray-100 text-gray-500" title={i18nT("auto.components.ShareArtifactDialog.copy_url")}>
                    {copied ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
                  </button>
                </div>
                <p className="text-[10px] text-gray-400 mt-1">
                  {isDirectTab
                    ? i18nT("auto.components.ShareArtifactDialog.direct_tcp_udp_access_no_domain_needed")
                    : i18nT("auto.components.ShareArtifactDialog.domain_suffix_configured_in_settings_wor")}
                </p>
              </div>
            </>
          )}

          {/* Save button */}
          <div className="flex items-center justify-end gap-2 pt-2">
            {error && <span className="text-xs text-red-500">{error}</span>}
            {savedMsg && <span className="text-xs text-emerald-600 flex items-center gap-1"><Check size={12} /> {savedMsg}</span>}
            <button onClick={onClose} className="px-3 py-1.5 text-xs rounded bg-gray-100 text-gray-700 hover:bg-gray-200">{i18nT("auto.components.ShareArtifactDialog.cancel")}</button>
            <button onClick={handleSave} disabled={!canSave}
              className="px-3 py-1.5 text-xs rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40">
              {saving ? "Saving..." : i18nT("auto.components.ShareArtifactDialog.save")}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
