import { LABEL } from "./labels.mjs";

// Labels, role/name pairs and @refs keep their page-map meaning. Use css=
// for ambiguous selectors (e.g. a bare tag that could also be a label).
export function visibilitySelector(condition) {
  if (condition?.kind !== "visible" && condition?.kind !== "gone") return null;
  if (typeof condition.target !== "string") return null;
  const target = condition.target.trim();
  if (target.startsWith("css=")) return target.slice(4);
  return /^(?:[.#]|(?:[a-z][\w-]*)?\[)/i.test(target) ? target : null;
}

// Use the browser's selector engine. Only a boolean leaves the page. An
// invalid selector must never be interpreted as evidence of disappearance.
export function selectorVisibilityExpression(selector) {
  return `(() => {
    try {
      const nodes = document.querySelectorAll(${JSON.stringify(selector)});
      for (const node of nodes) {
        const box = node.getBoundingClientRect();
        if (box.width > 0 && box.height > 0 && getComputedStyle(node).visibility === "visible") return true;
      }
      return false;
    } catch {
      return null;
    }
  })()`;
}

export function selectorObservation(output, url) {
  const value = output.stdout?.trim();
  if (value !== "true" && value !== "false") {
    return { ok: false, label: LABEL.OBSERVATION_FAILED, message: "Could not observe selector visibility." };
  }
  return { ok: true, state: { url, text: "", selectorVisible: value === "true" } };
}
