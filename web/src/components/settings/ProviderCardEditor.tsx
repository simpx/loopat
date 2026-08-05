import { useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Plus, Trash2, GripVertical, AlertCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"

// ────────────────────────────────────────────────────────────────────────────
// Shared provider-card editor
//
// Presentational, source-agnostic editor for ONE provider's fields (baseUrl,
// apiKey, bearer auth, custom headers, model list). Both the personal
// Providers tab and the team/workspace admin tab render it, each supplying a
// thin adapter that maps its own on-disk draft to `value` and maps the
// `onChange` patch back. Secrecy asymmetry (personal `${VAR}` ref + vault vs
// team plaintext) lives entirely in those adapters — this component never
// touches storage.
//
// Transient edit state (which model is being renamed, add-model input,
// per-model test-connection status) is owned INTERNALLY so callers only deal
// with the normalized value + onChange.
// ────────────────────────────────────────────────────────────────────────────

const inputClass = "w-full px-2.5 py-1.5 border border-gray-300 rounded text-[13px] outline-none bg-white focus:border-gray-900 focus:ring-1 focus:ring-gray-900 transition-colors disabled:bg-gray-50 disabled:text-gray-400"

/** Anthropic-only enterprise guard: OpenAI-compatible endpoints are rejected. */
export const OPENAI_COMPAT_URL_RE = /\/compatible-mode\/v\d+/

/** One editable custom-header row. The on-disk/env format stays a verbatim
 *  `Name: value` block (one per line) — so we parse it into rows for editing
 *  and serialize back on save. */
export type HeaderRow = { name: string; value: string }

/** Stored `Name: value` block → editable rows. Split on the FIRST colon (same
 *  rule the SDK/gateway use); drop blank or nameless lines. */
export function parseHeaderRows(s: string): HeaderRow[] {
  return (s ?? "")
    .split("\n")
    .map(l => { const i = l.indexOf(":"); return i >= 0 ? { name: l.slice(0, i).trim(), value: l.slice(i + 1).trim() } : { name: l.trim(), value: "" } })
    .filter(r => r.name)
}

/** Editable rows → on-disk `Name: value` block, dropping empty-name rows. This
 *  is the exact string buildLoopEnv forwards as ANTHROPIC_CUSTOM_HEADERS. */
export function serializeHeaderRows(rows: HeaderRow[]): string {
  return rows
    .map(r => ({ name: r.name.trim(), value: r.value.trim() }))
    .filter(r => r.name)
    .map(r => `${r.name}: ${r.value}`)
    .join("\n")
}

export type ProviderModelDraft = { id: string; enabled: boolean; maxContextTokens?: number }

/** Normalized, storage-agnostic middle shape the editor renders. */
export type ProviderCardValue = {
  baseUrl: string
  bearerAuth: boolean
  customHeaders: HeaderRow[]
  models: ProviderModelDraft[]
  enabled: boolean
  /** Whether a key is already stored (vault ref for personal / server hasKey for team). */
  apiKeyStored: boolean
  /** New plaintext key typed this session ("" = untouched / keep stored). */
  apiKeyInput: string
  /** Which of THIS provider's models is the current global default (or undefined). */
  defaultModelId?: string
}

function Labeled({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={`flex flex-col gap-1 ${className ?? ""}`}>
      <span className="text-[11px] font-medium text-gray-500">{label}</span>
      {children}
    </label>
  )
}

export function ProviderCardEditor({
  name,
  value,
  onChange,
  onRename,
  onRemove,
  onTestModel,
  dragHandleProps,
}: {
  name: string
  value: ProviderCardValue
  onChange: (patch: Partial<ProviderCardValue>) => void
  onRename: (newName: string) => void
  onRemove: () => void
  /** Runs the actual connection test for one model. Guards (OpenAI-compat URL,
   *  missing key) are handled here first; this only fires when they pass. The
   *  caller injects the right source (personal vault vs workspace plaintext). */
  onTestModel: (modelId: string) => Promise<{ ok: boolean; error?: string }>
  /** When provided, renders a drag handle wired to these listeners (personal
   *  reorder). Omit for contexts without reordering (team). */
  dragHandleProps?: Record<string, unknown>
}) {
  const { t: i18nT } = useTranslation()

  // ── transient edit state (owned here, not surfaced to callers) ──
  const [editingName, setEditingName] = useState(false)
  const [renameValue, setRenameValue] = useState("")
  const [addingModel, setAddingModel] = useState(false)
  const [newModelName, setNewModelName] = useState("")
  const [editingModelId, setEditingModelId] = useState<string | null>(null)
  const [modelIdValue, setModelIdValue] = useState("")
  const [testState, setTestState] = useState<Record<string, string>>({})
  const [testErr, setTestErr] = useState<Record<string, string>>({})

  const hasKey = value.apiKeyStored || value.apiKeyInput.trim() !== ""

  const setModels = (models: ProviderModelDraft[], patch: Partial<ProviderCardValue> = {}) =>
    onChange({ models, ...patch })

  const commitRename = () => {
    const nv = renameValue.trim()
    setEditingName(false)
    if (nv && nv !== name) onRename(nv)
  }

  const toggleModel = (id: string) =>
    setModels(value.models.map(m => m.id === id ? { ...m, enabled: !m.enabled } : m))

  const removeModel = (id: string) => {
    const models = value.models.filter(m => m.id !== id)
    // Clear the global default if it pointed at the removed model.
    if (value.defaultModelId === id) setModels(models, { defaultModelId: undefined })
    else setModels(models)
  }

  const addModel = () => {
    const id = newModelName.trim()
    if (!id) return
    if (value.models.some(m => m.id === id)) { setNewModelName(""); setAddingModel(false); return }
    setModels([...value.models, { id, enabled: true }])
    setNewModelName("")
    setAddingModel(false)
  }

  const renameModel = (oldId: string) => {
    const newId = modelIdValue.trim()
    setEditingModelId(null)
    if (!newId || newId === oldId) return
    if (value.models.some(m => m.id === newId)) return
    const models = value.models.map(m => m.id === oldId ? { ...m, id: newId } : m)
    // Follow the default pointer through the rename.
    if (value.defaultModelId === oldId) setModels(models, { defaultModelId: newId })
    else setModels(models)
  }

  const setModelWindow = (m: ProviderModelDraft, win: "1m" | "200k") => {
    const baseId = m.id.replace(/\[1m\]$/, "")
    const newId = win === "1m" ? `${baseId}[1m]` : baseId
    if (newId === m.id) return
    const newCtx = win === "1m" ? 1_000_000 : 200_000
    const models = value.models.map(x => x.id === m.id ? { ...x, id: newId, maxContextTokens: newCtx } : x)
    if (value.defaultModelId === m.id) setModels(models, { defaultModelId: newId })
    else setModels(models)
  }

  const toggleDefault = (id: string) =>
    onChange({ defaultModelId: value.defaultModelId === id ? undefined : id })

  // ── header custom-header rows ──
  const addHeader = () => onChange({ customHeaders: [...value.customHeaders, { name: "", value: "" }] })
  const updateHeader = (idx: number, patch: Partial<HeaderRow>) =>
    onChange({ customHeaders: value.customHeaders.map((h, i) => i === idx ? { ...h, ...patch } : h) })
  const removeHeader = (idx: number) =>
    onChange({ customHeaders: value.customHeaders.filter((_, i) => i !== idx) })

  const runTest = async (modelId: string) => {
    const tk = modelId
    if (OPENAI_COMPAT_URL_RE.test(value.baseUrl)) {
      setTestState(t => ({ ...t, [tk]: "error" }))
      setTestErr(t => ({ ...t, [tk]: i18nT("settings.openaiCompatWarn") }))
      setTimeout(() => { setTestState(t => { const { [tk]: _, ...r } = t; return r }); setTestErr(t => { const { [tk]: _, ...r } = t; return r }) }, 4000)
      return
    }
    if (!value.apiKeyInput.trim() && !value.apiKeyStored) {
      setTestState(t => ({ ...t, [tk]: "error" }))
      setTestErr(t => ({ ...t, [tk]: i18nT("settings.enterApiKeyFirst") }))
      setTimeout(() => { setTestState(t => { const { [tk]: _, ...r } = t; return r }); setTestErr(t => { const { [tk]: _, ...r } = t; return r }) }, 3000)
      return
    }
    setTestState(t => ({ ...t, [tk]: "testing" }))
    setTestErr(t => ({ ...t, [tk]: "" }))
    try {
      const result = await onTestModel(modelId)
      setTestState(t => ({ ...t, [tk]: result.ok ? "ok" : "error" }))
      if (!result.ok) setTestErr(t => ({ ...t, [tk]: result.error ?? i18nT("settings.unknownError") }))
    } catch (e: any) {
      setTestState(t => ({ ...t, [tk]: "error" }))
      setTestErr(t => ({ ...t, [tk]: e?.message ?? i18nT("settings.connectionFailed") }))
    }
    setTimeout(() => { setTestState(t => { const { [tk]: _, ...r } = t; return r }); setTestErr(t => { const { [tk]: _, ...r } = t; return r }) }, 4000)
  }

  return (<>
    {/* Provider header */}
    <div className="flex items-center gap-3 px-4 py-2.5 bg-gray-50/50 border-b border-gray-100">
      {dragHandleProps && (
        <button type="button" className="shrink-0 cursor-grab text-gray-300 hover:text-gray-500 active:cursor-grabbing touch-none" {...dragHandleProps} title={i18nT("auto.pages.SettingsPage.drag_to_reorder")}>
          <GripVertical size={14} />
        </button>
      )}
      <label className="flex items-center gap-2.5 flex-1 min-w-0 select-none">
        <Switch
          checked={value.enabled}
          onCheckedChange={(v) => hasKey ? onChange({ enabled: v }) : undefined}
          disabled={!hasKey}
          size="sm"
        />
        {editingName ? (
          <input
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) commitRename()
              if (e.key === "Escape") setEditingName(false)
            }}
            className={cn(inputClass, "text-[13px] font-semibold flex-1 min-w-0")}
          />
        ) : (
          <button
            type="button"
            onClick={() => { setEditingName(true); setRenameValue(name) }}
            className={`text-[13px] font-semibold truncate text-left hover:underline ${value.enabled ? "text-gray-900" : "text-gray-400"}`}
            title={i18nT("auto.pages.SettingsPage.click_to_rename")}
          >
            {name}
          </button>
        )}
        {!value.enabled && (
          <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-400 font-medium shrink-0">disabled</span>
        )}
      </label>
      <button
        type="button"
        onClick={onRemove}
        className="text-[11px] text-gray-400 hover:text-red-500 transition-colors shrink-0"
      >
        {i18nT("auto.pages.SettingsPage.remove_provider")}
      </button>
    </div>

    {/* Fields */}
    <div className="p-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
        <Labeled label={i18nT("auto.pages.SettingsPage.base_url")} className="sm:col-span-2">
          <input
            value={value.baseUrl}
            onChange={(e) => onChange({ baseUrl: e.target.value })}
            placeholder="https://api.example.com"
            className={inputClass}
          />
          {OPENAI_COMPAT_URL_RE.test(value.baseUrl) && (
            <div className="mt-1 text-[11px] text-amber-700 flex items-start gap-1">
              <AlertCircle size={11} className="mt-0.5 shrink-0" />
              <span>{i18nT("settings.openaiCompatWarn")}</span>
            </div>
          )}
        </Labeled>
        <Labeled label={value.apiKeyStored ? i18nT("auto.pages.SettingsPage.api_key_set_type_to_overwrite") : i18nT("auto.pages.SettingsPage.api_key")} className="sm:col-span-2">
          <input
            type="password"
            value={value.apiKeyInput}
            onChange={(e) => onChange({ apiKeyInput: e.target.value })}
            placeholder={value.apiKeyStored ? i18nT("auto.pages.SettingsPage.stored_encrypted_in_vault") : i18nT("auto.pages.SettingsPage.paste_api_key")}
            className={inputClass}
            autoComplete="new-password"
            data-1p-ignore
            data-lpignore="true"
            data-form-type="other"
          />
        </Labeled>
        <Labeled label={i18nT("auto.pages.SettingsPage.auth_header")} className="sm:col-span-2">
          <label className="flex items-center gap-2 select-none text-[12px] text-gray-600">
            <Switch
              checked={value.bearerAuth}
              onCheckedChange={(v) => onChange({ bearerAuth: v })}
              size="sm"
            />
            {i18nT("auto.pages.SettingsPage.send_key_as")}<code className="text-[11px]">{i18nT("auto.pages.SettingsPage.authorization_bearer")}</code>{i18nT("auto.pages.SettingsPage.for_anthropic_compatible_gateways")}
          </label>
        </Labeled>
        <Labeled label={i18nT("auto.pages.SettingsPage.custom_headers")} className="sm:col-span-2">
          {value.customHeaders.length > 0 && (
            <div className="flex flex-col gap-1.5 mb-1.5">
              {value.customHeaders.map((h, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  <input
                    value={h.name}
                    onChange={(e) => updateHeader(i, { name: e.target.value })}
                    placeholder={i18nT("auto.pages.SettingsPage.header_name")}
                    spellCheck={false}
                    className={`${inputClass} font-mono flex-1`}
                  />
                  <span className="text-gray-400 text-[13px] shrink-0">:</span>
                  <input
                    value={h.value}
                    onChange={(e) => updateHeader(i, { value: e.target.value })}
                    placeholder={i18nT("auto.pages.SettingsPage.header_value")}
                    spellCheck={false}
                    className={`${inputClass} font-mono flex-1`}
                  />
                  <button
                    type="button"
                    onClick={() => removeHeader(i)}
                    className="text-gray-300 hover:text-red-500 transition-colors shrink-0 p-1"
                    title={i18nT("auto.pages.SettingsPage.remove_header")}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={addHeader}
            className="text-[11px] text-gray-500 hover:text-gray-900 inline-flex items-center gap-1 transition-colors"
          >
            <Plus size={11} />{i18nT("auto.pages.SettingsPage.add_header")}
          </button>
        </Labeled>
      </div>

      {/* Model list */}
      <div className="border-t border-gray-100 pt-3">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
            {i18nT("auto.pages.SettingsPage.models")}{value.models.length})
          </span>
          <button
            type="button"
            onClick={() => setAddingModel(o => !o)}
            className="text-[11px] text-gray-500 hover:text-gray-900 inline-flex items-center gap-1 transition-colors"
          >
            <Plus size={11} />{i18nT("auto.pages.SettingsPage.add_model")}
          </button>
        </div>

        {addingModel && (
          <div className="flex items-center gap-1.5 mb-2">
            <input
              autoFocus
              value={newModelName}
              onChange={(e) => setNewModelName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) addModel(); if (e.key === "Escape") setAddingModel(false) }}
              placeholder={i18nT("auto.pages.SettingsPage.model_id_e_g_claude_sonnet_4_20250514")}
              className={cn(inputClass, "flex-1 text-[11px]")}
            />
            <Button size="xs" onClick={addModel}>add</Button>
            <Button variant="ghost" size="xs" onClick={() => setAddingModel(false)}>cancel</Button>
          </div>
        )}

        {value.models.length === 0 && !addingModel && (
          <div className="text-[11px] text-gray-400 italic py-2">{i18nT("auto.pages.SettingsPage.no_models_add_one_above")}</div>
        )}
        <div className="-mx-1">
          {value.models.map((m) => {
            const isDefaultModel = value.defaultModelId === m.id
            const isEditing = editingModelId === m.id
            const tmState = testState[m.id]
            const tmErr = testErr[m.id]
            return (
            <div key={m.id} className="flex items-center gap-1.5 px-1 py-1.5 rounded group hover:bg-gray-50 transition-colors">
              {/* Default model star */}
              <button
                type="button"
                onClick={() => toggleDefault(m.id)}
                className={`shrink-0 text-[13px] leading-none transition-colors ${isDefaultModel ? "text-amber-500" : "text-gray-200 hover:text-amber-400"}`}
                title={isDefaultModel ? i18nT("auto.pages.SettingsPage.current_default_model") : i18nT("auto.pages.SettingsPage.set_as_default_model")}
              >
                ★
              </button>
              {/* Per-model enable toggle (enterprise). */}
              <label className="flex items-center shrink-0 cursor-pointer">
                <input
                  type="checkbox"
                  checked={m.enabled !== false}
                  onChange={() => toggleModel(m.id)}
                  className="h-3.5 w-3.5 rounded border-gray-300 text-gray-900 accent-gray-900"
                />
              </label>
              <div className="flex-1 min-w-0 flex items-center gap-1">
                {isEditing ? (
                  <input
                    autoFocus
                    value={modelIdValue}
                    onChange={(e) => setModelIdValue(e.target.value)}
                    onBlur={() => renameModel(m.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) renameModel(m.id)
                      if (e.key === "Escape") setEditingModelId(null)
                    }}
                    className={cn(inputClass, "text-[11px] flex-1 min-w-0")}
                  />
                ) : (
                  <code
                    className={`text-[12px] truncate cursor-pointer hover:bg-gray-100 px-0.5 rounded ${
                      m.enabled !== false ? "text-gray-700" : "text-gray-300 line-through"
                    }`}
                    onClick={() => { setEditingModelId(m.id); setModelIdValue(m.id) }}
                    title={i18nT("auto.pages.SettingsPage.click_to_edit_model_id")}
                  >
                    {m.id}
                  </code>
                )}
                {m.enabled === false && (
                  <span className="text-[10px] text-gray-300 font-medium shrink-0">off</span>
                )}
              </div>
              <select
                value={m.id.endsWith("[1m]") ? "1m" : "200k"}
                onChange={(e) => setModelWindow(m, e.target.value as "1m" | "200k")}
                className="shrink-0 w-16 px-1 py-0.5 bg-white border border-gray-200 rounded text-[11px] text-gray-600 outline-none focus:border-gray-400 cursor-pointer"
              >
                <option value="1m">1M</option>
                <option value="200k">200K</option>
              </select>
              <div className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => runTest(m.id)}
                  disabled={tmState === "testing" || (!value.apiKeyStored && !value.apiKeyInput.trim())}
                  className={`shrink-0 text-[10px] px-1 py-0 rounded transition-colors ${
                    !value.apiKeyStored && !value.apiKeyInput.trim() ? "opacity-0 group-hover:opacity-100 text-gray-300" :
                    tmState === "ok" ? "bg-emerald-100 text-emerald-700" :
                    tmState === "error" ? "bg-red-100 text-red-700" :
                    tmState === "testing" ? "bg-gray-100 text-gray-400 animate-pulse" :
                    "text-gray-400 hover:text-gray-700 opacity-0 group-hover:opacity-100"
                  }`}
                  title={value.apiKeyStored || value.apiKeyInput.trim() ? i18nT("auto.pages.SettingsPage.test_connection") : i18nT("auto.pages.SettingsPage.enter_an_api_key_first")}
                >
                  {tmState === "ok" ? i18nT("auto.pages.SettingsPage.ok") : tmState === "error" ? i18nT("auto.pages.SettingsPage.fail") : tmState === "testing" ? "..." : i18nT("auto.pages.SettingsPage.test_connection")}
                </button>
                {tmState === "error" && tmErr && (
                  <div className="absolute bottom-full right-0 mb-1 w-80 max-w-sm px-2 py-1.5 rounded bg-red-50 border border-red-200 text-red-700 text-[11px] leading-tight z-50 shadow-md break-words whitespace-normal">
                    {tmErr}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => removeModel(m.id)}
                className="text-gray-300 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                title={i18nT("auto.pages.SettingsPage.remove_model")}
              >
                <Trash2 size={11} />
              </button>
            </div>
            )
          })}
        </div>
      </div>
    </div>
  </>)
}
