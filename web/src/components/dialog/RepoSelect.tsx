import { useEffect, useMemo, useRef, useState } from "react"
import { Check, ChevronsUpDown, Search } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { fuzzyMatch } from "@/lib/fuzzy"
import { useTranslation } from "react-i18next"
type RepoEntry = { name: string; remote?: string; path?: string }

export function RepoSelect({
  value,
  onChange,
  repos,
  className,
}: {
  value: string
  onChange: (csv: string) => void
  repos: RepoEntry[]
  className?: string
}) {
  const { t: i18nT } = useTranslation()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [activeIdx, setActiveIdx] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const selectedSet = useMemo(() => new Set(value.split(",").map(s => s.trim()).filter(Boolean)), [value])

  const filtered = useMemo(() => {
    const q = query.trim()
    if (!q) return repos
    const scored: { repo: RepoEntry; score: number }[] = []
    for (const r of repos) {
      const best = Math.max(
        fuzzyMatch(q, r.name) ?? -1,
        fuzzyMatch(q, r.remote ?? "") ?? -1,
        fuzzyMatch(q, r.path ?? "") ?? -1,
      )
      if (best >= 0) scored.push({ repo: r, score: best })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.map((s) => s.repo)
  }, [repos, query])

  const totalCount = filtered.length

  useEffect(() => {
    if (open) {
      setQuery("")
      setActiveIdx(0)
      requestAnimationFrame(() => searchRef.current?.focus())
    }
  }, [open])

  useEffect(() => {
    if (activeIdx >= totalCount) setActiveIdx(Math.max(0, totalCount - 1))
  }, [totalCount, activeIdx])

  useEffect(() => {
    if (!open) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`)
    el?.scrollIntoView({ block: "nearest" })
  }, [activeIdx, open])

  function toggle(name: string) {
    const next = new Set(selectedSet)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    onChange([...next].join(","))
  }

  function pickByIndex(idx: number) {
    const r = filtered[idx]
    if (!r) return
    toggle(r.name)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActiveIdx((i) => Math.min(totalCount - 1, i + 1))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActiveIdx((i) => Math.max(0, i - 1))
    } else if (e.key === "Enter") {
      e.preventDefault()
      if (totalCount > 0) pickByIndex(activeIdx)
    } else if (e.key === "Escape") {
      setOpen(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-haspopup="listbox"
          aria-expanded={open}
          className={cn(
            "w-full flex items-center justify-between gap-2 px-2 py-1.5 text-sm border border-gray-300 rounded outline-none focus:border-gray-500 bg-white text-left min-h-[34px]",
            className,
          )}
        >
          {selectedSet.size === 0 ? (
            <span className="text-gray-500">{i18nT("auto.components.dialog.RepoSelect.select_repos")}</span>
          ) : (
            <span className="flex flex-wrap gap-1 min-w-0 flex-1">
              {[...selectedSet].map(name => (
                <span key={name} className="inline-flex items-center gap-0.5 bg-gray-100 text-gray-800 text-xs px-1.5 py-0.5 rounded">
                  {name}
                  <span
                    role="button"
                    onPointerDown={(e) => { e.preventDefault(); e.stopPropagation() }}
                    onClick={(e) => { e.stopPropagation(); toggle(name) }}
                    className="ml-0.5 text-gray-400 hover:text-gray-700 cursor-pointer"
                  >×</span>
                </span>
              ))}
            </span>
          )}
          <ChevronsUpDown className="h-3.5 w-3.5 text-gray-400 shrink-0" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        sideOffset={4}
        className="w-[var(--radix-popover-trigger-width)] p-0"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          searchRef.current?.focus()
        }}
      >
        <div className="flex items-center gap-1.5 border-b border-gray-200 px-2 py-1.5">
          <Search className="h-3.5 w-3.5 text-gray-400 shrink-0" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIdx(0)
            }}
            onKeyDown={onKeyDown}
            placeholder={i18nT("auto.components.dialog.RepoSelect.search_repos")}
            className="w-full bg-transparent text-sm outline-none placeholder:text-gray-400"
          />
        </div>

        <div
          ref={listRef}
          role="listbox"
          className="max-h-64 overflow-y-auto py-1"
        >
          {filtered.map((r, i) => (
            <Row
              key={r.name}
              idx={i}
              active={activeIdx === i}
              selected={selectedSet.has(r.name)}
              onMouseEnter={() => setActiveIdx(i)}
              onClick={() => pickByIndex(i)}
            >
              <div className="text-sm text-gray-900">{r.name}</div>
              {(r.remote || r.path) && (
                <div className="text-[11px] text-gray-400 truncate">
                  {r.remote ?? r.path}
                </div>
              )}
            </Row>
          ))}
          {filtered.length === 0 && (
            <div className="px-3 py-4 text-center text-xs text-gray-400">{i18nT("auto.components.dialog.RepoSelect.no_repos_match")}</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function Row({
  idx,
  active,
  selected,
  onMouseEnter,
  onClick,
  children,
}: {
  idx: number
  active: boolean
  selected: boolean
  onMouseEnter: () => void
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <div
      role="option"
      aria-selected={selected}
      data-idx={idx}
      onMouseEnter={onMouseEnter}
      onMouseDown={(e) => {
        // prevent the search input from losing focus before click fires
        e.preventDefault()
      }}
      onClick={onClick}
      className={cn(
        "flex items-start gap-2 px-2 py-1.5 cursor-pointer",
        active && "bg-gray-100",
      )}
    >
      <div className="min-w-0 flex-1">{children}</div>
      {selected && <Check className="h-3.5 w-3.5 text-gray-500 mt-0.5 shrink-0" />}
    </div>
  )
}
