import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { CodeIcon, ImageIcon } from "lucide-react";
import mermaid from "mermaid";
import { useDebouncedRender } from "@/lib/useDebouncedRender";
import { sanitizeSvg } from "@/lib/sanitizeSvg";

/* ─── Dark-mode detection ─── */

function getIsDark(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.documentElement.classList.contains("dark") ||
    document.body.classList.contains("dark")
  );
}

function useDarkMode(): boolean {
  const [isDark, setIsDark] = useState(getIsDark);

  useEffect(() => {
    const update = () => setIsDark(getIsDark());

    // Observe class changes on <html> and <body>
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });

    // Also respect system preference as a fallback signal
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onMq = () => update();
    mq.addEventListener("change", onMq);

    // Initial sync
    update();

    return () => {
      observer.disconnect();
      mq.removeEventListener("change", onMq);
    };
  }, []);

  return isDark;
}

/* ─── Shadow DOM container ─── */

function ShadowContainer({ html }: { html: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);

  const setRef = useCallback((node: HTMLDivElement | null) => {
    if (node && !shadowRef.current) {
      shadowRef.current = node.attachShadow({ mode: "open" });
    }
    hostRef.current = node;
  }, []);

  useEffect(() => {
    if (shadowRef.current) {
      shadowRef.current.innerHTML = `
        <style>
          :host { display: block; }
          svg { max-width: 100%; height: auto; }
        </style>
        ${sanitizeSvg(html)}
      `;
    }
  }, [html]);

  return <div ref={setRef} />;
}

/* ─── Mermaid renderer ─── */

async function renderMermaid(
  code: string,
  id: string,
  isDark: boolean,
): Promise<string> {
  mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? "dark" : "default",
    securityLevel: "strict",
  });
  // Validate syntax up front: a parse failure rejects here (surfaced as an
  // error state) rather than letting mermaid.render inject a stray
  // #dmermaid_* error node into <body>.
  await mermaid.parse(code);
  const { svg } = await mermaid.render(`mermaid_${id}`, code);
  // Guard against translate(undefined, NaN) transforms produced when a
  // diagram is measured while hidden.
  return svg.replace(/translate\(undefined,\s*NaN\)/g, "translate(0, 0)");
}

/* ─── Exported components ─── */

export const mermaidLanguageComponents = {
  SyntaxHighlighter: ({ code }: { code: string }) => <MermaidBlock code={code} />,
  CodeHeader: () => null,
};

export function MermaidBlock({ code }: { code: string }) {
  const id = useId().replace(/:/g, "_");
  const [showSource, setShowSource] = useState(false);
  const isDark = useDarkMode();

  const { html, error, isLoading } = useDebouncedRender(
    code,
    (c) => renderMermaid(c, id, isDark),
    300,
    isDark, // re-render when theme changes
  );

  if (error) {
    return (
      <div className="my-2 rounded-lg border border-red-300 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/30">
        <p className="mb-1 text-xs font-medium text-red-600 dark:text-red-400">
          Mermaid syntax error
        </p>
        <pre className="overflow-x-auto text-xs text-gray-700 whitespace-pre-wrap dark:text-gray-300">
          {code}
        </pre>
      </div>
    );
  }

  return (
    <div className="my-2 rounded-lg border border-gray-200 dark:border-gray-700">
      <div className="flex items-center justify-between border-b border-gray-200 px-3 py-1.5 dark:border-gray-700">
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
          mermaid
        </span>
        <button
          type="button"
          onClick={() => setShowSource((v) => !v)}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-200"
        >
          {showSource ? (
            <>
              <ImageIcon className="h-3 w-3" />
              <span>Preview</span>
            </>
          ) : (
            <>
              <CodeIcon className="h-3 w-3" />
              <span>Source</span>
            </>
          )}
        </button>
      </div>
      {showSource ? (
        <pre className="overflow-x-auto bg-gray-900 p-3 text-xs leading-relaxed text-gray-200 rounded-b-lg">
          <code>{code}</code>
        </pre>
      ) : (
        <div className="flex min-h-[40px] justify-center overflow-x-auto p-3">
          {isLoading && !html ? (
            <span className="text-xs text-gray-400 dark:text-gray-500">
              Rendering…
            </span>
          ) : html ? (
            <ShadowContainer html={html} />
          ) : null}
        </div>
      )}
    </div>
  );
}
