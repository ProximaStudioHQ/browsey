// The suite and ad-hoc entry points share one runner. A browser mutation is
// issued once. Checking it, collecting diagnostics and confirming teardown
// are separate phases so a failed proof never causes an automatic re-click.
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { createBrowsey } from "../browsey.mjs";
import { redactEvidenceString } from "../core/evidence.mjs";
import { LABEL } from "../core/labels.mjs";
import { SESSION_TYPED_VALUES } from "../core/provider-context.mjs";
import { publicCommandLogValues } from "../core/commands.mjs";
import { summarizeCommandForTrace } from "../core/traces.mjs";
import { createLocalAdapter } from "../providers/local/index.mjs";
import { PAGE_INSTRUMENTATION } from "../providers/page-instrumentation.mjs";
import { evaluateChecks, needsMap, needsBefore, readState, scrubFacts } from "./checks.mjs";
import { closeVerification } from "./cleanup.mjs";
import { captureFailure, captureImage, captureObservation } from "./diagnostics.mjs";
import { REQUEST_DRAIN_MS } from "./native-observer.mjs";
import { createVerificationObservation, observationCoverage, submittedValues, typingValues } from "./observation.mjs";
import { PAGE_ASSERTION_KINDS } from "./page-assertions.mjs";
import { outcomeCount } from "./suite.mjs";

export function defaultClient(options = {}) {
  return createBrowsey({ adapter: options.adapter ?? createLocalAdapter(options.local) });
}

export async function runPlan(plan, options = {}) {
  const client = options.client ?? defaultClient(options);
  const sensitiveValues = submittedValues(plan);
  const typing = typingValues(plan);
  const observation = createVerificationObservation(plan, sensitiveValues, typing);
  const context = { ...options.context, [PAGE_INSTRUMENTATION]: observation };
  const run = { client, context, observation, sensitiveValues, typing,
    baselineRoot: options.baselineRoot, projectChecks: options.projectChecks, target: plan.target,
    sessionId: null, typedInSession: null, durations: [], before: null, after: null, report: null };
  const steps = [];
  const evidenceRefs = [];
  let startFailure = null;
  let driverError = null;
  let runChecks = [];
  let failure = null;
  let observationArtifact = null;
  let cleanup;
  try {
    const start = await client.start_session(buildStartInput(plan), context);
    run.sessionId = start.session_id ?? start.session?.session_id ?? null;
    run.typedInSession = client[SESSION_TYPED_VALUES]?.(run.sessionId);
    collectEvidenceRefs(evidenceRefs, start);
    if (!start.ok) startFailure = start;
    context.signal?.throwIfAborted();
    run.report = await observation.snapshot();
    run.startup = observationCoverage(run.report);
    if (start.ok && run.startup.complete) {
      if (needsBefore(plan.runChecks)) run.before = await readState(client, run.sessionId, context);
      for (const step of plan.steps) {
        context.signal?.throwIfAborted();
        const result = await runStep(step, run);
        steps.push(result);
        collectEvidenceRefs(evidenceRefs, result.receipt);
        collectFailureRefs(evidenceRefs, result.failure);
        if (result.image) evidenceRefs.push({ step_operation: "checkpoint", ...result.image });
        if (result.driver_error) driverError = result.driver_error;
        if (step.kind === "action" && provedAction(result.receipt)) run.durations.push(result.duration_ms);
        if (!result.ok) break;
      }
    }
    context.signal?.throwIfAborted();
    if (start.ok) {
      const reason = steps.length ? "prerequisite_failed" : "observation_unavailable";
      steps.push(...plan.steps.slice(steps.length).map(step => skippedStep(step, reason)));
      runChecks = await evaluateWindow(plan.runChecks, run, 0, { steps });
      if (!observationCoverage(run.report).complete || runChecks.some(check => !check.ok)) {
        // The failing step's evidence excludes startup and earlier requests.
        // Save the full window too, without taking a duplicate screenshot.
        failure = await diagnose(run, runChecks, { phase: "suite_checks", outcome: "not_applicable",
          duration_ms: null, screenshot: !steps.some(step => step.failure) });
        collectFailureRefs(evidenceRefs, failure);
      }
      if (observation.page) {
        try {
          observationArtifact = await captureObservation(run);
          evidenceRefs.push({ step_operation: "verify", ...observationArtifact });
        } catch { driverError ??= "Could not store the verification observation."; }
      }
    }
  } catch (error) {
    driverError ??= String(error?.message ?? error);
  } finally {
    cleanup = await closeVerification(run);
    if (cleanup.observer_error) driverError ??= cleanup.observer_error;
  }
  if (context.signal?.aborted) driverError ??= "Verification interrupted.";
  return buildResult(plan, run, {
    steps, runChecks, evidenceRefs, startFailure, driverError, failure, observationArtifact, cleanup,
  });
}

function buildResult(plan, run, {
  steps, runChecks, evidenceRefs, startFailure, driverError, failure, observationArtifact, cleanup,
}) {
  const { observation, sensitiveValues } = run;
  const observedRun = observationCoverage(run.report);
  const failedSteps = steps.filter(step => step.ok === false).length;
  const skippedSteps = steps.filter(step => step.skipped).length;
  const failedChecks = runChecks.filter(check => !check.ok).length;
  const ok = !startFailure && !driverError && observedRun.complete && cleanup.ok
    && failedSteps === 0 && skippedSteps === 0 && failedChecks === 0;
  // Scrub app-controlled facts at their boundaries. Artifact IDs, local file
  // references and execution enums are generated by the harness. Scrubbing
  // those for a short submitted string such as "a" would destroy the handle.
  const safe = facts => scrubFacts(facts, sensitiveValues);
  const safeCoverage = coverage => coverage?.network?.running
    ? { ...coverage, network: { ...coverage.network, running: safe(coverage.network.running) } } : coverage;
  const coverage = { ...safeCoverage(observedRun), startup: safeCoverage(run.startup) ?? null };
  const declared = outcomeCount(plan);
  const publicSteps = steps.map(step => ({
    ...step, receipt: safe(step.receipt), assertions: safe(step.assertions),
    ...(step.command && { command: [step.command[0], ...safe(step.command.slice(1))] }),
    ...(step.action && { action: { ...step.action,
      ...(step.action.target && { target: safe(step.action.target) }),
      ...(step.action.url && safe({ url: step.action.url })) } }),
    ...(step.observation_receipt && { observation_receipt: safe(step.observation_receipt) }),
    ...(step.preparation_receipt && { preparation_receipt: safe(step.preparation_receipt) }),
    ...(step.driver_error && { driver_error: safe(step.driver_error) }),
    ...(step.coverage && { coverage: safeCoverage(step.coverage) }),
  }));
  return {
    suite: safe(plan.suite), ok, outcome_declared: declared > 0, steps: publicSteps, runChecks: safe(runChecks), coverage, failure, evidence_refs: evidenceRefs,
    observation: observationArtifact,
    capabilities: { continuous_observation: observation.supported, page_assertions: Boolean(observation.page) },
    start_failure: safe(startFailure), cleanup,
    summary: { steps: steps.length, failed_steps: failedSteps, skipped_steps: skippedSteps,
      run_checks: runChecks.length, failed_run_checks: failedChecks, start_failed: Boolean(startFailure),
      driver_error: safe(driverError), cleanup_failed: !cleanup.ok, declared_outcomes: declared },
  };
}

function provedAction(receipt) {
  return receipt?.ok === true && receipt.action?.proof?.passed === true
    && ["completed", "not_needed"].includes(receipt.action.execution?.state);
}

// The browser can find that a value marked as ordinary went into a password
// field. From then on the report, the observer and the screenshots hide it too,
// along with the beginnings the page logged if it was typed key by key.
function rememberPrivateValues({ sensitiveValues, typing, typedInSession }, step) {
  const found = [...(typedInSession?.() ?? [])];
  for (const value of found) {
    if (!sensitiveValues.includes(value)) sensitiveValues.push(value);
  }
  if (step.kind === "command" && step.secret === false) {
    typing.push(...publicCommandLogValues(step.command).filter(value => found.includes(value.typing)));
  }
}

// A step can end while a request is running, for example behind a loading state
// or before a cancel. That doesn't count against a step that claims nothing
// about requests. Its result names the request, and the run still fails unless
// every request has finished by the end.
const REQUEST_CLAIMS = new Set(["request", "no_failed_requests", "project_check"]);
const LOADING_STATE_DRAIN_MS = 500;
const claimsRequests = checks => checks.some(check => REQUEST_CLAIMS.has(check.kind));
function observed(step, { complete, console, network }) {
  return complete || (console.complete && network.reason === "pending_requests"
    && network.running?.length > 0 && !claimsRequests(step.expects));
}

async function runStep(step, run) {
  const { client, sessionId, context, observation } = run;
  const state = { ...run, before: null, after: null, durations: [] };
  let mark;
  /** @type {ReturnType<typeof stepSummary> & {
   *   ok: boolean, skipped: boolean, duration_ms?: number, driver_error?: string,
   *   preparation_receipt?: { ok: boolean }, coverage?: ReturnType<typeof observationCoverage>,
   *   image?: Awaited<ReturnType<typeof captureImage>>, failure?: Awaited<ReturnType<typeof diagnose>>,
   * }} */
  const result = { ...stepSummary(step), skipped: false, ok: false };
  let phase = "preparation";
  let outcome = "not_attempted";
  let started;
  try {
    mark = observation.mark();
    if (needsBefore(step.expects)) {
      state.before = await readState(client, sessionId, context);
      if (!state.before.page_map) throw new Error("Pre-action page observation failed.");
    }
    const prep = step.kind === "command" && clickPreparation(step.command);
    if (prep) result.preparation_receipt = await client.run_command({ session_id: sessionId, command: prep }, context);
    if (step.kind === "observation") {
      outcome = "not_applicable";
    } else if (result.preparation_receipt?.ok === false) {
      result.receipt = result.preparation_receipt;
    } else {
      phase = "dispatch";
      outcome = "uncertain";
      started = performance.now();
      try {
        result.receipt = step.kind === "action"
          ? await client.run_action({ session_id: sessionId, action: step.action, postcondition: step.postcondition,
              ...(step.timeout_ms && { timeout_ms: step.timeout_ms }) }, context)
          : await client.run_command({ session_id: sessionId, command: step.command,
              ...(step.secret === false && { secret: false }) }, context);
      } finally {
        rememberPrivateValues(run, step);
      }
      result.duration_ms = Math.ceil(performance.now() - started);
      outcome = step.kind === "action" ? result.receipt.action?.execution?.state ?? "uncertain"
        : result.receipt.ok ? "completed" : "uncertain";
      phase = result.receipt.action?.phase ?? phase;
    }
    const dispatched = step.kind === "observation" || result.receipt?.ok === true;
    const proved = step.kind !== "action" || provedAction(result.receipt);
    if (step.kind === "action" && dispatched && proved) state.durations = [result.duration_ms];
    if (dispatched) phase = proved ? "observation" : "proof";
    await observeExpectations(step, state, result, mark, dispatched && proved);
    const covered = observed(step, result.coverage);
    if (dispatched && proved && covered) phase = "assertion";
    result.ok = dispatched && proved && covered && result.assertions.every(check => check.ok);
    if (result.ok && step.checkpoint) {
      phase = "evidence";
      result.image = await captureImage(state);
      result.ok = Boolean(result.image && state.after?.page_map);
    }
  } catch (error) {
    result.driver_error = String(error?.message ?? error);
    if (started !== undefined) result.duration_ms ??= Math.ceil(performance.now() - started);
    state.report = await observation.snapshot(mark, context.signal?.aborted ? 0 : undefined);
    result.coverage = observationCoverage(state.report);
  }
  if (!result.ok && !context.signal?.aborted) {
    result.failure = await diagnose(state, result.assertions, { phase, outcome,
      receipt: result.receipt, driverError: result.driver_error,
      expectedProof: step.postcondition, duration_ms: result.duration_ms ?? null, screenshot: result.receipt?.label !== LABEL.SESSION_EXPIRED });
    result.failure_screenshot = result.failure.screenshot;
  }
  return result;
}

// The optional deadline retries observation only. Every sample starts at the
// original mark: an error or network request cannot disappear between polls.
async function observeExpectations(step, state, result, mark, ready) {
  const deadline = performance.now() + (step.within_ms ?? 0);
  const needsRequests = claimsRequests(step.expects);
  // When polling for UI state, don't spend the poll window waiting for
  // the very request that will make a loading indicator disappear.
  const pageDrainMs = step.within_ms ? 0 : LOADING_STATE_DRAIN_MS;
  for (;;) {
    state.context.signal?.throwIfAborted();
    // Request checks use the observer's default unless the step sets a budget.
    const left = step.within_ms ? Math.max(0, deadline - performance.now()) : undefined;
    const drainMs = needsRequests ? left : pageDrainMs;
    result.assertions = await evaluateWindow(step.expects, state, mark, { drainMs, checkpoint: Boolean(step.checkpoint) });
    if (state.after) result.observation_receipt = state.after.receipt;
    result.coverage = observationCoverage(state.report);
    const failures = result.assertions.filter(check => !check.ok);
    const remaining = deadline - performance.now();
    if (!ready || !observed(step, result.coverage) || !failures.length || remaining <= 0) return;
    if (failures.some(check => (check.details?.unavailable && !check.details.retryable)
      || ["no_console_errors", "no_failed_requests", "action_duration"].includes(check.kind))) return;
    // Leave room for another sample even in a short remaining window.
    await delay(Math.min(75, Math.max(5, remaining / 2)));
    if (performance.now() >= deadline) return;
  }
}

// A final page or a page paired with a request must reflect the completed
// requests. A step checking only a loading indicator can still read it early.
async function samplePage(state, live, { since, drainMs, readMap, settle }) {
  const deadline = performance.now() + (drainMs ?? REQUEST_DRAIN_MS);
  let before = settle ? await state.observation.snapshot(since, drainMs) : null;
  for (;;) {
    state.context.signal?.throwIfAborted();
    const count = before?.network.entries.length;
    if (readMap) state.after = await readState(state.client, state.sessionId, state.context);
    const results = await evaluateChecks(live, state);
    if (before && !observationCoverage(before).complete) {
      state.report = before;
      return results;
    }
    // Complete windows retain every request from the same mark. If another
    // arrived during a read, refresh the page without dispatching again.
    const remaining = before ? Math.max(0, deadline - performance.now()) : drainMs;
    state.report = await state.observation.snapshot(since, remaining);
    if (!before || !observationCoverage(state.report).complete) return results;
    const network = state.report.network;
    if (network.entries.length === count) return results;
    if (network.entries.length < count || performance.now() >= deadline) {
      state.report.network = { ...network, watched: false, reason: "network_changed_during_read" };
      return results;
    }
    before = state.report;
  }
}

async function evaluateWindow(checks, state, since, { steps = [], drainMs = undefined, checkpoint = false } = {}) {
  const live = checks.filter(check => PAGE_ASSERTION_KINDS.includes(check.kind));
  const readMap = checkpoint || needsMap(checks);
  const settle = (since === 0 || claimsRequests(checks)) && (readMap || live.length > 0);
  const pageResults = await samplePage(state, live, { since, drainMs, readMap, settle });
  for (const channel of ["console", "network"]) {
    // A step only passes with a gap when a request it made no claim about was running.
    const gaps = steps.flatMap((step, i) => step.coverage?.[channel]?.complete === false && !step.ok ? [i + 1] : []);
    if (gaps.length || state.startup?.[channel]?.complete === false) {
      state.report[channel] = { ...state.report[channel], watched: false,
        reason: state.report[channel].reason || state.startup?.[channel]?.reason || "incomplete_step", incomplete_steps: gaps };
    }
  }
  const evidence = checks.filter(check => !PAGE_ASSERTION_KINDS.includes(check.kind));
  const evidenceResults = await evaluateChecks(evidence, state);
  const results = new Map([...live.map((check, i) => [check, pageResults[i]]),
    ...evidence.map((check, i) => [check, evidenceResults[i]])]);
  return checks.map(check => results.get(check));
}

async function diagnose(run, checks, fields) {
  const readMap = !run.after?.page_map && fields.screenshot !== false && run.sessionId;
  if (readMap) {
    // A failed diagnostic must not replace the original error or expose transport details.
    run.after = await readState(run.client, run.sessionId, run.context).catch(() => null);
  }
  const failure = await captureFailure({ state: run, checks, ...fields });
  if (readMap && !run.after?.page_map) failure.page_map_unavailable = true;
  return failure;
}

function collectFailureRefs(refs, failure) {
  for (const artifact of [failure?.screenshot, failure?.details]) {
    if (artifact?.evidence_id || artifact?.ref) refs.push({ step_operation: "verify", ...artifact });
  }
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

function stepSummary(step) {
  return {
    kind: step.kind,
    ...(step.checkpoint && { checkpoint: step.checkpoint }),
    ...(step.kind === "action" && { action: summarizeAction(step.action) }),
    ...(step.kind === "command" && { command: summarizeCommandForTrace(step.command) }),
    receipt: null, assertions: [], failure_screenshot: null,
  };
}

function skippedStep(step, reason) {
  return { ...stepSummary(step), ok: null, skipped: true, skip_reason: reason };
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
function collectEvidenceRefs(refs, receipt) {
  const evidence = receipt?.evidence ?? {};
  for (const key of ["screenshot", "console_log", "network_log"]) {
    const artifact = evidence[key];
    if (artifact && (artifact.evidence_id || artifact.ref)) {
      refs.push({ step_operation: receipt.operation, kind: key, ...artifact });
    }
  }
}
