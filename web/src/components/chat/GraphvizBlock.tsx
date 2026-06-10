import { memo, useEffect, useRef, useState } from "react";
import { CodeIcon, ImageIcon } from "lucide-react";
import { useDebouncedRender } from "@/lib/useDebouncedRender";

/* ─── Lazy-loaded Viz instance ─── */

interface VizLike {
  renderSVGElement: (src: string) => SVGSVGElement;
}

function useVizInstance() {
  const vizRef = useRef<VizLike | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mod = await import("@viz-js/viz");
        if (cancelled) return;
        // @viz-js/viz exports a named `instance()` async factory.
        const factory =
          (mod as unknown as { instance?: () => Promise<VizLike> }).instance ??
          (mod as unknown as { default?: () => Promise<VizLike> }).default;
        if (typeof factory !== "function") {
          throw new Error("@viz-js/viz: no `instance` export found");
        }
        vizRef.current = await factory();
        if (!cancelled) setReady(true);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return { vizRef, ready, loadError };
}

/* ─── Renderer ─── */

function makeRenderGraphviz(vizRef: React.RefObject<VizLike | null>) {
  return async (code: string): Promise<string> => {
    const viz = vizRef.current;
    if (!viz) throw new Error("Graphviz runtime not loaded");
    // renderSVGElement is synchronous; wrap in async for the hook contract.
    const svgEl = viz.renderSVGElement(code);
    const tmp = document.createElement("div");
    tmp.appendChild(svgEl);
    return tmp.innerHTML;
  };
}

/* ─── Exported components ─── */

export const graphvizLanguageComponents = {
  SyntaxHighlighter: ({ code }: { code: string }) => (
    <GraphvizBlock code={code} />
  ),
  CodeHeader: () => null,
};

export const GraphvizBlock = memo(function GraphvizBlock({
  code,
}: {
  code: string;
}) {
  const [showSource, setShowSource] = useState(false);
  const { vizRef, ready, loadError } = useVizInstance();

  const render = makeRenderGraphviz(vizRef);
  const { html, error, isLoading } = useDebouncedRender(
    // Don't attempt to render until the WASM module has loaded.
    ready ? code : "",
    render,
    300,
  );

  if (loadError) {
    return (
      <div className="my-2 rounded-lg border border-red-300 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/30">
        <p className="mb-1 text-xs font-medium text-red-600 dark:text-red-400">
          Failed to load Graphviz runtime
        </p>
        <pre className="overflow-x-auto text-xs text-gray-700 whitespace-pre-wrap dark:text-gray-300">
          {code}
        </pre>
      </div>
    );
  }

  if (error) {
    return (
      <div className="my-2 rounded-lg border border-red-300 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/30">
        <p className="mb-1 text-xs font-medium text-red-600 dark:text-red-400">
          Graphviz error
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
          graphviz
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
          {!ready ? (
            <span className="text-xs text-gray-400 dark:text-gray-500">
              Loading Graphviz…
            </span>
          ) : isLoading && !html ? (
            <span className="text-xs text-gray-400 dark:text-gray-500">
              Rendering…
            </span>
          ) : html ? (
            <div
              className="[&>svg]:max-w-full"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : null}
        </div>
      )}
    </div>
  );
});
