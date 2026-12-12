#!/usr/bin/env bash
# Linux/macOS acceptance lane. Only the separately credentialed Steel test is
# excluded. Missing prerequisites or a skipped local case must fail the job.
set -euo pipefail
cd "$(dirname "$0")/.."
report="$(mktemp)"
trap 'rm -f "$report"' EXIT
export BROWSEY_LOCAL_E2E=1 BROWSEY_RUNTIME_E2E=1 BROWSEY_STEEL_E2E=0
node --test --test-concurrency=1 --test-reporter=tap \
  test/{actions,cli,providers/local,recipes,verify}/*live*.test.mjs test/cli/benchmark.test.mjs | tee "$report"
grep -Eq '^# pass [1-9][0-9]*$' "$report"
grep -q '^# skipped 0$' "$report" || {
  echo 'Some local browser cases skipped. See the TAP output above.' >&2
  exit 1
}
