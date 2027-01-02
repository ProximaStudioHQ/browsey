import { domainToUnicode } from "node:url";

import {
  createInternalActionContext,
  getInternalActionContext,
} from "./internal-context.mjs";
import {
  createSafeTargetFacts,
  evaluateCallerProof,
  evaluateIntrinsicProof,
  parseBooleanProbe,
} from "./observation.mjs";
import { resolveActionTarget } from "./resolution.mjs";
import { redactEvidenceString, redactPublicUrl } from "../core/evidence.mjs";
import { isChallengeLabel, LABEL, LABELS } from "../core/labels.mjs";
import { PAGE_STATE_SIGNATURE_EXPRESSION } from "../core/page-state-signature.mjs";
import { createReceipt } from "../core/receipts.mjs";
import { renderedTextNormalizedExpression } from "../core/rendered-text.mjs";
import { selectorVisibilityExpression, visibilitySelector } from "../core/selector-visibility.mjs";
import { STATUS } from "../core/statuses.mjs";

const MIN_PROVIDER_TIMEOUT_MS = 1000;
const POLL_INTERVAL_MS = 100;
// A target that matches nothing is retried only for this bounded window (or
// the action deadline if sooner); a matched-but-not-actionable target keeps
// polling to the full deadline.
const TARGET_NOT_FOUND_GRACE_MS = 5000;
const TARGET_TEXT_LIMIT = 200;

const INTRINSIC_PROOF = Object.freeze({
  navigate: "navigation_observed",
  fill: "value_equals",
  select: "selected_value_equals",
  check: "checked",
  uncheck: "unchecked",
});

const DEFAULT_EFFECTS = Object.freeze([
  "navigation",
  "popup",
  "download",
  "dialog",
]);

/** @param {{ input?: object, provider?: string, context?: object }} [options] */
export function createQueuedActionTimeoutReceipt({ input, provider, context } = {}) {
  const summary = createActionSummary(input);
  return failureReceipt({
    input,
    provider,
    context,
    summary,
    label: LABEL.TIMEOUT,
    message: "The action deadline expired while waiting for the session.",
    retry_hint: "Retry the action; no browser mutation was attempted.",
    sensitive_values: collectSensitiveValues(input, context),
  });
}

/**
 * @param {{
 *   input?: object, provider?: string, capabilities?: object, observe?: Function,
 *   command?: Function, context?: object, deadline_at?: number, now?: () => number,
 *   delay?: (ms: number) => Promise<void>, recordPhase?: Function, beforeDispatch?: Function,
 * }} [options]
 */
export async function runActionTransaction({
  input,
  provider,
  capabilities,
  observe,
  command,
  context = {},
  deadline_at,
  now = Date.now,
  delay = defaultDelay,
  recordPhase = async () => {},
  beforeDispatch = null,
} = {}) {
  const summary = createActionSummary(input);
  const clock = createClock(now);
  const deadlineAt = Number.isFinite(deadline_at)
    ? deadline_at
    : clock() + Number(input?.timeout_ms ?? 0);
  const runtime = {
    input,
    provider: typeof provider === "string" && provider ? provider : "unknown",
    capabilities,
    observe,
    command,
    context,
    deadlineAt,
    clock,
    delay,
    recordPhase,
    beforeDispatch,
    summary,
    sensitiveValues: collectSensitiveValues(input, context),
    beforeState: null,
    afterState: null,
    resolvedRef: null,
    dispatchStarted: false,
  };

  if (!supportsAction(capabilities, input?.action?.type) ||
      typeof observe !== "function" || typeof command !== "function") {
    return terminate(runtime, {
      label: LABEL.UNSUPPORTED_CAPABILITY,
      message: "The active browser runtime cannot prove this typed action.",
      retry_hint: "Use a supported provider or the explicit run_command rail.",
    });
  }

  if (!canCall(runtime)) {
    return terminate(runtime, deadlineFailure("validation"));
  }

  if (input.action.type === "navigate") {
    const before = await observeState(runtime, "observation");
    if (!before.ok) return terminate(runtime, before.failure);
    runtime.beforeState = before.state;
    updateBefore(runtime, before.state, null);
  } else {
    const prepared = await acquireActionableTarget(runtime);
    if (!prepared.ok) return terminate(runtime, prepared.failure);
    runtime.beforeState = prepared.state;
    runtime.resolvedRef = prepared.resolution.ref;
    applyResolution(runtime.summary, prepared.resolution);
    updateBefore(runtime, prepared.state, prepared.element);

    const refreshed = await positionTargetBeforeDispatch(runtime);
    if (!refreshed.ok) return terminate(runtime, refreshed.failure);
    runtime.beforeState = refreshed.state;
    runtime.resolvedRef = refreshed.resolution.ref;
    applyResolution(runtime.summary, refreshed.resolution);
    updateBefore(runtime, refreshed.state, refreshed.element);

    if (
      ["check", "uncheck"].includes(input.action.type) &&
      refreshed.element.checked === (input.action.type === "check")
    ) {
      runtime.summary.execution.state = "not_needed";
    }
  }

  if (runtime.input.postcondition.kind === "page_changed") {
    const signature = await observePageSignature(runtime, runtime.beforeState);
    if (!signature.ok) return terminate(runtime, signature.failure);
    runtime.beforeState = signature.state;
  }

  if (runtime.summary.execution.state !== "not_needed") {
    await recordBeforeDispatch(runtime);
    const dispatched = await dispatchMutation(runtime);
    if (!dispatched.ok) return terminate(runtime, dispatched.failure);
  }

  return proveOutcome(runtime);
}

async function recordBeforeDispatch(runtime) {
  if (typeof runtime.beforeDispatch !== "function") return;
  try {
    await runtime.beforeDispatch({
      session_id: runtime.input.session_id,
      action: runtime.input.action,
    });
  } catch {
    // Capture-only structural metadata may be unavailable. The action retains
    // its own truth contract; later Recipe promotion will refuse missing data.
  }
}

async function acquireActionableTarget(runtime) {
  await setPhase(runtime, "resolution");
  let lastObservedFailure = null;
  const startedAt = runtime.clock();
  const notFoundGraceUntil = Math.min(startedAt + TARGET_NOT_FOUND_GRACE_MS, runtime.deadlineAt);

  while (canCall(runtime)) {
    const observed = await observeState(runtime, "resolution");
    if (!observed.ok) {
      if (observed.failure.human_required) return observed;
      if (isTerminalProviderFailure(observed.failure.label)) return observed;
      lastObservedFailure = observed.failure;
      if (!(await waitForPoll(runtime))) break;
      continue;
    }

    const resolved = resolveActionTarget(observed.state, runtime.input.action.target);
    if (!resolved.ok) {
      if (resolved.label === LABEL.TARGET_AMBIGUOUS ||
          resolved.label === LABEL.OBSERVATION_FAILED) {
        applyResolution(runtime.summary, resolved.resolution);
        return {
          ok: false,
          failure: resolutionFailure(resolved.label, resolved.candidates),
        };
      }
      applyResolution(runtime.summary, resolved.resolution);
      lastObservedFailure = resolutionFailure(resolved.label, resolved.candidates, {
        target: runtime.input.action.target,
        waited_ms: runtime.clock() - startedAt,
      });
      if (resolved.label === LABEL.TARGET_NOT_FOUND && runtime.clock() >= notFoundGraceUntil) {
        return { ok: false, failure: lastObservedFailure };
      }
      if (!(await waitForPoll(runtime))) break;
      continue;
    }

    applyResolution(runtime.summary, resolved.resolution);
    await setPhase(runtime, "actionability");
    const actionable = await observeActionability(
      runtime,
      observed.state,
      resolved.element,
      { checked: ["check", "uncheck"].includes(runtime.input.action.type) },
    );
    if (!actionable.ok) {
      if (actionable.failure.label !== LABEL.TARGET_NOT_ACTIONABLE) return actionable;
      lastObservedFailure = actionable.failure;
      if (!(await waitForPoll(runtime))) break;
      await setPhase(runtime, "resolution");
      continue;
    }

    return {
      ok: true,
      state: actionable.state,
      element: actionable.element,
      resolution: resolved.resolution,
    };
  }

  return {
    ok: false,
    failure: lastObservedFailure ?? deadlineFailure(runtime.summary.phase),
  };
}

async function scrollTargetIntoView(runtime) {
  await setPhase(runtime, "actionability");
  return runInternalCommand(
    runtime,
    ["scrollintoview", `@${normalizeRef(runtime.resolvedRef)}`],
    "observation",
  );
}

async function positionTargetBeforeDispatch(runtime) {
  const initialRef = runtime.resolvedRef;
  const positioned = await scrollTargetIntoView(runtime);
  if (!positioned.ok) return positioned;

  const refreshed = await refreshBeforeDispatch(runtime);
  if (!refreshed.ok) return refreshed;
  if (normalizeRef(refreshed.resolution.ref) === normalizeRef(initialRef)) {
    return refreshed;
  }

  runtime.beforeState = refreshed.state;
  runtime.resolvedRef = refreshed.resolution.ref;
  applyResolution(runtime.summary, refreshed.resolution);
  updateBefore(runtime, refreshed.state, refreshed.element);

  const recoveredPosition = await scrollTargetIntoView(runtime);
  if (!recoveredPosition.ok) return recoveredPosition;

  const stabilized = await refreshBeforeDispatch(runtime);
  if (!stabilized.ok) return stabilized;
  if (
    normalizeRef(stabilized.resolution.ref) !==
    normalizeRef(runtime.resolvedRef)
  ) {
    applyResolution(runtime.summary, stabilized.resolution);
    return {
      ok: false,
      failure: {
        label: LABEL.PAGE_DRIFTED,
        phase: "dispatch",
        message: "The target changed repeatedly while Browsey positioned it before dispatch.",
        retry_hint: "Re-observe the page before retrying.",
      },
    };
  }

  return {
    ...stabilized,
    resolution: {
      ...stabilized.resolution,
      strategy: "semantic_recovery",
      re_resolved: true,
    },
  };
}

async function refreshBeforeDispatch(runtime) {
  if (!canCall(runtime)) {
    return { ok: false, failure: deadlineFailure("dispatch") };
  }

  const observed = await observeState(runtime, "dispatch");
  if (!observed.ok) return observed;
  const resolved = resolveActionTarget(observed.state, runtime.input.action.target);
  if (!resolved.ok) {
    applyResolution(runtime.summary, resolved.resolution);
    return {
      ok: false,
      failure: {
        label: resolved.label === LABEL.OBSERVATION_FAILED
          ? LABEL.OBSERVATION_FAILED
          : LABEL.PAGE_DRIFTED,
        phase: "dispatch",
        message: resolved.label === LABEL.OBSERVATION_FAILED
          ? "Browsey could not completely observe the target before dispatch."
          : "The target changed before Browsey could dispatch the action.",
        retry_hint: "Re-observe the page before retrying.",
      },
    };
  }

  const actionable = await observeActionability(
    runtime,
    observed.state,
    resolved.element,
    { checked: ["check", "uncheck"].includes(runtime.input.action.type) },
  );
  if (!actionable.ok) return actionable;

  const resolution = resolved.resolution.ref !== runtime.resolvedRef
    ? {
        ...resolved.resolution,
        strategy: "semantic_recovery",
        re_resolved: true,
      }
    : resolved.resolution;
  return {
    ok: true,
    state: actionable.state,
    element: actionable.element,
    resolution,
  };
}

async function observeActionability(runtime, state, element, options = {}) {
  await setPhase(runtime, "actionability");
  const facts = {};
  for (const field of ["visible", "enabled", ...(options.checked ? ["checked"] : [])]) {
    const probe = await booleanProbe(runtime, element.ref, field);
    if (!probe.ok) return probe;
    facts[field] = probe.value;
  }

  const enriched = enrichElementState(state, element.ref, facts);
  const enrichedElement = enriched.elements.find(
    (candidate) => normalizeRef(candidate.ref) === normalizeRef(element.ref),
  );
  if (!enrichedElement) {
    return {
      ok: false,
      failure: observationFailure("actionability"),
    };
  }
  if (!facts.visible || !facts.enabled) {
    return {
      ok: false,
      failure: {
        label: LABEL.TARGET_NOT_ACTIONABLE,
        phase: "actionability",
        message: "The target was observed but is not visible and enabled.",
        retry_hint: "Retry only after the page state changes.",
      },
    };
  }
  return { ok: true, state: enriched, element: enrichedElement };
}

async function booleanProbe(runtime, ref, field) {
  const result = await runInternalCommand(
    runtime,
    ["is", field, `@${normalizeRef(ref)}`],
    "observation",
  );
  if (!result.ok) return result;
  const parsed = parseBooleanProbe(result.receipt?.output ?? result.receipt);
  if (!parsed.observed) {
    return { ok: false, failure: observationFailure(runtime.summary.phase) };
  }
  return { ok: true, value: parsed.value };
}

async function valueProbe(runtime, ref) {
  const result = await runInternalCommand(
    runtime,
    ["get", "value", `@${normalizeRef(ref)}`],
    "observation",
  );
  if (!result.ok) return result;
  const parsed = parseStringProbe(result.receipt?.output ?? result.receipt);
  return parsed.observed
    ? { ok: true, value: parsed.value }
    : { ok: false, failure: observationFailure("observation") };
}

async function dispatchMutation(runtime) {
  await setPhase(runtime, "dispatch");
  if (!canCall(runtime)) {
    return { ok: false, failure: deadlineFailure("dispatch") };
  }

  const argv = lowerAction(runtime.input.action, runtime.resolvedRef);
  runtime.dispatchStarted = true;
  let receipt;
  try {
    const result = await runInternalCommand(runtime, argv, "dispatch", {
      mutation: true,
    });
    if (!result.ok) return result;
    receipt = result.receipt;
  } catch {
    runtime.summary.execution.state = "uncertain";
    return {
      ok: false,
      failure: {
        label: LABEL.PROVIDER_FAILED,
        phase: "dispatch",
        message: "The provider failed after mutation dispatch began.",
        retry_hint: null,
      },
    };
  }

  if (isChallengeReceipt(receipt)) {
    runtime.summary.execution.state = "uncertain";
    return {
      ok: false,
      failure: challengeFailure(receipt, "challenge"),
    };
  }
  if (!receipt?.ok) {
    const knownNotStarted = attestsMutationNotStarted(receipt);
    runtime.summary.execution.state = knownNotStarted ? "failed" : "uncertain";
    return {
      ok: false,
      failure: {
        label: safeLabel(receipt?.label, LABEL.ACTION_FAILED),
        phase: "dispatch",
        message: knownNotStarted
          ? "The provider rejected the action before mutation began."
          : "The action may have occurred, but completion could not be confirmed.",
        retry_hint: knownNotStarted ? safeRetryHint(receipt?.retry_hint) : null,
      },
    };
  }

  runtime.summary.execution.state = "completed";
  return { ok: true };
}

async function proveOutcome(runtime) {
  let lastEvaluation = null;
  let lastFailure = null;
  const selector = visibilitySelector(runtime.input.postcondition);
  let reuseBefore = runtime.summary.execution.state === "not_needed";

  while (reuseBefore || canCall(runtime)) {
    await setPhase(runtime, "observation");
    let state;
    if (reuseBefore) {
      reuseBefore = false;
      state = runtime.beforeState;
    } else {
      const observed = await observeState(runtime, "observation");
      if (!observed.ok) {
        if (isChallengeReceipt(observed.receipt)) {
          return terminate(runtime, challengeFailure(observed.receipt, "challenge"));
        }
        lastFailure = observed.failure;
        if (isTerminalProviderFailure(observed.failure.label)) {
          return terminate(runtime, observed.failure);
        }
        if (!(await waitForPoll(runtime))) break;
        continue;
      }
      state = observed.state;
    }

    if (runtime.resolvedRef && ["fill", "select"].includes(runtime.input.action.type)) {
      const value = await valueProbe(runtime, runtime.resolvedRef);
      if (!value.ok) {
        lastFailure = value.failure;
        if (value.failure.human_required) return terminate(runtime, value.failure);
        if (isTerminalProviderFailure(value.failure.label)) return terminate(runtime, value.failure);
        if (!(await waitForPoll(runtime))) break;
        continue;
      }
      state = enrichElementState(state, runtime.resolvedRef, { value: value.value });
    }
    if (runtime.resolvedRef && ["check", "uncheck"].includes(runtime.input.action.type)) {
      const checked = await booleanProbe(runtime, runtime.resolvedRef, "checked");
      if (!checked.ok) {
        lastFailure = checked.failure;
        if (checked.failure.human_required) return terminate(runtime, checked.failure);
        if (isTerminalProviderFailure(checked.failure.label)) return terminate(runtime, checked.failure);
        if (!(await waitForPoll(runtime))) break;
        continue;
      }
      state = enrichElementState(state, runtime.resolvedRef, { checked: checked.value });
    }

    if (runtime.input.postcondition.kind === "page_changed") {
      const signature = await observePageSignature(runtime, state);
      if (!signature.ok) {
        lastFailure = signature.failure;
        if (isTerminalProviderFailure(signature.failure.label)) {
          return terminate(runtime, signature.failure);
        }
        if (!(await waitForPoll(runtime))) break;
        continue;
      }
      state = signature.state;
    }

    if (selector !== null) {
      const result = await runInternalCommand(runtime, ["eval", selectorVisibilityExpression(selector)], "observation");
      if (!result.ok) return terminate(runtime, result.failure);
      const visible = parseBooleanProbe(result.receipt.output);
      if (!visible.observed) return terminate(runtime, observationFailure("observation"));
      state = { ...state, selectorVisible: visible.value };
    }

    runtime.afterState = state;
    updateAfter(runtime, state);
    updateEffects(runtime);
    await setPhase(runtime, "proof");
    lastEvaluation = evaluateProofPlan(runtime, state);
    applyProofEvaluation(runtime.summary, lastEvaluation);
    const supplemented = await supplementCallerProof(runtime, lastEvaluation);
    if (!supplemented.ok) {
      lastFailure = supplemented.failure;
      if (supplemented.failure.human_required) {
        return terminate(runtime, supplemented.failure);
      }
      if (isTerminalProviderFailure(supplemented.failure.label)) {
        return terminate(runtime, supplemented.failure);
      }
      if (!(await waitForPoll(runtime))) break;
      continue;
    }
    lastEvaluation = supplemented.evaluation;
    applyProofEvaluation(runtime.summary, lastEvaluation);
    if (lastEvaluation.every((item) => item.result.state === "passed")) {
      if (deadlineReached(runtime)) {
        return terminate(runtime, deadlineFailure("proof"));
      }
      await setPhase(runtime, "complete");
      if (deadlineReached(runtime)) {
        return terminate(runtime, deadlineFailure("proof"));
      }
      runtime.summary.proof.passed = true;
      return successReceipt(runtime);
    }

    if (!(await waitForPoll(runtime))) break;
  }

  if (lastEvaluation?.some((item) => item.result.state === "mismatch")) {
    runtime.summary.proof.passed = false;
    return terminate(runtime, {
      label: LABEL.POSTCONDITION_FAILED,
      phase: "proof",
      message: "The required observed outcome did not match before the deadline.",
      retry_hint: null,
    });
  }
  if (lastFailure?.label === LABEL.TIMEOUT) {
    return terminate(runtime, lastFailure);
  }
  if (lastEvaluation?.some((item) => item.result.state === "unobservable")) {
    runtime.summary.proof.passed = null;
    return terminate(runtime, observationFailure("observation"));
  }
  return terminate(runtime, lastFailure ?? deadlineFailure(runtime.summary.phase));
}

async function supplementCallerProof(runtime, evaluation) {
  const callerIndex = evaluation.findIndex((item) => (
    item.source === "caller" &&
    item.kind === "text_visible" &&
    item.result.state !== "passed"
  ));
  if (callerIndex < 0) return { ok: true, evaluation };

  // innerText omits accessible names. Prove an exact name against a
  // freshly observed ref and ask the provider whether that ref is visible.
  // A stale, hidden or ambiguous name supplies no proof.
  const state = runtime.afterState;
  const normalize = text => text?.trim().replace(/\s+/g, " ").toLowerCase();
  const expected = normalize(runtime.input.postcondition.text);
  const named = state.elements.filter(element => normalize(element.label) === expected);
  if (state.enumeration_complete && !state.truncated && named.length === 1 && named[0].ref) {
    const visible = await booleanProbe(runtime, named[0].ref, "visible");
    if (!visible.ok) return visible;
    if (visible.value) {
      const next = evaluation.slice();
      next[callerIndex] = { ...next[callerIndex], result: { state: "passed", details: { matched: true } } };
      return { ok: true, evaluation: next };
    }
  }

  const attested = await runInternalCommand(
    runtime,
    ["eval", renderedTextNormalizedExpression(runtime.input.postcondition.text)],
    "observation",
  );
  if (!attested.ok) {
    if (
      attested.failure?.human_required ||
      attested.failure?.label === LABEL.TIMEOUT ||
      isTerminalProviderFailure(attested.failure?.label)
    ) {
      return attested;
    }
    return { ok: true, evaluation };
  }

  const rendered = parseBooleanProbe(attested.receipt?.output ?? attested.receipt);
  if (!rendered.observed) {
    return { ok: false, failure: observationFailure("proof") };
  }

  const next = evaluation.slice();
  next[callerIndex] = {
    ...next[callerIndex],
    result: rendered.value
      ? { state: "passed", details: { matched: true } }
      : { state: "mismatch", details: { matched: false } },
  };
  return { ok: true, evaluation: next };
}

function evaluateProofPlan(runtime, afterState) {
  const results = [];
  const intrinsic = INTRINSIC_PROOF[runtime.input.action.type];
  if (intrinsic) {
    results.push({
      source: "intrinsic",
      kind: intrinsic,
      result: evaluateIntrinsicProof(
        intrinsicProofInput(runtime, intrinsic),
        afterState,
      ),
    });
  }
  if (runtime.input.postcondition?.kind !== "none") {
    results.push({
      source: "caller",
      kind: runtime.input.postcondition.kind,
      result: evaluateCallerProof(runtime.input.postcondition, {
        before: runtime.beforeState,
        after: afterState,
      }),
    });
  }
  return results;
}

function intrinsicProofInput(runtime, kind) {
  if (kind === "navigation_observed") {
    return {
      kind,
      dispatch_completed: runtime.summary.execution.state === "completed",
    };
  }
  if (kind === "value_equals" || kind === "selected_value_equals") {
    return {
      kind,
      ref: runtime.resolvedRef,
      value: runtime.input.action.value,
    };
  }
  return { kind, ref: runtime.resolvedRef };
}

async function observeState(runtime, phase) {
  await setPhase(runtime, phase);
  const timeoutMs = remainingMs(runtime);
  if (timeoutMs < MIN_PROVIDER_TIMEOUT_MS) {
    return { ok: false, failure: deadlineFailure(phase) };
  }
  const internalContext = createInternalActionContext(runtime.context, {
    mode: "observation",
    sensitive_values: runtime.sensitiveValues,
  });
  let receipt;
  try {
    receipt = await runtime.observe(
      { session_id: runtime.input.session_id, timeout_ms: timeoutMs },
      internalContext,
    );
  } catch {
    return { ok: false, failure: providerFailure(phase) };
  }
  // The private observation envelope carries a challenge only as its label.
  if (isChallengeReceipt(receipt) || (receipt?.ok === false && isChallengeLabel(receipt.label))) {
    return {
      ok: false,
      receipt,
      failure: challengeFailure(receipt, "challenge"),
    };
  }
  if (
    !receipt?.ok &&
    isTerminalProviderFailure(
      safeLabel(receipt?.label, LABEL.OBSERVATION_FAILED),
    )
  ) {
    return {
      ok: false,
      receipt,
      failure: {
        label: receipt.label,
        phase,
        message: "Browsey could not observe the browser state required for this action.",
        retry_hint: null,
      },
    };
  }
  if (deadlineReached(runtime)) {
    return { ok: false, receipt, failure: deadlineFailure(phase) };
  }
  if (!receipt?.ok || !isPlainObject(receipt.state)) {
    return {
      ok: false,
      receipt,
      failure: {
        label: safeLabel(receipt?.label, LABEL.OBSERVATION_FAILED),
        phase,
        message: "Browsey could not observe the browser state required for this action.",
        retry_hint: null,
      },
    };
  }
  return { ok: true, state: receipt.state, receipt };
}

async function runInternalCommand(runtime, argv, mode, options = {}) {
  const timeoutMs = remainingMs(runtime);
  if (timeoutMs < MIN_PROVIDER_TIMEOUT_MS) {
    if (options.mutation) runtime.summary.execution.state = "not_attempted";
    return { ok: false, failure: deadlineFailure(runtime.summary.phase) };
  }
  const internalContext = createInternalActionContext(runtime.context, {
    mode,
    ...(mode === "dispatch" && argv[0] === "click" && { click_target: runtime.summary.before?.target }),
    sensitive_values: runtime.sensitiveValues,
  });
  let receipt;
  try {
    receipt = await runtime.command(
      {
        session_id: runtime.input.session_id,
        command: argv,
        postcondition: { kind: "none" },
        timeout_ms: timeoutMs,
        metadata: {},
      },
      internalContext,
    );
  } catch {
    if (options.mutation) {
      runtime.summary.execution.state = "uncertain";
      return {
        ok: false,
        failure: {
          label: LABEL.PROVIDER_FAILED,
          phase: "dispatch",
          message: "The provider failed after mutation dispatch began.",
          retry_hint: null,
        },
      };
    }
    return { ok: false, failure: providerFailure(runtime.summary.phase) };
  }
  if (isChallengeReceipt(receipt)) {
    if (options.mutation) {
      runtime.summary.execution.state = attestsMutationNotStarted(receipt)
        ? "failed"
        : "uncertain";
    }
    return {
      ok: false,
      receipt,
      failure: challengeFailure(receipt, "challenge"),
    };
  }
  if (
    mode === "observation" &&
    !receipt?.ok &&
    isTerminalProviderFailure(
      safeLabel(receipt?.label, LABEL.OBSERVATION_FAILED),
    )
  ) {
    return {
      ok: false,
      receipt,
      failure: {
        label: receipt.label,
        phase: runtime.summary.phase,
        message: "A required read-only browser observation failed.",
        retry_hint: null,
      },
    };
  }
  if (mode === "observation" && deadlineReached(runtime)) {
    return {
      ok: false,
      receipt,
      failure: deadlineFailure(runtime.summary.phase),
    };
  }
  if (!receipt?.ok) {
    if (options.mutation) {
      const knownNotStarted = attestsMutationNotStarted(receipt);
      runtime.summary.execution.state = knownNotStarted ? "failed" : "uncertain";
      return {
        ok: false,
        receipt,
        failure: {
          label: safeLabel(receipt?.label, LABEL.ACTION_FAILED),
          phase: "dispatch",
          message: knownNotStarted
            ? "The provider rejected the action before mutation began."
            : "The action may have occurred, but completion could not be confirmed.",
          retry_hint: knownNotStarted ? safeRetryHint(receipt?.retry_hint) : null,
        },
      };
    }
    return {
      ok: false,
      receipt,
      failure: {
        label: safeLabel(receipt?.label, LABEL.OBSERVATION_FAILED),
        phase: runtime.summary.phase,
        message: "A required read-only browser observation failed.",
        retry_hint: null,
      },
    };
  }
  return { ok: true, receipt };
}

async function observePageSignature(runtime, state) {
  const result = await runInternalCommand(
    runtime,
    ["eval", PAGE_STATE_SIGNATURE_EXPRESSION],
    "observation",
  );
  if (!result.ok) return result;
  const parsed = parseStringProbe(result.receipt?.output ?? result.receipt);
  const signature = parsed.observed ? normalizePageSignature(parsed.value) : null;
  if (signature === null) {
    return { ok: false, failure: observationFailure(runtime.summary.phase) };
  }
  return { ok: true, state: { ...state, page_signature: signature } };
}

function normalizePageSignature(value) {
  const candidate = String(value).trim();
  if (/^v1:\d+:[0-9a-f]+$/i.test(candidate)) return candidate;
  try {
    const decoded = JSON.parse(candidate);
    return typeof decoded === "string" && /^v1:\d+:[0-9a-f]+$/i.test(decoded)
      ? decoded
      : null;
  } catch {
    return null;
  }
}

function createActionSummary(input) {
  return {
    schema_version: 1,
    type: input?.action?.type ?? null,
    target: input?.action?.type === "navigate"
      ? null
      : safeRequestedTarget(input?.action?.target),
    phase: "validation",
    execution: { state: "not_attempted" },
    resolution: {
      strategy: "not_applicable",
      match_count: null,
      ref: null,
      re_resolved: false,
    },
    proof: {
      passed: null,
      items: createProofPlan(input),
    },
    effects: Object.fromEntries(
      DEFAULT_EFFECTS.map((effect) => [effect, { state: "not_observed" }]),
    ),
    before: emptyObservationSummary(),
    after: emptyObservationSummary(),
  };
}

function createProofPlan(input) {
  const items = [];
  const intrinsic = INTRINSIC_PROOF[input?.action?.type];
  if (intrinsic) items.push({ source: "intrinsic", kind: intrinsic, passed: null });
  if (input?.postcondition?.kind && input.postcondition.kind !== "none") {
    items.push({ source: "caller", kind: input.postcondition.kind, passed: null });
  }
  return items;
}

function applyProofEvaluation(summary, evaluation) {
  summary.proof.items = evaluation.map(({ source, kind, result }) => ({
    source,
    kind,
    passed: result.state === "passed" ? true : result.state === "mismatch" ? false : null,
    ...(safeProofDetails(result.details) ? { details: safeProofDetails(result.details) } : {}),
  }));
  summary.proof.passed = evaluation.every((item) => item.result.state === "passed")
    ? true
    : evaluation.some((item) => item.result.state === "mismatch")
      ? false
      : null;
}

function updateBefore(runtime, state, element) {
  runtime.summary.before = observationSummary(state, element);
}

function updateAfter(runtime, state) {
  const element = findElementByRef(state, runtime.resolvedRef);
  runtime.summary.after = observationSummary(state, element);
}

function observationSummary(state, element) {
  return {
    current_url: observedPublicUrl(state),
    target: element ? createSafeTargetFacts(element) : null,
    evidence_refs: [],
  };
}

function emptyObservationSummary() {
  return { current_url: null, target: null, evidence_refs: [] };
}

function updateEffects(runtime) {
  const beforeUrl = observedPublicUrl(runtime.beforeState);
  const afterUrl = observedPublicUrl(runtime.afterState);
  const navigateCompleted = runtime.input.action.type === "navigate" &&
    runtime.summary.execution.state === "completed" && afterUrl;
  if (navigateCompleted || (beforeUrl && afterUrl && beforeUrl !== afterUrl)) {
    runtime.summary.effects.navigation = {
      state: "observed",
      ...(beforeUrl ? { from_url: beforeUrl } : {}),
      to_url: afterUrl,
    };
  } else {
    runtime.summary.effects.navigation = { state: "not_observed" };
  }
}

function applyResolution(summary, resolution = {}) {
  summary.resolution = {
    strategy: ["not_applicable", "ref_guarded", "semantic", "semantic_recovery"]
      .includes(resolution.strategy)
      ? resolution.strategy
      : "not_applicable",
    match_count: Number.isInteger(resolution.match_count) && resolution.match_count >= 0
      ? resolution.match_count
      : null,
    ref: normalizeRef(resolution.ref),
    re_resolved: resolution.re_resolved === true,
  };
}

async function setPhase(runtime, phase) {
  if (runtime.summary.phase === phase) return;
  runtime.summary.phase = phase;
  await runtime.recordPhase(phase);
}

async function waitForPoll(runtime) {
  const remaining = remainingMs(runtime);
  if (remaining < MIN_PROVIDER_TIMEOUT_MS + 1) return false;
  const wait = Math.min(POLL_INTERVAL_MS, remaining - MIN_PROVIDER_TIMEOUT_MS);
  if (wait <= 0) return false;
  await runtime.delay(wait);
  return canCall(runtime);
}

function terminate(runtime, failure) {
  if (failure.phase) runtime.summary.phase = failure.phase;
  return failureReceipt({
    input: runtime.input,
    provider: runtime.provider,
    context: runtime.context,
    summary: runtime.summary,
    sensitive_values: runtime.sensitiveValues,
    ...failure,
  });
}

function successReceipt(runtime) {
  const receipt = createReceipt(
    {
      operation: "run_action",
      ok: true,
      session_id: runtime.input.session_id,
      provider: runtime.provider,
      status: STATUS.SUCCEEDED,
      label: LABEL.TASK_SUCCEEDED,
      current_url: runtime.summary.after.current_url,
      action: runtime.summary,
      evidence: {},
      challenge: null,
      retry_hint: null,
      human_required: false,
      error: null,
    },
    runtime.context,
  );
  return scrubPublicTransaction(receipt, runtime.sensitiveValues);
}

function failureReceipt({
  input,
  provider,
  context,
  summary,
  label,
  message,
  retry_hint = null,
  challenge = null,
  human_required = false,
  status = undefined,
  sensitive_values = [],
}) {
  const safeChallenge = challenge ? sanitizeChallenge(challenge, label) : null;
  const blocked = human_required || Boolean(safeChallenge);
  const receipt = createReceipt(
    {
      operation: "run_action",
      ok: false,
      session_id: input?.session_id ?? null,
      provider: provider ?? "unknown",
      status: status ?? (blocked ? STATUS.BLOCKED : STATUS.FAILED),
      label: safeLabel(label, LABEL.ACTION_FAILED),
      current_url: summary?.after?.current_url ?? summary?.before?.current_url ?? null,
      action: summary,
      evidence: {},
      challenge: safeChallenge,
      retry_hint: summary?.execution?.state === "uncertain"
        ? null
        : safeRetryHint(retry_hint),
      human_required: blocked,
      error: blocked
        ? null
        : {
            label: safeLabel(label, LABEL.ACTION_FAILED),
            message: redactEvidenceString(String(message ?? "The browser action failed.")).slice(0, 300),
          },
    },
    context,
  );
  return scrubPublicTransaction(receipt, sensitive_values);
}

function resolutionFailure(label, candidates = [], waited = null) {
  const messages = {
    [LABEL.TARGET_NOT_FOUND]: waited
      ? `No element matched ${describeTarget(waited.target)} within ${(waited.waited_ms / 1000).toFixed(1)} s.`
      : "Browsey could not find the requested target.",
    [LABEL.TARGET_AMBIGUOUS]: "The requested target matched more than one element.",
    [LABEL.OBSERVATION_FAILED]: "Browsey could not completely enumerate action targets.",
  };
  return {
    label,
    phase: "resolution",
    message: messages[label] ?? "Target resolution failed.",
    retry_hint: label === LABEL.TARGET_AMBIGUOUS
      ? "Refine the target role and accessible name."
      : label === LABEL.TARGET_NOT_FOUND
        ? "Re-observe the page before retrying."
        : null,
    candidates: sanitizeCandidates(candidates),
  };
}

function describeTarget(target) {
  const parts = [];
  if (typeof target?.ref === "string") parts.push(`ref @${normalizeRef(target.ref) ?? target.ref}`);
  if (typeof target?.role === "string") parts.push(`role ${target.role}`);
  if (typeof target?.name === "string") parts.push(`name "${target.name}"`);
  return parts.length > 0 ? parts.join(", ") : "the requested target";
}

function observationFailure(phase) {
  return {
    label: LABEL.OBSERVATION_FAILED,
    phase,
    message: "Browsey could not observe the state required to prove the action.",
    retry_hint: null,
  };
}

function providerFailure(phase) {
  return {
    label: LABEL.PROVIDER_FAILED,
    phase,
    message: "The provider failed during browser observation.",
    retry_hint: null,
  };
}

function deadlineFailure(phase) {
  return {
    label: LABEL.TIMEOUT,
    phase,
    message: "The total action deadline expired.",
    retry_hint: null,
  };
}

function challengeFailure(receipt, phase) {
  return {
    label: safeLabel(receipt?.label, LABEL.HUMAN_REQUIRED),
    phase,
    message: "The browser requires human attention before it can continue.",
    challenge: receipt?.challenge ?? {
      label: safeLabel(receipt?.label, LABEL.HUMAN_REQUIRED),
      description: typeof receipt?.message === "string"
        ? receipt.message
        : "Human attention is required.",
    },
    human_required: true,
    status: STATUS.BLOCKED,
    retry_hint: safeRetryHint(receipt?.retry_hint),
  };
}

function lowerAction(action, resolvedRef) {
  switch (action.type) {
    case "navigate": return ["open", action.url];
    case "click": return ["click", `@${resolvedRef}`];
    case "fill": return ["fill", `@${resolvedRef}`, action.value];
    case "select": return ["select", `@${resolvedRef}`, action.value];
    case "check": return ["check", `@${resolvedRef}`];
    case "uncheck": return ["uncheck", `@${resolvedRef}`];
    default: throw new TypeError("Unsupported typed action.");
  }
}

function enrichElementState(state, ref, facts) {
  const normalizedRef = normalizeRef(ref);
  return {
    ...state,
    elements: Array.isArray(state?.elements)
      ? state.elements.map((element) => {
          if (normalizeRef(element?.ref) !== normalizedRef) return element;
          const observed = { ...(isPlainObject(element.observed) ? element.observed : {}) };
          for (const field of Object.keys(facts)) observed[field] = true;
          return { ...element, ...facts, observed };
        })
      : [],
  };
}

function findElementByRef(state, ref) {
  const normalized = normalizeRef(ref);
  if (!normalized || !Array.isArray(state?.elements)) return null;
  const matches = state.elements.filter(
    (element) => normalizeRef(element?.ref) === normalized,
  );
  return matches.length === 1 ? matches[0] : null;
}

function parseStringProbe(output) {
  const candidate = findStringProbe(output);
  if (candidate === null) return { observed: false, value: null };
  return { observed: true, value: candidate.replace(/\r?\n$/, "") };
}

function findStringProbe(value, depth = 0, seen = new Set()) {
  if (depth > 5) return null;
  if (typeof value === "string") {
    if (depth > 0) return value;
    try {
      const parsed = JSON.parse(value);
      const nested = findStringProbe(parsed, depth + 1, seen);
      return nested ?? value;
    } catch {
      return value;
    }
  }
  if (!isPlainObject(value) || seen.has(value)) return null;
  if (value.ok === false || value.success === false || value.killed === true ||
      (Object.hasOwn(value, "exit_code") && value.exit_code !== 0)) return null;
  seen.add(value);
  for (const key of ["value", "result", "stdout", "data", "output"]) {
    if (!Object.hasOwn(value, key)) continue;
    const found = findStringProbe(value[key], depth + 1, seen);
    if (found !== null) return found;
  }
  return null;
}

function safeRequestedTarget(target) {
  return {
    ref: normalizeRef(target?.ref),
    role: safeText(target?.role, TARGET_TEXT_LIMIT),
    name: safeText(target?.name, TARGET_TEXT_LIMIT),
    exact: target?.exact !== false,
  };
}

function safeText(value, limit) {
  if (typeof value !== "string") return null;
  return redactEvidenceString(value.replace(/\s+/g, " ").trim()).slice(0, limit);
}

function observedPublicUrl(state) {
  return state?.url_observed === true && typeof state.url === "string" && state.url !== ""
    ? redactPublicUrl(state.url)
    : null;
}

function safeProofDetails(details) {
  if (!isPlainObject(details)) return null;
  const safe = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === "boolean" || value === null) safe[key] = value;
    else if (key === "reason" && typeof value === "string") {
      safe[key] = redactEvidenceString(value).slice(0, 100);
    }
  }
  return Object.keys(safe).length > 0 ? safe : null;
}

function sanitizeChallenge(challenge, fallbackLabel) {
  return {
    label: safeLabel(challenge?.label, safeLabel(fallbackLabel, LABEL.HUMAN_REQUIRED)),
    description: redactEvidenceString(
      String(challenge?.description ?? "Human attention is required."),
    ).slice(0, 300),
  };
}

function sanitizeCandidates(candidates) {
  return Array.isArray(candidates)
    ? candidates.slice(0, 5).map((candidate) => ({
        ref: safeText(candidate?.ref, 128),
        role: safeText(candidate?.role, 64),
        name: safeText(candidate?.name, TARGET_TEXT_LIMIT),
      }))
    : [];
}

// A typed value counts as secret unless the caller says `secret: false` (#91).
function collectSensitiveValues(input, context = {}) {
  const ordinary = input?.action?.secret === false ? input.action.value : null;
  return [
    ...[
      input?.action?.value,
      input?.postcondition?.value,
      input?.postcondition?.text,
      input?.postcondition?.url,
    ].filter((value) => value !== ordinary),
    ...(getInternalActionContext(context)?.sensitive_values ?? []),
  ]
    .filter((value) => typeof value === "string" && value !== "");
}

function scrubPublicTransaction(value, sensitiveValues) {
  if (!Array.isArray(sensitiveValues) || sensitiveValues.length === 0) return value;
  const variants = [
    ...new Set(sensitiveValues.flatMap((secret) => sensitiveVariants(secret))),
  ].filter(Boolean);
  if (!isPlainObject(value) || variants.length === 0) return value;

  return {
    ...value,
    current_url: scrubPublicUrlString(value.current_url, sensitiveValues, variants),
    retry_hint: scrubPublicString(value.retry_hint, variants, sensitiveValues),
    challenge: scrubPublicChallenge(value.challenge, variants, sensitiveValues),
    error: scrubPublicError(value.error, variants, sensitiveValues),
    action: scrubPublicAction(value.action, sensitiveValues, variants),
  };
}

function scrubPublicAction(action, sensitiveValues, variants) {
  if (!isPlainObject(action)) return action;
  return {
    ...action,
    target: scrubPublicTarget(action.target, variants, sensitiveValues),
    resolution: isPlainObject(action.resolution)
      ? {
          ...action.resolution,
          ref: scrubPublicString(
            action.resolution.ref,
            variants,
            sensitiveValues,
          ),
        }
      : action.resolution,
    effects: scrubPublicEffects(action.effects, sensitiveValues, variants),
    before: scrubPublicObservation(action.before, sensitiveValues, variants),
    after: scrubPublicObservation(action.after, sensitiveValues, variants),
  };
}

function scrubPublicObservation(observation, sensitiveValues, variants) {
  if (!isPlainObject(observation)) return observation;
  return {
    ...observation,
    current_url: scrubPublicUrlString(
      observation.current_url,
      sensitiveValues,
      variants,
    ),
    target: scrubPublicTarget(observation.target, variants, sensitiveValues),
  };
}

function scrubPublicTarget(target, variants, sensitiveValues) {
  if (!isPlainObject(target)) return target;
  return {
    ...target,
    ref: scrubPublicString(target.ref, variants, sensitiveValues),
    name: scrubPublicString(target.name, variants, sensitiveValues),
  };
}

function scrubPublicEffects(effects, sensitiveValues, variants) {
  if (!isPlainObject(effects)) return effects;
  const navigation = effects.navigation;
  return {
    ...effects,
    navigation: isPlainObject(navigation)
      ? {
          ...navigation,
          ...(Object.hasOwn(navigation, "from_url")
            ? {
                from_url: scrubPublicUrlString(
                  navigation.from_url,
                  sensitiveValues,
                  variants,
                ),
              }
            : {}),
          ...(Object.hasOwn(navigation, "to_url")
            ? {
                to_url: scrubPublicUrlString(
                  navigation.to_url,
                  sensitiveValues,
                  variants,
                ),
              }
            : {}),
        }
      : navigation,
  };
}

function scrubPublicChallenge(challenge, variants, sensitiveValues) {
  if (!isPlainObject(challenge)) return challenge;
  return {
    ...challenge,
    description: scrubPublicString(
      challenge.description,
      variants,
      sensitiveValues,
    ),
  };
}

function scrubPublicError(error, variants, sensitiveValues) {
  if (!isPlainObject(error)) return error;
  return {
    ...error,
    message: scrubPublicString(error.message, variants, sensitiveValues),
    ...(Object.hasOwn(error, "details")
      ? {
          details: scrubPublicFreeText(
            error.details,
            variants,
            sensitiveValues,
          ),
        }
      : {}),
  };
}

function scrubPublicFreeText(value, variants, sensitiveValues) {
  if (typeof value === "string") {
    return scrubPublicString(value, variants, sensitiveValues);
  }
  if (Array.isArray(value)) {
    return value.map((item) => (
      scrubPublicFreeText(item, variants, sensitiveValues)
    ));
  }
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === "label"
        ? item
        : scrubPublicFreeText(item, variants, sensitiveValues),
    ]),
  );
}

function scrubPublicString(value, variants, sensitiveValues = []) {
  if (typeof value !== "string") return value;
  if (/%[0-9a-f]{2}/i.test(value) && decodedTextContainsAny(value, sensitiveValues)) {
    return "[redacted-action-value]";
  }
  let scrubbed = value;
  for (const variant of variants) {
    scrubbed = scrubbed.replaceAll(variant, "[redacted-action-value]");
  }
  return scrubbed;
}

function scrubPublicUrlString(value, sensitiveValues, variants) {
  if (typeof value !== "string") return value;
  try {
    const url = new URL(value);
    const hostnameMatch = [url.hostname, domainToUnicode(url.hostname)].some(
      (hostname) => decodedTextContainsAny(hostname, sensitiveValues, true),
    );
    const componentMatch = [url.pathname, url.search, url.hash].some((part) => (
      decodedTextContainsAny(part, sensitiveValues)
    ));
    if (hostnameMatch || componentMatch) {
      return "[redacted-action-value]";
    }
    return redactPublicUrl(value);
  } catch {
    return scrubPublicString(value, variants, sensitiveValues);
  }
}

function decodedTextContainsAny(value, sensitiveValues, caseInsensitive = false) {
  const candidates = [String(value)];
  let decoded = candidates[0];
  for (let count = 0; count < 3; count += 1) {
    const next = decodePercentBytes(decoded.replaceAll("+", " "));
    if (next === decoded) break;
    candidates.push(next);
    decoded = next;
  }
  return sensitiveValues.some((secret) => candidates.some((candidate) => (
    caseInsensitive
      ? candidate.toLowerCase().includes(secret.toLowerCase())
      : candidate.includes(secret)
  )));
}

function decodePercentBytes(value) {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    const hex = encoded.replaceAll("%", "");
    return Buffer.from(hex, "hex").toString("utf8");
  });
}

function sensitiveVariants(secret) {
  if (typeof secret !== "string" || secret === "") return [];
  const variants = [secret];
  for (const encode of [encodeURI, encodeURIComponent]) {
    try {
      variants.push(encode(secret));
    } catch {
      // The exact string remains covered when an encoder rejects the input.
    }
  }
  try {
    const encoded = new URLSearchParams({ value: secret }).toString();
    variants.push(encoded.slice("value=".length));
  } catch {
    // The exact string remains covered.
  }
  try {
    const fullyEncoded = [...Buffer.from(secret, "utf8")]
      .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
      .join("");
    variants.push(fullyEncoded);
  } catch {
    // The other exact and URL encodings remain covered.
  }
  return variants.flatMap((variant) => [
    variant,
    variant.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toLowerCase()),
    variant.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase()),
  ]);
}

function supportsAction(capabilities, action) {
  return Array.isArray(capabilities?.action_transaction?.actions) &&
    capabilities.action_transaction.actions.includes(action);
}

function isChallengeReceipt(receipt) {
  return Boolean(
    receipt?.challenge || receipt?.human_required || receipt?.status === STATUS.BLOCKED,
  );
}

function attestsMutationNotStarted(receipt) {
  return receipt?.mutation_started === false ||
    receipt?.dispatch_started === false ||
    receipt?.execution?.mutation_started === false ||
    receipt?.error?.details?.mutation_started === false;
}

function safeLabel(label, fallback) {
  return typeof label === "string" && LABELS.some(candidate => candidate === label) ? label : fallback;
}

function safeRetryHint(value) {
  return typeof value === "string"
    ? redactEvidenceString(value).slice(0, 300)
    : null;
}

function normalizeRef(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/^@/, "");
  return normalized || null;
}

function isTerminalProviderFailure(label) {
  return [
    LABEL.PROVIDER_FAILED,
    LABEL.SESSION_EXPIRED,
    LABEL.AUTH_REQUIRED,
    LABEL.RATE_LIMITED,
  ].includes(label);
}

function remainingMs(runtime) {
  return Math.max(0, Math.floor(runtime.deadlineAt - runtime.clock()));
}

function canCall(runtime) {
  return remainingMs(runtime) >= MIN_PROVIDER_TIMEOUT_MS;
}

function deadlineReached(runtime) {
  return runtime.clock() >= runtime.deadlineAt;
}

function createClock(now) {
  return () => {
    const value = typeof now === "function" ? now() : Date.now();
    if (value instanceof Date) return value.getTime();
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : Date.now();
  };
}

function defaultDelay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
