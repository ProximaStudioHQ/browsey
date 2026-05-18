#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)

bash -n "$ROOT/scripts/start-next-frontend.sh"
bash -n "$ROOT/scripts/prepare-next-frontend.sh"
bash -n "$ROOT/install-host-stack.sh"
zsh -n "$ROOT/bin/browsey"
zsh -n "$ROOT/scripts/agent-browser-project.sh"
zsh -n "$ROOT/scripts/browser-inspect.sh"
zsh -n "$ROOT/scripts/browser-session.sh"
zsh -n "$ROOT/scripts/ensure-auth.sh"
zsh -n "$ROOT/scripts/project-tunnel.sh"
zsh -n "$ROOT/scripts/runtime-services.sh"
zsh -n "$ROOT/scripts/verify-project.sh"

node -e 'const pkg = require(process.argv[1]); if (!pkg.bin || !pkg.bin.browsey) throw new Error("package.json must expose bin.browsey");' "$ROOT/package.json"

npm test --prefix "$ROOT"

echo "check ok"
