import { redactEvidenceString } from "../core/evidence.mjs";
import { isCoreLabel, LABEL } from "../core/labels.mjs";
import { urlsMatchDeclared } from "../core/postconditions.mjs";

const PROBE_STRING_LIMIT = 256;
const REF_LIMIT = 128;
const ROLE_LIMIT = 64;
const NAME_LIMIT = 200;

const VALUE_BEARING_ROLES = new Set([
  "combobox",
  "searchbox",
  "slider",
  "spinbutton",
  "textbox",
]);

const CHECKABLE_ROLES = new Set([
  "checkbox",
  "menuitemcheckbox",
  "menuitemradio",
  "radio",
  "switch",
]);

const TRI_STATE = new Set(["passed", "mismatch", "unobservable"]);

const PRIVATE_OBSERVATION_ERROR = "Provider action observation was invalid.";
const PRIVATE_MESSAGE_LIMIT = 500;
const PRIVATE_URL_LIMIT = 8192;
const PRIVATE_TEXT_LIMIT = 20000;
const PRIVATE_CONTENT_LIMIT = 200;
const PRIVATE_ELEMENT_LIMIT = 1000;
const PRIVATE_ELEMENT_TEXT_LIMIT = 2000;
const PRIVATE_VALUE_LIMIT = 20000;
const PRIVATE_SELECTOR_LIMIT = 5;

export function validatePrivateActionObservation(value) {
  try {
    const envelope = readClosedObject(value, ["ok"], ["state", "label", "message"]);
    if (typeof envelope.ok !== "boolean") throw new TypeError();

    if (envelope.ok) {
      assertExactKeys(envelope, ["ok", "state"]);
      return { ok: true, state: validatePrivateState(envelope.state) };
    }

    assertExactKeys(envelope, ["ok", "label", "message"]);
    if (
      !isCoreLabel(envelope.label) ||
      envelope.label === LABEL.TASK_SUCCEEDED ||
      typeof envelope.message !== "string"
    ) {
      throw new TypeError();
    }
    return {
      ok: false,
      label: envelope.label,
      message: redactEvidenceString(envelope.message).slice(0, PRIVATE_MESSAGE_LIMIT),
    };
  } catch {
    return {
      ok: false,
      label: LABEL.PROVIDER_FAILED,
      message: PRIVATE_OBSERVATION_ERROR,
    };
  }
}

function validatePrivateState(value) {
  const state = readClosedObject(value, [
    "url",
    "url_observed",
    "text",
    "text_observed",
    "text_truncated",
    "content",
    "content_complete",
    "elements",
    "enumeration_complete",
  ]);

  if (state.url !== null) requireBoundedString(state.url, PRIVATE_URL_LIMIT);
  requireBoolean(state.url_observed);
  requireBoundedString(state.text, PRIVATE_TEXT_LIMIT);
  requireBoolean(state.text_observed);
  requireBoolean(state.text_truncated);
  requireBoolean(state.content_complete);
  requireBoolean(state.enumeration_complete);

  return {
    url: state.url,
    url_observed: state.url_observed,
    text: state.text,
    text_observed: state.text_observed,
    text_truncated: state.text_truncated,
    content: readDenseArray(state.content, PRIVATE_CONTENT_LIMIT).map(validatePrivateContent),
    content_complete: state.content_complete,
    elements: readDenseArray(state.elements, PRIVATE_ELEMENT_LIMIT).map(validatePrivateElement),
    enumeration_complete: state.enumeration_complete,
  };
}

function validatePrivateContent(value) {
  const content = readClosedObject(value, ["role", "text", "visible"], ["ref"]);
  requireBoundedString(content.role, ROLE_LIMIT);
  requireBoundedString(content.text, PRIVATE_ELEMENT_TEXT_LIMIT);
  requireNullableBoolean(content.visible);
  if (Object.hasOwn(content, "ref")) requireBoundedString(content.ref, REF_LIMIT);
  return { ...content };
}

function validatePrivateElement(value) {
  const element = readClosedObject(
    value,
    ["ref", "value", "visible", "enabled", "checked", "observed"],
    ["role", "label", "text", "selectors", "bounds"],
  );
  requireBoundedString(element.ref, REF_LIMIT);
  if (element.value !== null) requireBoundedString(element.value, PRIVATE_VALUE_LIMIT);
  requireNullableBoolean(element.visible);
  requireNullableBoolean(element.enabled);
  requireNullableBoolean(element.checked);

  const output = {
    ref: element.ref,
    ...(Object.hasOwn(element, "role")
      ? { role: requireBoundedString(element.role, ROLE_LIMIT) }
      : {}),
    ...(Object.hasOwn(element, "label")
      ? { label: requireBoundedString(element.label, PRIVATE_ELEMENT_TEXT_LIMIT) }
      : {}),
    ...(Object.hasOwn(element, "text")
      ? { text: requireBoundedString(element.text, PRIVATE_ELEMENT_TEXT_LIMIT) }
      : {}),
    value: element.value,
    ...(Object.hasOwn(element, "selectors")
      ? {
          selectors: readDenseArray(element.selectors, PRIVATE_SELECTOR_LIMIT).map(
            (selector) => requireBoundedString(selector, PRIVATE_ELEMENT_TEXT_LIMIT),
          ),
        }
      : {}),
    visible: element.visible,
    enabled: element.enabled,
    checked: element.checked,
    observed: validateObservedFacts(element.observed),
    ...(Object.hasOwn(element, "bounds")
      ? { bounds: validateBounds(element.bounds) }
      : {}),
  };
  return output;
}

function validateObservedFacts(value) {
  const observed = readClosedObject(value, ["visible", "enabled", "checked", "value"]);
  for (const fact of Object.values(observed)) requireBoolean(fact);
  return { ...observed };
}

function validateBounds(value) {
  const bounds = readClosedObject(value, ["x", "y", "width", "height"]);
  for (const number of Object.values(bounds)) {
    if (typeof number !== "number" || !Number.isFinite(number)) throw new TypeError();
  }
  return { ...bounds };
}

function readClosedObject(value, required, optional = []) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError();
  const allowed = new Set([...required, ...optional]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some((key) => typeof key !== "string" || !allowed.has(key))) {
    throw new TypeError();
  }
  if (required.some((key) => !Object.hasOwn(descriptors, key))) throw new TypeError();

  const output = {};
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true) {
      throw new TypeError();
    }
    output[key] = descriptor.value;
  }
  return output;
}

function readDenseArray(value, limit) {
  if (!Array.isArray(value) || value.length > limit) throw new TypeError();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors).filter((key) => key !== "length");
  if (keys.length !== value.length) throw new TypeError();
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = descriptors[String(index)];
    if (
      !descriptor ||
      !Object.hasOwn(descriptor, "value") ||
      descriptor.enumerable !== true
    ) {
      throw new TypeError();
    }
    return descriptor.value;
  });
}

function assertExactKeys(value, expected) {
  const keys = Object.keys(value);
  if (keys.length !== expected.length || expected.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError();
  }
}

function requireBoundedString(value, limit) {
  if (typeof value !== "string" || value.length > limit) throw new TypeError();
  return value;
}

function requireBoolean(value) {
  if (typeof value !== "boolean") throw new TypeError();
  return value;
}

function requireNullableBoolean(value) {
  if (value !== null && typeof value !== "boolean") throw new TypeError();
  return value;
}

export function parseBooleanProbe(output) {
  if (probeFailed(output)) return unobservedBoolean();

  const candidates = collectBooleanCandidates(output);
  if (candidates.length === 0 || candidates.some((value) => value !== candidates[0])) {
    return unobservedBoolean();
  }

  return { observed: true, value: candidates[0] };
}

export function createSafeTargetFacts(element) {
  if (!isPlainObject(element)) return null;

  return {
    ref: safeString(element.ref, REF_LIMIT),
    role: safeString(element.role, ROLE_LIMIT),
    name: safeString(element.label ?? element.name, NAME_LIMIT),
    visible: observedBoolean(element, "visible"),
    enabled: observedBoolean(element, "enabled"),
    checked: observedBoolean(element, "checked"),
  };
}

export function evaluateIntrinsicProof(proof = {}, observation = {}) {
  const kind = proof?.kind;
  const issue = observationIssue(observation);
  if (issue) return unobservable(issue);

  switch (kind) {
    case "navigation_observed": {
      if (proof.dispatch_completed !== true) {
        return unobservable("dispatch_not_attested");
      }
      if (!observedUrl(observation)) return unobservable("url_unobserved");
      return passed({ url_observed: true });
    }
    case "value_equals":
    case "selected_value_equals": {
      const element = uniqueElementByRef(observation, proof.ref);
      if (!element) return unobservable("target_unobserved");
      if (!observedField(element, "value") || typeof element.value !== "string") {
        return unobservable("value_unobserved");
      }
      return equalityResult(element.value === proof.value);
    }
    case "checked":
    case "unchecked": {
      const element = uniqueElementByRef(observation, proof.ref);
      if (!element) return unobservable("target_unobserved");
      const checked = observedBoolean(element, "checked");
      if (checked === null) return unobservable("checked_unobserved");
      const expected = kind === "checked";
      return checked === expected
        ? passed({ checked })
        : mismatch({ checked });
    }
    default:
      return unobservable("unsupported_proof");
  }
}

export function evaluateCallerProof(postcondition = { kind: "none" }, state = {}) {
  const condition = postcondition ?? { kind: "none" };
  const kind = condition.kind ?? "none";
  const before = state?.before;
  const after = state?.after;

  if (kind === "none") return passed();

  const afterIssue = observationIssue(after);
  if (afterIssue) return unobservable(afterIssue);

  switch (kind) {
    case "url_contains": {
      if (!observedUrl(after)) return unobservable("url_unobserved");
      return matchedResult(stringIncludes(after.url, condition.text));
    }
    case "url_matches": {
      if (!observedUrl(after)) return unobservable("url_unobserved");
      return matchedResult(urlsMatchDeclared(
        after.url,
        condition.url,
        condition.ignore_query_order,
      ));
    }
    case "url_changed": {
      const beforeIssue = observationIssue(before);
      if (beforeIssue) return unobservable(beforeIssue);
      if (!observedUrl(before) || !observedUrl(after)) {
        return unobservable("url_unobserved");
      }
      return changedResult(before.url !== after.url);
    }
    case "text_visible":
      return evaluateTextVisible(after, condition.text);
    case "visible":
      return evaluateVisibility(after, condition.target, true);
    case "gone":
      return evaluateVisibility(after, condition.target, false);
    case "value_equals":
      return evaluateCallerValue(after, condition.target, condition.value);
    case "checked":
      return evaluateCallerChecked(after, condition.target, true);
    case "unchecked":
      return evaluateCallerChecked(after, condition.target, false);
    case "page_changed": {
      const beforeIssue = observationIssue(before);
      if (beforeIssue) return unobservable(beforeIssue);
      return evaluatePageChanged(before, after);
    }
    default:
      return unobservable("unsupported_proof");
  }
}

export function findNormalizedRawTextMatch(value, expected) {
  if (!hasText(value) || !hasText(expected)) return null;

  const expectedText = normalize(expected);
  const indexedText = normalizeWithRawOffsets(value);
  if (!indexedText || !expectedText) return null;

  const matchStart = indexedText.value.indexOf(expectedText);
  if (matchStart < 0) return null;

  const first = indexedText.offsets[matchStart];
  const last = indexedText.offsets[matchStart + expectedText.length - 1];
  if (!first || !last) return null;
  return value.slice(first.start, last.end);
}

function evaluateTextVisible(state, expected) {
  if (
    state.text_observed !== true ||
    typeof state.text !== "string" ||
    state.text_truncated !== false ||
    state.content_complete !== true ||
    !Array.isArray(state.content)
  ) {
    return unobservable("text_unobserved");
  }

  const text = collectVisibleText(state);
  if (stringIncludes(text, expected)) return matchedResult(true);

  if (!allVisibleTextObserved(state)) {
    return unobservable("visible_text_unobserved");
  }

  return matchedResult(false);
}

function evaluateVisibility(state, target, expectedVisible) {
  if (state.content_complete !== true || !Array.isArray(state.content)) {
    return unobservable("content_incomplete");
  }

  const observation = findTargetObservation(state, target);
  if (!observation) {
    return expectedVisible
      ? mismatch({ target_found: false, visible: null })
      : passed({ target_found: false, visible: null });
  }

  if (observation.kind === "content") {
    if (typeof observation.value.visible !== "boolean") {
      return unobservable("visibility_unobserved");
    }
    const visible = observation.value.visible;
    return visible === expectedVisible
      ? passed({ target_found: true, visible })
      : mismatch({ target_found: true, visible });
  }

  const visible = observedBoolean(observation.value, "visible");
  if (visible === null) return unobservable("visibility_unobserved");
  return visible === expectedVisible
    ? passed({ target_found: true, visible })
    : mismatch({ target_found: true, visible });
}

function evaluateCallerValue(state, target, expected) {
  const element = findElement(state, target);
  if (!element) return mismatch({ target_found: false, equality: false });
  if (!observedField(element, "value") || typeof element.value !== "string") {
    return unobservable("value_unobserved");
  }
  return equalityResult(element.value === expected);
}

function evaluateCallerChecked(state, target, expected) {
  const element = findElement(state, target);
  if (!element) return mismatch({ target_found: false, checked: null });
  const checked = observedBoolean(element, "checked");
  if (checked === null) return unobservable("checked_unobserved");
  return checked === expected
    ? passed({ checked })
    : mismatch({ checked });
}

function evaluatePageChanged(before, after) {
  if (knownPageDifference(before, after)) return changedResult(true);
  if (!pageFullyObserved(before) || !pageFullyObserved(after)) {
    return unobservable("page_state_unobserved");
  }
  return changedResult(false);
}

function knownPageDifference(before, after) {
  if (
    typeof before.page_signature === "string" &&
    typeof after.page_signature === "string" &&
    before.page_signature !== after.page_signature
  ) {
    return true;
  }

  if (observedUrl(before) && observedUrl(after) && before.url !== after.url) {
    return true;
  }

  if (
    observedText(before) &&
    observedText(after) &&
    before.text !== after.text
  ) {
    return true;
  }

  if (identitySignature(before.elements) !== identitySignature(after.elements)) {
    return true;
  }

  if (
    before.content_complete === true &&
    after.content_complete === true &&
    identitySignature(before.content) !== identitySignature(after.content)
  ) {
    return true;
  }

  const beforeByRef = new Map(before.elements.map((element) => [element.ref, element]));
  for (const element of after.elements) {
    const previous = beforeByRef.get(element.ref);
    if (!previous) continue;

    for (const field of ["visible", "enabled", "checked"]) {
      if (
        observedField(previous, field) &&
        observedField(element, field) &&
        typeof previous[field] === "boolean" &&
        typeof element[field] === "boolean" &&
        previous[field] !== element[field]
      ) {
        return true;
      }
    }
  }

  return false;
}

function pageFullyObserved(state) {
  if (
    observationIssue(state) ||
    !observedUrl(state) ||
    !observedText(state) ||
    state.content_complete !== true ||
    !Array.isArray(state.content)
  ) {
    return false;
  }

  return state.elements.every((element) => {
    if (observedBoolean(element, "visible") === null) return false;
    if (observedBoolean(element, "enabled") === null) return false;
    if (!CHECKABLE_ROLES.has(normalize(element.role))) return true;
    return observedBoolean(element, "checked") !== null;
  });
}

function collectVisibleText(state) {
  const chunks = [state.text];
  if (observedUrl(state)) chunks.push(state.url);

  for (const element of state.elements) {
    if (observedBoolean(element, "visible") !== true) continue;
    for (const field of ["role", "label", "text"]) {
      if (hasText(element[field])) chunks.push(element[field]);
    }
    if (observedField(element, "value") && typeof element.value === "string") {
      chunks.push(element.value);
    }
  }

  for (const item of state.content) {
    if (item?.visible !== true) continue;
    for (const field of ["role", "text"]) {
      if (hasText(item?.[field])) chunks.push(item[field]);
    }
  }

  return chunks.join("\n");
}

function allVisibleTextObserved(state) {
  const contentObserved = state.content.every(
    (item) => typeof item?.visible === "boolean",
  );
  if (!contentObserved) return false;

  return state.elements.every((element) => {
    const visible = observedBoolean(element, "visible");
    if (visible === null) return false;
    if (!visible || !VALUE_BEARING_ROLES.has(normalize(element.role))) return true;
    return observedField(element, "value") && typeof element.value === "string";
  });
}

function findTargetObservation(state, target) {
  const element = findElement(state, target);
  if (element) return { kind: "element", value: element };

  const content = findContent(state, target);
  return content ? { kind: "content", value: content } : null;
}

function findElement(state, target) {
  const terms = targetTerms(target);
  if (terms.length === 0) return null;

  return state.elements.find((element) => {
    const haystack = [
      element.ref,
      hasText(element.ref) ? `@${normalizeRef(element.ref)}` : null,
      element.role,
      element.label,
      element.text,
      ...(observedField(element, "value") ? [element.value] : []),
      ...(Array.isArray(element.selectors) ? element.selectors : []),
    ]
      .filter(hasText)
      .map(normalize)
      .join(" ");
    return terms.some((term) => haystack.includes(term));
  }) ?? null;
}

function findContent(state, target) {
  const terms = targetTerms(target);
  if (terms.length === 0) return null;

  return state.content.find((item) => {
    const haystack = [
      item?.ref,
      hasText(item?.ref) ? `@${normalizeRef(item.ref)}` : null,
      item?.role,
      item?.text,
    ]
      .filter(hasText)
      .map(normalize)
      .join(" ");
    return terms.some((term) => haystack.includes(term));
  }) ?? null;
}

function uniqueElementByRef(state, ref) {
  const normalizedRef = normalizeRef(ref);
  if (!normalizedRef) return null;
  const matches = state.elements.filter(
    (element) => normalizeRef(element?.ref) === normalizedRef,
  );
  return matches.length === 1 ? matches[0] : null;
}

function observationIssue(state) {
  if (!isPlainObject(state)) return "observation_missing";
  if (
    state.enumeration_complete !== true ||
    state.truncated === true ||
    !Array.isArray(state.elements)
  ) {
    return "incomplete_enumeration";
  }
  return null;
}

function observedUrl(state) {
  return state.url_observed === true && hasText(state.url);
}

function observedText(state) {
  return (
    state.text_observed === true &&
    typeof state.text === "string" &&
    state.text_truncated === false
  );
}

function observedField(element, field) {
  return isPlainObject(element?.observed) && element.observed[field] === true;
}

function observedBoolean(element, field) {
  return observedField(element, field) && typeof element[field] === "boolean"
    ? element[field]
    : null;
}

function identitySignature(items) {
  if (!Array.isArray(items)) return "unobserved";
  return JSON.stringify(items.map((item) => ({
    ref: typeof item?.ref === "string" ? item.ref : null,
    role: typeof item?.role === "string" ? item.role : null,
    label: typeof item?.label === "string" ? item.label : null,
    text: typeof item?.text === "string" ? item.text : null,
  })));
}

function targetTerms(target) {
  if (!hasText(target)) return [];

  const terms = new Set();
  for (const match of target.matchAll(/"([^"]+)"/g)) {
    if (hasText(match[1])) terms.add(normalize(match[1]));
  }
  terms.add(normalize(target));
  return Array.from(terms).filter(Boolean);
}

function collectBooleanCandidates(value, depth = 0, seen = new Set()) {
  if (depth > 4) return [];
  if (typeof value === "boolean") return [value];

  if (typeof value === "string") {
    const text = value.trim();
    if (text.length === 0 || text.length > PROBE_STRING_LIMIT) return [];
    if (/^true$/i.test(text)) return [true];
    if (/^false$/i.test(text)) return [false];

    try {
      return collectBooleanCandidates(JSON.parse(text), depth + 1, seen);
    } catch {
      return [];
    }
  }

  if (!isPlainObject(value) || seen.has(value)) return [];
  seen.add(value);

  const candidates = [];
  for (const key of ["value", "result", "stdout", "data"]) {
    if (!Object.hasOwn(value, key)) continue;
    candidates.push(...collectBooleanCandidates(value[key], depth + 1, seen));
  }
  return candidates;
}

function probeFailed(output) {
  if (!isPlainObject(output)) return false;
  return (
    output.ok === false ||
    output.success === false ||
    output.killed === true ||
    (Object.hasOwn(output, "exit_code") && output.exit_code !== 0)
  );
}

function unobservedBoolean() {
  return { observed: false, value: null };
}

function equalityResult(equal) {
  return equal ? passed({ equality: true }) : mismatch({ equality: false });
}

function matchedResult(matched) {
  return matched ? passed({ matched: true }) : mismatch({ matched: false });
}

function changedResult(changed) {
  return changed ? passed({ changed: true }) : mismatch({ changed: false });
}

function passed(details = {}) {
  return proofResult("passed", details);
}

function mismatch(details = {}) {
  return proofResult("mismatch", details);
}

function unobservable(reason) {
  return proofResult("unobservable", { reason });
}

function proofResult(state, details) {
  if (!TRI_STATE.has(state)) throw new TypeError("Invalid action proof state.");
  return { state, details };
}

function safeString(value, limit) {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized === "") return null;
  return redactEvidenceString(normalized).slice(0, limit);
}

function normalizeRef(value) {
  if (!hasText(value)) return null;
  return value.trim().replace(/^@/, "");
}

function stringIncludes(value, expected) {
  return hasText(value) && hasText(expected) && normalize(value).includes(normalize(expected));
}

function normalize(value) {
  return typeof value === "string"
    ? value.toLowerCase().replace(/\s+/g, " ").trim()
    : "";
}

function normalizeWithRawOffsets(value) {
  const lowered = value.toLowerCase();
  const loweredOffsets = [];
  let rawOffset = 0;

  for (const character of value) {
    const start = rawOffset;
    rawOffset += character.length;
    const loweredWidth = character.toLowerCase().length;
    for (let index = 0; index < loweredWidth; index += 1) {
      loweredOffsets.push({ start, end: rawOffset });
    }
  }

  // Context-sensitive mappings can change a character (for example final
  // sigma) but retain the same width. Refuse to return an unsafe raw span if a
  // future Unicode mapping violates that invariant.
  if (loweredOffsets.length !== lowered.length) return null;

  const characters = [];
  const offsets = [];
  for (let index = 0; index < lowered.length;) {
    if (!/\s/.test(lowered[index])) {
      characters.push(lowered[index]);
      offsets.push(loweredOffsets[index]);
      index += 1;
      continue;
    }

    const start = loweredOffsets[index].start;
    let end = loweredOffsets[index].end;
    index += 1;
    while (index < lowered.length && /\s/.test(lowered[index])) {
      end = loweredOffsets[index].end;
      index += 1;
    }
    characters.push(" ");
    offsets.push({ start, end });
  }

  let start = 0;
  let end = characters.length;
  while (start < end && characters[start] === " ") start += 1;
  while (end > start && characters[end - 1] === " ") end -= 1;

  return {
    value: characters.slice(start, end).join(""),
    offsets: offsets.slice(start, end),
  };
}

function hasText(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
