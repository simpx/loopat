#!/usr/bin/env bash
# loopat internal setup — one-liner entry point.
#
# Usage (from OSS):
#   curl -fsSL https://loopat-resources.oss-cn-hangzhou.aliyuncs.com/loopat/setup.sh | bash
#
# Usage (from repo checkout):
#   bash scripts/setup.sh
#
# This script:
#   1. Ensures system dependencies are installed (setup-deps.sh)
#   2. Installs internal extensions (setup-extensions.sh)
#   3. Launches loopat via npx @ali/loopat@latest
set -euo pipefail

LOOPAT_SETUP_VERSION="0.1.0"
SCRIPT_BASE_URL="${LOOPAT_SCRIPT_BASE_URL:-https://loopat-resources.oss-cn-hangzhou.aliyuncs.com/loopat}"

# ─── Resolve script sources ────────────────────────────────────────────────

# If running from a repo checkout, source siblings directly.
# If piped from curl (no real file path), download siblings from OSS.
_resolve_scripts() {
  local self_dir=""

  # Detect if we're running from a file (not a pipe)
  if [[ -f "${BASH_SOURCE[0]:-}" ]]; then
    self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi

  if [[ -n "$self_dir" && -f "$self_dir/setup-deps.sh" && -f "$self_dir/setup-extensions.sh" ]]; then
    # Running from repo checkout
    source "$self_dir/setup-deps.sh"
    source "$self_dir/setup-extensions.sh"
  else
    # Running from pipe / standalone — download from OSS
    local tmp
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT

    curl -fsSL "${SCRIPT_BASE_URL}/setup-deps.sh" -o "$tmp/setup-deps.sh" || {
      echo "Failed to download setup-deps.sh from ${SCRIPT_BASE_URL}" >&2
      exit 1
    }
    curl -fsSL "${SCRIPT_BASE_URL}/setup-extensions.sh" -o "$tmp/setup-extensions.sh" || {
      echo "Failed to download setup-extensions.sh from ${SCRIPT_BASE_URL}" >&2
      exit 1
    }

    source "$tmp/setup-deps.sh"
    source "$tmp/setup-extensions.sh"
  fi
}

# ─── Main ──────────────────────────────────────────────────────────────────

main() {
  printf "\n\033[1m\033[0;36mloopat setup${LOOPAT_SETUP_VERSION:+ v${LOOPAT_SETUP_VERSION}}\033[0m\n"
  printf "\033[2m─────────────────────────────────────────────\033[0m\n\n"

  _resolve_scripts

  # Phase 1: system dependencies
  setup_deps

  # Phase 2: internal extensions
  setup_extensions

  # Phase 3: launch
  printf "\033[2m─────────────────────────────────────────────\033[0m\n"
  info "Starting loopat..."
  echo

  npx @ali/loopat@latest "$@"

  echo
  printf "\033[2m─────────────────────────────────────────────\033[0m\n"
  printf "\033[0;36m▸\033[0m To start loopat again, run:\n"
  printf "    \033[1mnpx @ali/loopat@latest\033[0m\n"
  printf "\033[2m─────────────────────────────────────────────\033[0m\n"
}

main "$@"
