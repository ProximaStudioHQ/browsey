import { LABEL } from "./labels.mjs";

export function evaluatePostcondition(postcondition = { kind: "none" }, state = {}) {
  const condition = postcondition ?? { kind: "none" };
  const kind = condition.kind ?? "none";
  const before = state.before ?? {};
  const after = state.after ?? {};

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
    case "url_changed":
      return result(
        kind,
        hasText(before.url) && hasText(after.url) && before.url !== after.url,
        "Expected URL to change.",
        { before_url: before.url ?? null, after_url: after.url ?? null },
      );
    case "text_visible":
      return result(
        kind,
        stringIncludes(visibleText(after), condition.text),
        `Expected visible text ${JSON.stringify(condition.text)}.`,
        { text: condition.text },
      );
    case "visible": {
      const element = findElement(after, condition.target);
      return result(
        kind,
        Boolean(element && element.visible !== false),
        `Expected target to be visible: ${condition.target}`,
        { target: condition.target },
      );
    }
    case "gone": {
      const element = findElement(after, condition.target);
      return result(
        kind,
        !element || element.visible === false,
        `Expected target to be gone: ${condition.target}`,
        { target: condition.target },
      );
    }
    case "value_equals": {
      const element = findElement(after, condition.target);
      return result(
        kind,
        element?.value === condition.value,
        `Expected target value to equal ${JSON.stringify(condition.value)}.`,
        { target: condition.target },
      );
    }
    case "checked": {
      const element = findElement(after, condition.target);
      return result(
        kind,
        element?.checked === true,
        `Expected target to be checked: ${condition.target}`,
        { target: condition.target },
      );
    }
    case "unchecked": {
      const element = findElement(after, condition.target);
      return result(
        kind,
        element?.checked === false,
        `Expected target to be unchecked: ${condition.target}`,
        { target: condition.target },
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

function visibleText(state) {
  const chunks = [];
  for (const field of ["text", "visible_text", "title", "url"]) {
    if (hasText(state[field])) chunks.push(state[field]);
  }

  for (const element of pageMapElements(state)) {
    for (const field of ["role", "label", "text", "value"]) {
      if (hasText(element[field])) chunks.push(element[field]);
    }
  }

  return chunks.join("\n");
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
