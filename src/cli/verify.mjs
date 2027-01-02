// `browsey verify` CLI — a thin in-process driver over the verify layer.
//
// `runVerifyCli(argv, deps)` loads a `*.suite.json`, parses it through the SAME
// parser the runner uses (`parseSuite`), runs it via `runPlan` against an
// injectable BrowseyClient, and prints either a readable per-step PASS/FAIL
// summary or the raw structured result (`--json`). It returns an exit code; it
// leaves process termination to Node so piped JSON can finish writing.
//
// Exit codes:
//   0  every step + run-check passed
//   1  a step/assertion (or run-check) failed, or the driver hit an error
//   2  usage error / file not found / parse or validation error
//
// `deps.createClient` is injectable so tests drive a fake client (no browser).
// The default builds a local-adapter-backed BrowseyClient.

import { readLocalScreenshot } from "../core/artifacts.mjs";
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { redactEvidenceData, redactEvidenceString } from "../core/evidence.mjs";
import { resolveBrowseyProjectPath } from "../core/project.mjs";
import { createProviderClient } from "./provider-client.mjs";
import { localStore, recordingWarnings } from "./records.mjs";
import { briefResult } from "../verify/brief.mjs";
import { runPlan } from "../verify/runner.mjs";
import { outcomeCount, parseSuite, SuiteError } from "../verify/suite.mjs";
import { isMainModule } from "./is-main-module.mjs";

const USAGE = `Usage:
  browsey verify <suite.json|directory> [--headed] [--json|--brief] [--require-outcome] [--target-origin <origin>] [--expected-suites <n>] [--expected-sha256 <hex>] [--no-ignores] [--provider <name>] [--checks <trusted-module.mjs>]

Run one suite or all *.suite.json files under a directory in sorted order.
Validate the entire set first. Run one session at a time and stop at the first
failure, including unconfirmed cleanup. Empty directories are usage errors.

Options:
  --headed          Open a visible local Chromium window.
  --json            Emit the machine-readable structured result to stdout
                    instead of the readable summary.
  --brief           Emit compact JSON with failure artifact references.
  --checks <file>   Load a trusted local module exporting named synchronous
                    project predicates. Runs with your Node process privileges.
  --require-outcome Reject a suite with no declared application outcome before
                    starting the browser. Use this in software delivery gates.
  --target-origin <origin>  Require each initial suite URL to use this HTTP(S) origin.
  --expected-suites <n>  Reject an unexpected file count before running any suite.
  --expected-sha256 <hex>  Check one suite file's SHA-256 before running it.
  --no-ignores      Refuse channel ignore patterns, including anchored patterns.
  --provider <name> Browser runtime: "local" (default) drives local Chromium;
                    "steel" drives a hosted Steel session (requires STEEL_API_KEY
                    in the environment; optional STEEL_USE_PROXY / STEEL_SOLVE_CAPTCHA).
  --help            Show this help.

Exit codes: 0 = all passed, 1 = a step/assertion failed, 2 = usage/file/parse error.
`;

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

export async function runVerifyCli(argv = [], deps = {}) {
  const createClient = deps.createClient ?? createProviderClient;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));

  const parsedArgs = parseArgs(argv);
  if ("error" in parsedArgs) {
    stderr(`${parsedArgs.error}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (parsedArgs.help) {
    stdout(USAGE);
    return EXIT.OK;
  }
  if (!parsedArgs.path) {
    stderr(`A suite file path is required.\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  // Validate every suite before the first possible write. A typo in the
  // last suite must not leave the first suite's order already submitted.
  let inputs, projectChecks, directory;
  let current = parsedArgs.path;
  try {
    const resolveProjectPath = deps.resolveProjectPath ?? resolveBrowseyProjectPath;
    const resolved = await resolveProjectPath(parsedArgs.path, {
      cwd: deps.cwd ?? process.cwd(),
      home_directory: deps.home_directory,
    });
    directory = (await stat(resolved.path)).isDirectory();
    if (directory && parsedArgs.expectedSha256) {
      throw new SuiteError("--expected-sha256 requires a single suite file.");
    }
    const files = directory ? await discoverSuites(resolved.path) : [resolved.path];
    if (parsedArgs.expectedSuites && parsedArgs.expectedSuites !== files.length) {
      throw new SuiteError(`Expected ${parsedArgs.expectedSuites} suite files, found ${files.length}.`);
    }
    inputs = [];
    for (const file of files) {
      current = directory ? path.relative(resolved.path, file) : parsedArgs.path;
      const { suite, sha256 } = await loadSuite(file, parsedArgs.expectedSha256);
      const plan = resolvePlanProjectPaths(suite, resolved.project_root);
      if (parsedArgs.checks && !projectChecks) {
        const modulePath = path.resolve(deps.cwd ?? process.cwd(), parsedArgs.checks);
        projectChecks = await import(pathToFileURL(modulePath).href);
      }
      validateGate(plan, parsedArgs, projectChecks);
      inputs.push({ file: current, sha256, plan, baselineRoot: path.dirname(file) });
    }
  } catch (error) {
    const message = suiteLoadMessage(error, current);
    stderr(redactEvidenceString(message).replace(/[\r\n]+/g, " ") + "\n");
    return EXIT.USAGE;
  }

  // runPlan owns cleanup. Await that verdict before allocating another
  // browser. Preserve the existing single-file output, even in JSON mode.
  const suites = [];
  const structured = parsedArgs.json || parsedArgs.brief;
  const warnings = recordingWarnings(structured, stderr);
  let passed = 0;
  let failed = 0;
  for (const { file, sha256, plan, baselineRoot } of inputs) {
    if (failed) {
      if (structured) suites.push({ file, suite_sha256: sha256, ok: null, skipped: "prerequisite_failed" });
      else stdout(`SKIP ${redactEvidenceString(file)}\n`);
      continue;
    }
    let result;
    try {
      deps.signal?.throwIfAborted();
      const client = createClient({ headed: parsedArgs.headed, provider: parsedArgs.provider });
      const context = { signal: deps.signal, ...(parsedArgs.provider === "local" && {
        artifact_store: await localStore(undefined, { notify: warnings.notify }),
      }) };
      result = await runPlan(plan, { client, baselineRoot, projectChecks, context });
    } catch (error) {
      const message = redactEvidenceString(`Verification run failed: ${errorMessage(error)}`);
      if (warnings.fields.recording_warnings) stdout(JSON.stringify(redactEvidenceData({ ok: false, error: message, ...warnings.fields })) + "\n");
      else stderr(message + "\n");
      return EXIT.FAILED;
    }
    if (result.ok) passed++;
    else failed++;
    if (structured) {
      const report = parsedArgs.brief ? briefResult(result) : result;
      // Only a local CLI receipt may include a verified local screenshot path.
      for (const step of report.steps ?? []) {
        const shot = step.receipt?.evidence?.screenshot;
        if (!shot) continue;
        const local = await readLocalScreenshot(shot).catch(() => null);
        if (local && redactEvidenceString(local.path) === local.path) {
          step.receipt = { ...step.receipt, evidence: { ...step.receipt.evidence, screenshot: { ...shot, local_path: local.path } } };
        }
      }
      suites.push({ ...(directory && { file }), ...report, suite_sha256: sha256 });
    } else {
      if (directory) stdout(`File: ${redactEvidenceString(file)}\n`);
      stdout(formatSummary(result));
    }
  }
  const total = inputs.length;
  const summary = { total, passed, failed, skipped: total - passed - failed };
  if (structured) {
    const result = directory ? { ok: failed === 0, summary, suites } : suites[0];
    stdout(JSON.stringify(redactEvidenceData({ ...result, ...warnings.fields }), null, 2) + "\n");
  } else if (directory) {
    stdout(`Suites: ${passed} passed, ${failed} failed, ${summary.skipped} skipped\n`);
  }
  return failed ? EXIT.FAILED : EXIT.OK;
}

async function discoverSuites(root) {
  const files = [];
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new SuiteError("Suite directories cannot contain symbolic links: " + file);
      if (entry.isDirectory()) await visit(file);
      else if (entry.name.endsWith(".suite.json")) {
        if (!entry.isFile()) throw new SuiteError("Expected a regular suite file: " + file);
        files.push(file);
      }
    }
  }
  await visit(root);
  if (!files.length) throw new SuiteError("No *.suite.json files found in the requested directory.");
  return files.sort();
}

function validateGate(plan, { requireOutcome = false, noIgnores = false, targetOrigin = null }, projectChecks) {
  // Bind the intended starting page to the app whose readiness we checked.
  // This is a configuration check, not an outbound network policy.
  if (targetOrigin && new URL(plan.target).origin !== targetOrigin) {
    throw new SuiteError("Suite target does not match the expected application origin.");
  }
  if (requireOutcome && outcomeCount(plan) === 0) {
    throw new SuiteError("Declare an independent application outcome in expect at or after the last mutation. Put request proof on the step that triggers it, or check the final page.");
  }
  for (const check of [...plan.runChecks, ...plan.steps.flatMap(step => step.expects)]) {
    if (noIgnores && check.ignore) {
      throw new SuiteError("This gate disallows network and console ignore patterns.");
    }
    if (requireOutcome && check.ignore && !check.ignore.startsWith("^")) {
      throw new SuiteError("Delivery gates require anchored ignore patterns. Scope each exception to a specific known failure.");
    }
    if (check.kind === "project_check" && (!projectChecks || !Object.hasOwn(projectChecks, check.name)
        || typeof projectChecks[check.name] !== "function")) {
      throw new SuiteError(`Missing project check ${check.name}. Register the trusted module with --checks.`);
    }
  }
}

function resolvePlanProjectPaths(plan, projectRoot) {
  const storageState = plan.session?.storage_state;
  if (
    projectRoot === null ||
    typeof storageState !== "string" ||
    path.isAbsolute(storageState)
  ) {
    return plan;
  }
  return {
    ...plan,
    session: {
      ...plan.session,
      storage_state: path.resolve(projectRoot, storageState),
    },
  };
}

function parseArgs(argv) {
  /** @type {{
   *   ok: true, help: boolean, headed: boolean, json: boolean, path: string, provider: string,
   *   brief?: boolean, targetOrigin?: string, expectedSha256?: string, expectedSuites?: number,
   *   noIgnores?: boolean, requireOutcome?: boolean, checks?: string,
   * }} */
  const args = { ok: true, help: false, headed: false, json: false, path: null, provider: "local" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--headed":
        args.headed = true;
        break;
      case "--brief":
        args.brief = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--target-origin": {
        let url;
        try { url = new URL(argv[++i]); } catch {}
        if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
            url.pathname !== "/" || url.search || url.hash) {
          return { ok: false, error: "--target-origin requires an HTTP(S) origin without a path or credentials." };
        }
        args.targetOrigin = url.origin;
        break;
      }
      case "--expected-sha256": {
        const value = argv[++i];
        if (args.expectedSha256 || !/^[a-f0-9]{64}$/i.test(value)) {
          return { ok: false, error: "--expected-sha256 requires one 64-digit hexadecimal digest." };
        }
        args.expectedSha256 = value.toLowerCase();
        break;
      }
      case "--expected-suites": {
        const count = argv[++i];
        if (!/^[1-9][0-9]*$/.test(count) || !Number.isSafeInteger(Number(count))) {
          return { ok: false, error: "--expected-suites requires a positive integer." };
        }
        args.expectedSuites = Number(count);
        break;
      }
      case "--no-ignores":
        args.noIgnores = true;
        break;
      case "--require-outcome":
        args.requireOutcome = true;
        break;
      case "--checks": {
        const file = argv[++i];
        if (!file || file.startsWith("-") || !file.endsWith(".mjs")) {
          return { ok: false, error: "--checks requires a trusted local .mjs file." };
        }
        args.checks = file;
        break;
      }
      case "--provider": {
        const value = argv[++i];
        if (!value || value.startsWith("-")) {
          return { ok: false, error: "--provider requires a value (local or steel)." };
        }
        args.provider = value;
        break;
      }
      default:
        if (arg.startsWith("--provider=")) {
          args.provider = arg.slice("--provider=".length);
          break;
        }
        if (arg.startsWith("-")) {
          return { ok: false, error: `Unknown flag: ${arg}` };
        }
        if (args.path) {
          return { ok: false, error: `Unexpected extra argument: ${arg}` };
        }
        args.path = arg;
    }
  }
  if (args.provider !== "local" && args.provider !== "steel") {
    return { ok: false, error: `Unknown provider: ${args.provider} (expected local or steel).` };
  }
  if (args.json && args.brief) return { ok: false, error: "Choose either --json or --brief." };
  if (args.headed && args.provider !== "local") return { ok: false, error: "--headed requires the local provider." };
  return args;
}

async function loadSuite(path, expectedSha256) {
  let raw;
  try {
    raw = await readFile(path);
  } catch (error) {
    throw new SuiteLoadError("read", error);
  }

  // Hash and parse a single read. The receipt identifies the loaded source
  // even if the file changes later. Substituted secrets never enter the hash.
  const sha256 = createHash("sha256").update(raw).digest("hex");
  if (expectedSha256 && sha256 !== expectedSha256) {
    throw new SuiteError("Suite SHA-256 mismatch. Check the file against the reviewed version.");
  }
  let obj;
  try {
    obj = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new SuiteLoadError("json", error);
  }

  try {
    return { suite: parseSuite(obj), sha256 };
  } catch (error) {
    if (error instanceof SuiteError) throw new SuiteLoadError("suite", error);
    throw error;
  }
}

// A typed wrapper so the CLI can produce a clear, kind-specific stderr message
// for each load failure (missing file / bad JSON / invalid suite schema).
class SuiteLoadError extends Error {
  constructor(kind, cause) {
    super(cause?.message ?? String(cause));
    this.name = "SuiteLoadError";
    this.kind = kind;
    this.cause = cause;
  }
}

function suiteLoadMessage(error, path) {
  if (error instanceof SuiteLoadError) {
    switch (error.kind) {
      case "read":
        return `Suite file not found or unreadable: ${path} (${error.message})`;
      case "json":
        return `Suite file is not valid JSON: ${path} (${error.message})`;
      case "suite":
        return `Invalid suite: ${path} (${error.message})`;
      default:
        return `Could not load suite ${path}: ${error.message}`;
    }
  }
  return `Could not load suite ${path}: ${errorMessage(error)}`;
}

// Readable per-step PASS/FAIL summary + overall verdict. A failed assertion
// prints its message plus every enriched detail the evaluator attached (one
// fact per line), and a failed step prints its diagnostic screenshot ref.
//
// Egress-boundary redaction (HUMAN mode) is two layers with DISTINCT coverage:
//   1. Key-aware deep redaction of each failed assertion's details
//      (redactEvidenceData in formatAssertion) — catches secrets stored under
//      sensitive key NAMES (observed_value, token, password, ...) regardless
//      of the value's shape. Without it, a non-token-shaped secret under a
//      sensitive key would render raw.
//   2. Per-line string scrubbing of the whole summary (redactEvidenceString
//      below) — catches secret-SHAPED substrings (Bearer/JWT tokens, key=value
//      pairs, basic-auth URLs) anywhere: messages, refs, free text.
// Known residual limitation: a non-shaped secret embedded in free page text or
// an element label (e.g. a bare sk-live-... key rendered on the page) is caught
// by neither layer; string-level scrubbing cannot recognize it. Form-field
// VALUES are excluded from observed_text at the evaluator, so the common
// password case never reaches this boundary.
function formatSummary(result) {
  const lines = [];
  const name = result.suite ?? "(unnamed suite)";
  lines.push(`Suite: ${name}`);

  result.steps.forEach((step, index) => {
    const command = step.action?.type ?? (step.command ? formatCommand(step.command) : "observe");
    lines.push(`  ${step.skipped ? "SKIP" : verdict(step.ok)} step ${index + 1}: ${command}`);
    if (step.image) lines.push("      " + step.checkpoint + ": " + formatEvidenceRef(step.image));
    if (step.receipt?.ok === false) lines.push("      " + (step.receipt.error?.message ?? step.receipt.label));
    for (const assertion of step.assertions ?? []) {
      lines.push(...formatAssertion(assertion));
    }
    lines.push(...formatRunning(step.coverage, "      "));
    if (step.failure_screenshot) {
      lines.push(`      screenshot: ${formatEvidenceRef(step.failure_screenshot)}`);
    }
    if (step.failure) {
      lines.push(`      phase: ${step.failure.phase}, execution: ${step.failure.outcome}`);
      if (step.failure.details) lines.push(`      details: ${formatEvidenceRef(step.failure.details)}`);
    }
  });

  if (result.runChecks && result.runChecks.length > 0) {
    lines.push("  run checks:");
    for (const check of result.runChecks) {
      lines.push(...formatAssertion(check));
    }
  }

  if (result.summary?.start_failed) {
    const failure = result.start_failure;
    const label = failure?.label ?? failure?.error?.label ?? "unknown";
    const message = failure?.error?.message ?? "The browser session could not be started.";
    lines.push(`  start_session failed [${label}]: ${message}`);
    const diagnostic = formatFailureDiagnostic(failure?.output?.stderr ?? failure?.output?.stdout);
    if (diagnostic) {
      lines.push("      browser error:");
      lines.push(...diagnostic.split(/\r?\n/).map((line) => `        ${line}`));
    }
    lines.push("      No suite steps ran.");
  }
  if (result.summary?.driver_error) {
    lines.push(`  driver error: ${result.summary.driver_error}`);
  }
  if (!result.coverage?.complete) {
    for (const channel of ["network", "console"]) {
      const coverage = result.coverage?.[channel];
      if (!coverage?.complete) lines.push(`  ${channel} observation incomplete: ${coverage?.reason ?? "unavailable"}`);
    }
    lines.push(...formatRunning(result.coverage, "    "));
  }
  if (result.failure?.details) lines.push(`  suite details: ${formatEvidenceRef(result.failure.details)}`);
  if (result.failure?.screenshot) lines.push(`  screenshot: ${formatEvidenceRef(result.failure.screenshot)}`);
  if (result.summary?.declared_outcomes === 0) lines.push("  No independent application outcome was declared for the final operation.");
  if (result.cleanup?.ok === false) {
    const attempts = result.cleanup.attempts === 1
      ? "1 attempt"
      : `${result.cleanup.attempts} attempts`;
    lines.push(`  cleanup failed [${result.cleanup.label ?? "provider_failed"}] after ${attempts}`);
    if (result.cleanup.error) lines.push(`      error: ${result.cleanup.error}`);
    if (result.cleanup.trace_id) lines.push(`      trace: ${result.cleanup.trace_id}`);
    if (result.cleanup.retry_hint) lines.push(`      retry: ${result.cleanup.retry_hint}`);
  }

  lines.push("");
  lines.push(`Overall: ${result.ok ? "PASS" : "FAIL"}`);
  lines.push("");
  return lines.map(redactEvidenceString).join("\n");
}

function formatRunning(coverage, indent) {
  return (coverage?.network?.running ?? []).map(({ method, url, status }) =>
    `${indent}still running: ${method} ${url}${status ? ` (answered ${status})` : ""}`);
}

function formatAssertion(assertion) {
  if (assertion.ok) {
    return [`      ${verdict(true)} ${assertion.kind}`];
  }
  const message = assertion.message ? `: ${assertion.message}` : "";
  const lines = [`      ${verdict(false)} ${assertion.kind}${message}`];
  // Key-aware redaction BEFORE rendering: once a detail is flattened into a
  // "key: value" line, the per-line scrubber can no longer see the key name.
  const details = redactEvidenceData(assertion.details ?? {});
  for (const [key, value] of Object.entries(details)) {
    lines.push(...formatDetail(key, value));
  }
  return lines;
}

function formatDetail(key, value) {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`           ${key}: (none)`];
    return [
      `           ${key}:`,
      ...value.map((item) => `             - ${formatDetailValue(item)}`),
    ];
  }
  return [`           ${key}: ${formatDetailValue(value)}`];
}

function formatDetailValue(value) {
  if (value === null || value === undefined) return "(none)";
  if (typeof value === "string" || typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function formatFailureDiagnostic(value) {
  const redacted = redactEvidenceString(String(value ?? "").trim());
  const limit = 2000;
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit)}…`;
}

// The file artifact store returns `ref` as an OBJECT ({ kind:"file", path,
// ... }); string refs come from other stores and fakes. Render something a
// human can open either way, never [object Object].
function formatEvidenceRef(artifact) {
  if (typeof artifact.ref === "string") return artifact.ref;
  if (typeof artifact.ref?.path === "string") return artifact.ref.path;
  return artifact.evidence_id ?? "(unrecorded)";
}

function verdict(ok) {
  return ok ? "PASS" : "FAIL";
}

function formatCommand(command) {
  return Array.isArray(command) ? command.join(" ") : String(command ?? "");
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

// --- thin entry point ------------------------------------------------------

async function main() {
  // Forward the first interrupt to the provider. Its command transport can
  // stop in-flight work, while the normal session cleanup gets its own budget.
  const controller = new AbortController();
  let interrupted;
  for (const [signal, code] of /** @type {const} */ ([["SIGINT", 130], ["SIGTERM", 143]])) {
    process.once(signal, () => {
      interrupted ??= code;
      controller.abort(new Error("Verification interrupted. Reconcile any dispatched write before retrying."));
    });
  }
  const code = await runVerifyCli(process.argv.slice(2), { signal: controller.signal });
  process.exitCode = interrupted ?? code;
}

if (isMainModule(import.meta.url)) {
  main();
}
