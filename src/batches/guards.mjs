import { evaluateCallerProof } from "../actions/observation.mjs";
import { validateEntryGuards } from "./schema.mjs";

const EXACT_SELECTOR_KINDS = new Set([
  "visible",
  "gone",
  "checked",
  "unchecked",
]);

const CHALLENGE_LABELS = new Set([
  "auth_required",
  "email_verification_required",
  "mfa_required",
  "captcha_required",
  "human_required",
]);

// Internal SDK seam used by Recipe replay to request the same fixed direct-DOM
// guard inspection as Batch Plans without exposing provider eval commands.
export const ENTRY_GUARD_INSPECTOR = Symbol("browsey.entry_guard_inspector.v1");

/** @param {{ guards?: object[], observe?: Function, inspect?: Function }} [options] */
export async function evaluateEntryGuards({
  guards = [],
  observe,
  inspect,
} = {}) {
  const errors = [];
  validateEntryGuards(guards, "$.entry_guards", errors);
  if (errors.length > 0) {
    throw typedError(
      "INVALID_ENTRY_GUARDS",
      errors[0]?.message ?? "Entry guards are invalid.",
      errors,
    );
  }
  if (guards.length === 0) return { ok: true, proofs: [] };
  if (typeof inspect === "function") {
    return evaluateInspectedGuards(guards, inspect);
  }
  if (typeof observe !== "function") {
    throw typedError(
      "INVALID_ENTRY_GUARD_OBSERVER",
      "Entry guard evaluation requires an observation callback.",
    );
  }

  let observation;
  try {
    observation = await observe();
  } catch {
    return observationFailure("provider_failed");
  }
  if (observation?.ok !== true || !isPlainObject(observation.state)) {
    return observationFailure(safeLabel(observation?.label));
  }

  const proofs = [];
  for (const guard of guards) {
    const passed = EXACT_SELECTOR_KINDS.has(guard.proof.kind)
      ? evaluateExactSelectorProof(guard.proof, observation.state)
      : evaluateCallerProof(guard.proof, {
          before: null,
          after: observation.state,
        })?.state === "passed";
    proofs.push({
      guard_id: guard.id,
      kind: guard.proof.kind,
      ok: passed,
    });
    if (!passed) {
      return {
        ok: false,
        label: guard.failure_label,
        guard_id: guard.id,
        proofs,
        human_required: CHALLENGE_LABELS.has(guard.failure_label),
      };
    }
  }
  return { ok: true, proofs };
}

function evaluateExactSelectorProof(proof, state) {
  if (
    state.enumeration_complete !== true ||
    !Array.isArray(state.elements)
  ) return false;

  const matches = state.elements.filter(
    (element) =>
      Array.isArray(element?.selectors) &&
      element.selectors.some((selector) => selector === proof.target),
  );

  if (proof.kind === "visible") {
    return matches.some(
      (element) =>
        element?.observed?.visible === true &&
        element.visible === true,
    );
  }
  if (proof.kind === "gone") {
    // An accessibility snapshot cannot prove arbitrary DOM-selector absence:
    // ordinary visible elements may be omitted. Without the direct inspector,
    // fail closed unless the selector was actually enumerated.
    return matches.length > 0 && matches.every(
      (element) =>
        element?.observed?.visible === true &&
        element.visible === false,
    );
  }
  if (matches.length !== 1 || matches[0]?.observed?.checked !== true) {
    return false;
  }
  return matches[0].checked === (proof.kind === "checked");
}

async function evaluateInspectedGuards(guards, inspect) {
  let observation;
  try {
    observation = await inspect(guards);
  } catch {
    return observationFailure("provider_failed");
  }
  if (
    observation?.ok !== true ||
    !Array.isArray(observation.proofs) ||
    observation.proofs.length !== guards.length
  ) {
    return observationFailure(safeLabel(observation?.label));
  }

  const proofs = [];
  for (let index = 0; index < guards.length; index += 1) {
    const guard = guards[index];
    const proof = observation.proofs[index];
    if (
      !isPlainObject(proof) ||
      proof.guard_id !== guard.id ||
      proof.kind !== guard.proof.kind ||
      typeof proof.ok !== "boolean"
    ) {
      return observationFailure("observation_failed");
    }
    const output = {
      guard_id: guard.id,
      kind: guard.proof.kind,
      ok: proof.ok,
    };
    proofs.push(output);
    if (!proof.ok) {
      return {
        ok: false,
        label: guard.failure_label,
        guard_id: guard.id,
        proofs,
        human_required: CHALLENGE_LABELS.has(guard.failure_label),
      };
    }
  }
  return { ok: true, proofs };
}

function observationFailure(label) {
  return {
    ok: false,
    label,
    guard_id: null,
    proofs: [],
    human_required: CHALLENGE_LABELS.has(label),
  };
}

function safeLabel(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
    ? value
    : "observation_failed";
}

function typedError(code, message, errors) {
  /** @type {TypeError & { code?: string, errors?: unknown[] }} */
  const error = new TypeError(message);
  error.code = code;
  if (errors) error.errors = errors;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
