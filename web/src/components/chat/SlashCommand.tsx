import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useAuiState } from "@assistant-ui/react";
import { useComposerRuntime } from "@assistant-ui/react";
import { Brain, Zap, Sparkles, Route, Eraser, BarChart3, Terminal, Puzzle, Network, Target } from "lucide-react";
import { useLoopRuntimeExtra } from "@/useLoopRuntime";
import { McpStatusPanel } from "../McpStatusPanel";
import type { PermissionMode } from "./PlanModeToggle";
import { useTranslation } from "react-i18next"

/**
 * One group of commands in the dropdown. Rendered with a small header.
 * Groups are stable; commands inside a group are filtered by query.
 */
type GroupId = "quick" | "plugin" | "skill";

interface SlashCommand {
  id: string;
  name?: string;
  nameKey?: string;
  description?: string;
  descriptionKey?: string;
  icon: React.ElementType;
  /** Which visual section this row belongs to. */
  group: GroupId;
  /**
   *   - "command" / "toggle": runs locally (clears composer text)
   *   - "agent":  inserted into composer as `/<id> ` for the agent to receive
   */
  action: "insert" | "toggle" | "command" | "agent";
  prefix: string;
  toggleKey?: "permissionMode";
  /** Required when action === "command"; identifies which runtime action to fire. */
  commandKey?: "clearContext" | "setMaxThinkingTokens" | "getContextUsage" | "openMcpPanel";
  /** Budget in tokens for setMaxThinkingTokens (null = unlimited). */
  tokens?: number | null;
  /** Show ON badge when true. */
  isActive?: boolean;
  /** For plugin commands: the plugin name (text before `:`). Used to sort
   *  rows of the same plugin together. */
  pluginName?: string;
}

const COMMANDS: SlashCommand[] = [
  {
    id: "think",
    nameKey: "slashCommand.think.name",
    descriptionKey: "slashCommand.think.description",
    icon: Brain,
    group: "quick",
    action: "command",
    prefix: "",
    commandKey: "setMaxThinkingTokens",
    tokens: 16000,
  },
  {
    id: "think-hard",
    nameKey: "slashCommand.thinkHard.name",
    descriptionKey: "slashCommand.thinkHard.description",
    icon: Zap,
    group: "quick",
    action: "command",
    prefix: "",
    commandKey: "setMaxThinkingTokens",
    tokens: 32000,
  },
  {
    id: "ultrathink",
    nameKey: "slashCommand.ultrathink.name",
    descriptionKey: "slashCommand.ultrathink.description",
    icon: Sparkles,
    group: "quick",
    action: "command",
    prefix: "",
    commandKey: "setMaxThinkingTokens",
    tokens: null,
  },
  {
    id: "plan",
    nameKey: "slashCommand.permission.name",
    descriptionKey: "slashCommand.permission.description",
    icon: Route,
    group: "quick",
    action: "toggle",
    prefix: "",
    toggleKey: "permissionMode",
  },
  {
    id: "goal",
    nameKey: "slashCommand.goal.name",
    descriptionKey: "slashCommand.goal.description",
    icon: Target,
    group: "quick",
    action: "agent",
    prefix: "",
  },
  {
    id: "usage",
    nameKey: "slashCommand.contextUsage.name",
    descriptionKey: "slashCommand.contextUsage.description",
    icon: BarChart3,
    group: "quick",
    action: "command",
    prefix: "",
    commandKey: "getContextUsage",
  },
  {
    id: "clear",
    nameKey: "slashCommand.clearContext.name",
    descriptionKey: "slashCommand.clearContext.description",
    icon: Eraser,
    group: "quick",
    action: "command",
    prefix: "",
    commandKey: "clearContext",
  },
  {
    id: "mcp",
    nameKey: "slashCommand.mcpServers.name",
    descriptionKey: "slashCommand.mcpServers.description",
    icon: Network,
    group: "quick",
    action: "command",
    prefix: "",
    commandKey: "openMcpPanel",
  },
];

/** Header text + sort order for each group. Groups missing rows are hidden. */
const GROUPS: { id: GroupId; labelKey: string }[] = [
  { id: "quick", labelKey: "slashCommand.groups.quick" },
  { id: "plugin", labelKey: "slashCommand.groups.plugin" },
  { id: "skill", labelKey: "slashCommand.groups.skill" },
];

/** Local-only command ids — when filtering against CC's reported list, these
 *  must never get hidden as duplicates of CC's "clear" etc. */
const LOCAL_IDS = new Set(COMMANDS.map((c) => c.id));

export default function SlashCommand() {
  const { t: i18nT } = useTranslation()
  const text = useAuiState((s) => s.composer.text);
  const composerRuntime = useComposerRuntime();
  const {
    permissionMode,
    setPermissionMode,
    clearContext,
    setMaxThinkingTokens,
    getContextUsage,
    availableSlashCommands,
    suppressSlashRef,
    loopId,
  } = useLoopRuntimeExtra();
  const [open, setOpen] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [filter, setFilter] = useState("");
  // /mcp opens a floating panel anchored above the composer. Rendered
  // alongside the slash-command dropdown but mutually independent.
  const [mcpOpen, setMcpOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  // Merge: built-in loopat quick-actions + commands reported by CC at init.
  // Group routing:
  //   - "<plugin>:<skill>"  → group:"plugin"  (loopat, jira-pack, …)
  //   - bare id, not local  → group:"skill"   (CC built-ins + workspace/personal loose skills)
  //   - local id            → already group:"quick" from COMMANDS
  const allCommands = useMemo<SlashCommand[]>(() => {
    const fromAgent: SlashCommand[] = availableSlashCommands
      .filter((cmd) => !LOCAL_IDS.has(cmd.name))
      .map((cmd) => {
        const isPlugin = cmd.name.includes(":");
        const pluginName = isPlugin ? cmd.name.split(":", 1)[0] : undefined;
        return {
          id: cmd.name,
          name: cmd.name,
          description: cmd.description || (isPlugin ? `from ${pluginName} plugin` : "skill"),
          icon: isPlugin ? Puzzle : Terminal,
          group: isPlugin ? ("plugin" as const) : ("skill" as const),
          action: "agent" as const,
          prefix: "",
          pluginName,
        };
      });
    return [...COMMANDS, ...fromAgent];
  }, [availableSlashCommands]);
  const commandLabel = useCallback((cmd: SlashCommand) => cmd.nameKey ? i18nT(cmd.nameKey) : (cmd.name ?? cmd.id), [i18nT]);
  const commandDescription = useCallback((cmd: SlashCommand) => cmd.descriptionKey ? i18nT(cmd.descriptionKey) : (cmd.description ?? ""), [i18nT]);

  const textTrimmed = typeof text === "string" ? text.trimStart() : text;
  let showDropdown =
    typeof textTrimmed === "string" &&
    textTrimmed.startsWith("/") &&
    !textTrimmed.includes(" ");
  // Suppress dropdown when text was set by history browsing (ArrowUp/Down)
  // so the menu doesn't interrupt the history-browsing experience.
  // The flag is reset by Composer on the next user keystroke.
  if (showDropdown && suppressSlashRef.current) {
    showDropdown = false;
  }

  const query = showDropdown ? textTrimmed.slice(1).toLowerCase() : "";

  // Apply filter, then bucket by group. Flat list still exists for keyboard nav.
  const filtered = useMemo(
    () =>
      allCommands.filter(
        (c) =>
          !query ||
          c.id.toLowerCase().includes(query) ||
          commandLabel(c).toLowerCase().includes(query) ||
          commandDescription(c).toLowerCase().includes(query),
      ),
    [allCommands, commandDescription, commandLabel, query],
  );

  /** Order rows for keyboard nav: by group order, then plugin grouping, then alpha. */
  const flatOrdered = useMemo(() => {
    const groupOrder: Record<GroupId, number> = { quick: 0, plugin: 1, skill: 2 };
    return [...filtered].sort((a, b) => {
      if (a.group !== b.group) return groupOrder[a.group] - groupOrder[b.group];
      if (a.group === "plugin") {
        if (a.pluginName !== b.pluginName)
          return (a.pluginName ?? "").localeCompare(b.pluginName ?? "");
      }
      return a.id.localeCompare(b.id);
    });
  }, [filtered]);

  /** Group → ordered list of rows in that group. Empty groups are dropped at render time. */
  const grouped = useMemo(() => {
    const m = new Map<GroupId, SlashCommand[]>();
    for (const c of flatOrdered) {
      const arr = m.get(c.group) ?? [];
      arr.push(c);
      m.set(c.group, arr);
    }
    return m;
  }, [flatOrdered]);

  useEffect(() => {
    if (showDropdown) {
      setOpen(true);
      setFilter(query);
      setSelectedIdx(0);
    } else {
      setOpen(false);
    }
  }, [showDropdown, query]);

  const executeCommand = useCallback(
    (cmd: SlashCommand) => {
      if (cmd.action === "toggle" && cmd.toggleKey === "permissionMode") {
        const modes: PermissionMode[] = ["bypassPermissions", "auto", "dontAsk", "acceptEdits", "plan", "default"];
        const idx = modes.indexOf(permissionMode);
        const next = modes[(idx + 1) % modes.length];
        setPermissionMode(next);
        composerRuntime.setText("");
      } else if (cmd.action === "command") {
        if (cmd.commandKey === "clearContext") {
          clearContext();
          composerRuntime.setText("");
        } else if (cmd.commandKey === "setMaxThinkingTokens") {
          setMaxThinkingTokens(cmd.tokens ?? null);
          composerRuntime.setText("");
        } else if (cmd.commandKey === "getContextUsage") {
          getContextUsage();
          composerRuntime.setText("");
        } else if (cmd.commandKey === "openMcpPanel") {
          setMcpOpen(true);
          composerRuntime.setText("");
        }
      } else if (cmd.action === "agent") {
        // CC-side command: fill the composer with `/<id> ` so the user can
        // submit (or keep typing args). Don't auto-send — same UX as CC.
        composerRuntime.setText(`/${cmd.id} `);
      }
      setOpen(false);
    },
    [composerRuntime, permissionMode, setPermissionMode, clearContext, setMaxThinkingTokens, getContextUsage],
  );

  // Keyboard navigation — uses capture phase to intercept before composer.
  // Index is into `flatOrdered` so it matches the visual order (with group
  // sections respected); group headers themselves aren't selectable.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSelectedIdx((prev) => Math.min(prev + 1, flatOrdered.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSelectedIdx((prev) => Math.max(prev - 1, 0));
      } else if ((e.key === "Enter" || e.key === "Tab") && flatOrdered.length > 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        executeCommand(flatOrdered[selectedIdx]);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        composerRuntime.setText("");
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [open, flatOrdered, selectedIdx, composerRuntime, executeCommand]);

  // Scroll selected into view — use data attribute because listRef.children
  // includes group header divs, so the index doesn't match flatOrdered.
  useEffect(() => {
    if (!listRef.current) return;
    const sel = listRef.current.querySelector(`[data-slash-idx="${selectedIdx}"]`) as HTMLElement | undefined;
    if (sel) sel.scrollIntoView({ block: "nearest" });
  }, [selectedIdx]);

  // Build a flat index → so each row knows its position in flatOrdered for
  // selection highlighting + onClick.
  let runningIdx = -1;

  // If only the MCP panel is open (no dropdown), render just it.
  if (mcpOpen && (!open || flatOrdered.length === 0)) {
    return (
      <div className="relative">
        <div className="absolute bottom-0 left-0 mb-1 w-[28rem] rounded-lg border border-gray-200 bg-white shadow-lg z-20">
          <McpStatusPanel onClose={() => setMcpOpen(false)} loopId={loopId} />
        </div>
      </div>
    );
  }

  if (!open || flatOrdered.length === 0) return null;

  return (
    <div className="relative">
      {mcpOpen && (
        <div className="absolute bottom-0 left-0 mb-1 w-[28rem] rounded-lg border border-gray-200 bg-white shadow-lg z-30">
          <McpStatusPanel onClose={() => setMcpOpen(false)} loopId={loopId} />
        </div>
      )}
      <div className="absolute bottom-0 left-0 mb-1 w-72 rounded-lg border border-gray-200 bg-white shadow-lg z-20">
        <div ref={listRef} className="max-h-72 overflow-y-auto py-1">
          {GROUPS.map((g) => {
            const rows = grouped.get(g.id);
            if (!rows || rows.length === 0) return null;
            return (
              <div key={g.id}>
                <div className="px-3 pt-2 pb-1">
                  <p className="text-[10px] font-medium text-gray-400 uppercase tracking-wider">
                    {i18nT(g.labelKey)}
                  </p>
                </div>
                {rows.map((cmd) => {
                  runningIdx += 1;
                  const myIdx = runningIdx;
                  const Icon = cmd.icon;
                  const isSelected = myIdx === selectedIdx;
                  const isActive =
                    (cmd.toggleKey === "permissionMode" &&
                      permissionMode !== "bypassPermissions") ||
                    cmd.isActive;
                  return (
                    <button
                      key={cmd.id}
                      type="button"
                      data-slash-idx={myIdx}
                      onMouseEnter={() => setSelectedIdx(myIdx)}
                      onMouseDown={(e) => {
                        e.preventDefault(); // prevent blur on textarea
                        executeCommand(cmd);
                      }}
                      className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-left transition-colors ${
                        isSelected ? "bg-blue-50" : "hover:bg-gray-50"
                      }`}
                    >
                      <Icon
                        className={`h-4 w-4 flex-shrink-0 ${
                          isActive ? "text-blue-600" : "text-gray-400"
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-sm font-medium text-gray-700">
                            /{cmd.id}
                          </span>
                          {cmd.action === "toggle" && isActive && (
                            <span className="rounded bg-blue-100 px-1 py-0.5 text-[9px] text-blue-600">{i18nT("auto.components.chat.SlashCommand.on")}</span>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 truncate">{commandDescription(cmd)}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
