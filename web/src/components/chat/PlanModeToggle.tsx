import { useState } from "react";
import {
  Shield,
  PenLine,
  Zap,
  ClipboardList,
  FastForward,
  Sparkles,
  X,
} from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger, PopoverClose } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next"

/**
 * Mirrors the SDK PermissionMode union. Kept in sync with
 * @anthropic-ai/claude-agent-sdk PermissionMode:
 *   'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto'
 */
export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk"
  | "auto";

const MODES: {
  id: PermissionMode;
  labelKey: string;
  descriptionKey: string;
  icon: React.ElementType;
  color: string;
  activeBg: string;
  activeBorder: string;
  activeHover: string;
}[] = [
  {
    id: "bypassPermissions",
    labelKey: "permissionMode.bypassPermissions.label",
    descriptionKey: "permissionMode.bypassPermissions.description",
    icon: Zap,
    color: "text-green-600",
    activeBg: "bg-green-50",
    activeBorder: "border-green-200",
    activeHover: "hover:bg-green-100",
  },
  {
    id: "auto",
    labelKey: "permissionMode.auto.label",
    descriptionKey: "permissionMode.auto.description",
    icon: Sparkles,
    color: "text-amber-600",
    activeBg: "bg-amber-50",
    activeBorder: "border-amber-200",
    activeHover: "hover:bg-amber-100",
  },
  {
    id: "dontAsk",
    labelKey: "permissionMode.dontAsk.label",
    descriptionKey: "permissionMode.dontAsk.description",
    icon: FastForward,
    color: "text-blue-600",
    activeBg: "bg-blue-50",
    activeBorder: "border-blue-200",
    activeHover: "hover:bg-blue-100",
  },
  {
    id: "acceptEdits",
    labelKey: "permissionMode.acceptEdits.label",
    descriptionKey: "permissionMode.acceptEdits.description",
    icon: PenLine,
    color: "text-yellow-600",
    activeBg: "bg-yellow-50",
    activeBorder: "border-yellow-200",
    activeHover: "hover:bg-yellow-100",
  },
  {
    id: "plan",
    labelKey: "permissionMode.plan.label",
    descriptionKey: "permissionMode.plan.description",
    icon: ClipboardList,
    color: "text-purple-600",
    activeBg: "bg-purple-50",
    activeBorder: "border-purple-200",
    activeHover: "hover:bg-purple-100",
  },
  {
    id: "default",
    labelKey: "permissionMode.default.label",
    descriptionKey: "permissionMode.default.description",
    icon: Shield,
    color: "text-gray-600",
    activeBg: "bg-gray-50",
    activeBorder: "border-gray-200",
    activeHover: "hover:bg-gray-100",
  },
];

interface PlanModeToggleProps {
  mode: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  className?: string;
}

export default function PlanModeToggle({
  mode,
  onChange,
  className = "",
}: PlanModeToggleProps) {
  const { t: i18nT } = useTranslation()
  const [open, setOpen] = useState(false);
  const current = MODES.find((m) => m.id === mode) ?? MODES[0];
  const CurrentIcon = current.icon;
  const isDefault = mode === "bypassPermissions";
  const currentLabel = i18nT(current.labelKey);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex h-8 items-center gap-1 rounded-lg border px-1.5 text-[10px] transition-all",
            isDefault
              ? "border-gray-200 bg-gray-50 text-gray-500 hover:bg-gray-100"
              : `${current.activeBorder} ${current.activeBg} ${current.color} ${current.activeHover}`,
            className,
          )}
          title={i18nT("permissionMode.modeTitle", { mode: currentLabel })}
          aria-label={i18nT("auto.components.chat.PlanModeToggle.select_permission_mode")}
        >
          <CurrentIcon className={cn("h-3 w-3", current.color)} />
          <span className="hidden font-medium sm:inline">{currentLabel}</span>
        </button>
      </PopoverTrigger>

      <PopoverContent className="w-56">
        <div className="flex items-center justify-between border-b border-gray-200 p-3">
          <h3 className="text-sm font-semibold text-gray-900">{i18nT("auto.components.chat.PlanModeToggle.permission_mode")}</h3>
          <PopoverClose asChild>
            <button
              type="button"
              className="rounded p-1 hover:bg-gray-100"
              aria-label={i18nT("auto.components.chat.PlanModeToggle.close")}
            >
              <X className="h-4 w-4 text-gray-500" />
            </button>
          </PopoverClose>
        </div>

        <div className="py-1">
          {MODES.map((m) => {
            const ModeIcon = m.icon;
            const isSelected = m.id === mode;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  onChange(m.id);
                  setOpen(false);
                }}
                className={cn(
                  "w-full px-4 py-2.5 text-left transition-colors hover:bg-gray-50",
                  isSelected && "bg-gray-50",
                )}
              >
                <div className="flex items-center gap-2.5">
                  <ModeIcon className={cn("h-4 w-4", m.color)} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          "text-sm font-medium",
                          isSelected ? "text-gray-900" : "text-gray-700",
                        )}
                      >
                        {i18nT(m.labelKey)}
                      </span>
                      {isSelected && (
                        <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[9px] text-blue-700">{i18nT("auto.components.chat.PlanModeToggle.active")}</span>
                      )}
                    </div>
                    <p className="text-xs text-gray-500">{i18nT(m.descriptionKey)}</p>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
