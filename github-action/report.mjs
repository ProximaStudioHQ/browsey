// Adapt the CLI's brief JSON to the two audiences in a CI job. The job
// summary contains only counts, booleans and assertion kinds. The separate
// bundle can include app data, so uploading it requires explicit opt-in.
import { appendFile, copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export async function prepareReport(root, code) {
  const report = JSON.parse(await readFile(path.join(root, "result.json"), "utf8"));
  const suites = report.suites ?? [report];
  if (![0, 1].includes(code) || report.ok !== (code === 0) || !Array.isArray(suites) || !suites.length) {
    throw new Error("Missing or inconsistent verification verdict.");
  }
  const bundle = path.join(root, "report");
  await mkdir(bundle, { mode: 0o700 });
  const lines = ["### Browsey frontend verification", "",
    "| Suite | Result | Coverage | Cleanup | Ignored | Failed checks |", "| --- | --- | --- | --- | --- | --- |"];

  // Copy only the observer's own referenced files, never an entire runtime
  // home, trace tree, arbitrary command output, profile or app log.
  const evidence = path.join(root, "store/evidence/untraced");
  async function include(item, key) {
    if (!item?.[key]) return;
    const file = item[key];
    const name = path.basename(file);
    if (path.dirname(file) !== evidence || !/^evd_[a-z0-9]+-verification-(?:(?:failure|observation)\.json|(?:failure|checkpoint)\.png)$/.test(name)
        || await realpath(file) !== path.join(await realpath(root), "store/evidence/untraced", name)
        || !(await stat(file)).isFile()) {
      throw new Error("Unexpected verification artifact.");
    }
    await copyFile(file, path.join(bundle, name));
    item[key] = name;
  }

  for (const [i, suite] of suites.entries()) {
    if (suite.skipped) {
      if (!code) throw new Error("A skipped suite cannot pass.");
      lines.push(`| ${i + 1} | Skipped | — | — | — | — |`);
      continue;
    }
    const covered = suite.coverage?.complete === true;
    const closed = suite.cleanup?.ok === true;
    if (!code && (!suite.ok || !covered || !closed || suite.outcome_declared !== true || !suite.steps?.length)) {
      throw new Error("A passing suite requires an outcome, full coverage and cleanup.");
    }
    const failures = new Set();
    let ignored = Number(suite.ignored_suite_events ?? 0);
    for (const step of suite.steps) {
      ignored += Number(step.ignored ?? 0);
      for (const check of step.failed_checks ?? []) failures.add(check.kind);
      for (const key of ["details", "screenshot", "image"]) await include(step, key);
    }
    for (const check of suite.failed_suite_checks) failures.add(check.kind);
    await include(suite, "observation");
    await include(suite.failure, "details");
    await include(suite.failure, "screenshot");
    const checks = [...failures].filter(kind => /^[a-z_]{1,64}$/.test(kind)).join(", ");
    lines.push(`| ${i + 1} | ${suite.ok ? "Pass" : "Fail"} | ${covered ? "Complete" : "Incomplete"} | ${closed ? "Confirmed" : "Unconfirmed"} | ${ignored} | ${checks || "—"} |`);
  }
  const file = path.join(bundle, "report.json");
  await writeFile(file, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  return { file, bundle, summary: lines.join("\n") + "\n" };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = process.argv[2];
  const { file, bundle, summary } = await prepareReport(root, Number(process.argv[3]));
  await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  await appendFile(process.env.GITHUB_OUTPUT, `report=${file}\nbundle=${bundle}\nrun-key=${path.basename(root)}\n`);
  process.stdout.write(summary);
}
