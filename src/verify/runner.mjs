// Suite runner.
//
// `runPlan(plan, { client })` drives a NORMALIZED plan (from `parseSuite`)
// against an injectable BrowseyClient and returns a structured result:
//
//   { suite, ok, steps:[{ command, receipt, assertions:[{kind, ok, ...}] }],
//     runChecks:[...], evidence_refs, summary }
//
// Flow: start_session(target + session) -> for each step run_command(argv) and
// evaluate that step's `expects` -> evaluate suite-level `runChecks`
// (console/network over the whole run) -> stop_session (ALWAYS, even on
// failure/throw).
//
// The driver is shared with the ad-hoc surface (`adhoc.mjs`): both build a plan
// and call `runPlan`. The client is injectable so tests drive a fake; the
// default is the local-adapter-backed BrowseyClient.

import { createBrowsey } from "../browsey.mjs";
import { LABEL } from "../core/labels.mjs";
import { createLocalAdapter } from "../providers/local/index.mjs";
import { POSTCONDITION_ASSERTION_KINDS, evaluateAssertion } from "./assertions.mjs";

// url-only postconditions evaluate from the receipt's current_url alone; the
// rest need page-map element/text state, so the runner fetches a page_map.
const URL_ONLY_KINDS = new Set(["url_contains", "url_changed"]);
const NEEDS_PAGE_MAP_KINDS = new Set(
  POSTCONDITION_ASSERTION_KINDS.filter((kind) => !URL_ONLY_KINDS.has(kind)),
);

export function defaultClient(options = {}) {
  const adapter = options.adapter ?? createLocalAdapter(options.local ?? {});
  return createBrowsey({ adapter });
}

export async function runPlan(plan, options = {}) {
  const client = options.client ?? defaultClient(options);
  const context = options.context ?? {};

  const steps = [];
  const runReports = [];
  const evidenceRefs = [];
  let sessionId = null;
  let driverError = null;

  // Tracks the page state across steps so before/after-style postconditions
  // (url_changed, page_changed) have a `before`.
  let priorState = { url: plan.target, page_map: null };

  try {
    const startInput = buildStartInput(plan);
    const startReceipt = await client.start_session(startInput, context);
    sessionId = startReceipt.session_id ?? startReceipt.session?.session_id ?? null;
    collectEvidenceRefs(evidenceRefs, startReceipt);

    if (!startReceipt.ok) {
      // Return early; the finally still runs stop_session (idempotent cleanup).
      return buildResult(plan, steps, [], evidenceRefs, startReceipt, null);
    }

    if (startReceipt.current_url) priorState = { url: startReceipt.current_url, page_map: null };

    for (const step of plan.steps) {
      const stepResult = await runStep(client, sessionId, step, priorState, context);
      steps.push(stepResult.public);
      collectEvidenceRefs(evidenceRefs, stepResult.receipt);
      if (stepResult.screenshotReceipt) {
        collectEvidenceRefs(evidenceRefs, stepResult.screenshotReceipt);
      }
      // Unconditional: aggregation step numbers are 1-based positions in this
      // list, so every plan step must contribute exactly one report.
      runReports.push(stepResult.report);
      priorState = stepResult.afterState;
    }
  } catch (error) {
    driverError = error;
  } finally {
    await safeStop(client, sessionId, context);
  }

  const runChecks = evaluateRunChecks(plan.runChecks, runReports);
  return buildResult(plan, steps, runChecks, evidenceRefs, null, driverError);
}

async function runStep(client, sessionId, step, priorState, context) {
  const receipt = await client.run_command(
    { session_id: sessionId, command: step.command },
    context,
  );

  const report = receiptReport(receipt);
  const afterState = {
    url: receipt.current_url ?? priorState.url,
    page_map: null,
    text: null,
  };

  // Only fetch a page_map if some assertion needs element/text/page state.
  if (step.expects.some((a) => NEEDS_PAGE_MAP_KINDS.has(a.kind))) {
    const pageMapReceipt = await client.page_map({ session_id: sessionId }, context);
    afterState.page_map = pageMapReceipt.page_map ?? null;
    // The page_map carries the page's visible-text proxy; `text_visible` reads it.
    afterState.text = pageMapReceipt.page_map?.text ?? null;
    if (pageMapReceipt.current_url) afterState.url = pageMapReceipt.current_url;
  }

  const state = {
    before: priorState,
    after: { url: afterState.url, page_map: afterState.page_map, text: afterState.text },
    report,
  };

  const assertions = step.expects.map((assertion) => ({
    kind: assertion.kind,
    ...evaluateAssertion(assertion, state),
  }));

  // A non-ok command receipt is itself a step failure even with no assertions.
  const ok = receipt.ok !== false && assertions.every((a) => a.ok);

  // Best-effort diagnostic screenshot on failure, so the agent gets pixels next
  // to the facts. Skipped when the failure means the session itself is gone
  // (no session id, or the command failed with session_expired) — there is
  // nothing left to photograph. A screenshot error must never mask the step
  // result, so it is swallowed and the step reports failure_screenshot: null.
  let failureScreenshot = null;
  let screenshotReceipt = null;
  if (!ok && sessionId && receipt.label !== LABEL.SESSION_EXPIRED) {
    try {
      screenshotReceipt = await client.run_command(
        { session_id: sessionId, command: ["screenshot"] },
        context,
      );
      const artifact = screenshotReceipt?.evidence?.screenshot;
      if (artifact && (artifact.evidence_id || artifact.ref)) {
        failureScreenshot = artifact;
      }
    } catch {
      screenshotReceipt = null;
    }
  }

  return {
    public: { command: step.command, receipt, assertions, ok, failure_screenshot: failureScreenshot },
    receipt,
    report,
    afterState,
    screenshotReceipt,
  };
}

// Suite-level checks run over the whole run: console issues / failing requests
// aggregated across every step's inline report, plus per-channel watcher
// attestation (watched_steps / unwatched_steps) so a check can only pass when
// its watcher was verifiably active wherever it mattered.
function evaluateRunChecks(runChecks, runReports) {
  if (!runChecks || runChecks.length === 0) return [];
  const aggregate = aggregateReports(runReports);
  return runChecks.map((assertion) => ({
    kind: assertion.kind,
    ...evaluateAssertion(assertion, { report: aggregate }),
  }));
}

function aggregateReports(runReports) {
  const aggregate = {
    console: { entries: [], issues: [], watched_steps: [], unwatched_steps: [], capture_windows: [] },
    network: { entries: [], failing: [], watched_steps: [], unwatched_steps: [], capture_windows: [] },
  };
  runReports.forEach((report, index) => {
    collectChannel(aggregate.console, report?.console, "issues", index + 1);
    collectChannel(aggregate.network, report?.network, "failing", index + 1);
  });
  return aggregate;
}

// watched:true/false steps are recorded by 1-based step number; watched:null
// steps (the receipt carried no evidence block for the channel — e.g. a
// screenshot step) count toward NEITHER list: absent is not unwatched. The
// assertion layer then fails on any unwatched step, and hard-fails when
// watched_steps is empty (a suite that asserts a channel nothing watched).
// capture_windows collects each step's disclosed observation span (network:
// "post-load" on open steps, "full" otherwise) so a passing check can name
// exactly what was observed.
function collectChannel(target, channel, failKey, stepNumber) {
  target.entries.push(...(channel?.entries ?? []));
  target[failKey].push(...(channel?.[failKey] ?? []));
  if (channel?.watched === true) target.watched_steps.push(stepNumber);
  else if (channel?.watched === false) target.unwatched_steps.push(stepNumber);
  if (typeof channel?.capture_window === "string") {
    target.capture_windows.push({ step: stepNumber, window: channel.capture_window });
  }
}

function buildStartInput(plan) {
  const input = { url: plan.target };
  if (plan.session?.profile_key) input.profile_key = plan.session.profile_key;
  // storage_state is a first-class auth mechanism: validation whitelists it and
  // the local adapter reads the file + reseeds cookies/localStorage after open.
  if (plan.session?.storage_state) input.storage_state = plan.session.storage_state;
  return input;
}

// The inline console/network summary the local adapter writes onto each
// run_command receipt (evidence.console / evidence.network), carrying the
// watcher attestation through. Watched semantics per channel:
//   - block absent (e.g. a screenshot step): watched:null — the step ran no
//     observed page activity; it does not count toward suite-level attestation.
//   - block present: watched is true ONLY when the adapter attested
//     watched === true. Evidence without attestation is unwatched, not trusted.
function receiptReport(receipt) {
  const evidence = receipt?.evidence ?? {};
  return {
    console: channelReport(evidence.console, "issues"),
    network: channelReport(evidence.network, "failing"),
  };
}

function channelReport(block, failKey) {
  if (!block || typeof block !== "object") {
    return { entries: [], [failKey]: [], watched: null };
  }
  return {
    entries: block.entries ?? [],
    [failKey]: block[failKey] ?? [],
    watched: block.watched === true,
    // Capture-window disclosure rides through so both the aggregate and a
    // step-level pass can name the observed span.
    ...(typeof block.capture_window === "string"
      ? { capture_window: block.capture_window }
      : {}),
  };
}

function collectEvidenceRefs(refs, receipt) {
  const evidence = receipt?.evidence ?? {};
  for (const key of ["screenshot", "console_log", "network_log"]) {
    const artifact = evidence[key];
    if (artifact && (artifact.evidence_id || artifact.ref)) {
      refs.push({ step_operation: receipt.operation, kind: key, ...artifact });
    }
  }
}

function buildResult(plan, steps, runChecks, evidenceRefs, startFailureReceipt, driverError) {
  const stepsOk = steps.every((s) => s.ok);
  const checksOk = runChecks.every((c) => c.ok);
  const startedOk = !startFailureReceipt;
  const ok = startedOk && !driverError && stepsOk && checksOk;

  const failedSteps = steps.filter((s) => !s.ok).length;
  const failedChecks = runChecks.filter((c) => !c.ok).length;

  return {
    suite: plan.suite,
    ok,
    steps,
    runChecks,
    evidence_refs: evidenceRefs,
    // Preserve the actual failed receipt. Without this, `verify --json` knew
    // only that startup failed and discarded the provider's actionable output.
    start_failure: startFailureReceipt ?? null,
    summary: {
      steps: steps.length,
      failed_steps: failedSteps,
      run_checks: runChecks.length,
      failed_run_checks: failedChecks,
      start_failed: !startedOk,
      driver_error: driverError ? String(driverError.message ?? driverError) : null,
    },
  };
}

async function safeStop(client, sessionId, context) {
  try {
    await client.stop_session({ session_id: sessionId }, context);
  } catch {
    // stop_session is best-effort cleanup; a failure here must not mask the run
    // result or throw out of the driver.
  }
}
