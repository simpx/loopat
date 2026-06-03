#!/usr/bin/env bash
# loopat — common system dependency checker/installer.
# Works for both open-source and internal users.
# Sources: this file is meant to be sourced by an entry-point setup.sh.
#
# Environment overrides:
#   NODE_MIRROR_URL  — base URL for Node.js binary downloads
#                      (default: https://cdn.npmmirror.com/binaries/node)
#   LOOPAT_NONINTERACTIVE — set to "1" to auto-accept all installs
set -euo pipefail

# ─── Helpers ────────────────────────────────────────────────────────────────

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[0;33m'; CYAN='\033[0;36m'
BOLD='\033[1m'; DIM='\033[2m'; RESET='\033[0m'

info()  { printf "${CYAN}▸${RESET} %s\n" "$*"; }
ok()    { printf "${GREEN}✓${RESET} %s\n" "$*"; }
warn()  { printf "${YELLOW}!${RESET} %s\n" "$*"; }
error() { printf "${RED}✗${RESET} %s\n" "$*" >&2; }
fatal() { error "$@"; exit 1; }

has() { command -v "$1" &>/dev/null; }

confirm() {
  if [[ "${LOOPAT_NONINTERACTIVE:-}" == "1" ]]; then return 0; fi
  local msg="$1"
  printf "${BOLD}?${RESET} %s [Y/n] " "$msg"
  read -r answer
  case "$answer" in
    [nN]*) return 1 ;;
    *) return 0 ;;
  esac
}

SUDO=""
if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  if has sudo; then
    SUDO="sudo"
  fi
fi

# ─── OS Detection ──────────────────────────────────────────────────────────

detect_os() {
  case "$(uname -s)" in
    Darwin) OS=macos ;;
    Linux)  OS=linux ;;
    *)      fatal "Unsupported OS: $(uname -s). loopat supports macOS and Linux." ;;
  esac

  if [[ "$OS" == "linux" ]]; then
    if has apt-get; then
      PKG_MGR=apt
    elif has dnf; then
      PKG_MGR=dnf
    elif has yum; then
      PKG_MGR=yum
    elif has pacman; then
      PKG_MGR=pacman
    else
      fatal "No supported package manager found (apt/dnf/yum/pacman)."
    fi
  fi
}

# ─── Installers ────────────────────────────────────────────────────────────

install_brew_if_missing() {
  if ! has brew; then
    info "Installing Homebrew..."
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    if [[ -x /opt/homebrew/bin/brew ]]; then
      eval "$(/opt/homebrew/bin/brew shellenv)"
    elif [[ -x /usr/local/bin/brew ]]; then
      eval "$(/usr/local/bin/brew shellenv)"
    fi
  fi
}

_install_node_binary() {
  local node_ver="v22.16.0"
  local arch
  case "$(uname -m)" in
    x86_64)        arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    armv7l)        arch="armv7l" ;;
    *)             fatal "Unsupported architecture: $(uname -m)" ;;
  esac

  local tarball="node-${node_ver}-linux-${arch}.tar.xz"
  local mirror="${NODE_MIRROR_URL:-https://cdn.npmmirror.com/binaries/node}/${node_ver}/${tarball}"
  local fallback="https://nodejs.org/dist/${node_ver}/${tarball}"
  local install_dir="/usr/local"

  info "Downloading Node.js ${node_ver} (${arch})..."
  local tmp
  tmp=$(mktemp -d)
  if ! curl -fsSL "$mirror" -o "$tmp/$tarball" 2>/dev/null; then
    info "Primary mirror unreachable, trying nodejs.org..."
    curl -fsSL "$fallback" -o "$tmp/$tarball" || {
      rm -rf "$tmp"
      fatal "Failed to download Node.js from both mirrors"
    }
  fi

  $SUDO tar -xJf "$tmp/$tarball" -C "$install_dir" --strip-components=1
  rm -rf "$tmp"
}

install_node() {
  if has node; then
    local ver
    ver=$(node --version | sed 's/v//' | cut -d. -f1)
    if [[ "$ver" -ge 22 ]]; then
      ok "Node.js $(node --version)"
      return 0
    fi
    warn "Node.js $(node --version) is too old (need >= 22)"
  fi

  if ! confirm "Install Node.js >= 22?"; then
    fatal "Node.js >= 22 is required. Install it manually and retry."
  fi

  info "Installing Node.js..."
  if [[ "$OS" == "macos" ]]; then
    install_brew_if_missing
    brew install node
  else
    _install_node_binary
  fi
  ok "Node.js $(node --version)"
}

install_git() {
  if has git; then
    ok "git $(git --version | awk '{print $3}')"
    return 0
  fi

  if ! confirm "Install git?"; then
    fatal "git is required. Install it manually and retry."
  fi

  info "Installing git..."
  if [[ "$OS" == "macos" ]]; then
    install_brew_if_missing
    brew install git
  else
    case "$PKG_MGR" in
      apt)     $SUDO apt-get update -qq && $SUDO apt-get install -y git ;;
      dnf|yum) $SUDO $PKG_MGR install -y git ;;
      pacman)  $SUDO pacman -Sy --noconfirm git ;;
    esac
  fi
  ok "git"
}

install_git_crypt() {
  if has git-crypt; then
    ok "git-crypt"
    return 0
  fi

  if ! confirm "Install git-crypt? (needed for encrypted secrets in context)"; then
    warn "Skipping git-crypt — encrypted context features will be unavailable"
    return 0
  fi

  info "Installing git-crypt..."
  if [[ "$OS" == "macos" ]]; then
    install_brew_if_missing
    brew install git-crypt
  else
    case "$PKG_MGR" in
      apt)     $SUDO apt-get update -qq && $SUDO apt-get install -y git-crypt ;;
      dnf|yum) $SUDO $PKG_MGR install -y git-crypt ;;
      pacman)  $SUDO pacman -Sy --noconfirm git-crypt ;;
    esac
  fi
  ok "git-crypt"
}

install_podman() {
  if has podman; then
    ok "podman $(podman --version | awk '{print $3}')"
  else
    if ! confirm "Install podman? (required for sandbox containers)"; then
      fatal "podman is required for loopat's sandbox. Install it manually and retry."
    fi

    info "Installing podman..."
    if [[ "$OS" == "macos" ]]; then
      install_brew_if_missing
      brew install podman
    else
      case "$PKG_MGR" in
        apt)     $SUDO apt-get update -qq && $SUDO apt-get install -y podman uidmap fuse-overlayfs ;;
        dnf|yum) $SUDO $PKG_MGR install -y podman ;;
        pacman)  $SUDO pacman -Sy --noconfirm podman ;;
      esac
    fi
    ok "podman $(podman --version | awk '{print $3}')"
  fi

  # macOS: ensure podman machine is running
  if [[ "$OS" == "macos" ]]; then
    if podman info &>/dev/null 2>&1; then
      ok "podman machine running"
      return 0
    fi

    if ! confirm "Start podman machine? (downloads ~1GB VM image on first run)"; then
      warn "Skipping podman machine setup — you'll need to run 'podman machine init && podman machine start' later"
      return 0
    fi

    local machine_name
    machine_name=$(podman machine list --format '{{.Name}}' 2>/dev/null | head -1)

    if [[ -z "$machine_name" ]]; then
      info "Initializing podman machine (downloading VM image)..."
      podman machine init 2>&1 || { warn "podman machine init failed"; return 0; }
    fi

    info "Starting podman machine..."
    if podman machine start 2>&1; then
      ok "podman machine running"
    else
      warn "podman machine start failed — run manually: podman machine init && podman machine start"
    fi
  fi
}

install_mise() {
  if has mise; then
    ok "mise"
    return 0
  fi

  if ! confirm "Install mise? (optional, for per-loop toolchain management)"; then
    warn "Skipping mise — per-loop toolchain auto-install will be unavailable"
    return 0
  fi

  info "Installing mise..."
  curl -fsSL https://mise.run | sh
  if [[ -f "$HOME/.local/bin/mise" ]]; then
    export PATH="$HOME/.local/bin:$PATH"
  fi
  if has mise; then
    ok "mise"
  else
    warn "mise installed but not on PATH — add ~/.local/bin to your PATH"
  fi
}

# ─── Main entry (when sourced, the caller decides when to invoke) ──────────

setup_deps() {
  printf "\n${BOLD}${CYAN}loopat dependency check${RESET}\n"
  printf "${DIM}─────────────────────────────────────────────${RESET}\n\n"

  detect_os
  if ! has curl; then
    fatal "curl is required but not found. Install it first."
  fi
  info "Detected OS: $OS"
  echo

  install_git
  install_node
  install_git_crypt
  install_podman
  install_mise

  printf "\n${DIM}─────────────────────────────────────────────${RESET}\n"
  ok "All dependencies ready"
  echo
}

# Allow direct execution for testing
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  setup_deps
fi
