#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEFAULT_BIN_DIR="$HOME/.local/bin"
INSTALL_ROOT="$ROOT"
if [ "${CLAUDE_SANDBOX:-0}" = "1" ] && [ -d "$HOME/.claude/tools/bin" ]; then
  DEFAULT_BIN_DIR="$HOME/.claude/tools/bin"
  INSTALL_ROOT="$HOME/.claude/tools/browsey"
fi
BIN_DIR=${BROWSEY_BIN_DIR:-"$DEFAULT_BIN_DIR"}

mkdir -p "$BIN_DIR"

if [ "$INSTALL_ROOT" != "$ROOT" ]; then
  rm -rf "$INSTALL_ROOT"
  mkdir -p "$INSTALL_ROOT"
  tar \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='browser-manager/local.env' \
    --exclude='browser-manager/logs' \
    --exclude='proxy/Caddyfile.generated' \
    -C "$ROOT" -cf - . | tar -C "$INSTALL_ROOT" -xf -
fi

if [ ! -d "$INSTALL_ROOT/node_modules/playwright-core" ]; then
  npm --prefix "$INSTALL_ROOT" install
fi

ln -sf "$INSTALL_ROOT/bin/browsey" "$BIN_DIR/browsey"

echo "installed browsey -> $BIN_DIR/browsey"
echo "run: browsey --help"
