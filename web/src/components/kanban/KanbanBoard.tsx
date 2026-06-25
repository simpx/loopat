import { useEffect, useState, useCallback, useRef, forwardRef, useImperativeHandle } from "react"
import {
  DndContext,
  DragOverlay,
  closestCenter,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type DragOverEvent,
} from "@dnd-kit/core"
import { SortableContext, arrayMove, verticalListSortingStrategy, horizontalListSortingStrategy } from "@dnd-kit/sortable"
import { listKanbanColumns, getKanbanConfig, saveKanbanColumnOrder, toggleKanbanCard, moveKanbanCard, reorderKanbanCards, createKanbanColumn, type KanbanCard, type KanbanColumn } from "../../api"
import { KanbanColumn as KanbanColumnView } from "./KanbanColumn"
import { KanbanCardStatic } from "./KanbanCardView"
import { useKanbanWebSocket } from "../../useKanbanWebSocket"
import { useTranslation } from "react-i18next"

export type KanbanBoardHandle = { refresh: () => void }

export const KanbanBoard = forwardRef<KanbanBoardHandle, {
  board: string
  onCardClick: (card: KanbanCard, filename: string) => void
  onCardArchive: (card: KanbanCard, colFilename: string) => void
  showArchived: boolean
}>(function KanbanBoard({
  board,
  onCardClick,
  onCardArchive,
  showArchived,
}, ref) {
  const { t: i18nT } = useTranslation()
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 5 } })
  )
  const [columns, setColumns] = useState<KanbanColumn[]>([])
  const [orderedFiles, setOrderedFiles] = useState<string[]>([])
  const [colConfig, setColConfig] = useState<{ file: string; color?: string }[]>([])
  const [loading, setLoading] = useState(true)
  const [activeCard, setActiveCard] = useState<KanbanCard | null>(null)
  const [activeColumn, setActiveColumn] = useState<KanbanColumn | null>(null)
  const [newColOpen, setNewColOpen] = useState(false)
  const [newColName, setNewColName] = useState("")
  const [dropColIndex, setDropColIndex] = useState<number | null>(null)
  const isDraggingColRef = useRef(false)

  const refresh = useCallback(() => {
    Promise.all([listKanbanColumns(board), getKanbanConfig(board)]).then(([cols, cfg]) => {
      // sort: config order first, then remaining columns
      const sorted = [...cols].sort((a, b) => {
        const ai = cfg.findIndex((c) => c.file === a.filename)
        const bi = cfg.findIndex((c) => c.file === b.filename)
        if (ai >= 0 && bi >= 0) return ai - bi
        if (ai >= 0) return -1
        if (bi >= 0) return 1
        return a.title.localeCompare(b.title)
      })
      setColumns(sorted)
      setOrderedFiles(sorted.map((c) => c.filename))
      setColConfig(cfg)
      setLoading(false)
    })
  }, [board])

  useImperativeHandle(ref, () => ({ refresh }), [refresh])

  const connected = useKanbanWebSocket(refresh)

  useEffect(() => { refresh() }, [refresh])

  function findCard(cid: string): [string, number] | null {
    for (const col of columns) {
      const idx = col.cards.findIndex((c) => c.cid === cid)
      if (idx >= 0) return [col.filename, idx]
    }
    return null
  }

  function handleDragStart(event: DragStartEvent) {
    const cid = event.active.id as string
    if (cid.startsWith("col:")) {
      isDraggingColRef.current = true
      const col = columns.find((c) => c.filename === cid.slice(4))
      if (col) setActiveColumn(col)
    } else {
      isDraggingColRef.current = false
      const card = event.active.data.current?.card as KanbanCard | undefined
      if (card) setActiveCard(card)
    }
  }

  function resolveColFile(overId: string): string | null {
    // Direct column droppable
    if (overId.startsWith("col:")) return overId.slice(4)
    if (visibleColumns.some((c) => c.filename === overId)) return overId
    // Card droppable — find which column it belongs to
    for (const col of visibleColumns) {
      if (col.cards.some((c) => c.cid === overId)) return col.filename
    }
    return null
  }

  function handleDragOver(event: DragOverEvent) {
    if (!isDraggingColRef.current) {
      setDropColIndex(null)
      return
    }
    const { active, over, collisions } = event
    if (!over) { setDropColIndex(null); return }

    const overFile = resolveColFile(over.id as string)
    if (!overFile) { setDropColIndex(null); return }
    const overColIdx = visibleColumns.findIndex((c) => c.filename === overFile)
    if (overColIdx < 0) { setDropColIndex(null); return }

    const activeFile = resolveColFile(active.id as string)
    const activeColIdx = activeFile ? visibleColumns.findIndex((c) => c.filename === activeFile) : -1
    if (activeColIdx < 0) { setDropColIndex(null); return }
    if (activeColIdx === overColIdx) { setDropColIndex(null); return }

    // Use the first collision from closestCenter to determine left/right
    const firstCollision = collisions?.[0]
    if (!firstCollision) { setDropColIndex(null); return }

    const activeCenter = active.rect.current.translated
      ? active.rect.current.translated.left + (active.rect.current.translated.width ?? 0) / 2
      : 0
    const collisionCenter = firstCollision.data?.droppableRect
      ? firstCollision.data.droppableRect.left + firstCollision.data.droppableRect.width / 2
      : 0

    const idx = activeCenter < collisionCenter ? overColIdx : overColIdx + 1
    setDropColIndex(idx >= 0 && idx <= visibleColumns.length ? idx : null)
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveCard(null)
    setActiveColumn(null)
    setDropColIndex(null)
    isDraggingColRef.current = false
    const { active, over } = event
    if (!over) return

    const activeId = active.id as string

    // ── column reorder ──
    if (activeId.startsWith("col:")) {
      const fromFile = activeId.slice(4)
      const toFile = resolveColFile(over.id as string)
      if (!toFile || fromFile === toFile) return

      const oldIdx = orderedFiles.indexOf(fromFile)
      const overColIdx = orderedFiles.indexOf(toFile)
      if (oldIdx < 0 || overColIdx < 0) return

      // Same center comparison as handleDragOver
      const firstCollision = event.collisions?.[0]
      const activeCenter = active.rect.current.translated
        ? active.rect.current.translated.left + (active.rect.current.translated.width ?? 0) / 2
        : 0
      const collisionCenter = firstCollision?.data?.droppableRect
        ? firstCollision.data.droppableRect.left + firstCollision.data.droppableRect.width / 2
        : 0
      // gapIdx is in gap-space (0..N) — same as the indicator position. arrayMove's
      // `to` is the final element index; when moving forward, removing the source
      // shifts subsequent indices, so the final index is gapIdx - 1.
      const gapIdx = activeCenter < collisionCenter ? overColIdx : overColIdx + 1
      const finalIdx = oldIdx < gapIdx ? gapIdx - 1 : gapIdx
      const clampedIdx = Math.max(0, Math.min(finalIdx, orderedFiles.length - 1))
      if (clampedIdx === oldIdx) return

      const newOrder = arrayMove([...orderedFiles], oldIdx, clampedIdx)
      setOrderedFiles(newOrder)

      setColumns((prev) => {
        const copy = [...prev]
        copy.sort((a, b) => {
          const ai = newOrder.indexOf(a.filename)
          const bi = newOrder.indexOf(b.filename)
          if (ai >= 0 && bi >= 0) return ai - bi
          if (ai >= 0) return -1
          if (bi >= 0) return 1
          return 0
        })
        return copy
      })
      saveKanbanColumnOrder(board, newOrder)
      return
    }

    // ── card drag ──
    const cid = activeId
    const from = findCard(cid)
    if (!from) return
    const [fromFile, srcIdx] = from

    let toFile: string | null = null
    let toIndex: number | undefined

    if (columns.some((c) => c.filename === over.id) || (over.id as string).startsWith("col:")) {
      toFile = (over.id as string).startsWith("col:") ? (over.id as string).slice(4) : over.id as string
    } else {
      const target = findCard(over.id as string)
      if (target) { toFile = target[0]; toIndex = target[1] }
    }
    if (!toFile) return

    setColumns((prev) => {
      const next = prev.map((col) => ({ ...col, cards: [...col.cards] }))
      const srcCol = next.find((c) => c.filename === fromFile)!
      const dstCol = next.find((c) => c.filename === toFile)!
      const si = srcCol.cards.findIndex((c) => c.cid === cid)
      if (si < 0) return next
      if (fromFile === toFile) {
        const ti = toIndex ?? dstCol.cards.length - 1
        if (si !== ti) dstCol.cards = arrayMove(dstCol.cards, si, ti)
      } else {
        const [moved] = srcCol.cards.splice(si, 1)
        if (toIndex !== undefined) dstCol.cards.splice(toIndex, 0, moved)
        else dstCol.cards.push(moved)
      }
      return next
    })

    if (fromFile !== toFile) {
      moveKanbanCard(board, fromFile, cid, toFile, toIndex)
    } else if (fromFile === toFile && toIndex !== undefined && srcIdx !== toIndex) {
      const col = columns.find((c) => c.filename === fromFile)
      if (col) {
        const cards = [...col.cards]
        const [moved] = cards.splice(srcIdx, 1)
        const ti = toIndex > srcIdx ? toIndex - 1 : toIndex
        cards.splice(ti, 0, moved)
        reorderKanbanCards(board, fromFile, cards.map((c) => c.cid))
      }
    }
  }

  function handleToggle(colFilename: string, card: KanbanCard) {
    const next = !card.done
    setColumns((prev) => prev.map((col) =>
      col.filename === colFilename
        ? { ...col, cards: col.cards.map((c) => (c.cid === card.cid ? { ...c, done: next } : c)) }
        : col
    ))
    toggleKanbanCard(board, colFilename, card.cid)
  }

  async function handleCreateColumn() {
    const name = newColName.trim()
    if (!name) return
    const ok = await createKanbanColumn(board, name)
    if (ok) { setNewColOpen(false); setNewColName(""); refresh() }
  }

  // Filter out archived.md unless showArchived is toggled
  const visibleColumns = columns.filter((c) => showArchived || c.filename !== "archived.md")
  const hasArchived = columns.some((c) => c.filename === "archived.md")

  if (loading) return <div className="flex items-center justify-center h-full"><div className="text-[12px] text-gray-400 italic">loading…</div></div>

  const totalCards = columns.reduce((s, c) => s + c.cards.length, 0)
  if (totalCards === 0 && columns.length === 0) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="flex flex-col items-center gap-3 text-gray-500">
          <div className="text-[13px]">{i18nT("auto.components.kanban.KanbanBoard.no_kanban_columns_in_notes_focus_boards")}{board}/</div>
          {newColOpen ? (
            <div className="w-56 bg-gray-50 rounded-lg p-3 space-y-2">
              <input type="text" value={newColName} onChange={(e) => setNewColName(e.target.value)} autoFocus
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) handleCreateColumn() }}
                className="w-full text-[13px] border border-gray-300 rounded px-2 py-1.5 outline-none focus:border-gray-500" placeholder={i18nT("auto.components.kanban.KanbanBoard.column_name")} />
              <div className="flex items-center gap-1.5">
                <button onClick={handleCreateColumn} disabled={!newColName.trim()} className="px-2.5 h-7 rounded text-[11px] bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40">{i18nT("auto.components.kanban.KanbanBoard.create")}</button>
                <button onClick={() => { setNewColOpen(false); setNewColName("") }} className="px-2.5 h-7 rounded text-[11px] text-gray-500 hover:bg-gray-200">✕</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setNewColOpen(true)} className="px-3 h-8 rounded text-sm bg-gray-900 text-white hover:bg-gray-700">{i18nT("auto.components.kanban.KanbanBoard.create_first_column")}</button>
          )}
        </div>
      </div>
    )
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragStart={handleDragStart} onDragOver={handleDragOver} onDragEnd={handleDragEnd}>
      <SortableContext items={visibleColumns.map((c) => `col:${c.filename}`)} strategy={horizontalListSortingStrategy}>
        <div className="h-full flex gap-3 px-3 py-3 overflow-x-auto">
          {visibleColumns.map((col, idx) => {
            const cfg = colConfig.find((c) => c.file === col.filename)
            return [
              dropColIndex === idx && (
                <div key={`indicator-${col.filename}`} className="w-0.5 shrink-0 bg-blue-500 rounded-full self-stretch" />
              ),
              <SortableContext key={col.filename} items={col.cards.map((c) => c.cid)} strategy={verticalListSortingStrategy}>
                <KanbanColumnView
                  board={board}
                  column={{ id: col.filename, label: col.title }}
                  cards={col.cards}
                  onCardClick={(card) => onCardClick(card, col.filename)}
                  onCardToggle={(card) => handleToggle(col.filename, card)}
                  onCardArchive={(card) => onCardArchive(card, col.filename)}
                  onCardSaved={refresh}
                  onColumnSaved={refresh}
                  color={cfg?.color}
                />
              </SortableContext>,
            ];})}
          {dropColIndex === visibleColumns.length && (
            <div key="indicator-end" className="w-0.5 shrink-0 bg-blue-500 rounded-full self-stretch" />
          )}
          {newColOpen ? (
            <div className="w-56 shrink-0 bg-gray-50 rounded-lg p-3 space-y-2 h-fit">
              <input type="text" value={newColName} onChange={(e) => setNewColName(e.target.value)} autoFocus
                onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) handleCreateColumn() }}
                className="w-full text-[13px] border border-gray-300 rounded px-2 py-1.5 outline-none focus:border-gray-500" placeholder={i18nT("auto.components.kanban.KanbanBoard.column_name")} />
              <div className="flex items-center gap-1.5">
                <button onClick={handleCreateColumn} disabled={!newColName.trim()} className="px-2.5 h-7 rounded text-[11px] bg-gray-900 text-white hover:bg-gray-700 disabled:opacity-40">{i18nT("auto.components.kanban.KanbanBoard.create")}</button>
                <button onClick={() => { setNewColOpen(false); setNewColName("") }} className="px-2.5 h-7 rounded text-[11px] text-gray-500 hover:bg-gray-200">✕</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setNewColOpen(true)} className="w-56 shrink-0 h-fit rounded-lg border border-dashed border-gray-300 bg-gray-50 hover:bg-gray-100 py-3 text-[12px] text-gray-400">{i18nT("auto.components.kanban.KanbanBoard.new_column")}</button>
          )}
        </div>
      </SortableContext>
      <DragOverlay>
        {activeCard ? (
          <div className="rotate-2 w-64"><KanbanCardStatic card={activeCard} /></div>
        ) : activeColumn ? (
          <div className="w-64 shrink-0 flex flex-col rounded-lg bg-gray-50 shadow-xl opacity-90 min-h-[120px]">
            <div className="flex items-center gap-2 px-2 py-2">
              <span className="text-gray-400 text-[10px] shrink-0">⋮⋮</span>
              <span className="text-[11px] uppercase tracking-wider text-gray-500 font-medium">{activeColumn.title}</span>
              <span className="text-[10px] font-mono text-gray-400 bg-gray-200 px-1.5 py-0.5 rounded-full">{activeColumn.cards.length}</span>
            </div>
            <div className="flex-1 px-1 pb-1 flex flex-col gap-1.5">
              {activeColumn.cards.length === 0 ? (
                <div className="text-[11px] text-gray-300 italic px-2 py-4 text-center">{i18nT("auto.components.kanban.KanbanBoard.drop_here")}</div>
              ) : (
                activeColumn.cards.map((card) => (
                  <KanbanCardStatic key={card.cid} card={card} />
                ))
              )}
            </div>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  )
})
