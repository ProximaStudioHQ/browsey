#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BIN_DIR=${YSTACK_VERIFY_BIN_DIR:-"$HOME/.local/bin"}

mkdir -p "$BIN_DIR"

if [ ! -d "$ROOT/node_modules/playwright-core" ]; then
  npm --prefix "$ROOT" install
fi

ln -sf "$ROOT/bin/yverify" "$BIN_DIR/yverify"

echo "installed yverify -> $BIN_DIR/yverify"
echo "run: yverify --help"
