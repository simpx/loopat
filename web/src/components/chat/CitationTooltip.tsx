import { useState, useRef, useEffect, useCallback } from "react";
import { motion, AnimatePresence } from "motion/react";

export interface CitationInfo {
  title: string;
  url: string;
  snippet?: string;
}

interface CitationTooltipProps {
  citation: CitationInfo;
  children: React.ReactNode;
}

/**
 * Wraps a citation link and shows a tooltip card on hover.
 * Tooltip is positioned above the link with a small arrow.
 */
export default function CitationTooltip({ citation, children }: CitationTooltipProps) {
  const [visible, setVisible] = useState(false);
  const [position, setPosition] = useState<{ bottom: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = useCallback(() => {
    clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => {
      if (triggerRef.current) {
        const rect = triggerRef.current.getBoundingClientRect();
        setPosition({
          bottom: window.innerHeight - rect.top + 6,
          left: rect.left + rect.width / 2,
        });
      }
      setVisible(true);
    }, 300); // 300ms hover delay
  }, []);

  const hide = useCallback(() => {
    clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => setVisible(false), 150);
  }, []);

  useEffect(() => {
    return () => clearTimeout(timeoutRef.current);
  }, []);

  return (
    <>
      <span
        ref={triggerRef}
        onMouseEnter={show}
        onMouseLeave={hide}
        className="inline"
      >
        {children}
      </span>
      <AnimatePresence>
        {visible && position && (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.15 }}
            className="pointer-events-none fixed z-50"
            style={{
              bottom: position.bottom,
              left: position.left,
              transform: "translateX(-50%)",
            }}
            onMouseEnter={() => {
              clearTimeout(timeoutRef.current);
              setVisible(true);
            }}
            onMouseLeave={hide}
          >
            <div className="pointer-events-auto w-64 rounded-lg border border-gray-200 bg-white p-3 shadow-lg">
              <div className="text-xs font-medium text-gray-800 leading-snug line-clamp-2">
                {citation.title || citation.url}
              </div>
              {citation.snippet && (
                <div className="mt-1 text-[11px] text-gray-500 leading-relaxed line-clamp-3">
                  {citation.snippet}
                </div>
              )}
              <div className="mt-1.5 truncate text-[10px] text-blue-500">
                {citation.url}
              </div>
              {/* Arrow */}
              <div className="absolute -bottom-1.5 left-1/2 h-3 w-3 -translate-x-1/2 rotate-45 border-b border-r border-gray-200 bg-white" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
