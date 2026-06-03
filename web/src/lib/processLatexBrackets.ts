/**
 * Convert LaTeX math-delimiter brackets to the `$`/`$$` syntax remark-math
 * understands.
 *
 *   \(...\)  ->  $...$    (inline)
 *   \[...\]  ->  $$...$$  (display)
 *
 * remark-math only recognises `$`/`$$`, but Claude commonly emits the LaTeX
 * native bracket delimiters.  This is a pure string preprocess applied before
 * the markdown is handed to react-markdown.
 *
 * Ported from cherry-studio (src/renderer/utils/markdown.ts):
 * - Protects fenced/inline code and links so their contents are never touched.
 * - Uses balanced matching so nested brackets work.
 * - Leaves escaped/unbalanced delimiters alone.
 *
 * @see https://github.com/remarkjs/remark-math/issues/39
 */

// Cheap pre-check: bail out unless there is at least one potential LaTeX pair.
const containsLatexRegex = /\\\(.*?\\\)|\\\[.*?\\\]/s;

const PROTECT_PREFIX = "__LOOPAT_MATH_PROTECTED_";

/**
 * Find the next balanced LaTeX delimiter pair, honouring escapes and nesting.
 */
function findLatexMatch(text: string, openDelim: string, closeDelim: string) {
  // Count consecutive preceding backslashes: odd => escaped, even => not.
  const escaped = (i: number) => {
    let count = 0;
    while (--i >= 0 && text[i] === "\\") count++;
    return count & 1;
  };

  // Locate the first valid opening delimiter.
  for (let i = 0, n = text.length; i <= n - openDelim.length; i++) {
    if (!text.startsWith(openDelim, i) || escaped(i)) continue;

    // Walk forward tracking nesting depth.
    for (let j = i + openDelim.length, depth = 1; j <= n - closeDelim.length && depth; j++) {
      const delta =
        text.startsWith(openDelim, j) && !escaped(j)
          ? 1
          : text.startsWith(closeDelim, j) && !escaped(j)
            ? -1
            : 0;

      if (delta) {
        depth += delta;

        if (!depth) {
          return {
            start: i,
            end: j + closeDelim.length,
            pre: text.slice(0, i),
            body: text.slice(i + openDelim.length, j),
            post: text.slice(j + closeDelim.length),
          };
        }

        // Skip the characters we just consumed.
        j += (delta > 0 ? openDelim : closeDelim).length - 1;
      }
    }
  }

  return null;
}

export function processLatexBrackets(text: string): string {
  if (!containsLatexRegex.test(text)) {
    return text;
  }

  // Protect code spans/fences and links from substitution.
  const protectedItems: string[] = [];
  let processedContent = text;

  processedContent = processedContent
    // Fenced and inline code.
    .replace(/(```[\s\S]*?```|`[^`]*`)/g, (match) => {
      const index = protectedItems.length;
      protectedItems.push(match);
      return `${PROTECT_PREFIX}${index}__`;
    })
    // Markdown links [text](url).
    .replace(/\[([^[\]]*(?:\[[^\]]*\][^[\]]*)*)\]\([^)]*?\)/g, (match) => {
      const index = protectedItems.length;
      protectedItems.push(match);
      return `${PROTECT_PREFIX}${index}__`;
    });

  const processMath = (
    content: string,
    openDelim: string,
    closeDelim: string,
    wrapper: string,
  ): string => {
    let result = "";
    let remaining = content;

    while (remaining.length > 0) {
      const match = findLatexMatch(remaining, openDelim, closeDelim);
      if (!match) {
        result += remaining;
        break;
      }

      result += match.pre;
      result += `${wrapper}${match.body}${wrapper}`;
      remaining = match.post;
    }

    return result;
  };

  // Display math first, then inline.
  let result = processMath(processedContent, "\\[", "\\]", "$$");
  result = processMath(result, "\\(", "\\)", "$");

  // Restore protected segments.
  result = result.replace(
    new RegExp(`${PROTECT_PREFIX}(\\d+)__`, "g"),
    (match, indexStr) => {
      const index = parseInt(indexStr, 10);
      if (index >= 0 && index < protectedItems.length) {
        return protectedItems[index];
      }
      return match;
    },
  );

  return result;
}
