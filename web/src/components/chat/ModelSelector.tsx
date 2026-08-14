import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { Cpu, ChevronDown, Search, User, Globe, CornerDownLeft, ArrowUp, ArrowDown } from "lucide-react";
import { getProviders, stripThinkingBlocks, type ProvidersResponse, type ProviderEntry } from "@/api";
import { useLoopRuntimeExtra } from "@/useLoopRuntime";
import { useTranslation } from "react-i18next"

interface FlatModel {
  provName: string
  modelId: string
  source: "personal" | "workspace"
}

export default function ModelSelector() {
  const { t: i18nT } = useTranslation()
  const { provider, selectProvider, thinkingBlockCount, loopId } = useLoopRuntimeExtra();
  const [providers, setProviders] = useState<ProvidersResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    getProviders().then(setProviders);
  }, []);

  const currentName = provider?.name || "default";
  const currentModel = provider?.model || "";
  const currentSource = provider?.source;

  // One row per (owner, provider) pair. `entries` keeps a personal and a
  // workspace provider that share a name; the `providers` map does not (the
  // personal one overwrites the other), so it's only the fallback for a
  // server that predates `entries`.
  const providerEntries = useMemo<ProviderEntry[]>(() => {
    if (!providers) return [];
    if (providers.entries) return providers.entries;
    return Object.entries(providers.providers).map(([name, info]) => ({ ...info, name }));
  }, [providers]);

  // Build a flat list of enabled models from all enabled providers,
  // filtered by the search query. Always include the currently active
  // provider/model from runtime as a fallback, so the user can still see
  // what they're using even if /api/providers is stale or filtered it out.
  const flatModels = useMemo<FlatModel[]>(() => {
    const result: FlatModel[] = [];
    const seen = new Set<string>();
    const q = search.toLowerCase().trim();
    const matchesQuery = (modelId: string, provName: string) =>
      !q || modelId.toLowerCase().includes(q) || provName.toLowerCase().includes(q);

    for (const info of providerEntries) {
      if (info.enabled === false || !info.hasKey) continue;
      for (const m of info.models ?? []) {
        // Per-model enabled toggle (enterprise flat-toggle override); upstream
        // models without this field are treated as enabled.
        if ((m as { enabled?: boolean }).enabled === false) continue;
        if (!matchesQuery(m.id, info.name)) continue;
        // Owner is part of the identity: same name + same model id on both
        // sides are two different endpoints, not a duplicate.
        const key = `${info.source}::${info.name}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ provName: info.name, modelId: m.id, source: info.source });
      }
    }

    if (currentName && currentModel) {
      const fallbackSource = currentSource
        ?? providers?.providers[currentName]?.source
        ?? "personal";
      const key = `${fallbackSource}::${currentName}::${currentModel}`;
      if (!seen.has(key) && matchesQuery(currentModel, currentName)) {
        result.unshift({
          provName: currentName,
          modelId: currentModel,
          source: fallbackSource,
        });
      }
    }
    return result;
  }, [providers, providerEntries, search, currentName, currentModel, currentSource]);

  // True for the row the loop is actually running on. The owner only takes
  // part when both sides know it — an older server sends no source, and then
  // name + model is the best available match.
  const isActiveModel = useCallback(
    (m: { provName: string; modelId: string; source: "personal" | "workspace" }) =>
      m.provName === currentName
      && m.modelId === currentModel
      && (!currentSource || m.source === currentSource),
    [currentName, currentModel, currentSource],
  );

  // On open / filter change, start the keyboard-highlight on the model the
  // loop is *currently using* (the one marked with the dot), not blindly the
  // first row — so the highlight block and the dot agree (no misleading
  // "first model looks selected"). Falls back to the first row when the active
  // model isn't in the (possibly filtered) list.
  useEffect(() => {
    const activeIdx = flatModels.findIndex(isActiveModel);
    setSelectedIdx(activeIdx >= 0 ? activeIdx : 0);
  }, [search, open, flatModels, isActiveModel]);

  // Scroll selected item into view.
  useEffect(() => {
    if (!listRef.current) return;
    const el = listRef.current.children[selectedIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIdx]);

  // Keyboard shortcut: Ctrl+K / Cmd+K to open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
      if (e.key === "Escape" && open) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Group flat models by (owner, provider) for display. Grouping by name
  // alone would fold a personal and a workspace provider of the same name
  // into one section — and silently drop one of them from the list.
  const groups = useMemo(() => {
    const map = new Map<string, { name: string; source: "personal" | "workspace"; models: { modelId: string; idx: number }[] }>();
    flatModels.forEach((m, i) => {
      const key = `${m.source}::${m.provName}`;
      const g = map.get(key) ?? { name: m.provName, source: m.source, models: [] };
      g.models.push({ modelId: m.modelId, idx: i });
      map.set(key, g);
    });
    return map;
  }, [flatModels]);

  const isClaudeModel = (model: string) => model.toLowerCase().startsWith("claude");
  const onPick = useCallback(async (item: FlatModel) => {
    setOpen(false);
    if (isActiveModel(item)) return;
    const crossClaudeBoundary = isClaudeModel(currentModel) !== isClaudeModel(item.modelId);
    if (crossClaudeBoundary && thinkingBlockCount > 0 && loopId) {
      const msg = i18nT("modelSelector.switchThinkingWarning", { count: thinkingBlockCount });
      if (!window.confirm(msg)) return;
      await stripThinkingBlocks(loopId);
    }
    selectProvider(item.provName, item.source, item.modelId);
  }, [currentModel, isActiveModel, thinkingBlockCount, loopId, selectProvider, i18nT]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(i + 1, flatModels.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (flatModels[selectedIdx]) onPick(flatModels[selectedIdx]);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex items-center gap-1 rounded-md border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-[10px] text-gray-500 hover:bg-gray-100 transition-colors"
        title={
          currentSource
            ? `${currentName} (${currentSource}) — ${i18nT("auto.components.chat.ModelSelector.select_model_ctrl_k")}`
            : i18nT("auto.components.chat.ModelSelector.select_model_ctrl_k")
        }
        aria-label={i18nT("auto.components.chat.ModelSelector.select_model")}
      >
        <Cpu className="h-3 w-3" />
        <span className="font-medium text-gray-700 truncate max-w-16 md:max-w-24">{currentName}</span>
        {currentModel && (
          <>
            <span className="hidden md:inline text-gray-400">/</span>
            <span className="hidden md:inline font-mono truncate max-w-20">{currentModel}</span>
          </>
        )}
        <ChevronDown className="h-2.5 w-2.5 text-gray-400" />
      </button>

      {open && (
        <>
          {/* Backdrop */}
          <div
            className="fixed inset-0 z-50 bg-black/20"
            onClick={() => setOpen(false)}
          />

          {/* Dialog */}
          <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]" onClick={() => setOpen(false)}>
        <div
          className="w-[480px] max-h-[60vh] bg-white rounded-xl shadow-2xl border border-gray-200 flex flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleKeyDown}
        >
          {/* Search header */}
          <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-200 shrink-0">
            <Search className="h-4 w-4 text-gray-400 shrink-0" />
            <input
              ref={inputRef}
              autoFocus
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={i18nT("auto.components.chat.ModelSelector.search_models")}
              className="flex-1 text-sm outline-none text-gray-900 placeholder:text-gray-400"
            />
            <kbd className="hidden sm:inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] bg-gray-100 text-gray-400 font-mono">
              esc
            </kbd>
          </div>

          {/* Model list */}
          <div ref={listRef} className="flex-1 overflow-y-auto py-2" role="listbox">
            {Array.from(groups.entries()).map(([groupKey, g]) => (
              <div key={groupKey} className="mb-1">
                {/* Provider header */}
                <div className="flex items-center gap-1.5 px-4 py-1">
                  <span className="text-[11px] font-medium text-gray-500">{g.name}</span>
                  <span
                    className={`inline-flex items-center gap-0.5 rounded px-1 py-0 text-[8px] font-medium ${
                      g.source === "personal"
                        ? "bg-violet-100 text-violet-600"
                        : "bg-gray-100 text-gray-400"
                    }`}
                  >
                    {g.source === "personal" ? <User className="h-2 w-2" /> : <Globe className="h-2 w-2" />}
                    {g.source}
                  </span>
                </div>

                {g.models.map((m) => {
                  const isSelected = m.idx === selectedIdx;
                  const isActive = isActiveModel(flatModels[m.idx]);
                  return (
                    <button
                      key={m.modelId}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onClick={() => onPick(flatModels[m.idx])}
                      onMouseEnter={() => setSelectedIdx(m.idx)}
                      className={`w-full px-6 py-1.5 text-left flex items-center gap-2 transition-colors ${
                        isSelected ? "bg-blue-50" : ""
                      }`}
                    >
                      <span
                        className={`font-mono text-[12px] flex-1 truncate ${
                          isActive
                            ? "text-blue-700 font-medium"
                            : isSelected
                              ? "text-gray-900"
                              : "text-gray-600"
                        }`}
                      >
                        {m.modelId}
                      </span>
                      {isActive && (
                        <span className="h-1.5 w-1.5 rounded-full bg-blue-500 shrink-0" />
                      )}
                    </button>
                  );
                })}
              </div>
            ))}

            {flatModels.length === 0 && (
              <div className="px-4 py-8 text-center text-sm text-gray-400">
                {search ? i18nT("auto.components.chat.ModelSelector.no_models_match_your_search") : i18nT("auto.components.chat.ModelSelector.no_models_available")}
              </div>
            )}
          </div>

          {/* Configured providers hidden because their ${VAR} API key isn't
              set in the active vault — surfaced so it's not a silent omission.
              `missingVar` is an enterprise vault-overlay field; absent in
              upstream payloads, in which case this panel renders nothing. */}
          {(() => {
            const needsKey = providerEntries.filter(
              (p) => !p.hasKey && (p as { missingVar?: string }).missingVar,
            );
            if (needsKey.length === 0) return null;
            return (
              <div className="px-4 py-2 border-t border-amber-100 bg-amber-50/60 text-[11px] text-amber-700 shrink-0 space-y-0.5">
                {needsKey.map((p) => (
                  <div key={`${p.source}::${p.name}`}>
                    ⚠ <span className="font-medium">{p.name}</span> hidden — set env var{" "}
                    <code className="font-mono">{(p as { missingVar?: string }).missingVar}</code>{i18nT("auto.components.chat.ModelSelector.in_settings_ai_providers")}</div>
                ))}
              </div>
            );
          })()}

          {/* Footer with shortcuts */}
          <div className="flex items-center gap-4 px-4 py-2 border-t border-gray-100 text-[10px] text-gray-400 shrink-0">
            <span className="flex items-center gap-1">
              <ArrowUp className="h-3 w-3" />
              <ArrowDown className="h-3 w-3" />
              {i18nT("auto.components.chat.ModelSelector.navigate")}
            </span>
            <span className="flex items-center gap-1">
              <CornerDownLeft className="h-3 w-3" />
              {i18nT("auto.components.chat.ModelSelector.select")}
            </span>
            <span className="flex items-center gap-1">
              <kbd className="px-1 py-0.5 rounded bg-gray-100 font-mono text-[9px]">esc</kbd>
              {i18nT("auto.components.chat.ModelSelector.close")}
            </span>
          </div>
        </div>
      </div>
        </>
      )}
    </>
  );
}
