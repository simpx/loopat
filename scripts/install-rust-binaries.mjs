#!/usr/bin/env node
/**
 * postinstall: download pre-built Rust binaries (loopat-serve, loopat-port-proxy)
 * from OSS so users don't need to install Rust or compile locally.
 *
 * The binaries are placed at the exact paths that server/src/podman.ts expects:
 *   <pkg-root>/server/src/serve-rs/target/release/loopat-serve
 *   <pkg-root>/server/src/port-proxy-rs/target/release/loopat-port-proxy
 *
 * Environment overrides:
 *   LOOPAT_NATIVE_BINARY_URL — base URL for binary downloads
 *   LOOPAT_SKIP_NATIVE_DOWNLOAD — set to "1" to skip (e.g. in dev with local builds)
 *
 * Best-effort: failure only means serve/port-proxy won't work; install still succeeds.
 */
import { execFileSync } from "node:child_process"
import { createWriteStream, existsSync, mkdirSync, chmodSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { get as httpsGet } from "node:https"
import { get as httpGet } from "node:http"

if (process.env.LOOPAT_SKIP_NATIVE_DOWNLOAD === "1") process.exit(0)

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const require = createRequire(import.meta.url)

let version = ""
try {
  version = require(join(pkgRoot, "package.json")).version
} catch {}

const DEFAULT_BASE_URL = "https://loopat-resources.oss-cn-hangzhou.aliyuncs.com/loopat/releases"
const baseUrl = process.env.LOOPAT_NATIVE_BINARY_URL || DEFAULT_BASE_URL

// Only download for linux — the binaries run inside podman containers which are always linux.
// On non-linux hosts, the postinstall for sandbox-claude handles the cross-platform binary;
// the Rust binaries are mounted INTO the linux container, so we always need linux builds.
const arch = process.arch === "arm64" ? "arm64" : "x64"

const binaries = [
  {
    name: "loopat-serve",
    dest: join(pkgRoot, "server", "src", "serve-rs", "target", "release", "loopat-serve"),
  },
  {
    name: "loopat-port-proxy",
    dest: join(pkgRoot, "server", "src", "port-proxy-rs", "target", "release", "loopat-port-proxy"),
  },
]

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const get = url.startsWith("https") ? httpsGet : httpGet
    get(url, (res) => {
      // Follow redirects (OSS CDN may 302)
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return download(res.headers.location, dest).then(resolve, reject)
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`))
      }
      const dir = dirname(dest)
      mkdirSync(dir, { recursive: true })
      const ws = createWriteStream(dest)
      res.pipe(ws)
      ws.on("finish", () => {
        ws.close()
        chmodSync(dest, 0o755)
        resolve()
      })
      ws.on("error", reject)
    }).on("error", reject)
  })
}

async function main() {
  const versionPath = version ? `v${version}` : "latest"
  let downloaded = 0

  for (const { name, dest } of binaries) {
    if (existsSync(dest)) {
      // Already present (dev checkout with local cargo build, or previous download)
      continue
    }

    const url = `${baseUrl}/${versionPath}/linux-${arch}/${name}`
    try {
      await download(url, dest)
      console.log(`[loopat] downloaded ${name} (${versionPath}/linux-${arch})`)
      downloaded++
    } catch (e) {
      console.warn(`[loopat] could not download ${name}: ${e?.message ?? e}`)
      console.warn(`[loopat] serve/port-proxy will be unavailable until the binary is built locally or downloaded.`)
    }
  }

  if (downloaded > 0) {
    console.log(`[loopat] ${downloaded} native binary(ies) ready`)
  }
}

main().catch((e) => {
  console.warn(`[loopat] native binary download failed: ${e?.message ?? e}`)
  // Don't fail the install
})
