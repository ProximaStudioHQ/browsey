#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BIN_DIR=${BROWSEY_BIN_DIR:-"$HOME/.local/bin"}

mkdir -p "$BIN_DIR"

if [ ! -d "$ROOT/node_modules/playwright-core" ]; then
  npm --prefix "$ROOT" install
fi

ln -sf "$ROOT/bin/browsey" "$BIN_DIR/browsey"

echo "installed browsey -> $BIN_DIR/browsey"
echo "run: browsey --help"
