import { defineConfig, type Plugin } from "vite"
import { fileURLToPath, URL } from "node:url"
import { execSync } from "node:child_process"
import { request as httpRequest } from "node:http"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

function git(key: string, fallback = "unknown") {
  try { return execSync(`git rev-parse ${key}`, { encoding: "utf8" }).trim() } catch { return fallback }
}

const SERVE_PORT = Number(process.env.LOOPAT_SERVE_PORT ?? 7788)
const SERVE_DOMAIN = process.env.LOOPAT_SERVE_DOMAIN ?? ""

// Deploy webhook port — per-env (daily=9000, pre=9001), same mapping as the
// bun server's reverse-proxy and loopat-ops/.../webhook-server.ts. Keep dev
// (this proxy) and prod (server/src/index.ts) resolving to the same port.
const WEBHOOK_PORT_BY_ENV: Record<string, number> = { daily: 9000, pre: 9001 }
const DEPLOY_WEBHOOK_PORT = Number(
  process.env.DEPLOY_WEBHOOK_PORT ??
    WEBHOOK_PORT_BY_ENV[process.env.DEPLOY_ENV ?? ""] ??
    9001,
)

function previewProxy(): Plugin {
  return {
    name: "loopat-preview-proxy",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const host = (req.headers.host ?? "").split(":")[0]
        const isPreview = SERVE_DOMAIN
          ? host.endsWith(`.${SERVE_DOMAIN}`)
          : /\.preview\./i.test(host)
        if (!isPreview) return next()

        const headers: Record<string, string | string[] | undefined> = { ...req.headers }
        const proxyReq = httpRequest(
          {
            hostname: "127.0.0.1",
            port: SERVE_PORT,
            method: req.method,
            path: req.url,
            headers,
            timeout: 30_000,
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
            proxyRes.pipe(res)
          },
        )
        proxyReq.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(502)
            res.end("Preview proxy error — is the serve container running?")
          }
        })
        req.pipe(proxyReq)
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), previewProxy()],
  define: {
    __BUILD_COMMIT__: JSON.stringify(git("HEAD")),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  // These heavy deps are reached ONLY through the lazy chunks for the Terminal
  // (xterm) and Editor (CodeMirror) panels in LoopPage. Without pre-bundling
  // them at cold start, Vite first discovers them when the panel is opened,
  // triggers a deps re-optimization + full-page reload, and aborts the
  // in-flight dynamic import — surfacing as
  //   "Failed to fetch dynamically imported module: .../Terminal.tsx".
  // Listing them here forces them into the cold-start prebundle so opening the
  // panel never re-optimizes. (See plans/2026-06-13-buc-onboarding-bugfixes.md B9.)
  optimizeDeps: {
    include: [
      // Terminal.tsx
      "@xterm/xterm",
      "@xterm/addon-fit",
      "@xterm/addon-webgl",
      "@xterm/addon-search",
      "@xterm/addon-clipboard",
      "@xterm/addon-unicode11",
      "@xterm/addon-ligatures",
      // Editor.tsx → CodeEditor (CodeMirror 6)
      "codemirror",
      "@codemirror/state",
      "@codemirror/view",
      "@codemirror/language",
      "@codemirror/lint",
      "@codemirror/lang-python",
      "@codemirror/lang-markdown",
      "@codemirror/lang-javascript",
      "@codemirror/lang-json",
      // legacy-modes has no root export — only "./mode/*" subpaths, so each
      // imported mode (see CodeEditor.tsx) must be listed individually.
      "@codemirror/legacy-modes/mode/toml",
      "@codemirror/legacy-modes/mode/yaml",
      "@codemirror/legacy-modes/mode/shell",
      "@codemirror/legacy-modes/mode/dockerfile",
      "@codemirror/legacy-modes/mode/ruby",
      "@codemirror/legacy-modes/mode/go",
      "@codemirror/legacy-modes/mode/swift",
      "@codemirror/legacy-modes/mode/sass",
      "@codemirror/legacy-modes/mode/protobuf",
      "@codemirror/legacy-modes/mode/css",
      "@codemirror/legacy-modes/mode/xml",
      "@codemirror/legacy-modes/mode/sql",
      "@codemirror/legacy-modes/mode/rust",
      "@codemirror/legacy-modes/mode/clike",
      "@lezer/highlight",
    ],
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: true,
        chunkFileNames: "assets/[name]-[hash].js",
      },
    },
  },
  server: {
    host: process.env.HOST ?? "localhost",
    port: 5173,
    allowedHosts: [".ngrok-free.app", ".alibaba-inc.com"],
    proxy: {
      "/api": { target: `http://${process.env.HOST ?? "localhost"}:${process.env.PORT ?? 10001}` },
      // A2A endpoints live at root paths (not under /api): proxy them to the
      // bun server so the agent card + JSON-RPC work in vite-dev-served envs.
      "/a2a": { target: `http://${process.env.HOST ?? "localhost"}:${process.env.PORT ?? 10001}` },
      "/.well-known": { target: `http://${process.env.HOST ?? "localhost"}:${process.env.PORT ?? 10001}` },
      "/ws": {
        target: `ws://${process.env.HOST ?? "localhost"}:${process.env.PORT ?? 10001}`,
        ws: true,
      },
      "/__deploy": { target: `http://${process.env.HOST ?? "localhost"}:${DEPLOY_WEBHOOK_PORT}` },
      "/__health": { target: `http://${process.env.HOST ?? "localhost"}:${DEPLOY_WEBHOOK_PORT}` },
      // External-auth callback paths are matched by the server's catch-all
      // middleware (before the SPA fallback). They must be proxied in dev so
      // Vite doesn't intercept them and serve index.html instead.
      // The fixture provider uses "/fixture-sso-callback"; production
      // extensions use their own callbackPath. Add any here for local dev.
      "/fixture-sso-callback": { target: `http://${process.env.HOST ?? "localhost"}:${process.env.PORT ?? 10001}` },
    },
  },
})
