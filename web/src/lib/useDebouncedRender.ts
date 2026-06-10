import { useEffect, useRef, useState } from "react";

export interface DebouncedRenderResult {
  html: string | null;
  error: string | null;
  isLoading: boolean;
}

/**
 * Debounces an async render function.
 * - Waits `delay` ms after the last `content` (or `renderKey`) change before
 *   invoking `renderFn`.
 * - Cancels stale renders: only the most recent invocation's result is applied.
 *
 * @param renderKey  Optional extra dependency that should trigger a re-render
 *                   (e.g. a theme flag). Changes to this value will re-run the
 *                   debounced render even if `content` is unchanged.
 */
export function useDebouncedRender(
  content: string,
  renderFn: (content: string) => Promise<string>,
  delay: number = 300,
  renderKey?: unknown,
): DebouncedRenderResult {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  // Keep latest renderFn in a ref so we don't retrigger on fn identity change
  const renderFnRef = useRef(renderFn);
  renderFnRef.current = renderFn;

  useEffect(() => {
    if (!content) {
      setHtml(null);
      setError(null);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    let cancelled = false;

    const timeout = setTimeout(async () => {
      try {
        const result = await renderFnRef.current(content);
        if (!cancelled) {
          setHtml(result);
          setError(null);
          setIsLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setIsLoading(false);
        }
      }
    }, delay);

    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, delay, renderKey]);

  return { html, error, isLoading };
}
