// Suite runner.
//
// `runPlan(plan, { client })` drives a NORMALIZED plan (from `parseSuite`)
// against an injectable BrowseyClient and returns a structured result:
//
//   { suite, ok, steps:[{ kind, command|action, receipt,
//     assertions:[{kind, ok, ...}] }],
//     runChecks:[...], evidence_refs, summary }
//
// Flow: start_session(target + session) -> for each step run_command(argv) or
// run_action(action + postcondition), evaluate that step's `expects`, and stop
// on the first failure -> evaluate suite-level `runChecks`
// (console/network over the whole run) -> stop_session (ALWAYS, even on
// failure/throw).
//
// The driver is shared with the ad-hoc surface (`adhoc.mjs`): both build a plan
// and call `runPlan`. The client is injectable so tests drive a fake; the
// default is the local-adapter-backed BrowseyClient.

import { createBrowsey } from "../browsey.mjs";
import { redactEvidenceString } from "../core/evidence.mjs";
import { LABEL } from "../core/labels.mjs";
import { summarizeCommandForTrace } from "../core/traces.mjs";
import { createLocalAdapter } from "../providers/local/index.mjs";
import { POSTCONDITION_ASSERTION_KINDS, evaluateAssertion } from "./assertions.mjs";

// Every state assertion uses a fresh page map. A command receipt's current_url
// is session metadata and may lag same-document or SPA navigation.
const NEEDS_PAGE_MAP_KINDS = new Set(POSTCONDITION_ASSERTION_KINDS);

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
  let startFailureReceipt = null;

  // Tracks the page state across steps so before/after-style postconditions
  // (url_changed, page_changed) have a `before`.
  let priorState = { url: plan.target, page_map: null };

  try {
    const startInput = buildStartInput(plan);
    const startReceipt = await client.start_session(startInput, context);
    sessionId = startReceipt.session_id ?? startReceipt.session?.session_id ?? null;
    collectEvidenceRefs(evidenceRefs, startReceipt);

    if (!startReceipt.ok) {
      startFailureReceipt = startReceipt;
    } else {
      if (startReceipt.current_url) priorState = { url: startReceipt.current_url, page_map: null };

      for (const [index, step] of plan.steps.entries()) {
        const stepResult = await runStep(client, sessionId, step, priorState, context);
        steps.push(stepResult.public);
        collectEvidenceRefs(evidenceRefs, stepResult.receipt);
        if (stepResult.observationReceipt) {
          collectEvidenceRefs(evidenceRefs, stepResult.observationReceipt);
        }
        if (stepResult.screenshotReceipt) {
          collectEvidenceRefs(evidenceRefs, stepResult.screenshotReceipt);
        }
        runReports.push(stepResult.report);
        priorState = stepResult.afterState;
        if (!stepResult.public.ok) {
          for (const remaining of plan.steps.slice(index + 1)) {
            steps.push(skippedStep(remaining));
          }
          break;
        }
      }
    }
  } catch (error) {
    driverError = error;
  }

  const cleanup = await stopSessionWithRetry(client, sessionId, context);
  const runChecks = startFailureReceipt ? [] : evaluateRunChecks(plan.runChecks, runReports);
  return buildResult(
    plan,
    steps,
    runChecks,
    evidenceRefs,
    startFailureReceipt,
    driverError,
    cleanup,
  );
}

async function runStep(client, sessionId, step, priorState, context) {
  let preparationReceipt = null;
  let receipt;
  if (step.kind === "action") {
    receipt = await client.run_action(
      {
        session_id: sessionId,
        action: step.action,
        postcondition: step.postcondition,
      },
      context,
    );
  } else {
    const preparation = clickPreparation(step.command);
    if (preparation) {
      preparationReceipt = await client.run_command(
        { session_id: sessionId, command: preparation },
        context,
      );
    }
    receipt = preparationReceipt?.ok === false
      ? preparationReceipt
      : await client.run_command(
          { session_id: sessionId, command: step.command },
          context,
        );
  }

  const report = receiptReport(receipt, { missingIsUnwatched: step.kind === "action" });
  const afterState = {
    url: receipt.current_url ?? priorState.url,
    page_map: null,
    text: null,
  };

  let observationReceipt = null;
  // Read live browser state for every state assertion, including URL checks.
  if (step.expects.some((a) => NEEDS_PAGE_MAP_KINDS.has(a.kind))) {
    observationReceipt = await client.page_map({ session_id: sessionId }, context);
    afterState.page_map = observationReceipt.page_map ?? null;
    // The page_map carries the page's visible-text proxy; `text_visible` reads it.
    afterState.text = observationReceipt.page_map?.text ?? null;
    afterState.url = observationReceipt.current_url
      ?? observationReceipt.page_map?.url
      ?? afterState.url;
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
  const ok = receipt.ok !== false
    && observationReceipt?.ok !== false
    && assertions.every((a) => a.ok);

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
    public: {
      kind: step.kind,
      ...(step.kind === "action"
        ? { action: summarizeAction(step.action) }
        : { command: summarizeCommandForTrace(step.command) }),
      ...(preparationReceipt ? { preparation_receipt: preparationReceipt } : {}),
      ...(observationReceipt ? { observation_receipt: observationReceipt } : {}),
      receipt,
      assertions,
      ok,
      skipped: false,
      failure_screenshot: failureScreenshot,
    },
    receipt,
    report,
    afterState,
    observationReceipt,
    screenshotReceipt,
  };
}

function clickPreparation(command) {
  if (!Array.isArray(command) || !["click", "dblclick"].includes(command[0])) return null;
  const target = command[1];
  if (typeof target !== "string" || target.trim() === "") return null;
  if (command.length >= 3 && isNumericToken(command[1]) && isNumericToken(command[2])) {
    return null;
  }
  return ["scrollintoview", target];
}

function isNumericToken(value) {
  return typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value));
}

function summarizeAction(action) {
  if (action.type === "navigate") {
    return { type: "navigate", url: summarizeCommandForTrace(["open", action.url])[1] };
  }
  return {
    type: action.type,
    target: {
      ...(action.target.ref ? { ref: redactEvidenceString(action.target.ref) } : {}),
      role: redactEvidenceString(action.target.role),
      name: redactEvidenceString(action.target.name),
      exact: action.target.exact !== false,
    },
    ...(["fill", "select"].includes(action.type) ? { value: "[redacted]" } : {}),
  };
}

function skippedStep(step) {
  return {
    kind: step.kind,
    ...(step.kind === "action"
      ? { action: summarizeAction(step.action) }
      : { command: summarizeCommandForTrace(step.command) }),
    receipt: null,
    assertions: [],
    ok: null,
    skipped: true,
    skip_reason: "prerequisite_failed",
    failure_screenshot: null,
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
  if (plan.viewport) input.viewport = plan.viewport;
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
function receiptReport(receipt, { missingIsUnwatched = false } = {}) {
  const evidence = receipt?.evidence ?? {};
  return {
    console: channelReport(evidence.console, "issues", missingIsUnwatched),
    network: channelReport(evidence.network, "failing", missingIsUnwatched),
  };
}

function channelReport(block, failKey, missingIsUnwatched) {
  if (!block || typeof block !== "object") {
    return { entries: [], [failKey]: [], watched: missingIsUnwatched ? false : null };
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

function buildResult(
  plan,
  steps,
  runChecks,
  evidenceRefs,
  startFailureReceipt,
  driverError,
  cleanup,
) {
  const stepsOk = steps.every((s) => s.ok === true);
  const checksOk = runChecks.every((c) => c.ok);
  const startedOk = !startFailureReceipt;
  const cleanupOk = cleanup?.ok === true;
  const ok = startedOk && !driverError && stepsOk && checksOk && cleanupOk;

  const failedSteps = steps.filter((s) => s.ok === false).length;
  const skippedSteps = steps.filter((s) => s.skipped === true).length;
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
    cleanup,
    summary: {
      steps: steps.length,
      failed_steps: failedSteps,
      skipped_steps: skippedSteps,
      run_checks: runChecks.length,
      failed_run_checks: failedChecks,
      start_failed: !startedOk,
      driver_error: driverError ? String(driverError.message ?? driverError) : null,
      cleanup_failed: !cleanupOk,
    },
  };
}

// stop_session is idempotent across Browsey's provider contract, so one retry
// is safe and bounded. The public result intentionally keeps only the fields an
// agent can act on; raw provider output and thrown transport messages never
// cross this boundary.
export async function stopSessionWithRetry(client, sessionId, context = {}) {
  let lastReceipt = null;

  for (let attempts = 1; attempts <= 2; attempts += 1) {
    try {
      lastReceipt = await client.stop_session({ session_id: sessionId }, context);
      if (lastReceipt?.ok === true) {
        return cleanupSummary(lastReceipt, true, attempts);
      }
    } catch {
      lastReceipt = null;
    }
  }

  return cleanupSummary(lastReceipt, false, 2);
}

function cleanupSummary(receipt, ok, attempts) {
  const label = publicString(receipt?.label ?? receipt?.error?.label)
    ?? (ok ? LABEL.TASK_SUCCEEDED : LABEL.PROVIDER_FAILED);
  const message = ok
    ? null
    : publicString(receipt?.error?.message)
      ?? "Browser provider cleanup was not confirmed.";
  const retryHint = ok
    ? null
    : publicString(receipt?.retry_hint)
      ?? "Retry stop_session to finish cleanup.";

  return {
    ok,
    attempted: true,
    attempts,
    label,
    trace_id: publicString(receipt?.trace_id),
    retry_hint: retryHint,
    error: message,
  };
}

function publicString(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  return redactEvidenceString(value);
}
