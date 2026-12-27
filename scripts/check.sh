#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)

bash -n "$ROOT/bin/browsey"
bash -n "$ROOT/github-action/run.sh"
bash -n "$ROOT/scripts/install-local.sh"
bash -n "$ROOT/scripts/standalone/build.sh"
bash -n "$ROOT/scripts/standalone/browsey"
bash -n "$ROOT/skills/browsey/scripts/unpack.sh"

node -e 'const pkg = require(process.argv[1]); if (!pkg.bin || !pkg.bin.browsey) throw new Error("package.json must expose bin.browsey");' "$ROOT/package.json"

cd "$ROOT"
npm run check:secrets
npm run lint
npm run typecheck
npm test

echo "Deterministic check passed. Run npm run test:browser for local Chromium and daemon acceptance."
