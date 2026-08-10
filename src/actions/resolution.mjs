import { redactEvidenceString } from "../core/evidence.mjs";
import { LABEL } from "../core/labels.mjs";

const CANDIDATE_LIMIT = 5;
const FACT_TEXT_LIMIT = 200;

export function resolveActionTarget(observation, target) {
  const strategy = target?.ref ? "ref_guarded" : "semantic";
  const elements = Array.isArray(observation?.elements)
    ? observation.elements
    : [];

  if (!isCompleteObservation(observation)) {
    return failure(LABEL.OBSERVATION_FAILED, {
      strategy,
      match_count: null,
      ref: null,
      re_resolved: false,
    }, safeCandidates(elements));
  }

  const matches = elements.filter((element) => semanticMatch(element, target));
  const requestedRef = normalizeRef(target?.ref);
  if (requestedRef !== null) {
    const guarded = matches.filter(
      (element) => normalizeRef(element.ref) === requestedRef,
    );
    if (guarded.length === 1) {
      return resolved(guarded[0], "ref_guarded", false);
    }
  }
  if (matches.length === 0) {
    return failure(LABEL.TARGET_NOT_FOUND, {
      strategy,
      match_count: 0,
      ref: null,
      re_resolved: false,
    }, safeCandidates(elements));
  }

  if (matches.length > 1) {
    return failure(LABEL.TARGET_AMBIGUOUS, {
      strategy,
      match_count: matches.length,
      ref: null,
      re_resolved: false,
    }, safeCandidates(matches));
  }

  const element = matches[0];
  const ref = normalizeRef(element.ref);
  if (ref === null) {
    return failure(LABEL.OBSERVATION_FAILED, {
      strategy,
      match_count: null,
      ref: null,
      re_resolved: false,
    }, safeCandidates(matches));
  }

  const reResolved = requestedRef !== null && requestedRef !== ref;

  return resolved(
    element,
    reResolved ? "semantic_recovery" : requestedRef === null ? "semantic" : "ref_guarded",
    reResolved,
  );
}

function resolved(element, strategy, reResolved) {
  const ref = normalizeRef(element.ref);
  if (ref === null) {
    return failure(LABEL.OBSERVATION_FAILED, {
      strategy,
      match_count: null,
      ref: null,
      re_resolved: false,
    }, safeCandidates([element]));
  }
  return {
    ok: true,
    resolution: {
      strategy,
      match_count: 1,
      ref,
      re_resolved: reResolved,
    },
    element,
    candidates: safeCandidates([element]),
  };
}

function isCompleteObservation(observation) {
  return Boolean(
    observation &&
    observation.enumeration_complete === true &&
    observation.truncated !== true &&
    Array.isArray(observation.elements) &&
    observation.elements.every(isPlainObject),
  );
}

function semanticMatch(element, target) {
  if (!isPlainObject(element) || !isPlainObject(target)) return false;

  const requestedRole = normalizeSemanticText(target.role);
  const requestedName = normalizeSemanticText(target.name);
  const observedRole = normalizeSemanticText(element.role);
  const observedName = normalizeSemanticText(element.label);
  if (!requestedRole || !requestedName || !observedRole || !observedName) {
    return false;
  }
  if (observedRole !== requestedRole) return false;

  return target.exact === false
    ? observedName.includes(requestedName)
    : observedName === requestedName;
}

function normalizeSemanticText(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeRef(value) {
  if (typeof value !== "string") return null;
  const ref = value.trim().replace(/^@/, "");
  return ref || null;
}

function safeCandidates(elements) {
  return elements.slice(0, CANDIDATE_LIMIT).map((element) => ({
    ref: safeFact(element.ref),
    role: safeFact(element.role),
    name: safeFact(element.label),
  }));
}

function safeFact(value) {
  if (typeof value !== "string") return null;
  const redacted = redactEvidenceString(value.trim());
  if (redacted.length <= FACT_TEXT_LIMIT) return redacted;
  return `${redacted.slice(0, FACT_TEXT_LIMIT - 1)}…`;
}

function failure(label, resolution, candidates) {
  return { ok: false, label, resolution, candidates };
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
