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
  assert.match(summary, /expected 200, observed 503/);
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
