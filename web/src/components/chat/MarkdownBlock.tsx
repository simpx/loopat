"use client";

import "@assistant-ui/react-markdown/styles/dot.css";
import "katex/dist/katex.min.css";
import "katex/dist/contrib/mhchem.mjs";
import "katex/dist/contrib/copy-tex.mjs";
import "remark-github-blockquote-alert/alert.css";

import {
  MarkdownTextPrimitive,
  unstable_memoizeMarkdownComponents as memoizeMarkdownComponents,
  useIsMarkdownCodeBlock,
  type SyntaxHighlighterProps,
} from "@assistant-ui/react-markdown";
import { useMessagePartText } from "@assistant-ui/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkAlert from "remark-github-blockquote-alert";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeScalableSvg from "@/lib/rehypeScalableSvg";
import { visit, SKIP } from "unist-util-visit";
import type { Root } from "hast";
import { sanitizeSvg, isSvgContent } from "@/lib/sanitizeSvg";
import { processLatexBrackets } from "@/lib/processLatexBrackets";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { CheckIcon, CopyIcon, Download } from "lucide-react";
import { cn } from "@/lib/utils";
import { mermaidLanguageComponents } from "./MermaidBlock";
import { plantumlLanguageComponents } from "./PlantUMLBlock";
import { graphvizLanguageComponents } from "./GraphvizBlock";
import SvgRenderer from "./SvgRenderer";
import CitationTooltip, { type CitationInfo } from "./CitationTooltip";
import {
  CodeBlockStoreProvider,
  CodeHeader as EnhancedCodeHeader,
  EnhancedPre,
  EnhancedCode,
  EnhancedSyntaxHighlighter,
  HtmlSyntaxHighlighter,
} from "./HtmlArtifactCard";

/* ─── Plugin chains ─── */

const remarkPlugins: import("unified").PluggableList = [
  remarkGfm,
  [remarkMath, { singleDollarTextMath: true }],
  remarkCjkFriendly,
  [remarkAlert, { tagName: "blockquote" }],
];

/* ─── Raw-HTML gating ───
 *
 * rehype-raw is only added to the chain when the message actually contains
 * one of the raw HTML tags we support (svg, details, tables, …).  Pure-text
 * messages skip it entirely — avoiding the parse cost and XSS surface for the
 * common case.  Mirrors cherry-studio's `ALLOWED_ELEMENTS.test()` gate.
 */
const RAW_HTML_TAG_RE =
  /<(svg|details|summary|sup|sub|br|abbr|table|thead|tbody|tr|th|td)\b/i;

/** Elements that can execute or embed arbitrary content — stripped from raw HTML. */
const DANGEROUS_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "foreignobject",
]);

/**
 * Sanitize the HAST produced by rehype-raw: drop dangerous elements and any
 * inline event-handler (on*) attributes.  Only relevant when rehype-raw runs.
 */
function rehypeSanitizeRawHtml() {
  return (tree: Root) => {
    visit(tree, "element", (node, index, parent) => {
      if (
        DANGEROUS_TAGS.has(node.tagName.toLowerCase()) &&
        parent &&
        typeof index === "number"
      ) {
        parent.children.splice(index, 1);
        return [SKIP, index];
      }
      const props = node.properties;
      if (props) {
        for (const key of Object.keys(props)) {
          if (key.toLowerCase().startsWith("on")) delete props[key];
        }
      }
    });
  };
}

const baseRehypePlugins: import("unified").PluggableList = [
  rehypeKatex,
  rehypeScalableSvg,
];

const rawRehypePlugins: import("unified").PluggableList = [
  rehypeRaw,
  rehypeSanitizeRawHtml,
  rehypeKatex,
  rehypeScalableSvg,
];

function getRehypePlugins(text: string): import("unified").PluggableList {
  return RAW_HTML_TAG_RE.test(text) ? rawRehypePlugins : baseRehypePlugins;
}

/** Raw HTML elements never allowed through, even when rehype-raw is active. */
const disallowedElements = ["iframe", "script"];

/* ─── Code header with language label, wrap toggle, and copy button ─── */

const CodeHeader: React.FC<{ node?: unknown; language?: string; code: string }> = ({
  language,
  code,
  ...rest
}) => <EnhancedCodeHeader language={language} code={code} {...rest} />;

/* ─── Table with hover toolbar (copy + CSV export) ─── */

function TableWithToolbar({
  className,
  ...props
}: React.ComponentProps<"table">) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  const getTable = useCallback(
    () => wrapperRef.current?.querySelector("table") ?? null,
    [],
  );

  const tableToMarkdown = useCallback(() => {
    const table = getTable();
    if (!table) return "";
    const rows = Array.from(table.rows);
    if (rows.length === 0) return "";
    const headerCells = Array.from(rows[0].cells).map(
      (c) => c.textContent?.trim() ?? "",
    );
    const header = "| " + headerCells.join(" | ") + " |";
    const separator = "| " + headerCells.map(() => "---").join(" | ") + " |";
    const body = rows
      .slice(1)
      .map(
        (row) =>
          "| " +
          Array.from(row.cells)
            .map((c) => c.textContent?.trim() ?? "")
            .join(" | ") +
          " |",
      )
      .join("\n");
    return [header, separator, body].filter(Boolean).join("\n");
  }, [getTable]);

  const tableToHtml = useCallback(
    () => getTable()?.outerHTML ?? "",
    [getTable],
  );

  const tableToCsv = useCallback(() => {
    const table = getTable();
    if (!table) return "";
    return Array.from(table.rows)
      .map((row) =>
        Array.from(row.cells)
          .map((c) => {
            const text = c.textContent?.trim() ?? "";
            if (
              text.includes(",") ||
              text.includes('"') ||
              text.includes("\n")
            ) {
              return '"' + text.replace(/"/g, '""') + '"';
            }
            return text;
          })
          .join(","),
      )
      .join("\n");
  }, [getTable]);

  const handleCopy = useCallback(async () => {
    const md = tableToMarkdown();
    const html = tableToHtml();
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([md], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]);
    } catch {
      await navigator.clipboard.writeText(md);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [tableToMarkdown, tableToHtml]);

  const handleExportCsv = useCallback(() => {
    const csv = tableToCsv();
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "table.csv";
    a.click();
    URL.revokeObjectURL(url);
  }, [tableToCsv]);

  return (
    <div ref={wrapperRef} className="group/table relative my-2 overflow-x-auto">
      <table
        className={cn(
          "min-w-full border-separate border-spacing-0",
          className,
        )}
        {...props}
      />
      {/* Hover toolbar */}
      <div
        data-copy-ignore=""
        className="absolute right-1 top-1 z-10 flex gap-1 opacity-0 transition-opacity duration-150 group-hover/table:opacity-100"
      >
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 rounded bg-white/90 px-1.5 py-1 text-gray-500 shadow-sm ring-1 ring-gray-200 backdrop-blur-sm transition-colors hover:bg-white hover:text-gray-700"
          title="Copy table"
        >
          {copied ? (
            <CheckIcon className="h-3 w-3 text-emerald-500" />
          ) : (
            <CopyIcon className="h-3 w-3" />
          )}
        </button>
        <button
          type="button"
          onClick={handleExportCsv}
          className="flex items-center gap-1 rounded bg-white/90 px-1.5 py-1 text-gray-500 shadow-sm ring-1 ring-gray-200 backdrop-blur-sm transition-colors hover:bg-white hover:text-gray-700"
          title="Export CSV"
        >
          <Download className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

/* ─── Citation-aware link ─── */

function CitationLink({
  className,
  children,
  href,
  title,
  ...rest
}: React.ComponentProps<"a">) {
  // Detect citation links: text like [1], [2], etc.
  const textStr =
    typeof children === "string"
      ? children
      : Array.isArray(children)
        ? children.map(String).join("")
        : "";
  const isCitation = /^\s*\[\d+\]\s*$/.test(textStr);

  if (isCitation && href) {
    let hostname = href;
    try {
      hostname = new URL(href).hostname;
    } catch {
      /* keep href as fallback */
    }
    const citation: CitationInfo = {
      title: (title as string) || hostname,
      url: href,
      snippet: (title as string) || undefined,
    };
    return (
      <CitationTooltip citation={citation}>
        <a
          className={cn(
            "text-blue-600 underline underline-offset-2 hover:text-blue-500",
            className,
          )}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title={title}
          {...rest}
        >
          {children}
        </a>
      </CitationTooltip>
    );
  }

  return (
    <a
      className={cn(
        "text-blue-600 underline underline-offset-2 hover:text-blue-500",
        className,
      )}
      // href/title are destructured out of props above (for the citation
      // branch), so they are NOT in `rest` — without re-passing them this
      // anchor rendered with no href at all: looked like a link, didn't click.
      href={href}
      title={title}
      target="_blank"
      rel="noopener noreferrer"
      {...rest}
    >
      {children}
    </a>
  );
}

/* ─── Alert-type to Tailwind class map ─── */

const alertStyles: Record<string, string> = {
  note: "border-blue-400 bg-blue-50 text-blue-900 not-italic",
  tip: "border-emerald-400 bg-emerald-50 text-emerald-900 not-italic",
  important: "border-violet-400 bg-violet-50 text-violet-900 not-italic",
  warning: "border-amber-400 bg-amber-50 text-amber-900 not-italic",
  caution: "border-red-400 bg-red-50 text-red-900 not-italic",
};

function alertClassFromClassName(className?: string): string | undefined {
  if (!className) return undefined;
  for (const [type, cls] of Object.entries(alertStyles)) {
    if (className.includes(`markdown-alert-${type}`)) return cls;
  }
  return undefined;
}

/* ─── Custom markdown components ─── */

const defaultComponents = memoizeMarkdownComponents({
  h1: ({ className, ...props }: React.ComponentProps<"h1">) => (
    <h1
      className={cn(
        "mb-2 scroll-m-20 font-semibold text-base first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h2: ({ className, ...props }: React.ComponentProps<"h2">) => (
    <h2
      className={cn(
        "mt-3 mb-1.5 scroll-m-20 font-semibold text-sm first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h3: ({ className, ...props }: React.ComponentProps<"h3">) => (
    <h3
      className={cn(
        "mt-2.5 mb-1 scroll-m-20 font-semibold text-sm first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h4: ({ className, ...props }: React.ComponentProps<"h4">) => (
    <h4
      className={cn(
        "mt-2 mb-1 scroll-m-20 font-medium text-sm first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  p: ({ className, ...props }: React.ComponentProps<"p">) => (
    <p
      className={cn(
        "my-1 leading-normal first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  a: CitationLink,
  blockquote: ({ className, ...props }: React.ComponentProps<"blockquote">) => {
    const alertCls = alertClassFromClassName(className);
    return (
      <blockquote
        className={cn(
          alertCls
            ? cn("my-2.5 border-s-4 ps-3 pe-3 py-2 rounded-md", alertCls)
            : "my-2.5 border-gray-300 border-s-2 ps-3 text-gray-500 italic",
          className,
        )}
        {...props}
      />
    );
  },
  ul: ({ className, ...props }: React.ComponentProps<"ul">) => (
    <ul
      className={cn(
        "my-2 ms-4 list-disc marker:text-gray-400 [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  ol: ({ className, ...props }: React.ComponentProps<"ol">) => (
    <ol
      className={cn(
        "my-2 ms-4 list-decimal marker:text-gray-400 [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  hr: ({ className, ...props }: React.ComponentProps<"hr">) => (
    <hr className={cn("my-2 border-gray-200", className)} {...props} />
  ),
  table: TableWithToolbar,
  th: ({ className, ...props }: React.ComponentProps<"th">) => (
    <th
      className={cn(
        "bg-gray-50 px-2 py-1 text-start font-medium first:rounded-ss-lg last:rounded-se-lg [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  td: ({ className, ...props }: React.ComponentProps<"td">) => (
    <td
      className={cn(
        "border-gray-200 border-s border-b px-2 py-1 text-start last:border-e [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  tr: ({ className, ...props }: React.ComponentProps<"tr">) => (
    <tr
      className={cn(
        "m-0 border-b p-0 first:border-t [&:last-child>td:first-child]:rounded-es-lg [&:last-child>td:last-child]:rounded-ee-lg",
        className,
      )}
      {...props}
    />
  ),
  li: ({ className, ...props }: React.ComponentProps<"li">) => (
    <li className={cn("leading-normal", className)} {...props} />
  ),
  sup: ({ className, ...props }: React.ComponentProps<"sup">) => (
    <sup
      className={cn("[&>a]:text-xs [&>a]:no-underline", className)}
      {...props}
    />
  ),
  pre: EnhancedPre as React.FC<React.ComponentProps<"pre"> & { node?: unknown }>,
  code: function Code({
    className,
    node,
    ...props
  }: React.ComponentProps<"code"> & { node?: unknown }) {
    const isCodeBlock = useIsMarkdownCodeBlock();
    if (!isCodeBlock) {
      return (
        <code
          className={cn(
            "rounded-md border border-gray-200 bg-gray-100 px-1.5 py-0.5 font-mono text-[0.85em] text-gray-800",
            className,
          )}
          {...props}
        />
      );
    }
    return (
      <EnhancedCode
        className={className}
        codeString={typeof props.children === "string" ? props.children : ""}
        {...props}
      />
    );
  },
  svg: SvgRenderer,
  CodeHeader,
  SyntaxHighlighter: EnhancedSyntaxHighlighter as React.ComponentType<any>,
});

/* ─── Plain components for ReactMarkdown (no assistant-ui hooks) ─── */

const plainComponents: Record<string, React.ComponentType<any>> = {
  ...defaultComponents,
  code: ({
    className,
    children,
    ...rest
  }: React.ComponentProps<"code"> & { node?: unknown }) => (
    <code
      className={cn(
        "rounded-md border border-gray-200 bg-gray-100 px-1.5 py-0.5 font-mono text-[0.85em] text-gray-800",
        className,
      )}
      {...rest}
    >
      {children}
    </code>
  ),
  pre: ({ className, children, ...rest }: React.ComponentProps<"pre">) => (
    <pre
      className={cn(
        "overflow-x-auto rounded-b-lg border border-gray-700 bg-gray-900 p-3 text-xs leading-relaxed text-gray-200 [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-inherit",
        className,
      )}
      {...rest}
    >
      {children}
    </pre>
  ),
};

/* ─── Fenced SVG block (```svg, or ```xml whose content is an <svg>) ─── */

function SvgCodeBlock({ code }: { code: string }) {
  const html = useMemo(() => sanitizeSvg(code), [code]);
  if (!html) return null;
  return (
    <div
      className="my-2 flex justify-center overflow-x-auto rounded-lg border border-gray-200 p-3 dark:border-gray-700 [&_svg]:h-auto [&_svg]:max-w-full"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** ```svg → always render as an SVG image (no code header). */
const svgLanguageComponents = {
  SyntaxHighlighter: ({ code }: SyntaxHighlighterProps) => (
    <SvgCodeBlock code={code} />
  ),
  CodeHeader: () => null,
};

/**
 * ```xml → render as an SVG image when the content is an <svg> document,
 * otherwise fall through to the normal syntax-highlighted code block.
 */
const xmlLanguageComponents = {
  SyntaxHighlighter: (props: SyntaxHighlighterProps) =>
    isSvgContent(props.code) ? (
      <SvgCodeBlock code={props.code} />
    ) : (
      <EnhancedSyntaxHighlighter {...props} />
    ),
  CodeHeader: ({ language, code }: { language?: string; code: string }) =>
    isSvgContent(code) ? null : <CodeHeader language={language} code={code} />,
};

/* ─── Render markdown from a text prop (for smooth streaming) ─── */

export const MarkdownFromText = memo(({ text }: { text: string }) => {
  const processed = useMemo(() => processLatexBrackets(text), [text]);
  const rehypePlugins = useMemo(() => getRehypePlugins(processed), [processed]);
  return (
    <div className="aui-md">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        disallowedElements={disallowedElements}
        components={plainComponents}
      >
        {processed}
      </ReactMarkdown>
    </div>
  );
});

/* ─── Main MarkdownBlock (reads text from assistant-ui context) ─── */

const MarkdownTextImpl = () => {
  const { text } = useMessagePartText();
  const rehypePlugins = useMemo(() => getRehypePlugins(text), [text]);
  const componentsByLanguage = useMemo(
    () => ({
      mermaid: mermaidLanguageComponents,
      plantuml: plantumlLanguageComponents,
      dot: graphvizLanguageComponents,
      graphviz: graphvizLanguageComponents,
      html: { SyntaxHighlighter: HtmlSyntaxHighlighter },
      svg: svgLanguageComponents,
      xml: xmlLanguageComponents,
    }),
    [],
  );
  return (
    <CodeBlockStoreProvider>
      <MarkdownTextPrimitive
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        disallowedElements={disallowedElements}
        preprocess={processLatexBrackets}
        className="aui-md"
        components={defaultComponents}
        componentsByLanguage={componentsByLanguage}
      />
    </CodeBlockStoreProvider>
  );
};

export const MarkdownBlock = memo(MarkdownTextImpl);
