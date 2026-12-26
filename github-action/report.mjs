// Adapt the CLI's brief JSON to the two audiences in a CI job. The job
// summary contains only test identifiers, counts and protocol facts. The separate
// bundle can include app data, so uploading it requires explicit opt-in.
import { appendFile, copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export async function prepareReport(root, code, failure = null) {
  const lines = ["### Browsey frontend verification", ""];
  if (failure) {
    if (code !== 1) throw new Error("A launcher failure must fail verification.");
    lines.push(`**Failed during ${failure.phase} after ${failure.elapsed_seconds}s.** ${failure.message}`, "");
  }

  // Readiness can fail before a browser exists. A hard timeout can interrupt
  // JSON output. In either case report only the launcher facts we know.
  let report;
  try {
    report = JSON.parse(await readFile(path.join(root, "result.json"), "utf8"));
  } catch (error) {
    if (!failure || !(error.code === "ENOENT" || error instanceof SyntaxError)) throw error;
  }
  const bundle = path.join(root, "report");
  await mkdir(bundle, { mode: 0o700 });
  const file = path.join(bundle, "report.json");
  async function publish(result) {
    await writeFile(file, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    return { file, bundle, summary: lines.join("\n") + "\n" };
  }
  if (failure && !report) return publish({ ok: false, ci_failure: { ...failure, verification_ok: null } });

  const suites = report?.suites ?? [report];
  if (![0, 1].includes(code) || typeof report?.ok !== "boolean" || (!failure && report.ok !== (code === 0))
      || !Array.isArray(suites) || !suites.length) {
    throw new Error("Missing or inconsistent verification verdict.");
  }
  if (report.suites && (report.summary?.total !== suites.length || (report.ok && report.summary.passed !== suites.length))) {
    throw new Error("Inconsistent suite count.");
  }
  lines.push("| Suite | Result | Coverage | Cleanup | Ignored | Failed checks |", "| --- | --- | --- | --- | --- | --- |");

  // Copy only the observer's own referenced files, never an entire runtime
  // home, trace tree, arbitrary command output, profile or app log.
  const evidence = path.join(root, "store/evidence/untraced");
  async function include(item, key) {
    if (!item?.[key]) return;
    const file = item[key];
    const name = path.basename(file);
    if (path.dirname(file) !== evidence || !/^evd_[a-z0-9]+[.-]verification-(?:(?:failure|observation)\.json|(?:failure|checkpoint)\.png)$/.test(name)
        || await realpath(file) !== path.join(await realpath(root), "store/evidence/untraced", name)
        || !(await stat(file)).isFile()) {
      throw new Error("Unexpected verification artifact.");
    }
    await copyFile(file, path.join(bundle, name));
    item[key] = name;
  }

  for (const [i, suite] of suites.entries()) {
    // A reviewed suite filename is useful in logs. Do not emit arbitrary
    // suite titles, application strings, URLs or raw Markdown supplied by a PR.
    const label = /^[a-zA-Z0-9_./-]{1,100}$/.test(suite.file ?? "") ? suite.file : "#" + (i + 1);
    if (suite.skipped) {
      if (report.ok) throw new Error("A skipped suite cannot pass.");
      lines.push(`| ${label} | Skipped | — | — | — | — |`);
      continue;
    }
    const covered = suite.coverage?.complete === true;
    const closed = suite.cleanup?.ok === true;
    if (report.ok && (suite.ok !== true || !covered || !closed || suite.outcome_declared !== true || !suite.observation
        || !suite.steps?.length || suite.steps.some(step => step.ok !== true || step.skipped || step.failed_checks?.length)
        || suite.failed_suite_checks?.length || suite.summary?.driver_error || suite.start_failure)) {
      throw new Error("A passing suite requires successful steps, an outcome, full coverage and cleanup.");
    }
    const failures = new Set();
    let ignored = Number(suite.ignored_suite_events ?? 0);
    for (const request of suite.coverage?.network?.open ?? []) ignored += Number(request.count);
    for (const [index, step] of suite.steps.entries()) {
      ignored += Number(step.ignored ?? 0);
      const id = `step ${index + 1}`;
      if (step.ok === false && !step.failed_checks?.length) failures.add(id);
      for (const check of step.failed_checks ?? []) failures.add(`${id} ${describeFailure(check)}`);
      for (const key of ["details", "screenshot", "image"]) await include(step, key);
    }
    for (const check of suite.failed_suite_checks) failures.add(describeFailure(check));
    await include(suite, "observation");
    await include(suite.failure, "details");
    await include(suite.failure, "screenshot");
    const checks = [...failures].join(", ");
    lines.push(`| ${label} | ${suite.ok ? "Pass" : "Fail"} | ${covered ? "Complete" : "Incomplete"} | ${closed ? "Confirmed" : "Unconfirmed"} | ${ignored} | ${checks || "—"} |`);
  }
  // Preserve the browser verdict and dispatch evidence when the app dies
  // or refuses to shut down. A passing suite can still have a failed job.
  if (failure) return publish({ ...report, ok: false, ci_failure: { ...failure, verification_ok: report.ok } });
  return publish(report);
}

// An HTTP status pair helps distinguish an assertion failure from a broken
// API. Keep arbitrary response values and DOM text out of workflow logs.
function describeFailure({ kind, expected, observed }) {
  if (!/^[a-z_]{1,64}$/.test(kind)) return "unknown";
  if (kind !== "request" || !Number.isInteger(expected?.status) || !Array.isArray(observed)) return kind;
  const codes = observed.map(entry => entry.status).filter(Number.isInteger);
  return `request (expected ${expected.status}, observed ${codes.join("/") || "no status"})`;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  // The launcher supplies fixed messages, numeric statuses and known error codes.
  // Never pass app stderr or untrusted input through to the job summary.
  const [root, code, phase, message, seconds] = process.argv.slice(2);
  const failure = phase ? { phase, message, elapsed_seconds: Number(seconds) } : null;
  const { file, bundle, summary } = await prepareReport(root, Number(code), failure);
  await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  await appendFile(process.env.GITHUB_OUTPUT, `report=${file}\nbundle=${bundle}\nrun-key=${path.basename(root)}\n`);
  process.stdout.write(summary);
}
