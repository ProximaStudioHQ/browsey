import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { gradeProfile } from "../../src/cli/benchmark.mjs";
import { outcomeCount, parseSuite } from "../../src/verify/suite.mjs";

test("the packaged profile suite declares an outcome after Save for strict CI", async () => {
  const source = new URL("../../skills/browsey/examples/profile-save/profile.suite.json", import.meta.url);
  const plan = parseSuite(JSON.parse(await readFile(source, "utf8")), {
    env: { PROFILE_URL: "http://localhost:8000" },
  });
  assert.ok(outcomeCount(plan) > 0);
});

const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
const run = promisify(execFile);

test("the broken case requires a specific failed read after a successful save", () => {
  const okStep = { ok: true, receipt: { ok: true } };
  const proof = { passed: true, items: [{ kind: "text_visible", passed: true, source: "caller" }] };
  const result = {
    ok: false, cleanup: { ok: true }, summary: {}, runChecks: [],
    steps: [okStep, { ...okStep, receipt: { ok: true, action: { proof } } }, {
      ok: false, receipt: { ok: true }, observation_receipt: { ok: true, page_map: { text: "Weekly digest: Off" } },
      assertions: [
        { kind: "text_visible", ok: true },
        { kind: "element_text", ok: false, details: { selector: "main p", expected: "Weekly digest: On", observed: "Weekly digest: Off" } },
      ],
      failure_screenshot: { evidence_id: "ev_fixture" },
    }],
  };
  const audit = { status: 200, writes: 1, reads: 1, digest: "Off" };
  assert.equal(gradeProfile("dropped_write", result, audit).ok, true);
  for (const mutation of [
    r => { r.ok = true; },
    r => { r.steps[0].ok = false; },
    r => { r.steps[1].receipt.action.proof.passed = false; },
    r => { r.steps[2].observation_receipt.page_map.text = ""; },
    r => { r.steps[2].receipt.ok = false; },
    r => { r.steps[2].observation_receipt.ok = false; },
    r => { r.steps[2].failure_screenshot = null; },
    r => { r.steps[2].assertions = []; },
    r => { r.steps[2].assertions[1].details.observed = "Loading"; },
    r => { r.cleanup.ok = false; },
    r => { r.coverage = { complete: false }; },
    r => { r.summary.driver_error = "interrupted"; },
  ]) {
    const changed = structuredClone(result);
    mutation(changed);
    assert.equal(gradeProfile("dropped_write", changed, audit).ok, false, String(mutation));
  }
  for (const delta of [{ status: 503 }, { writes: 2 }, { reads: 0 }, { digest: "On" }]) {
    assert.equal(gradeProfile("dropped_write", result, { ...audit, ...delta }).ok, false);
  }
});

test("benchmark rejects external targets", async () => {
  await assert.rejects(run(cli, ["benchmark", "https://example.com"]), { code: 2 });
});

test("one profile suite catches a lost write and accepts both healthy designs", {
  skip: process.env.BROWSEY_LOCAL_E2E !== "1" && "set BROWSEY_LOCAL_E2E=1 for real Chromium",
}, async () => {
  const { stdout } = await run(cli, ["benchmark", "--json"], { timeout: 120000 });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.cases.map(c => c.suite_passed), [true, false, true]);
  assert.deepEqual(report.cases.map(c => c.server_digest), ["On", "Off", "On"]);
  assert.ok(report.cases.every(c => c.saved_visible && c.cleanup_ok && c.ok));
  assert.ok(report.cases.every(c => c.save_http_status === 200 && c.save_requests === 1 && c.profile_reads === 1));
  assert.ok(report.cases.every(c => c.confirmation_only_passed));
  assert.deepEqual(report.cases.map(c => c.observed), ["Weekly digest: On", "Weekly digest: Off", "Weekly digest: On"]);
  assert.ok(report.cases[1].screenshot);
  assert.ok(report.cases[1].screenshot_path);
  const { readFile } = await import("node:fs/promises");
  const image = await readFile(report.cases[1].screenshot_path);
  assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
});
