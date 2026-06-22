/**
 * Right-panel editor mode.
 *   <body: CodeMirror>
 *   <footer: path · unsaved · word-wrap · utf-8·LF>
 *
 * Large-file paging: server reads at most 256 KiB per call. For files
 * bigger than that the editor loads the head, marks itself read-only
 * (saving a partial slice would silently truncate the file on disk),
 * and shows a "load more" button in the footer that appends the next
 * 256 KiB. Used by the imports flow where uploaded transcripts can be
 * multi-MB.
 */
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { readFile, writeFile } from "./api"
import { CodeEditor } from "./components/markdown/CodeEditor"
import { WrapText } from "lucide-react"

function getStoredWordWrap(): boolean {
  try {
    const v = localStorage.getItem("loopat:editor:wordWrap")
    if (v === "0") return false
  } catch {}
  return true
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / 1024 / 1024).toFixed(2)} MiB`
}

export function Editor({ loopId, path, onSelectionChange }: { loopId: string; path: string | null; onSelectionChange?: (sel: { from: number; to: number } | null) => void }) {
  const { t: i18nT } = useTranslation()
  const { t } = useTranslation()
  const [original, setOriginal] = useState("")
  const [draft, setDraft] = useState("")
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [wordWrap, setWordWrap] = useState(getStoredWordWrap)
  /** byte offset where the next "load more" should start. equal to fileSize when fully loaded. */
  const [loadedBytes, setLoadedBytes] = useState(0)
  /** total file size on disk (server-side stat). */
  const [fileSize, setFileSize] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)

  useEffect(() => {
    if (!path) {
      setOriginal("")
      setDraft("")
      setLoadedBytes(0)
      setFileSize(0)
      return
    }
    setLoading(true)
    readFile(loopId, path)
      .then((r) => {
        const c = r?.content ?? ""
        setOriginal(c)
        setDraft(c)
        setLoadedBytes(r?.bytesRead ?? 0)
        setFileSize(r?.size ?? 0)
      })
      .finally(() => setLoading(false))
  }, [loopId, path])

  const isPartial = loadedBytes < fileSize
  const dirty = path && !isPartial && draft !== original

  const loadMore = async () => {
    if (!path || loadingMore || !isPartial) return
    setLoadingMore(true)
    try {
      const r = await readFile(loopId, path, { offset: loadedBytes })
      if (r) {
        const next = original + (r.content ?? "")
        setOriginal(next)
        setDraft(next)
        setLoadedBytes(loadedBytes + (r.bytesRead ?? 0))
        if (r.size) setFileSize(r.size)
      }
    } finally {
      setLoadingMore(false)
    }
  }

  const jumpToEnd = async () => {
    if (!path || loadingMore || !isPartial) return
    setLoadingMore(true)
    try {
      // Read the last 256 KiB (server caps per-call at MAX_BYTES).
      // Show only the tail — replace the buffer instead of appending,
      // since the user wants to see the end, not the middle gap.
      const tailOffset = Math.max(0, fileSize - 256 * 1024)
      const r = await readFile(loopId, path, { offset: tailOffset })
      if (r) {
        const tail = r.content ?? ""
        setOriginal(tail)
        setDraft(tail)
        setLoadedBytes(fileSize) // mark as "fully loaded" so dirty/save logic works
        setFileSize(r.size ?? fileSize)
      }
    } finally {
      setLoadingMore(false)
    }
  }

  const save = async () => {
    if (!path || saving || isPartial) return
    setSaving(true)
    try {
      const ok = await writeFile(loopId, path, draft)
      if (ok) setOriginal(draft)
    } finally {
      setSaving(false)
    }
  }

  if (!path) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center text-[13px] text-gray-500 px-8 text-center">
        {t("editor.noFileOpen")}
      </div>
    )
  }

  return (
    <>
      <div
        className="flex-1 min-h-0 relative"
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "s") {
            e.preventDefault()
            save()
          }
        }}
      >
        {loading ? (
          <div className="h-full w-full flex items-center justify-center text-[12px] text-gray-400">
            loading…
          </div>
        ) : (
          <CodeEditor path={path} value={draft} onChange={setDraft} wordWrap={wordWrap} onSelectionChange={onSelectionChange} />
        )}
      </div>
      <div className="border-t border-gray-200 px-3 py-1.5 text-[11px] text-gray-500 flex items-center gap-3">
        <span className="truncate">{path}</span>
        {dirty && (
          <button onClick={save} className="text-orange-600 hover:underline" title="ctrl/⌘+S">
            {saving ? "saving…" : i18nT("auto.Editor.unsaved_save")}
          </button>
        )}
        {isPartial && (
          <>
            <span className="text-amber-600">
              {t("editor.largeFilePartial", { loaded: fmtBytes(loadedBytes), total: fmtBytes(fileSize) })}
            </span>
            <button
              onClick={loadMore}
              disabled={loadingMore}
              className="text-blue-600 hover:underline disabled:text-gray-400"
              title={i18nT("auto.Editor.load_next_256_kib")}
            >
              {loadingMore ? "loading…" : i18nT("auto.Editor.load_more")}
            </button>
            <button
              onClick={jumpToEnd}
              disabled={loadingMore}
              className="text-blue-600 hover:underline disabled:text-gray-400"
              title={t("editor.jumpToEndTitle")}
            >
              {t("editor.jumpToEnd")}
            </button>
          </>
        )}
        <span className="flex-1" />
        <button
          onClick={() => {
            const next = !wordWrap
            setWordWrap(next)
            try { localStorage.setItem("loopat:editor:wordWrap", next ? "1" : "0") } catch {}
          }}
          className={`flex items-center gap-1 hover:text-gray-700 transition-colors ${wordWrap ? "text-gray-500" : "text-gray-300"}`}
          title={wordWrap ? i18nT("auto.Editor.word_wrap_on") : i18nT("auto.Editor.word_wrap_off")}
        >
          <WrapText size={13} />
        </button>
        <span>{i18nT("auto.Editor.utf_8_lf")}</span>
      </div>
    </>
  )
}
