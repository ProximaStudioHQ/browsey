import assert from "node:assert/strict";
import test from "node:test";

import { checkLocalRuntime } from "../../src/cli/doctor.mjs";
import { runSetupCli } from "../../src/cli/setup.mjs";

const missing = { ok: false, code: "browser_missing", message: "Chrome not found" };
const working = { ok: true, source: "playwright" };

async function run({ argv = ["--json"], probes = [working], ...overrides } = {}) {
  const calls = [];
  let out = "";
  let err = "";
  const status = await runSetupCli(argv, {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
    initialize: async () => { calls.push("init"); return { created: false, config_path: "config.json" }; },
    probe: async () => { calls.push("probe"); return probes.shift(); },
    install: async () => { calls.push("download"); },
    selfTest: async () => { calls.push("test"); return { ok: true }; },
    ...overrides,
  });
  const result = argv.includes("--json") && out ? JSON.parse(out) : null;
  return { status, result, calls, out, err };
}

test("setup reuses a working browser and points to an actual app check", async () => {
  const runOnce = await run({ argv: [] });
  assert.deepEqual(runOnce.calls, ["init", "probe", "test"]);
  assert.equal(runOnce.status, 0);
  assert.match(runOnce.out, /ready.*form save/);
  assert.match(runOnce.out, /AGENTS-SETUP.md/);
});

test("only a missing browser triggers one download and a new probe", async () => {
  const { calls, result, status, err } = await run({ probes: [missing, working] });
  assert.equal(status, 0);
  assert.equal(err, "");
  assert.deepEqual(calls, ["init", "probe", "download", "probe", "test"]);
  assert.equal(result.browser_source, "playwright");
  assert.equal(result.installed_browser, true);
  assert.equal(result.self_test.ok, true);
  const stillMissing = await run({ probes: [missing, missing] });
  assert.equal(stillMissing.status, 1);
  assert.equal(stillMissing.result.phase, "doctor");
  assert.deepEqual(stillMissing.calls, ["init", "probe", "download", "probe"]);
});

test("offline, explicit path, dependency and launch failures never install a browser", async () => {
  for (const code of ["browser_missing", "configuration", "dependency", "launch", "cleanup"]) {
    const argv = code === "browser_missing" ? ["--json", "--no-download"] : ["--json"];
    const { result, status, calls } = await run({ argv, probes: [{ ...missing, code }] });
    assert.equal(status, 1);
    assert.equal(result.error.code, code);
    assert.equal(result.installed_browser, false);
    assert.deepEqual(calls, ["init", "probe"]);
  }
});

test("setup refuses invalid projects, interrupted installs and incomplete self-test cleanup", async () => {
  const fail = async () => { throw new Error("stopped"); };
  const invalid = await run({ initialize: fail });
  assert.deepEqual(invalid.calls, []);
  assert.equal(invalid.result.phase, "init");
  assert.equal(invalid.status, 1);
  const offline = await run({ probes: [missing], install: fail });
  assert.equal(offline.status, 1);
  assert.equal(offline.result.phase, "download");
  assert.equal(offline.result.installed_browser, false);
  const failed = await run({ selfTest: async () => ({ ok: false, cleanup: { ok: false } }) });
  assert.equal(failed.status, 1);
  assert.equal(failed.result.phase, "self-test");
  assert.equal(failed.result.self_test.cleanup.ok, false);
});

test("setup help and invalid usage have no effects", async () => {
  const help = await run({ argv: ["--help"] });
  assert.equal(help.status, 0);
  assert.match(help.out, /--no-download/);
  assert.deepEqual(help.calls, []);
  const invalid = await run({ argv: ["--force"] });
  assert.equal(invalid.status, 2);
  assert.deepEqual(invalid.calls, []);
});

test("native launch errors distinguish absent Chrome from broken or explicitly configured browsers", async () => {
  const message = "Auto-launch failed: Chrome not found. Checked: browser cache";
  for (const [source, detail, killed, code] of [
    ["agent-browser", message, false, "browser_missing"],
    ["environment", message, false, "launch"],
    ["agent-browser", message, true, "launch"],
    ["agent-browser", "error while loading shared libraries", false, "launch"],
    ["agent-browser", "", false, "cleanup"],
  ]) {
    const result = await checkLocalRuntime({
      probeDependencies: async () => {},
      agentBrowserVersion: "0.25.4",
      resolveEnvironment: async () => ({ source, env: {} }),
      run: async (_, [command]) => {
        if (command === "--version") return { exit_code: 0, stdout: "agent-browser 0.25.4" };
        if (command === "open") return { exit_code: detail ? 1 : 0, stderr: detail, killed };
        return { exit_code: 1 };
      },
    });
    assert.equal(result.code, code);
    assert.equal(result.ok, false);
  }
});
