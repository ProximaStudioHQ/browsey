import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareReport } from "../../github-action/report.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-report-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const evidence = path.join(root, "store/evidence/untraced");
  await mkdir(evidence, { recursive: true });
  const observation = path.join(evidence, "evd_abc-verification-observation.json");
  await writeFile(observation, "{}");
  const result = { ok: true, outcome_declared: true, coverage: { complete: true }, cleanup: { ok: true },
    steps: [{ ok: true }], failed_suite_checks: [], observation };
  const save = row => writeFile(path.join(root, "result.json"), JSON.stringify(row));
  return { root, evidence, result, save };
}

test("workflow summaries omit page data and bundle only selected references", async t => {
  const { root, evidence, result, save } = await fixture(t);
  await writeFile(path.join(evidence, "evd_zzz-verification-observation.json"), "unrelated");
  await writeFile(path.join(root, "app.log"), "sensitive");
  await save({ ...result, ok: false, suite: "sensitive", steps: [{ ok: false, failed_checks: [
    { kind: "request", expected: { status: 200 }, observed: [{ status: 503 }] },
    { kind: "element_text", observed: "sensitive" },
  ] }] });
  const { file, bundle, summary } = await prepareReport(root, 1);
  assert.match(summary, /step 1 request .*expected 200, observed 503/);
  assert.match(summary, /step 1 element_text/);
  assert.doesNotMatch(summary, /sensitive/);
  assert.equal(JSON.parse(await readFile(file)).observation, path.basename(result.observation));
  assert.deepEqual((await readdir(bundle)).sort(), [path.basename(result.observation), "report.json"]);
});

test("inconsistent or incomplete CI receipts cannot pass", async t => {
  for (const change of [{ ok: false }, { outcome_declared: false }, { steps: [] }, { steps: [{ ok: false }] },
    { coverage: { complete: false } }, { cleanup: { ok: false } }, { observation: null }, { suites: [] }]) {
    const { root, result, save } = await fixture(t);
    await save({ ...result, ...change });
    await assert.rejects(prepareReport(root, 0), /passing suite|inconsistent/);
  }
});

test("the action refuses foreign paths and linked verification evidence", async t => {
  for (const linked of [true, false]) {
    const { root, evidence, result, save } = await fixture(t);
    const foreign = path.join(root, "evd_abc-verification-observation.json");
    await writeFile(foreign, "private data");
    const link = path.join(evidence, "evd_cba-verification-observation.json");
    await symlink(foreign, link);
    await save({ ...result, observation: linked ? link : foreign });
    await assert.rejects(prepareReport(root, 0), /Unexpected verification artifact/);
  }
});

test("a launcher failure cannot promote a partial receipt or discard completed browser checks", async t => {
  const failure = { phase: "verification", message: "Verification timed out.", elapsed_seconds: 15 };
  const { root } = await fixture(t);
  await writeFile(path.join(root, "result.json"), '{"unsafe":"private');
  await assert.rejects(prepareReport(root, 0, failure), /must fail/);
  const partial = await prepareReport(root, 1, failure);
  assert.deepEqual(JSON.parse(await readFile(partial.file)), { ok: false, ci_failure: { ...failure, verification_ok: null } });
  assert.doesNotMatch(partial.summary, /private/);

  const dir = await fixture(t);
  await dir.save({ ok: true, summary: { total: 1, passed: 1 }, suites: [{ file: "one.suite.json", ...dir.result }] });
  const after = await prepareReport(dir.root, 1, { phase: "teardown", message: "App still running.", elapsed_seconds: 5 });
  const report = JSON.parse(await readFile(after.file));
  assert.equal(report.ok, false);
  assert.equal(report.ci_failure.verification_ok, true);
  assert.equal(report.suites[0].observation, path.basename(dir.result.observation));
  assert.match(after.summary, /Failed during teardown/);
});

test("a passing directory cannot omit, skip or mask a failed child", async t => {
  for (const change of [{ summary: { total: 2, passed: 1 } }, { suites: [{ skipped: true }] }, { suites: [{ ok: false }] }]) {
    const { root, result, save } = await fixture(t);
    await save({ ok: true, summary: { total: 1, passed: 1 }, suites: [result], ...change });
    await assert.rejects(prepareReport(root, 0), /suite count|skipped suite|passing suite/);
  }
});
