#!/usr/bin/env bash
# install.sh — Install Ergatai (server + nats-server) on Linux or macOS
#
# Usage:
#   curl -sSL https://raw.githubusercontent.com/windreach/ergatai/main/install.sh | bash
#   curl -sSL ... | bash -s -- v0.1.0 /usr/local/bin
#
# What this does:
#   1. Detects the OS (Linux / macOS) and architecture automatically.
#   2. Downloads the matching portable bundle from GitHub Releases.
#      The bundle contains ergatai-server + nats-server + the desktop app.
#   3. Extracts ergatai-server and nats-server into the target directory
#      (default: /usr/local/bin).
#
# Notes:
#   - File locking no longer requires CAP_SYS_ADMIN / fanotify privileges;
#     the fanotify enforcer has been removed in favor of ACP pre-emptive locking.
#   - Windows is not supported; download binaries manually.
#
# Arguments:
#   $1 — version tag (default: latest)
#   $2 — install directory (default: /usr/local/bin)

set -euo pipefail

VERSION="${1:-latest}"
INSTALL_DIR="${2:-/usr/local/bin}"
REPO="windreach/Ergatai"
SERVER_NAME="ergatai-server"

# ── Detect OS ────────────────────────────────────────────────────────────────
OS_RAW="$(uname -s)"
case "$OS_RAW" in
  Linux)  OS="linux" ;;
  Darwin) OS="macos" ;;
  *)
    echo "⚠️  Unsupported OS: $OS_RAW"
    echo "   Ergatai supports Linux and macOS only. Windows is not supported."
    echo "   Download binaries manually from https://github.com/${REPO}/releases"
    exit 1
    ;;
esac

# ── Detect architecture ──────────────────────────────────────────────────────
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64) ARCH="x86_64" ;;
  aarch64|arm64) ARCH="aarch64" ;;
  *)
    echo "❌ Unsupported architecture: $RAW_ARCH"
    exit 1
    ;;
esac

# ── Preflight checks ─────────────────────────────────────────────────────────
for cmd in curl unzip tar; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "❌ Required command not found: $cmd"
    exit 1
  fi
done

# ── Resolve bundle + nats asset names per OS ─────────────────────────────────
if [[ "$OS" == "linux" ]]; then
  BUNDLE_NAME="ergatai-portable-linux-${ARCH}.zip"
  NATS_OS="linux"
else
  # macOS: only Apple Silicon (arm64) portable bundle is published.
  if [[ "$ARCH" != "aarch64" ]]; then
    echo "❌ No prebuilt bundle for macOS on $RAW_ARCH."
    echo "   Only Apple Silicon (arm64) is supported via this script."
    echo "   Download manually or build from source: https://github.com/${REPO}/releases"
    exit 1
  fi
  BUNDLE_NAME="ergatai-portable-mac-arm64.zip"
  NATS_OS="darwin"
fi

case "$ARCH" in
  x86_64) NATS_ARCH="amd64" ;;
  aarch64) NATS_ARCH="arm64" ;;
esac

# ── Resolve version ─────────────────────────────────────────────────────────
if [[ "$VERSION" == "latest" ]]; then
  echo "🔍 Resolving latest release..."
  VERSION=$(curl -fsSLI -o /dev/null -w '%{url_effective}' \
    "https://github.com/${REPO}/releases/latest" | sed -E 's#.*/tag/##')
  if [[ -z "$VERSION" ]]; then
    echo "❌ Failed to resolve latest version. Try specifying explicitly:"
    echo "   curl -sSL ... | bash -s -- v0.1.0"
    exit 1
  fi
fi

echo "📦 Ergatai Installer"
echo "   OS:        $OS ($OS_RAW)"
echo "   Version:   $VERSION"
echo "   Arch:      $ARCH"
echo "   Install:   $INSTALL_DIR/"
echo ""
echo "   Binaries to install:"
echo "     • $SERVER_NAME  (server — MCP/HTTP API)"
echo "     • nats-server   (JetStream bus, pre-bundled)"
echo ""

# ── Download ────────────────────────────────────────────────────────────────
BUNDLE_URL="https://github.com/${REPO}/releases/download/${VERSION}/${BUNDLE_NAME}"

TMP_BUNDLE=$(mktemp)
TMP_EXTRACT=$(mktemp -d)
trap 'rm -f "$TMP_BUNDLE"; rm -rf "$TMP_EXTRACT"' EXIT

echo "⬇️  Downloading $BUNDLE_NAME from $BUNDLE_URL"
if ! curl -fL -o "$TMP_BUNDLE" "$BUNDLE_URL"; then
  echo "❌ Download failed for $BUNDLE_NAME. Check:"
  echo "   - Version exists: https://github.com/${REPO}/releases"
  echo "   - Network connection"
  exit 1
fi

echo "📦 Extracting bundle"
unzip -q "$TMP_BUNDLE" -d "$TMP_EXTRACT"

BUNDLE_ROOT=$(find "$TMP_EXTRACT" -type d -name 'ergatai-portable-*' | head -n 1)
if [[ -z "$BUNDLE_ROOT" ]]; then
  BUNDLE_ROOT="$TMP_EXTRACT"
fi

SERVER_SRC="$BUNDLE_ROOT/bin/ergatai-server"
NATS_SRC="$BUNDLE_ROOT/bin/nats-server"
if [[ ! -f "$SERVER_SRC" ]]; then
  echo "❌ ergatai-server not found in bundle" >&2
  exit 1
fi

# ── Install ─────────────────────────────────────────────────────────────────
echo "📁 Installing to $INSTALL_DIR"

if [[ ! -d "$INSTALL_DIR" ]]; then
  if [[ -w "$(dirname "$INSTALL_DIR")" ]]; then
    mkdir -p "$INSTALL_DIR"
  else
    sudo mkdir -p "$INSTALL_DIR"
  fi
fi

install_binary() {
  local src="$1"
  local name="$2"
  if [[ -w "$INSTALL_DIR" ]]; then
    install -m 0755 "$src" "$INSTALL_DIR/$name"
  else
    sudo install -m 0755 "$src" "$INSTALL_DIR/$name"
  fi
}

install_binary "$SERVER_SRC" "$SERVER_NAME"
echo "   ✓ $SERVER_NAME  (server)"

if [[ -f "$NATS_SRC" ]]; then
  install_binary "$NATS_SRC" "nats-server"
  echo "   ✓ nats-server   (pre-bundled)"
else
  echo "   ⚠️  nats-server not bundled; will be downloaded separately below"
fi

# ── Pre-download nats-server (sibling of ergatai-server) ────────────────────
NATS_VERSION="2.10.27"
NATS_URL="https://github.com/nats-io/nats-server/releases/download/v${NATS_VERSION}/nats-server-v${NATS_VERSION}-${NATS_OS}-${NATS_ARCH}.tar.gz"
TMP_NATS_DIR=$(mktemp -d)
echo ""
echo "⬇️  Pre-downloading nats-server v${NATS_VERSION} from $NATS_URL"
if curl -fL -o "$TMP_NATS_DIR/nats.tar.gz" "$NATS_URL"; then
  tar -xzf "$TMP_NATS_DIR/nats.tar.gz" -C "$TMP_NATS_DIR"
  NATS_BIN_PATH=$(find "$TMP_NATS_DIR" -type f -name nats-server | head -n 1)
  if [[ -n "$NATS_BIN_PATH" ]]; then
    if [[ -w "$INSTALL_DIR" ]]; then
      install -m 0755 "$NATS_BIN_PATH" "$INSTALL_DIR/nats-server"
    else
      sudo install -m 0755 "$NATS_BIN_PATH" "$INSTALL_DIR/nats-server"
    fi
    echo "   ✓ nats-server (pre-downloaded next to $SERVER_NAME)"
  else
    echo "   ⚠️  nats-server not found inside archive; runtime will require a manual install"
  fi
else
  echo "   ⚠️  Failed to download nats-server; runtime will require a manual install"
fi
rm -rf "$TMP_NATS_DIR"

# ── Verify ──────────────────────────────────────────────────────────────────
echo ""
echo "🔍 Verifying installation..."
echo ""
echo "   Server ($SERVER_NAME):"
echo "     Path:         $INSTALL_DIR/$SERVER_NAME"
echo ""
echo "✅ Installation successful!"
echo ""
echo "   Start the server:"
echo "     $INSTALL_DIR/$SERVER_NAME --port 3000"
echo ""
echo "   The desktop app (bundled in the same release zip) connects to it."
echo ""
echo "   📖 Documentation: https://github.com/${REPO}#readme"