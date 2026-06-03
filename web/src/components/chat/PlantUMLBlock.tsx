import { memo, useState } from "react";
import { CodeIcon, ImageIcon } from "lucide-react";
import pako from "pako";
import { useDebouncedRender } from "@/lib/useDebouncedRender";

/* ─── PlantUML encoding ───
 * PlantUML's custom base64: deflate the source then encode with a 6-bit
 * alphabet (no padding chars). Matches the canonical Java encoder in
 * net.sourceforge.plantuml.code.TranscoderImpl.
 */

const PLANTUML_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";

function encode3bytes(b1: number, b2: number, b3: number): string {
  return (
    PLANTUML_ALPHABET[b1 >> 2] +
    PLANTUML_ALPHABET[((b1 & 0x3) << 4) | (b2 >> 4)] +
    PLANTUML_ALPHABET[((b2 & 0xf) << 2) | (b3 >> 6)] +
    PLANTUML_ALPHABET[b3 & 0x3f]
  );
}

function encodePlantUml(code: string): string {
  const deflated = pako.deflate(new TextEncoder().encode(code));
  // Pad to multiple of 3 with zero bytes (matches Java encoder behaviour)
  const remainder = deflated.length % 3;
  const padded =
    remainder === 0
      ? deflated
      : new Uint8Array([...deflated, ...new Array(3 - remainder).fill(0)]);

  let out = "";
  for (let i = 0; i < padded.length; i += 3) {
    out += encode3bytes(padded[i]!, padded[i + 1]!, padded[i + 2]!);
  }
  return out;
}

/* ─── Renderer ─── */

const PLANTUML_BASE = "https://www.plantuml.com/plantuml";

async function renderPlantUml(code: string): Promise<string> {
  const encoded = encodePlantUml(code);
  const url = `${PLANTUML_BASE}/svg/${encoded}`;

  const res = await fetch(url);
  if (!res.ok) {
    if (res.status === 400) {
      throw new Error("PlantUML syntax error");
    }
    if (res.status === 500) {
      throw new Error("PlantUML server error");
    }
    throw new Error(`PlantUML request failed (${res.status})`);
  }
  return res.text();
}

/* ─── Exported components ─── */

export const plantumlLanguageComponents = {
  SyntaxHighlighter: ({ code }: { code: string }) => (
    <PlantUMLBlock code={code} />
  ),
  CodeHeader: () => null,
};

export const PlantUMLBlock = memo(function PlantUMLBlock({
  code,
}: {
  code: string;
}) {
  const [showSource, setShowSource] = useState(false);
  const { html, error, isLoading } = useDebouncedRender(
    code,
    renderPlantUml,
    300,
  );

  if (error) {
    return (
      <div className="my-2 rounded-lg border border-red-300 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/30">
        <p className="mb-1 text-xs font-medium text-red-600 dark:text-red-400">
          {error}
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
          plantuml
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
