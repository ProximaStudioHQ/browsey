import { visibilitySelector } from "./selector-visibility.mjs";
import { LABEL } from "./labels.mjs";

// Failure-facts caps: a FAILED evaluation attaches what was actually observed
// (page text, page-map elements) so the caller can act without re-inspecting
// the page. Capped so a huge page cannot bloat receipts/results.
const OBSERVED_TEXT_LIMIT = 200;
const OBSERVED_ELEMENTS_LIMIT = 10;

export function evaluatePostcondition(postcondition = { kind: "none" }, state = {}) {
  const condition = postcondition ?? { kind: "none" };
  const kind = condition.kind ?? "none";
  const before = state.before ?? {};
  const after = state.after ?? {};

  if (visibilitySelector(condition) !== null) {
    return result(
      kind,
      after.selectorVisible === (kind === "visible"),
      `Expected selector to be ${kind}.`,
      { visible: after.selectorVisible ?? null },
    );
  }

  switch (kind) {
    case "none":
      return passed(kind);
    case "url_contains":
      return result(
        kind,
        stringIncludes(after.url, condition.text),
        `Expected URL to contain ${JSON.stringify(condition.text)}.`,
        { url: after.url ?? null },
      );
    case "url_matches":
      return result(
        kind,
        urlsMatchDeclared(after.url, condition.url, condition.ignore_query_order),
        "Expected URL to match the declared URL.",
        { url: after.url ?? null },
      );
    case "url_changed":
      return result(
        kind,
        hasText(before.url) && hasText(after.url) && before.url !== after.url,
        "Expected URL to change.",
        { before_url: before.url ?? null, after_url: after.url ?? null },
      );
    case "text_visible": {
      const ok = stringIncludes(visibleText(after), condition.text);
      return result(
        kind,
        ok,
        `Expected visible text ${JSON.stringify(condition.text)}.`,
        ok
          ? { text: condition.text }
          : {
              text: condition.text,
              url: after.url ?? null,
              observed_text: observedText(after),
            },
      );
    }
    case "visible": {
      const observation = findObservation(after, condition.target);
      const ok = Boolean(observation && observation.visible !== false);
      return result(
        kind,
        ok,
        `Expected target to be visible: ${condition.target}`,
        ok
          ? { target: condition.target }
          : { target: condition.target, ...observedTargetFacts(after) },
      );
    }
    case "gone": {
      const observation = findObservation(after, condition.target);
      const ok = !observation || observation.visible === false;
      return result(
        kind,
        ok,
        `Expected target to be gone: ${condition.target}`,
        ok
          ? { target: condition.target }
          : { target: condition.target, ...observedTargetFacts(after) },
      );
    }
    case "value_equals": {
      const element = findElement(after, condition.target);
      const ok = element?.value === condition.value;
      return result(
        kind,
        ok,
        `Expected target value to equal ${JSON.stringify(condition.value)}.`,
        ok
          ? { target: condition.target }
          : {
              target: condition.target,
              observed_value: element?.value ?? null,
              observed_elements: observedElements(after),
            },
      );
    }
    case "checked": {
      const element = findElement(after, condition.target);
      const ok = element?.checked === true;
      return result(
        kind,
        ok,
        `Expected target to be checked: ${condition.target}`,
        ok
          ? { target: condition.target }
          : { target: condition.target, observed_elements: observedElements(after) },
      );
    }
    case "unchecked": {
      const element = findElement(after, condition.target);
      const ok = element?.checked === false;
      return result(
        kind,
        ok,
        `Expected target to be unchecked: ${condition.target}`,
        ok
          ? { target: condition.target }
          : { target: condition.target, observed_elements: observedElements(after) },
      );
    }
    case "page_changed":
      return result(
        kind,
        pageSignature(before) !== pageSignature(after),
        "Expected page state to change.",
        {},
      );
    default:
      return failed(kind, `Unsupported postcondition: ${String(kind)}`);
  }
}

export function urlsMatchDeclared(actual, expected, ignoreQueryOrder = false) {
  try {
    const observed = new URL(actual);
    const declared = new URL(expected);
    if (!ignoreQueryOrder) return observed.href === declared.href;
    if (
      observed.protocol !== declared.protocol ||
      observed.username !== declared.username ||
      observed.password !== declared.password ||
      observed.host !== declared.host ||
      observed.pathname !== declared.pathname ||
      observed.hash !== declared.hash
    ) return false;
    return canonicalSearch(observed.searchParams) === canonicalSearch(declared.searchParams);
  } catch {
    return false;
  }
}

function canonicalSearch(searchParams) {
  return [...searchParams]
    .map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(value)}`)
    .sort()
    .join("\0");
}

function result(kind, ok, message, details) {
  return ok ? passed(kind, details) : failed(kind, message, details);
}

function passed(kind, details = {}) {
  return {
    ok: true,
    kind,
    label: LABEL.TASK_SUCCEEDED,
    message: null,
    details,
  };
}

function failed(kind, message, details = {}) {
  return {
    ok: false,
    kind,
    label: LABEL.POSTCONDITION_FAILED,
    message,
    details,
  };
}

// What text_visible MATCHES against: page text plus every element field,
// including form-field values (so asserting on a prefilled value works).
function visibleText(state) {
  return collectText(state, ["role", "label", "text", "value"]);
}

// What a FAILURE reports as observed_text: the same snippet MINUS element
// values. Form-field values can be passwords; once concatenated into a free
// string under a non-sensitive key (observed_text) neither the key-aware
// redactor nor the shape-based string scrubber can recognize them, so they
// must be excluded at the source. Capped alongside the other failure facts.
function observedText(state) {
  return collectText(state, ["role", "label", "text"]).slice(0, OBSERVED_TEXT_LIMIT);
}

function collectText(state, elementFields) {
  const chunks = [];
  for (const field of ["text", "visible_text"]) {
    if (hasText(state[field])) chunks.push(state[field]);
  }

  for (const element of pageMapElements(state)) {
    for (const field of elementFields) {
      if (hasText(element[field])) chunks.push(element[field]);
    }
  }

  for (const item of pageMapContent(state)) {
    for (const field of ["role", "text"]) {
      if (hasText(item[field])) chunks.push(item[field]);
    }
  }

  return chunks.join("\n");
}

function findObservation(state, target) {
  return findElement(state, target) ?? findContent(state, target);
}

function findContent(state, target) {
  const terms = targetTerms(target);
  if (terms.length === 0) return null;

  return pageMapContent(state).find((item) => {
    const haystack = [item.ref, item.role, item.text]
      .filter(hasText)
      .map(normalize)
      .join(" ");
    return terms.some((term) => haystack.includes(term));
  }) ?? null;
}

function findElement(state, target) {
  const terms = targetTerms(target);
  if (terms.length === 0) return null;

  return pageMapElements(state).find((element) => {
    const haystack = [
      element.ref,
      element.role,
      element.label,
      element.text,
      element.value,
      ...(Array.isArray(element.selectors) ? element.selectors : []),
    ]
      .filter(hasText)
      .map(normalize)
      .join(" ");

    return terms.some((term) => haystack.includes(term));
  }) ?? null;
}

function pageMapElements(state) {
  const elements = state.page_map?.elements;
  return Array.isArray(elements) ? elements : [];
}

function pageMapContent(state) {
  const content = state.page_map?.content;
  return Array.isArray(content) ? content : [];
}

// What IS on the page, for a failed element assertion: a capped {ref, role,
// label} listing so the caller can see the candidates without a page_map call.
function observedElements(state) {
  return pageMapElements(state)
    .slice(0, OBSERVED_ELEMENTS_LIMIT)
    .map((element) => ({
      ref: element.ref ?? null,
      role: element.role ?? null,
      label: element.label ?? null,
    }));
}

function observedTargetFacts(state) {
  return {
    observed_elements: observedElements(state),
    observed_content: pageMapContent(state)
      .slice(0, OBSERVED_ELEMENTS_LIMIT)
      .map((item) => ({
        ref: item.ref ?? null,
        role: item.role ?? null,
        text: item.text ?? null,
      })),
  };
}

function pageSignature(state) {
  return JSON.stringify({
    url: state.url ?? null,
    text: state.text ?? state.visible_text ?? null,
    elements: pageMapElements(state).map((element) => ({
      ref: element.ref ?? null,
      role: element.role ?? null,
      label: element.label ?? null,
      text: element.text ?? null,
      visible: element.visible ?? null,
      enabled: element.enabled ?? null,
      checked: element.checked ?? null,
    })),
    content: pageMapContent(state).map((item) => ({
      ref: item.ref ?? null,
      role: item.role ?? null,
      text: item.text ?? null,
      visible: item.visible ?? null,
    })),
  });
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

function stringIncludes(value, expected) {
  return hasText(value) && hasText(expected) && normalize(value).includes(normalize(expected));
}

function normalize(value) {
  return String(value).toLowerCase().replace(/\s+/g, " ").trim();
}

function hasText(value) {
  return typeof value === "string" && value.trim() !== "";
}
