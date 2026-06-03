#!/usr/bin/env bash
# loopat — internal extensions installer.
# Downloads platform-specific extensions that are not part of the npm package.
#
# Environment overrides:
#   LOOPAT_EXTENSIONS_URL — base URL for extension downloads
#                           (default: internal OSS)
#   LOOPAT_HOME           — workspace root (default: ~/.loopat)
set -euo pipefail

# Reuse helpers if sourced after setup-deps.sh; otherwise define minimal set.
if ! type info &>/dev/null 2>&1; then
  CYAN='\033[0;36m'; GREEN='\033[0;32m'; YELLOW='\033[0;33m'; RED='\033[0;31m'
  BOLD='\033[1m'; RESET='\033[0m'
  info()  { printf "${CYAN}▸${RESET} %s\n" "$*"; }
  ok()    { printf "${GREEN}✓${RESET} %s\n" "$*"; }
  warn()  { printf "${YELLOW}!${RESET} %s\n" "$*"; }
fi

EXTENSIONS_BASE_URL="${LOOPAT_EXTENSIONS_URL:-https://loopat-resources.oss-cn-hangzhou.aliyuncs.com/loopat}"

setup_extensions() {
  local dest_dir="${LOOPAT_HOME:-$HOME/.loopat}/extensions/providers"
  local dest="$dest_dir/code.ts"

  mkdir -p "$dest_dir"

  info "Installing code provider extension..."
  if curl -fsSL "${EXTENSIONS_BASE_URL}/code.ts?t=$(date +%s)" -o "$dest.tmp" 2>/dev/null; then
    mv -f "$dest.tmp" "$dest"
    ok "code provider: $dest"
  else
    warn "Failed to download code provider — skipping (you can install it later)"
    rm -f "$dest.tmp"
  fi
}

# Allow direct execution for testing
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  setup_extensions
fi
