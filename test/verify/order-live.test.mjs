import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startOrderFixture } from "../../skills/browsey/examples/order-status/server.mjs";

const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
const suite = fileURLToPath(new URL("../../skills/browsey/examples/order-status/order.suite.json", import.meta.url));
const live = process.env.BROWSEY_LOCAL_E2E === "1" ? false : "set BROWSEY_LOCAL_E2E=1 for real Chromium";
for (const broken of [false, true]) {
  test("order approval via the packaged CLI, " + (broken ? "broken API" : "working API"), { skip: live }, async t => {
    const fixture = await startOrderFixture({ broken });
    t.after(fixture.close);
    const root = await mkdtemp(path.join(tmpdir(), "browsey-order-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { ...process.env, BROWSEY_ARTIFACT_ROOT: root, ORDER_URL: fixture.url };
    const run = await promisify(execFile)(cli, ["verify", suite, "--json", "--require-outcome"], { env, maxBuffer: 4_000_000, timeout: 120_000 })
      .then(({ stdout }) => ({ code: 0, stdout }), error => error);
    const result = JSON.parse(run.stdout);
    assert.equal(result.coverage.complete, true, JSON.stringify(result.summary) + JSON.stringify(result.coverage));
    assert.equal(result.cleanup.ok, true);
    assert.equal(run.code, broken ? 1 : 0, JSON.stringify(result.steps.map(s => [s.receipt?.label, s.assertions, s.failure])));
    assert.equal(result.steps[0].ok, true);
    assert.ok(result.steps[0].image.ref.path);
    assert.equal(result.steps[3].skipped, broken, "reload proves the previously accepted write survived navigation");
    if (!broken) assert.equal(result.steps[3].ok, true);
    assert.equal(result.steps[1].ok, true, "Tab moves actual keyboard focus");
    assert.equal(result.steps[2].receipt.action.proof.passed, true, "both versions show the optimistic confirmation");
    assert.equal(result.runChecks[0].ok, true, "startup includes the document GET before all actions");
    assert.equal(result.steps[2].assertions[0].ok, !broken, "one POST must match method, status, field, and duration");
    assert.ok(!run.stdout.includes("body-canary-42"));
    const stream = await readFile(result.observation.ref.path, "utf8");
    assert.doesNotMatch(stream, /body-canary-42|route_checks|headers/);
    const requests = JSON.parse(stream).requests;
    assert.ok(requests.some(req => req.resource_type === "document" && req.status === 200));
    assert.ok(requests.some(req => req.method === "POST" && req.status === (broken ? 503 : 200) && req.duration_ms >= 0));
    if (broken) {
      const failure = result.steps[2].failure;
      assert.equal(failure.phase, "assertion");
      assert.equal(failure.outcome, "completed");
      const stored = await readFile(failure.details.ref.path, "utf8");
      const detail = JSON.parse(stored);
      assert.equal(detail.network.failing.some(req => req.status === 503 && req.method === "POST"), true);
      assert.ok(detail.console.issues.length > 0);
      assert.equal(detail.action.proof.passed, true);
      const text = detail.checks.find(check => check.kind === "element_text");
      assert.equal(text.details.expected, "Approved");
      assert.equal(text.details.observed, "Pending");
      assert.ok((await readFile(failure.screenshot.ref.path)).length > 0);
      assert.ok(!stored.includes("body-canary-42"));
    }
  });
}

test("cancelling on a small touch viewport restores focus and sends no approval", { skip: live }, async t => {
  const fixture = await startOrderFixture();
  t.after(fixture.close);
  const root = await mkdtemp(path.join(tmpdir(), "browsey-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, BROWSEY_ARTIFACT_ROOT: root, ORDER_URL: fixture.url };
  const cancel = path.join(path.dirname(suite), "cancel.suite.json");
  const { stdout } = await promisify(execFile)(cli, ["verify", cancel, "--brief", "--require-outcome"], { env, timeout: 60000 })
    .catch(error => { throw new Error(error.stdout || error.stderr); });
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.steps[0].operation, "observation");
  assert.equal(result.cleanup.ok, true);
});
