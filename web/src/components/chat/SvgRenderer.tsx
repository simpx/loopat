"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Walk the rendered SVG DOM and patch every <svg> that carries
 * data-needs-measurement="true" so that it scales responsively:
 *  - Read the rendered bounding rect
 *  - Set a viewBox derived from the actual pixel dimensions
 *  - Set width to 100 % and remove fixed height
 */
function makeSvgSizeAdaptive(root: HTMLElement) {
  const flagged = root.querySelectorAll<SVGElement>(
    'svg[data-needs-measurement="true"]',
  );
  flagged.forEach((svg) => {
    const rect = svg.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      svg.setAttribute(
        "viewBox",
        `0 0 ${Math.round(rect.width)} ${Math.round(rect.height)}`,
      );
      svg.setAttribute("width", "100%");
      svg.removeAttribute("height");
      svg.removeAttribute("data-needs-measurement");
    }
  });
}

/**
 * Wrapper used as the `svg` component override in react-markdown.
 * Measures flagged SVGs after mount and provides a right-click
 * context menu to open the SVG in a new tab for inspection.
 */
export default function SvgRenderer(
  props: React.SVGProps<SVGSVGElement>,
) {
  const { children, ...rest } = props;
  const needsMeasurement =
    (props as Record<string, unknown>)["data-needs-measurement"] === "true";
  const containerRef = useRef<HTMLDivElement>(null);
  // Flipped once a flagged SVG has been measured & DOM-mutated; from then on
  // we stop spreading the original width/height so React can't revert it.
  const isMeasuredRef = useRef(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  // Measure flagged SVGs on mount / children change.
  useEffect(() => {
    if (containerRef.current) {
      // Wait a frame so the browser has laid out the SVGs.
      const raf = requestAnimationFrame(() => {
        if (containerRef.current) {
          makeSvgSizeAdaptive(containerRef.current);
          if (needsMeasurement) isMeasuredRef.current = true;
        }
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [children, needsMeasurement]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      const svgEl = (e.target as Element).closest?.("svg");
      if (!svgEl) return;
      e.preventDefault();
      const serializer = new XMLSerializer();
      const svgString = serializer.serializeToString(svgEl);
      const blob = new Blob([svgString], { type: "image/svg+xml" });
      const url = URL.createObjectURL(blob);
      setPreviewUrl(url);
      setMenuPos({ x: e.clientX, y: e.clientY });
    },
    [],
  );

  useEffect(() => {
    if (!menuPos) return;
    const close = () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
      setMenuPos(null);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [menuPos, previewUrl]);

  // Once measured, omit width/height from the spread so React does not
  // re-apply the original dimensions and undo makeSvgSizeAdaptive's mutations
  // on subsequent re-renders (e.g. while other message parts stream).
  const finalProps = { ...rest };
  if (isMeasuredRef.current) {
    delete finalProps.width;
    delete finalProps.height;
  }

  return (
    <>
      <div
        ref={containerRef}
        onContextMenu={handleContextMenu}
        className="[&_svg]:max-w-full"
      >
        <svg {...finalProps}>{children}</svg>
      </div>

      {menuPos && previewUrl && (
        <div
          className="fixed z-50 min-w-[140px] rounded-md border border-gray-200 bg-white py-1 text-sm shadow-lg"
          style={{ top: menuPos.y, left: menuPos.x }}
        >
          <a
            href={previewUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="block px-3 py-1.5 text-gray-700 hover:bg-gray-100"
          >
            Open SVG in new tab
          </a>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard.writeText(previewUrl).catch(() => {});
            }}
            className="block w-full px-3 py-1.5 text-start text-gray-700 hover:bg-gray-100"
          >
            Copy preview URL
          </button>
        </div>
      )}
    </>
  );
}
