import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startProfile } from "../../skills/browsey/examples/profile-save/server.mjs";
import { readEvidenceArtifact } from "../core/artifacts.mjs";
import { runPlan } from "../verify/runner.mjs";
import { parseSuite } from "../verify/suite.mjs";
import { browseyVersion } from "./version.mjs";

const suiteUrl = new URL("../../skills/browsey/examples/profile-save/profile.suite.json", import.meta.url);
const versions = ["working", "dropped_write", "repaired_redesign"];

// A red suite is only a detection if the save was acknowledged and the fresh
// page actually showed the old value. Browser or observation errors never count.
export function gradeProfile(version, result, audit) {
  const broken = version === "dropped_write";
  const [toggle, save, read] = result.steps;
  const [profile, preference] = read?.assertions ?? [];
  const proof = save?.receipt?.action?.proof;
  const saved = proof?.passed === true && proof.items?.some(item =>
    item.kind === "text_visible" && item.passed === true && item.source === "caller") === true;
  const screenshot = read?.failure_screenshot?.evidence_id ?? null;
  const expected = "Weekly digest: On";
  const observed = read?.observation_receipt?.page_map?.text?.match(/Weekly digest: (?:On|Off)\b/)?.[0] ?? null;
  // Both verdicts come from this same browser session. The server audit
  // corroborates the reopened page, but never supplies a browser verdict.
  const confirmation = toggle?.ok === true && save?.ok === true && saved && audit.status === 200;
  const checks = {
    verification: result.steps.length === 3 && !result.start_failure && !result.summary.driver_error
      && (result.coverage === undefined || result.coverage.complete === true)
      && result.runChecks.every(check => check.ok === true),
    save: confirmation,
    fresh_read: read?.receipt?.ok === true && read.observation_receipt?.ok === true
      && profile?.ok === true && observed === (broken ? "Weekly digest: Off" : expected),
    server: audit.status === 200 && audit.writes === 1 && audit.reads === 1 && audit.digest === (broken ? "Off" : "On"),
    assertion: preference?.kind === "element_text" && preference.details?.selector === "main p"
      && (broken ? preference.details.expected === expected && preference.details.observed === observed
        : preference.details.observed?.equal === true)
      && preference.ok === !broken && read.ok === !broken && result.ok === !broken,
    evidence: !broken || Boolean(screenshot),
    cleanup: result.cleanup.ok === true,
  };
  const failed = Object.keys(checks).filter(key => !checks[key]);
  return {
    version, ok: !failed.length, suite_passed: result.ok, saved_visible: saved,
    save_http_status: audit.status, save_requests: audit.writes, profile_reads: audit.reads, server_digest: audit.digest,
    confirmation_only_passed: confirmation,
    expected, observed, screenshot, screenshot_path: null,
    cleanup_ok: result.cleanup.ok,
    ...(!failed.length ? {} : { error: result.start_failure?.label ?? failed.join(", ") }),
  };
}

async function benchmark() {
  const source = await readFile(suiteUrl, "utf8");
  const suite = JSON.parse(source);
  const cases = [];
  for (const version of versions) {
    const app = await startProfile(version);
    try {
      const plan = parseSuite(suite, { env: { PROFILE_URL: app.url } });
      const result = await runPlan(plan);
      const grade = gradeProfile(version, result, app.audit);
      if (grade.screenshot) {
        const image = await readEvidenceArtifact({}, grade.screenshot);
        if (!image?.byte_length || image.content_type !== "image/png") {
          grade.ok = false;
          grade.error = "Missing failure screenshot";
        } else {
          // The store exposes an opaque ID. Give the local evaluator a readable copy.
          const dir = await mkdtemp(join(tmpdir(), "browsey-demo-"));
          grade.screenshot_path = join(dir, "profile.png");
          await writeFile(grade.screenshot_path, image.data, { mode: 0o600, flag: "wx" });
        }
      }
      cases.push(grade);
      if (result.start_failure || !result.cleanup.ok) break;
    } finally {
      await app.close();
    }
  }
  return {
    benchmark: "profile-save-v1", browsey_version: browseyVersion(),
    ok: cases.length === versions.length && cases.every(c => c.ok),
    suite: fileURLToPath(suiteUrl), suite_sha256: createHash("sha256").update(source).digest("hex"), cases,
  };
}

async function main(args) {
  const usage = "Usage: browsey benchmark [--json]";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage + "\nTry a local profile save. Compare the confirmation with a fresh read.");
    return 0;
  }
  if (args.some(arg => arg !== "--json")) {
    console.error(usage);
    return 2;
  }
  const report = await benchmark().catch(error => ({
    ok: false, cases: [], error: error.code ?? "benchmark_failed",
  }));
  if (args.includes("--json")) console.log(JSON.stringify(report));
  else {
    console.log("Turn on Weekly digest, save, then reopen the profile. Expect On.");
    for (const c of report.cases) {
      const title = { working: "Original form", dropped_write: "Lost update", repaired_redesign: "Fixed and redesigned" }[c.version];
      console.log("\n" + title);
      if (!c.ok) {
        console.error("  Inconclusive. Could not verify " + c.error);
        continue;
      }
      console.log('  Confirmation alone passes. HTTP ' + c.save_http_status + ' and “Saved”.');
      console.log("  Reopened profile shows " + c.observed + ". Server recorded " + c.server_digest + ".");
      console.log(c.suite_passed ? "  PASS" : "  BUG CAUGHT  Expected On, found Off.");
      if (c.screenshot) console.log("  Screenshot  " + (c.screenshot_path ?? c.screenshot));
    }
    const error = "error" in report ? report.error : null;
    console.log(report.ok ? "\nDemo passed. One unchanged test caught the lost update and passed on both working forms."
      : "Demo incomplete. " + (error ?? "One or more outcomes could not be verified."));
  }
  return report.ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
