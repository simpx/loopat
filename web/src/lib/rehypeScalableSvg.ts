/**
 * Rehype plugin: make inline SVGs scale responsively inside markdown.
 *
 * 1. SVGs with numeric px width/height but no viewBox:
 *    - Derive a viewBox from the dimensions
 *    - Set width="100%" and remove height (preserves aspect ratio)
 *
 * 2. SVGs with unit-based dimensions (em, rem, %, pt …):
 *    - Add data-needs-measurement="true" so a runtime component can
 *      measure the rendered bounding rect and patch the viewBox.
 *    - Set a max-width style from the original width attribute.
 *
 * 3. SVGs that already have a viewBox are left alone.
 */

import type { Root, Element, Properties } from "hast";
import { visit } from "unist-util-visit";

/** Return true when `value` is a plain number (possibly with trailing px). */
function isNumericPx(value: string | undefined): value is string {
  if (!value) return false;
  return /^\d+(\.\d+)?(px)?$/.test(value.trim());
}

/** Extract the numeric portion of a px-like value. */
function toNumber(value: string): number {
  return parseFloat(value.replace(/px$/, "").trim());
}

function str(v: Properties[string]): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export default function rehypeScalableSvg() {
  return (tree: Root) => {
    visit(tree, "element", (node: Element) => {
      if (node.tagName !== "svg") return;

      if (!node.properties) node.properties = {};
      const props = node.properties;

      const rawWidth = str(props.width);
      const rawHeight = str(props.height);
      const hasViewBox = str(props.viewBox) !== undefined && str(props.viewBox) !== "";

      // Case 1: numeric px dimensions, no viewBox — derive one.
      if (!hasViewBox && isNumericPx(rawWidth) && isNumericPx(rawHeight)) {
        const w = toNumber(rawWidth!);
        const h = toNumber(rawHeight!);
        if (w > 0 && h > 0) {
          props.viewBox = `0 0 ${w} ${h}`;
          props.width = "100%";
          delete props.height;
        }
      }
      // Case 2: unit-based dimensions — flag for runtime measurement.
      else if (!hasViewBox && (rawWidth || rawHeight)) {
        props["data-needs-measurement"] = "true";
        if (rawWidth) {
          const existingStyle = str(props.style) ?? "";
          props.style = existingStyle
            ? `${existingStyle};max-width:${rawWidth}`
            : `max-width:${rawWidth}`;
        }
      }
    });
  };
}
