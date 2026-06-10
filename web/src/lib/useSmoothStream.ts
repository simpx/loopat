import { useCallback, useEffect, useRef, useState } from "react";

interface UseSmoothStreamOptions {
  /** Whether the upstream stream is done (flushes remaining queue) */
  streamDone: boolean;
  /** Minimum delay (ms) between render frames. Default: 10 */
  minDelay?: number;
}

interface UseSmoothStreamReturn {
  /** The currently displayed (smoothed) text */
  displayedText: string;
  /** Append a new chunk of text to the queue */
  addChunk: (chunk: string) => void;
  /** Reset the stream, optionally seeding with initial text */
  reset: (text?: string) => void;
}

/**
 * Smooths out text streaming to prevent flickering by buffering incoming
 * chunks and releasing characters at a controlled rate using rAF.
 *
 * Uses Intl.Segmenter when available to correctly split on grapheme
 * boundaries (handles emoji, CJK, combining marks, etc.).
 */
export function useSmoothStream({
  streamDone,
  minDelay = 10,
}: UseSmoothStreamOptions): UseSmoothStreamReturn {
  const [displayedText, setDisplayedText] = useState("");

  // Refs to avoid stale closures inside rAF loop
  const queueRef = useRef<string[]>([]);
  const displayedRef = useRef("");
  const rafRef = useRef<number | null>(null);
  const lastRenderRef = useRef(0);
  const streamDoneRef = useRef(streamDone);
  const minDelayRef = useRef(minDelay);

  // Keep refs in sync
  streamDoneRef.current = streamDone;
  minDelayRef.current = minDelay;

  // Lazy-init segmenter (not available in all runtimes)
  const segmenterRef = useRef<Intl.Segmenter | null>(null);
  if (segmenterRef.current === null && typeof Intl !== "undefined" && Intl.Segmenter) {
    segmenterRef.current = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  }

  const splitIntoGraphemes = useCallback((text: string): string[] => {
    const seg = segmenterRef.current;
    if (!seg) return [...text]; // basic spread fallback
    return [...seg.segment(text)].map((s) => s.segment);
  }, []);

  const flushAll = useCallback(() => {
    if (queueRef.current.length === 0) return;
    const remaining = queueRef.current.join("");
    queueRef.current = [];
    displayedRef.current += remaining;
    setDisplayedText(displayedRef.current);
  }, []);

  const tick = useCallback(() => {
    rafRef.current = null;

    const now = performance.now();
    const elapsed = now - lastRenderRef.current;

    // If stream is done, flush everything and stop
    if (streamDoneRef.current) {
      flushAll();
      return;
    }

    // Respect minimum delay
    if (elapsed < minDelayRef.current) {
      // Reschedule
      rafRef.current = requestAnimationFrame(tick);
      return;
    }

    if (queueRef.current.length === 0) {
      // Nothing to render — don't reschedule. addChunk will restart the loop.
      return;
    }

    // Dynamic speed: render more chars when queue is long
    const charsPerFrame = Math.max(1, Math.floor(queueRef.current.length / 5));
    const chars = queueRef.current.splice(0, charsPerFrame);
    displayedRef.current += chars.join("");
    lastRenderRef.current = now;
    setDisplayedText(displayedRef.current);

    // Reschedule if there are more chars
    if (queueRef.current.length > 0) {
      rafRef.current = requestAnimationFrame(tick);
    }
    // If queue drained but stream isn't done, stop — addChunk will restart.
  }, [flushAll]);

  const scheduleTick = useCallback(() => {
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(tick);
    }
  }, [tick]);

  const addChunk = useCallback(
    (chunk: string) => {
      if (!chunk) return;
      const graphemes = splitIntoGraphemes(chunk);
      queueRef.current.push(...graphemes);
      scheduleTick();
    },
    [splitIntoGraphemes, scheduleTick],
  );

  const reset = useCallback((text?: string) => {
    // Cancel any pending frame
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    queueRef.current = [];
    displayedRef.current = text ?? "";
    lastRenderRef.current = 0;
    setDisplayedText(text ?? "");
  }, []);

  // When streamDone transitions to true, ensure we flush
  useEffect(() => {
    if (streamDone && queueRef.current.length > 0) {
      flushAll();
    }
  }, [streamDone, flushAll]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  return { displayedText, addChunk, reset };
}
