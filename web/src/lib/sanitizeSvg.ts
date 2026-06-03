import DOMPurify from "dompurify";

/**
 * Detect whether a raw code-fence string is actually an SVG document.
 * Mirrors cherry-studio's CodeBlock.tsx detection: an optional XML prolog
 * followed by an opening <svg> tag.
 */
const SVG_START_RE = /^\s*(?:<\?xml[\s\S]*?\?>\s*)?<svg[\s>]/i;

export function isSvgContent(code: string): boolean {
  return SVG_START_RE.test(code);
}

/**
 * Sanitize a raw SVG string before injecting it via dangerouslySetInnerHTML.
 * Uses DOMPurify's SVG profiles so <script>, event handlers, and other
 * non-SVG vectors are stripped while legitimate SVG/SVG-filter markup is kept.
 *
 * Returns "" when no DOM is available (e.g. SSR) so callers render nothing
 * rather than unsanitized markup.
 */
export function sanitizeSvg(svg: string): string {
  if (typeof window === "undefined") return "";
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
  });
}
