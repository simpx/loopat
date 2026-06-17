import {
  MessagePrimitive,
  useAuiState,
} from "@assistant-ui/react";
import { BrainIcon, ChevronDownIcon, RotateCcwIcon, WrenchIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { MarkdownBlock, MarkdownFromText } from "./MarkdownBlock";
import { useSmoothStream } from "@/lib/useSmoothStream";
import ToolRenderer from "./ToolRenderer";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { useLoopRuntimeExtra, type TurnStats } from "@/useLoopRuntime";
import { cn } from "@/lib/utils";
import ErrorBoundary from "./ErrorBoundary";
import MessageCopyButton from "./MessageCopyButton";
import { useTranslation } from "react-i18next"

function extractTime(messageId: string | undefined): string {
  if (!messageId) return "";
  const match = messageId.match(/(\d{13})/);
  if (match) {
    return new Date(parseInt(match[1], 10)).toLocaleTimeString();
  }
  return "";
}

/** Compact one-line per-turn stats footer, e.g.
 *  `Tokens: 12,345 ↑10,000 ↓2,345  ·  TTFT 1.2s  ·  8.7s`. */
function formatTurnStats(s: TurnStats): string {
  const segs = [
    `Tokens: ${(s.input + s.output).toLocaleString()} ↑${s.input.toLocaleString()} ↓${s.output.toLocaleString()}`,
  ];
  if (s.ttftMs != null) segs.push(`TTFT ${(s.ttftMs / 1000).toFixed(1)}s`);
  segs.push(`${(s.totalMs / 1000).toFixed(1)}s`);
  return segs.join("  ·  ");
}

/* ─── JSON detection helper ─── */

function JsonBlock({ content }: { content: string }) {
  const { t: i18nT } = useTranslation()
  const trimmed = content.trim();
  if (
    !(trimmed.startsWith("{") || trimmed.startsWith("[")) ||
    !(trimmed.endsWith("}") || trimmed.endsWith("]"))
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    const formatted = JSON.stringify(parsed, null, 2);
    return (
      <div className="my-2">
        <div data-copy-ignore="" className="mb-2 flex select-none items-center gap-2 text-sm text-gray-500">
          <svg
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"
            />
          </svg>
          <span className="font-medium">{i18nT("auto.components.chat.AssistantMessage.json")}</span>
        </div>
        <div className="overflow-hidden rounded-lg border border-gray-600/30 bg-gray-900">
          <pre className="overflow-x-auto p-4">
            <code className="block whitespace-pre font-mono text-sm text-gray-200">
              {formatted}
            </code>
          </pre>
        </div>
      </div>
    );
  } catch {
    return null;
  }
}

/* ─── Smooth text part (for streaming) ─── */

function SmoothTextPart({
  rawText,
  isStreaming,
}: {
  rawText: string;
  isStreaming: boolean;
}) {
  const { displayedText, addChunk, reset } = useSmoothStream({
    streamDone: !isStreaming,
  });
  const prevRef = useRef("");

  useEffect(() => {
    const prev = prevRef.current;
    if (rawText.startsWith(prev)) {
      const delta = rawText.slice(prev.length);
      if (delta) addChunk(delta);
    } else if (rawText !== prev) {
      reset(rawText);
    }
    prevRef.current = rawText;
  }, [rawText, addChunk, reset]);

  // When not streaming, render the full raw text directly
  if (!isStreaming) {
    return <MarkdownFromText text={rawText} />;
  }

  // While streaming, render smoothed text
  return <MarkdownFromText text={displayedText} />;
}

/* ─── Thinking block with timer, preview, and pulsing indicator ─── */

function ThinkingBlock({
  running,
  messageRunning,
  thinkingOpen,
  setThinkingOpen,
  thinkingText,
  charCount,
  children,
}: {
  running: boolean;
  messageRunning?: boolean;
  thinkingOpen: boolean;
  setThinkingOpen: (open: boolean) => void;
  thinkingText: string;
  charCount: number;
  children: React.ReactNode;
}) {
  const { t: i18nT } = useTranslation()
  const [elapsed, setElapsed] = useState(0);
  const startTimeRef = useRef<number | null>(null);
  const finalDurationRef = useRef<number | null>(null);
  const wasRunningRef = useRef(false);
  const didAutoOpenRef = useRef(false);

  // Auto-open when thinking starts running
  useEffect(() => {
    if (running && !didAutoOpenRef.current) {
      setThinkingOpen(true);
      didAutoOpenRef.current = true;
    }
  }, [running, setThinkingOpen]);

  // Timer: update every 100ms while running
  useEffect(() => {
    if (running) {
      if (startTimeRef.current === null) {
        startTimeRef.current = Date.now();
      }
      wasRunningRef.current = true;
      const interval = setInterval(() => {
        if (startTimeRef.current !== null) {
          setElapsed((Date.now() - startTimeRef.current) / 1000);
        }
      }, 100);
      return () => clearInterval(interval);
    } else {
      // Capture final duration when thinking stops
      if (startTimeRef.current !== null && finalDurationRef.current === null) {
        finalDurationRef.current =
          (Date.now() - startTimeRef.current) / 1000;
        setElapsed(finalDurationRef.current);
      }
    }
  }, [running]);

  // Auto-collapse when thinking completes
  useEffect(() => {
    if (wasRunningRef.current && !running) {
      setThinkingOpen(false);
    }
  }, [running, setThinkingOpen]);

  const isOpen = thinkingOpen;

  const duration = finalDurationRef.current;
  const label = running
    ? charCount > 0
      ? `Thinking · ${charCount.toLocaleString()} chars`
      : i18nT("auto.components.chat.AssistantMessage.thinking")
    : duration !== null
      ? `Thought for ${duration.toFixed(1)}s`
      : charCount > 0
        ? `Thinking · ${charCount.toLocaleString()} chars`
        : i18nT("auto.components.chat.AssistantMessage.thinking");

  // Last 5 non-empty lines for scrolling preview
  const lines = thinkingText.split("\n").filter(Boolean);
  const previewLines = lines.slice(-5);

  // When the entire message is done and thinking is collapsed, render as a
  // compact inline pill instead of a full-width collapsible bar.
  if (!messageRunning && !running && !isOpen) {
    return (
      <button
        type="button"
        data-copy-ignore=""
        onClick={() => setThinkingOpen(true)}
        className="my-0.5 inline-flex items-center gap-1 rounded-full border border-gray-100 bg-gray-50/50 px-2 py-0.5 text-[11px] text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-500 select-none"
      >
        <BrainIcon className="h-2.5 w-2.5 shrink-0" />
        <span>{label}</span>
        <ChevronDownIcon className="h-2.5 w-2.5 shrink-0" />
      </button>
    );
  }

  return (
    <Collapsible
      open={isOpen}
      onOpenChange={setThinkingOpen}
      className="group/think my-1 w-full overflow-hidden rounded-md border border-gray-100 bg-gray-50/50"
    >
      <CollapsibleTrigger
        data-copy-ignore=""
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs transition-colors hover:bg-gray-100/50 select-none"
      >
        <BrainIcon
          className={cn(
            "h-3 w-3 shrink-0 transition-colors",
            running ? "animate-pulse text-purple-400" : "text-gray-400",
          )}
        />
        <span className="text-gray-400">{label}</span>
        {running && (
          <span className="shrink-0 rounded px-1 py-px text-[10px] font-medium text-gray-400 tabular-nums">
            {elapsed.toFixed(1)}s
          </span>
        )}
        <ChevronDownIcon
          className={cn(
            "ml-auto h-3 w-3 shrink-0 text-gray-300 transition-transform",
            isOpen && "rotate-180",
          )}
        />
      </CollapsibleTrigger>

      {/* Scrolling preview when collapsed and running */}
      {running && !isOpen && previewLines.length > 0 && (
        <div className="relative h-16 overflow-hidden border-t border-gray-100 px-3 py-1">
          <div className="thinking-scroll-inner text-[11px] text-gray-400 leading-relaxed">
            {previewLines.map((line, i) => (
              <div key={i} className="truncate">
                {line}
              </div>
            ))}
          </div>
          {/* Fade masks */}
          <div className="pointer-events-none absolute inset-x-0 top-0 h-4 bg-gradient-to-b from-gray-50/80 to-transparent" />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-gray-50/80 to-transparent" />
        </div>
      )}

      <CollapsibleContent
        className={cn(
          "overflow-hidden",
          "data-[state=open]:animate-collapsible-down",
          "data-[state=closed]:animate-collapsible-up",
        )}
      >
        <div className="border-t border-gray-100 px-3 py-2">
          <div className="max-h-64 overflow-y-auto text-[12px] text-gray-500 leading-relaxed">
            {children}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/* ─── Dot type for message-level indicator ─── */

type DotType = "gray" | "green" | "blink-green";

function getDotType(parts: any[]): DotType {
  let hasRunning = false;
  let hasTool = false;
  for (const p of parts) {
    if (p?.type === "tool-call") {
      hasTool = true;
      if (p?.status?.type === "running") hasRunning = true;
    }
  }
  if (hasRunning) return "blink-green";
  if (hasTool) return "green";
  return "gray";
}

/* ─── Collapsible tool-call group ─── */

function ToolCallGroup({ count, hasRunning, isRunning, runningToolName, children }: { count: number; hasRunning: boolean; isRunning?: boolean; runningToolName?: string; children: React.ReactNode }) {
  const { t: i18nT } = useTranslation()
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // Auto-collapse when the message finishes (isRunning → false); force open
  // while the message is running so users can watch tool results stream in.
  // Falls back to hasRunning when isRunning is not provided.
  const effectiveOpen = (isRunning ?? hasRunning) || open;

  // Auto-scroll to the currently running tool when expanded
  useEffect(() => {
    if (!effectiveOpen || !runningToolName || !contentRef.current) return;
    const container = contentRef.current;
    const target = container.querySelector<HTMLElement>(
      `[data-tool-name="${CSS.escape(runningToolName)}"]`,
    );
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [effectiveOpen, runningToolName]);

  // Done + collapsed → compact inline pill so consecutive thinking/tool pills
  // flow on one row inside group-pillRow. Matches ThinkingBlock's pill shape.
  if (!isRunning && !hasRunning && !effectiveOpen) {
    return (
      <button
        type="button"
        data-copy-ignore=""
        onClick={() => setOpen(true)}
        className="my-0.5 inline-flex items-center gap-1 rounded-full border border-gray-100 bg-gray-50/50 px-2 py-0.5 text-[11px] text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-500 select-none"
      >
        <WrenchIcon className="h-2.5 w-2.5 shrink-0" />
        <span>{i18nT("auto.components.chat.AssistantMessage.used")}{count} tool{count !== 1 ? "s" : ""}</span>
        <ChevronDownIcon className="h-2.5 w-2.5 shrink-0" />
      </button>
    );
  }

  return (
    <Collapsible
      open={effectiveOpen}
      onOpenChange={setOpen}
      className="my-1 w-full overflow-hidden rounded-md border border-gray-100 bg-gray-50/50"
    >
      <CollapsibleTrigger
        data-copy-ignore=""
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs transition-colors hover:bg-gray-100/50 select-none"
      >
        <WrenchIcon className={cn("h-3 w-3 shrink-0 transition-colors", hasRunning ? "text-sky-500" : "text-gray-400")} />
        {hasRunning && runningToolName ? (
          <span
            key={runningToolName}
            className="truncate text-gray-500 animate-[toolHeaderFade_0.25s_ease-out]"
          >{i18nT("auto.components.chat.AssistantMessage.running")}<span className="font-medium text-gray-700">{runningToolName}</span>
            <span className="text-gray-300"> &middot; {count} tools</span>
          </span>
        ) : (
          <span className="text-gray-400">{i18nT("auto.components.chat.AssistantMessage.used")}{count} tool{count !== 1 ? "s" : ""}
          </span>
        )}
        <ChevronDownIcon
          className={cn(
            "ml-auto h-3 w-3 shrink-0 text-gray-300 transition-transform",
            effectiveOpen && "rotate-180",
          )}
        />
      </CollapsibleTrigger>
      <CollapsibleContent
        className={cn(
          "overflow-hidden",
          "data-[state=open]:animate-collapsible-down",
          "data-[state=closed]:animate-collapsible-up",
        )}
      >
        <div ref={contentRef} className="border-t border-gray-100 px-1 py-1 max-h-[60vh] overflow-y-auto">
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/* ─── Assistant message ─── */

export default function AssistantMessage() {
  const { t: i18nT } = useTranslation()
  // IMPORTANT: call ALL hooks before any conditional early return so React's
  // hook-order invariant holds across renders (content shape changes during
  // streaming / clear-boundary insertion).
  const messageId = useAuiState((s) => s.message.id);
  const { toolProgressMap, taskMap, thinkingOpen, setThinkingOpen, retryLastUser, turnStatsByMessageId } = useLoopRuntimeExtra();
  const messageParts = useAuiState((s) => s.message.content);
  const textContent = useAuiState((s) => {
    const parts = s.message.content;
    if (!Array.isArray(parts)) return "";
    return parts
      .filter((p: { type: string }) => p.type === "text")
      .map((p: { text?: string }) => p.text ?? "")
      .join("");
  });
  const isRunning = useAuiState((s) => s.message.status?.type === "running");
  const isLast = useAuiState((s) => s.message.isLast);
  // Show retry on the last completed assistant message — works for both
  // provider errors and "I want a different answer" cases. Re-posts the most
  // recent user message verbatim. Skip on bash echo messages (upstream guard).
  const showRetry = !isRunning && isLast && !textContent.startsWith("```bash");

  // Classify the last failed turn so the hint is actionable AND accurate.
  // Provider errors get retried by the SDK and often surface as a cryptic
  // "Unable to connect to API (ConnectionRefused)" — but the real cause is just
  // as often throttling / quota, model-access, or a bad request as a wrong key.
  // Don't blame the API key when it isn't one: match the specific signature and
  // fall back to a neutral message (NOT "key invalid") for bare ConnectionRefused.
  const errorHint = ((): { title: string; body: string } | null => {
    if (isRunning || !isLast || !textContent) return null
    const t = textContent;
    if (/429|throttl|exceeded your current quota|token[-\s]?limit|rate ?limit|too many requests|限流|配额/i.test(t))
      return { title: "模型提供方限流 / 配额超限", body: "该 provider / workspace 的 token 配额或调用频率到上限了。请提升配额,或降低调用频率(调稀定时任务、减少并发)后" };
    if (/access denied|accessdenied|model access denied|无访问权限|未开通|not authorized/i.test(t))
      return { title: "模型访问被拒 · 未开通或无权限", body: "当前 API key / 账号未开通这个模型。请到 provider 控制台开通该模型后" };
    if (/invalid api[-\s]?key|无效的\s*api\s*key|invalid_api_key|unauthorized|api error:\s*401/i.test(t))
      return { title: "API key 无效或缺失", body: "请到 Settings → AI Providers 检查 / 更新 API key(workspace 的 key 需填明文),改好后" };
    if (/invalid\s?parameter|unexpected item type|messages input is invalid/i.test(t))
      return { title: "请求内容不被模型接受", body: "本轮历史可能含该模型不支持的内容(图片 / 思考块)或参数。换用支持的模型、或清理历史后" };
    if (/unable to connect to api|connectionrefused|failed to authenticate|模型提供方错误|api error:\s*[45]\d\d|event:\s*error/i.test(t))
      return { title: "模型调用失败", body: "可能是鉴权失败、限流 / 配额超限、或服务暂不可用(不一定是网络)。请检查 API key 与配额后" };
    return null;
  })();

  const contentRef = useRef<HTMLDivElement | null>(null);
  const getMarkdown = useCallback(() => textContent, [textContent]);

  const time = extractTime(messageId);
  // Per-turn stats render once per turn, on the LAST assistant message of the
  // turn — which, after mergeAssistantStreaks, is this single merged bubble.
  // Present only for live-session turns that produced a model result.
  const turnStats = turnStatsByMessageId.get(messageId);

  const hasContent = Array.isArray(messageParts) && messageParts.some(
    (p: any) =>
      (p?.type === "text" && (p.text ?? "").length > 0) ||
      p?.type === "tool-call" ||
      p?.type === "reasoning" ||
      p?.type === "image" ||
      p?.type === "file",
  );
  if (!hasContent) return null;

  const dotType = Array.isArray(messageParts) ? getDotType(messageParts) : "gray";

  // Position dot at first-line-of-text height for text, or centered on tool bar for tool-call
  const firstVisiblePart = Array.isArray(messageParts)
    ? messageParts.find((p: any) => p?.type === "text" || p?.type === "tool-call")
    : null;
  const dotTopClass = firstVisiblePart?.type === "text" ? "top-[6px]" : "top-[17px]";

  // assistant-ui's GroupedParts looks parts up by index via tapClientLookup.
  // During streaming the external-store messages array is reshaped each render
  // (mergeAssistantStreaks + slice windowing), so a part index can briefly
  // outrun the current part count and tapClientLookup throws "Index N out of
  // bounds". Wrap in a silent, self-resetting boundary: swallow the transient
  // crash and retry once the part count / running state settles.
  const partsCount = Array.isArray(messageParts) ? messageParts.length : 0;
  const children = (
    <ErrorBoundary name="GroupedParts" resetKey={partsCount + ":" + isRunning} silent>
    <MessagePrimitive.GroupedParts
      groupBy={(part) => {
        if (part.type === "reasoning")
          return ["group-pillRow", "group-chainOfThought", "group-reasoning"];
        if (part.type === "tool-call")
          return ["group-pillRow", "group-toolCalls"];
        return null;
      }}
    >
      {({ part, children }) => {
        switch (part.type) {
          case "group-pillRow":
            // Lay out adjacent reasoning + tool-call pills on one row; an
            // expanded child takes basis 100% via w-full so it drops to its
            // own line and the rest wrap below it.
            return (
              <div className="my-0.5 flex flex-wrap items-center gap-1">
                {children}
              </div>
            );
          case "group-chainOfThought":
            return <div data-slot="chain-of-thought" className="contents">{children}</div>;
          case "group-reasoning": {
            const running = part.status.type === "running";
            const indices: number[] = (part as any).indices ?? [];
            const thinkingText = indices.reduce(
              (text: string, i: number) =>
                text + ((messageParts[i] as any)?.text ?? ""),
              "",
            );
            const charCount = thinkingText.length;
            return (
              <ThinkingBlock
                running={running}
                messageRunning={isRunning}
                thinkingOpen={thinkingOpen}
                setThinkingOpen={setThinkingOpen}
                thinkingText={thinkingText}
                charCount={charCount}
              >
                {children}
              </ThinkingBlock>
            );
          }
          case "group-toolCalls": {
            const indices: number[] = (part as any).indices ?? [];
            const groupHasRunning = indices.some(
              (i: number) => (messageParts[i] as any)?.status?.type === "running",
            );
            // Find the currently executing tool for the animated header
            const runningIdx = indices.find(
              (i: number) => (messageParts[i] as any)?.status?.type === "running",
            );
            const runningToolName = runningIdx !== undefined
              ? (messageParts[runningIdx] as any)?.toolName as string | undefined
              : undefined;
            return (
              <ToolCallGroup count={indices.length} hasRunning={groupHasRunning} isRunning={isRunning} runningToolName={runningToolName}>
                {children}
              </ToolCallGroup>
            );
          }
          case "text": {
            const partText = (part as any).text ?? "";
            // JSON detection uses aggregated text (handles split JSON)
            const jsonBlock = JsonBlock({ content: textContent });
            if (jsonBlock) {
              return <div>{jsonBlock}</div>;
            }
            // Use smooth streaming while running
            if (isRunning) {
              return (
                <SmoothTextPart rawText={partText} isStreaming={isRunning} />
              );
            }
            // When complete, use the full MarkdownBlock (with assistant-ui context)
            return <MarkdownBlock />;
          }
          case "reasoning":
            return <MarkdownBlock />;
          case "tool-call": {
            const args = (part as any).args ?? {};
            const result = (part as any).result;
            const status = (part as any).status?.type ?? "complete";
            const toolCallId = (part as any).toolCallId as string | undefined;
            const toolName = (part as any).toolName ?? i18nT("auto.components.chat.AssistantMessage.unknown");
            const partialJson = (part as any)._partialJson as string | undefined;
            const toolProgress = toolCallId ? toolProgressMap.get(toolCallId) : undefined;
            const taskFromToolUseId = toolCallId
              ? Array.from(taskMap.values()).find((t) => t.tool_use_id === toolCallId)
              : undefined;
            const toolContent = (
              <div data-copy-ignore="" data-tool-name={toolName}>
                <ErrorBoundary name={"ToolRenderer:" + toolName}>
                  <ToolRenderer
                    toolName={toolName}
                    args={args}
                    result={result}
                    status={status}
                    elapsedSeconds={toolProgress?.elapsed_time_seconds}
                    taskState={taskFromToolUseId}
                    toolCallId={toolCallId}
                  />
                </ErrorBoundary>
              </div>
            );
            // Spring slide-in when the message is actively running;
            // render statically once complete (no layout shift on load).
            if (isRunning) {
              return (
                <motion.div
                  initial={{ opacity: 0, x: 10 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.3, type: "spring", bounce: 0 }}
                >
                  {toolContent}
                </motion.div>
              );
            }
            return toolContent;
          }
          default:
            return null;
        }
      }}
    </MessagePrimitive.GroupedParts>
    </ErrorBoundary>
  );

  return (
    <MessagePrimitive.Root
      data-role="assistant"
      data-message-id={messageId}
      className="group relative pl-6 md:pl-8"
    >
      {/* Vertical line gutter — dot sits on the line. Extends past bounds to bridge gap between messages */}
      <div className="absolute left-[5px] -top-2 -bottom-2 w-[2px] bg-gray-200" />

      {/* Dot indicator — positioned per first-content-type */}
      <div
        className={cn(
          "absolute left-[3px] z-10 h-[6px] w-[6px] rounded-full",
          dotTopClass,
          dotType === "gray" && "bg-gray-300",
          dotType === "green" && "bg-green-500",
          dotType === "blink-green" && "animate-[blink-green_2s_ease-in-out_infinite]",
        )}
      />

      {/* Content */}
      <div ref={contentRef} className="w-full text-[13px] md:text-sm text-gray-700">
        {children}
      </div>

      {/* Actionable, category-specific hint for provider errors — the raw error
          (often a cryptic ConnectionRefused) is misleading, so name the likely
          cause and what to do, without falsely blaming the API key. */}
      {errorHint && (
        <div
          data-copy-ignore=""
          className="mt-2 rounded-md border border-amber-300/70 bg-amber-50 px-3 py-2 text-[12px] leading-relaxed text-amber-900"
        >
          <div className="font-medium">{errorHint.title}</div>
          <div className="mt-0.5 text-amber-800">
            {errorHint.body}点
            <button
              type="button"
              onClick={retryLastUser}
              data-copy-ignore=""
              className="mx-1 inline-flex items-center gap-1 rounded bg-amber-600 px-1.5 py-0.5 align-middle text-white transition-colors hover:bg-amber-700"
            >
              <RotateCcwIcon className="h-3 w-3" /> 重试
            </button>
            重发本轮。
          </div>
        </div>
      )}

      {/* Footer: time + actions */}
      <div
        data-copy-ignore=""
        className="mt-1 flex items-center gap-2 text-[11px] text-gray-400"
      >
        {time && <span>{time}</span>}
        {!isRunning && textContent && (
          <MessageCopyButton
            contentRef={contentRef}
            getMarkdown={getMarkdown}
            className="aui-msg-copy"
          />
        )}
        {showRetry && (
          <button
            type="button"
            onClick={retryLastUser}
            data-copy-ignore=""
            aria-label={i18nT("auto.components.chat.AssistantMessage.retry")}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-gray-400 transition-all hover:bg-gray-100 hover:text-gray-600 select-none opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          >
            <RotateCcwIcon className="h-3 w-3" />
          </button>
        )}
        {turnStats && (
          <span className="ml-auto tabular-nums select-none">
            {formatTurnStats(turnStats)}
          </span>
        )}
      </div>
    </MessagePrimitive.Root>
  );
}
