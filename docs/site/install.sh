#!/usr/bin/env bash
# Installs Mi from GitHub Releases into ${MI_PREFIX:-$HOME/.local}/bin/mi.
# Usage: curl -fsSL https://getmi.dev/install.sh | bash
# Options via env:
#   MI_VERSION  Release tag without leading "v" (default: latest release)
#   MI_PREFIX   Install prefix (default: $HOME/.local)
set -euo pipefail

REPO="getmi-dev/mi"
PREFIX="${MI_PREFIX:-$HOME/.local}"
VERSION="${MI_VERSION:-}"

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "mi install: missing required command '$1'" >&2
    exit 1
  fi
}

need curl
need tar

uname_s="$(uname -s)"
case "$uname_s" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)
    echo "mi install: unsupported OS '$uname_s' (supported: macOS, Linux)" >&2
    exit 1
    ;;
esac

uname_m="$(uname -m)"
case "$uname_m" in
  x86_64|amd64)  ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *)
    echo "mi install: unsupported architecture '$uname_m' (supported: x64, arm64)" >&2
    exit 1
    ;;
esac

if [ "$OS" = "linux" ] && command -v ldd >/dev/null 2>&1; then
  if ldd --version 2>&1 | grep -qi musl; then
    echo "mi install: musl Linux is not supported yet (glibc required)" >&2
    exit 1
  fi
fi

if [ -z "$VERSION" ]; then
  tag="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  if [ -z "$tag" ]; then
    echo "mi install: could not find a published release at https://github.com/${REPO}/releases" >&2
    echo "mi install: specify MI_VERSION=<version> or build from source: https://getmi.dev/getting-started.html#build-from-source" >&2
    exit 1
  fi
  VERSION="${tag#v}"
else
  VERSION="${VERSION#v}"
fi

NAME="mi-code-${VERSION}-${OS}-${ARCH}"
URL="https://github.com/${REPO}/releases/download/v${VERSION}/${NAME}.tar.gz"
RELEASES_DIR="${PREFIX}/lib/mi-code"
BIN_DIR="${PREFIX}/bin"
TARGET="${RELEASES_DIR}/${VERSION}"
LINK="${BIN_DIR}/mi"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "Installing Mi v${VERSION} (${OS}-${ARCH})..."
curl -fL --progress-bar "$URL" -o "${tmp}/${NAME}.tar.gz"
tar -xzf "${tmp}/${NAME}.tar.gz" -C "$tmp"

mkdir -p "$RELEASES_DIR" "$BIN_DIR"
rm -rf "${TARGET}.staging"
mv "${tmp}/${NAME}" "${TARGET}.staging"
if [ -d "$TARGET" ]; then
  rm -rf "${TARGET}.old"
  mv "$TARGET" "${TARGET}.old"
fi
mv "${TARGET}.staging" "$TARGET"
rm -rf "${TARGET}.old"

ln -sf "${TARGET}/mi" "${LINK}.tmp"
mv -f "${LINK}.tmp" "$LINK"
chmod +x "${TARGET}/mi"

echo "Installed: $("$LINK" --version 2>/dev/null || echo "mi ${VERSION}") -> ${LINK}"
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *) echo "Add ${BIN_DIR} to your PATH to run \`mi\`." ;;
esac
