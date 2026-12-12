// Run in the disposable, browser-free consumer created by check.yml.
// Never remove the developer's system browser or caches to simulate this.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const manifest = readFileSync("package.json", "utf8");
const marker = ".browsey/config.json";

function setup(...flags) {
  const run = spawnSync("./node_modules/.bin/browsey", ["setup", "--json", ...flags], {
    encoding: "utf8", timeout: 360_000,
  });
  if (run.error) throw run.error;
  assert.ok(run.stdout, run.stderr);
  const receipt = JSON.parse(run.stdout);
  console.log({ phase: receipt.phase, browser: receipt.browser_source, installed: receipt.installed_browser });
  assert.equal(run.status, receipt.ok ? 0 : 1, run.stderr);
  assert.equal(readFileSync("package.json", "utf8"), manifest);
  return receipt;
}

const offline = setup("--no-download");
assert.equal(offline.ok, false);
assert.equal(offline.error.code, "browser_missing", offline.error.message);
assert.equal(offline.installed_browser, false);
assert.equal(offline.project.created, true);
const config = readFileSync(marker, "utf8");

for (const cold of [true, false]) {
  const result = setup();
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.phase, "ready");
  assert.equal(result.installed_browser, cold);
  assert.equal(result.browser_source, "playwright");
  assert.equal(result.project.created, false);
  assert.equal(readFileSync(marker, "utf8"), config);
  assert.equal(result.self_test.ok, true);
  assert.equal(result.self_test.cleanup.ok, true);
  assert.equal(result.self_test.fixture_cleanup.ok, true);
}
