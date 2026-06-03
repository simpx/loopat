"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createContext,
  useContext,
} from "react";
import {
  Download,
  Eye,
  ChevronDown,
  ChevronUp,
  WrapText,
  AlignLeft,
  X,
  FileCode,
} from "lucide-react";
import { cn } from "@/lib/utils";

/* ─── Types ─── */

interface CodeBlockState {
  collapsed: boolean;
  wrap: boolean;
  isLong: boolean;
}

const DEFAULT_STATE: CodeBlockState = {
  collapsed: true,
  wrap: false,
  isLong: false,
};

/* ─── Code block store (shared state across sibling components) ───
 *
 * The @assistant-ui/react-markdown library renders CodeHeader and the
 * SyntaxHighlighter (containing pre/code) as Fragment siblings — they
 * cannot be wrapped in a common parent.  This store lets them share
 * state (collapsed, wrap) keyed by the code-string content.
 */

interface CodeBlockStoreContextType {
  getBlock: (code: string) => CodeBlockState;
  toggleCollapsed: (code: string) => void;
  toggleWrap: (code: string) => void;
  setIsLong: (code: string, isLong: boolean) => void;
  subscribe: (cb: () => void) => () => void;
}

const CodeBlockStoreContext =
  createContext<CodeBlockStoreContextType | null>(null);

export function CodeBlockStoreProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const storeRef = useRef(new Map<string, CodeBlockState>());
  const listenersRef = useRef(new Set<() => void>());

  const getBlock = useCallback((code: string): CodeBlockState => {
    const store = storeRef.current;
    if (!store.has(code)) {
      store.set(code, { ...DEFAULT_STATE });
    }
    return store.get(code)!;
  }, []);

  const notify = useCallback(() => {
    for (const cb of listenersRef.current) cb();
  }, []);

  const toggleCollapsed = useCallback(
    (code: string) => {
      const store = storeRef.current;
      const prev = getBlock(code);
      store.set(code, { ...prev, collapsed: !prev.collapsed });
      notify();
    },
    [getBlock, notify],
  );

  const toggleWrap = useCallback(
    (code: string) => {
      const store = storeRef.current;
      const prev = getBlock(code);
      store.set(code, { ...prev, wrap: !prev.wrap });
      notify();
    },
    [getBlock, notify],
  );

  const setIsLong = useCallback(
    (code: string, isLong: boolean) => {
      const store = storeRef.current;
      const prev = getBlock(code);
      if (prev.isLong !== isLong) {
        store.set(code, { ...prev, isLong });
        notify();
      }
    },
    [getBlock, notify],
  );

  const subscribe = useCallback((cb: () => void) => {
    listenersRef.current.add(cb);
    return () => listenersRef.current.delete(cb);
  }, []);

  const value = useMemo<CodeBlockStoreContextType>(
    () => ({ getBlock, toggleCollapsed, toggleWrap, setIsLong, subscribe }),
    [getBlock, toggleCollapsed, toggleWrap, setIsLong, subscribe],
  );

  return (
    <CodeBlockStoreContext.Provider value={value}>
      {children}
    </CodeBlockStoreContext.Provider>
  );
}

function useCodeBlockStore(code: string): CodeBlockState & {
  toggleCollapsed: () => void;
  toggleWrap: () => void;
  setIsLong: (v: boolean) => void;
} {
  const ctx = useContext(CodeBlockStoreContext);
  if (!ctx) throw new Error("useCodeBlockStore outside provider");

  const state = useSyncExternalStore(
    ctx.subscribe,
    () => ctx.getBlock(code),
    () => DEFAULT_STATE,
  );

  return {
    ...state,
    toggleCollapsed: () => ctx.toggleCollapsed(code),
    toggleWrap: () => ctx.toggleWrap(code),
    setIsLong: (v: boolean) => ctx.setIsLong(code, v),
  };
}

/* ─── CodeHeader: language label + wrap toggle + copy button ─── */

export const CodeHeader: React.FC<{
  language?: string;
  code: string;
}> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);
  const { wrap, toggleWrap } = useCodeBlockStore(code);

  const handleCopy = () => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div
      data-copy-ignore=""
      className="flex select-none items-center justify-between gap-2 rounded-t-lg border border-gray-700 border-b-0 bg-gray-800 px-3 py-1.5 text-xs"
    >
      <span className="font-medium text-gray-400 lowercase">
        {language || "text"}
      </span>
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={toggleWrap}
          className={cn(
            "flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
            wrap
              ? "bg-gray-700 text-gray-200"
              : "text-gray-400 hover:bg-gray-700 hover:text-gray-200",
          )}
          title={wrap ? "Disable line wrap" : "Enable line wrap"}
        >
          {wrap ? (
            <AlignLeft className="h-3 w-3" />
          ) : (
            <WrapText className="h-3 w-3" />
          )}
        </button>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-gray-400 transition-colors hover:bg-gray-700 hover:text-gray-200"
        >
          {copied ? (
            <svg
              className="h-3 w-3 text-emerald-400"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <polyline points="20 6 9 17 4 12" />
            </svg>
          ) : (
            <svg
              className="h-3 w-3"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
            </svg>
          )}
          <span className="text-[10px]">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
    </div>
  );
};

/* ─── Enhanced pre: collapse + line wrap + gradient fade ─── */

const MAX_HEIGHT = 400;

export const EnhancedPre: React.FC<
  React.ComponentProps<"pre"> & {
    node?: unknown;
    codeString?: string;
    isCollapsed?: boolean;
  }
> = ({ isCollapsed = false, codeString, className, children, ...props }) => {
  const preRef = useRef<HTMLPreElement>(null);
  const [hasOverflow, setHasOverflow] = useState(false);

  const storeCode = codeString || "";
  const { wrap, isLong, setIsLong } = useCodeBlockStore(storeCode);

  useEffect(() => {
    const el = preRef.current;
    if (!el) return;
    const check = () => {
      const scrollH = el.scrollHeight;
      setIsLong(scrollH > MAX_HEIGHT);
      if (!isCollapsed) {
        setHasOverflow(scrollH > el.clientHeight);
      }
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isCollapsed, setIsLong, children]);

  return (
    <div className="relative">
      <pre
        ref={preRef}
        className={cn(
          "overflow-x-auto rounded-t-none rounded-b-lg border border-gray-700 border-t-0 bg-gray-900 p-3 text-xs leading-relaxed text-gray-200",
          !isCollapsed && "overflow-y-auto",
          className,
        )}
        style={{
          ...(isLong && isCollapsed
            ? { maxHeight: MAX_HEIGHT, overflow: "hidden" }
            : {}),
          ...(wrap
            ? { whiteSpace: "pre-wrap", wordBreak: "break-all" }
            : {}),
        }}
        {...props}
      >
        {children}
      </pre>
      {(isCollapsed || hasOverflow) && (
        <div className="pointer-events-none absolute right-0 bottom-0 left-0 h-12 rounded-b-lg bg-gradient-to-t from-gray-900 to-transparent" />
      )}
    </div>
  );
};

/* ─── Collapse / expand button ─── */

export const CollapseButton: React.FC<{
  code: string;
  isCollapsed: boolean;
}> = ({ code, isCollapsed }) => {
  const { isLong, toggleCollapsed } = useCodeBlockStore(code);
  if (!isLong) return null;

  return (
    <button
      type="button"
      onClick={toggleCollapsed}
      className="flex w-full items-center justify-center gap-1 rounded-b-lg border border-gray-700 border-t-0 bg-gray-800 py-1 text-xs text-gray-400 transition-colors hover:bg-gray-750 hover:text-gray-200"
    >
      {isCollapsed ? (
        <>
          <ChevronDown className="h-3 w-3" />
          <span>Show more</span>
        </>
      ) : (
        <>
          <ChevronUp className="h-3 w-3" />
          <span>Show less</span>
        </>
      )}
    </button>
  );
};

/* ─── Enhanced code component (line numbers for 5+ lines) ─── */

export const EnhancedCode: React.FC<
  React.ComponentProps<"code"> & {
    node?: unknown;
    codeString?: string;
  }
> = ({ codeString, className, children, node, ...props }) => {
  const lines = (codeString || "").split("\n");
  const showLineNumbers = lines.length >= 5;

  return (
    <code className={cn("flex", className)} {...props}>
      {showLineNumbers && (
        <span
          className="mr-3 flex-shrink-0 select-none border-r border-gray-700 pr-3 text-right text-gray-600"
          style={{ minWidth: `${String(lines.length).length + 1}ch` }}
        >
          {lines.map((_, i) => (
            <span key={i} className="block">
              {i + 1}
            </span>
          ))}
        </span>
      )}
      <span className="flex-1">{children}</span>
    </code>
  );
};

/* ─── Enhanced SyntaxHighlighter (default code blocks) ───
 *
 * Used as the fallback SyntaxHighlighter when no language-specific
 * override is configured.  Renders Pre > Code then a CollapseButton
 * as a sibling (outside the scrollable area).
 */

export const EnhancedSyntaxHighlighter: React.FC<{
  language: string;
  code: string;
  components: {
    Pre: React.ComponentType<Record<string, unknown>>;
    Code: React.ComponentType<Record<string, unknown>>;
  };
}> = ({ code, components: { Pre, Code } }) => {
  const { collapsed, isLong } = useCodeBlockStore(code);

  return (
    <>
      <Pre codeString={code} isCollapsed={isLong && collapsed}>
        <Code codeString={code}>{code}</Code>
      </Pre>
      {isLong && <CollapseButton code={code} isCollapsed={collapsed} />}
    </>
  );
};

/* ─── HTML Artifact Card ─── */

export const HtmlArtifactCard: React.FC<{ code: string }> = ({ code }) => {
  const [showPreview, setShowPreview] = useState(false);
  const [isStreaming, setIsStreaming] = useState(true);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(null);

  useEffect(() => {
    setIsStreaming(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setIsStreaming(false), 1000);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [code]);

  const titleMatch = code.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch?.[1]?.trim() || "Untitled HTML";
  const lastLines = code.split("\n").filter(Boolean).slice(-3);

  const handleDownload = () => {
    const blob = new Blob([code], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title.replace(/[^a-z0-9]/gi, "_")}.html`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <>
      {showPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="flex h-[80vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-gray-200 px-4 py-2">
              <span className="truncate text-sm font-medium text-gray-800">
                {title}
              </span>
              <button
                type="button"
                onClick={() => setShowPreview(false)}
                className="rounded p-1 text-gray-500 transition-colors hover:bg-gray-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <iframe
              srcDoc={code}
              className="flex-1 border-0"
              sandbox="allow-scripts allow-same-origin"
              title={title}
            />
          </div>
        </div>
      )}

      <div className="overflow-hidden rounded-b-lg border border-gray-700 border-t-0 bg-gray-900">
        {isStreaming ? (
          <div className="p-4 font-mono text-xs">
            {lastLines.map((line, i) => (
              <div key={i} className="truncate text-emerald-400/70">
                {line}
              </div>
            ))}
            <div className="mt-1 flex items-center">
              <span className="inline-block h-4 w-2 animate-pulse bg-emerald-400" />
            </div>
          </div>
        ) : (
          <div className="p-4">
            <div className="mb-3 flex items-center gap-2">
              <FileCode className="h-4 w-4 text-orange-400" />
              <span className="truncate text-sm font-medium text-gray-200">
                {title}
              </span>
              <span className="rounded bg-orange-400/10 px-1.5 py-0.5 text-[10px] font-medium text-orange-400">
                HTML
              </span>
            </div>
            <div className="mb-3 max-h-24 overflow-hidden rounded bg-gray-800 p-2 font-mono text-[10px] text-gray-400">
              {code.slice(0, 500)}
              {code.length > 500 && "..."}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setShowPreview(true)}
                className="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs text-white transition-colors hover:bg-blue-500"
              >
                <Eye className="h-3 w-3" />
                Preview
              </button>
              <button
                type="button"
                onClick={handleDownload}
                className="flex items-center gap-1.5 rounded-md border border-gray-600 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:bg-gray-800"
              >
                <Download className="h-3 w-3" />
                Download
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
};

/* ─── HTML SyntaxHighlighter ───
 *
 * Replaces the default SyntaxHighlighter for `html` language.
 * Renders HtmlArtifactCard instead of a regular code block.
 * The library's CodeHeader renders above as a sibling.
 */

export const HtmlSyntaxHighlighter: React.FC<{
  language: string;
  code: string;
  components: {
    Pre: React.ComponentType<Record<string, unknown>>;
    Code: React.ComponentType<Record<string, unknown>>;
  };
}> = ({ code }) => {
  const { collapsed, isLong, setIsLong, toggleCollapsed } =
    useCodeBlockStore(code);
  const contentRef = useRef<HTMLDivElement>(null);

  // Measure content height to determine if collapse controls should show
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const check = () => setIsLong(el.scrollHeight > MAX_HEIGHT);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [setIsLong, code]);

  return (
    <>
      <div className="relative">
        <div
          ref={contentRef}
          style={
            isLong && collapsed
              ? { maxHeight: MAX_HEIGHT, overflow: "hidden" }
              : {}
          }
        >
          <HtmlArtifactCard code={code} />
        </div>
        {isLong && collapsed && (
          <div className="pointer-events-none absolute right-0 bottom-0 left-0 h-12 bg-gradient-to-t from-gray-900 to-transparent" />
        )}
      </div>
      {isLong && (
        <button
          type="button"
          onClick={toggleCollapsed}
          className="flex w-full items-center justify-center gap-1 rounded-b-lg border border-gray-700 border-t-0 bg-gray-800 py-1 text-xs text-gray-400 transition-colors hover:bg-gray-750 hover:text-gray-200"
        >
          {collapsed ? (
            <>
              <ChevronDown className="h-3 w-3" />
              <span>Show more</span>
            </>
          ) : (
            <>
              <ChevronUp className="h-3 w-3" />
              <span>Show less</span>
            </>
          )}
        </button>
      )}
    </>
  );
};
