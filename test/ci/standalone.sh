#!/usr/bin/env bash
# Invoke against an extracted copy. An installed build must outlive Downloads.
set -euo pipefail
root="$(cd "$1" && pwd -P)"
work="$(mktemp -d /tmp/browsey-smoke-XXXXXXXX)"
export HOME="$work/user with spaces" TMPDIR="$work"
mkdir "$HOME" "$work/empty project"
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
unset AGENT_BROWSER_EXECUTABLE_PATH BROWSEY_HOME PLAYWRIGHT_BROWSERS_PATH BROWSEY_ARTIFACT_ROOT
cd "$work/empty project"
# A standalone trial must work before installation, including in a shell
# configured for an unrelated project. These settings would break startup
# if Node or the browser inherited them.
export AGENT_BROWSER_EXECUTABLE_PATH="$work/missing-browser" NODE_OPTIONS="--require=$work/missing.cjs"
"$root/browsey" demo --json > "$work/trial.json" || { cat "$work/trial.json"; exit 1; }
test ! -e "$HOME/.local/bin/browsey"
test -z "$(ls -A)"
"$root/browsey" install --json > "$work/installed.json" || { cat "$work/installed.json"; exit 1; }
unset AGENT_BROWSER_EXECUTABLE_PATH NODE_OPTIONS
test -z "$(ls -A)"
mv "$root" "$work/original download"
cli="$HOME/.local/bin/browsey"
"$cli" doctor
"$cli" setup --no-download --json > "$work/setup.json" || { cat "$work/setup.json"; exit 1; }
test -f .browsey/config.json

"$work/original download/runtime/bin/node" --input-type=module - "$work" <<'JS'
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const trial = read(join(process.argv[2], "trial.json"));
assert.equal(trial.ok, true);
assert.equal(trial.working.status, 200);
assert.equal(trial.rejected.status, 503);
assert.ok(trial.working.cleanup && trial.rejected.cleanup);
const install = read(join(process.argv[2], "installed.json"));
assert.equal(install.ok, true);
assert.equal(install.reused, false);
assert.ok(statSync(install.guide).isFile());
assert.equal(install.demo.working.status, 200);
assert.equal(install.demo.rejected.status, 503);
assert.equal(install.demo.working.suite_sha256, install.demo.rejected.suite_sha256);
for (const item of [install.demo.working, install.demo.rejected]) {
  assert.equal(item.cleanup, true);
  assert.ok(statSync(item.screenshot).size > 0);
  assert.equal(read(item.report).coverage.complete, true);
}
const setup = read(join(process.argv[2], "setup.json"));
assert.equal(setup.ok, true);
assert.equal(setup.project.created, true);
assert.equal(setup.installed_browser, false);
assert.equal(setup.self_test.cleanup.ok, true);
console.log("Verified bundled browser, accepted 200, rejected 503, screenshot evidence, relocation and project setup.");
JS
