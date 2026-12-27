import { compareScreenshot } from "./visual.mjs";
import { PAGE_ASSERTION_KINDS, validatePageAssertion } from "./page-assertion-schema.mjs";
export { PAGE_ASSERTION_KINDS, validatePageAssertion };

/**
 * @param {import("playwright-core").Page} page
 * @param {object} check
 * @param {{ baselineRoot?: string }} [options]
 */
export async function evaluatePageAssertion(page, check, { baselineRoot } = {}) {
  validatePageAssertion(check);
  try {
    if (check.kind === "screenshot_matches") return await compareScreenshot(page, check, baselineRoot);
    if (check.kind === "accessible_role" || check.kind === "accessible_label") {
      const locator = check.kind === "accessible_label" ? page.getByLabel(check.label, { exact: true })
        : page.getByRole(check.role, { name: check.name, exact: true });
      const observed = await locator.count();
      const expected = check.count ?? 1;
      return { ok: observed === expected, details: { expected, observed } };
    }
    if (check.kind === "accessibility") {
      const result = await page.evaluate(basicAccessibility);
      if (result.details.unavailable) return result;
      // Ask Playwright for computed accessible names. Placeholder text or
      // textContent alone cannot establish that a control is labelled.
      const roles = /** @type {const} */ (["button", "link", "textbox", "checkbox", "combobox", "radio", "searchbox"]);
      const counts = await Promise.all(roles.map(role => page.getByRole(role, { name: "", exact: true }).count()));
      for (const [i, count] of counts.entries()) {
        if (count && result.details.rules.length < 10) result.details.rules.push("unnamed-" + roles[i]);
        result.details.observed += count;
      }
      return { ok: result.details.observed === 0, details: result.details };
    }
    if (["element_enabled", "element_disabled"].includes(check.kind)) {
      // Use Playwright's native disabled semantics (including fieldsets and
      // ARIA ancestors) on an element resolved by the browser's CSS engine.
      const handle = await page.evaluateHandle(selector => {
        const matches = document.querySelectorAll(selector);
        return matches.length === 1 ? matches[0] : null;
      }, check.selector);
      try {
        const node = handle.asElement();
        const expected = check.kind === "element_enabled";
        const observed = node ? await node.isEnabled() : null;
        return { ok: observed === expected, details: { expected_enabled: expected, observed_enabled: observed } };
      } finally { await handle.dispose(); }
    }
    return await page.evaluate(checkDom, check);
  } catch (error) {
    // A navigation can replace the execution context or detach a handle
    // between lookup and inspection. Never publish the Playwright error.
    const firstLine = String(error?.message ?? "").split("\n", 1)[0];
    const retryable = /Execution context was destroyed|Cannot find context with specified id|Element is not attached to the DOM/.test(firstLine);
    return { ok: false, message: "Page assertion could not read the required state.",
      details: { unavailable: true, retryable } };
  }
}

// A fixed function reads one DOM turn. Only a verdict or bounded facts cross
// back over CDP. No public page map or diagnostic acquires form-field values.
function checkDom(a) {
  const result = (ok, expected, observed) => ({ ok, details: { expected, observed } });
  if (a.kind === "viewport_fit") {
    const viewport = document.documentElement.clientWidth;
    const content = document.documentElement.scrollWidth;
    return result(content <= viewport, { max_width: viewport }, { width: content });
  }
  // Keep the origin check and read in one browser turn. A missing,
  // cross-origin or still-loading frame cannot establish absence.
  let root = document;
  let frame;
  if (a.frame) {
    const frames = document.querySelectorAll(a.frame);
    frame = frames.length === 1 && frames[0].localName === "iframe" ? frames[0] : null;
    root = frame?.contentDocument;
    if (!root || root.readyState !== "complete" || root.URL === "about:blank") {
      // A missing frame can mount later. Multiple matches, a non-frame
      // element or an inaccessible document cannot establish a safe read.
      const retryable = frames.length === 0 || Boolean(root);
      return { ok: false, message: "Expected one loaded same-origin iframe.",
        details: { unavailable: true, capability: "frame_document", retryable } };
    }
  }
  const matches = root.querySelectorAll(a.selector);
  if (a.kind === "element_count") return result(matches.length === a.equals, a.equals, matches.length);
  if (matches.length !== 1) return { ok: false, message: "Expected one element.", details: { expected: 1, observed: matches.length } };
  const el = matches[0];
  if (a.kind === "computed_style") {
    const actual = getComputedStyle(el).getPropertyValue(a.property);
    return result(actual === a.equals, a.equals, actual);
  }
  if (["element_text", "element_value", "attribute_equals"].includes(a.kind)) {
    let actual;
    if (a.kind === "element_text") {
      // The browser checks ancestors up to the document boundary. A frame
      // can hide an otherwise visible document, so check its host as well.
      const visible = node => node.checkVisibility({ visibilityProperty: true, opacityProperty: true });
      const hasArea = box => box.width > 0 && box.height > 0;
      const hidden = () => result(false, "visible text", "hidden");
      if (!visible(el) || (frame && (!visible(frame) || !hasArea(frame.getBoundingClientRect())))) return hidden();
      // An empty status can have no height after its message is cleared.
      actual = el.innerText;
      if (actual) {
        const failure = checkTextRuns(hidden, hasArea);
        if (failure) return failure;
      }
      const bounds = el.getBoundingClientRect();
      if (actual && !hasArea(bounds)) {
        // Text may visibly overflow an empty box. A zero scale collapses
        // both the box and its contents.
        const style = getComputedStyle(el);
        if ((!bounds.width && style.overflowX !== "visible") || (!bounds.height && style.overflowY !== "visible")) return hidden();
        const range = root.createRange();
        range.selectNodeContents(el);
        if (!hasArea(range.getBoundingClientRect())) return hidden();
      }
    }
    if (a.kind === "element_value" && el.matches("input,textarea,select")) actual = el.value;
    if (a.kind === "attribute_equals") actual = el.getAttribute(a.attribute);
    const ok = actual === a.equals;
    const displayable = a.kind === "element_text" || (a.kind === "attribute_equals"
      && /^(role|aria-(expanded|selected|checked|disabled|pressed|hidden|current)|data-state)$/.test(a.attribute));
    if (!ok && displayable) {
      const sample = text => text == null ? null : text.length <= 160 ? text : { length: text.length };
      return result(false, sample(a.equals), sample(actual));
    }
    return result(ok, { length: a.equals.length }, actual == null ? null : { length: actual.length, equal: ok });
  }
  if (a.kind === "focused") return result(document.activeElement === el, true, document.activeElement === el);
  const box = el.getBoundingClientRect();
  if (!box.width || !box.height) {
    // A collapsed panel still has a layout box. display:none has none,
    // even though getBoundingClientRect() returns zeros for both.
    const measuredZero = a.kind === "element_box" && ((a.width === 0 && box.width === 0)
      || (a.height === 0 && box.height === 0));
    if (!measuredZero || !el.getClientRects().length) return result(false, "rendered box", null);
  }
  if (a.kind === "hit_target") {
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return result(el.contains(hit), "center receives pointer", { x, y, hit: hit?.localName ?? null });
  }
  if (a.kind === "font_size_at_least") {
    const px = parseFloat(getComputedStyle(el).fontSize);
    return result(Number.isFinite(px) && px >= a.min_px, { min_px: a.min_px }, { px });
  }
  if (a.kind === "element_box") {
    const keys = ["x", "y", "width", "height"].filter(key => key in a);
    return result(keys.every(key => Math.abs(box[key] - a[key]) <= (a.tolerance_px ?? 0)),
      Object.fromEntries(keys.map(key => [key, a[key]])), Object.fromEntries(keys.map(key => [key, box[key]])));
  }
  if (a.kind === "in_viewport") {
    return result(box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
      { width: innerWidth, height: innerHeight }, box.toJSON());
  }
  if (a.kind === "no_overlap") {
    const others = document.querySelectorAll(a.other);
    if (others.length !== 1) return result(false, "one second element", others.length);
    const other = others[0].getBoundingClientRect();
    if (!other.width || !other.height) return result(false, "rendered second element", null);
    const area = Math.max(0, Math.min(box.right, other.right) - Math.max(box.left, other.left))
      * Math.max(0, Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top));
    return result(area === 0, { overlap_px2: 0 }, { overlap_px2: area });
  }
  if (a.kind !== "not_clipped") return result(false, "known check", null);
  // Axis-aligned scrollport rectangles. Compare the actual client box,
  // excluding scrollbars and borders, on each axis that clips overflow.
  const clips = value => ["auto", "scroll", "hidden", "clip"].includes(value);
  const style = getComputedStyle(el);
  if ((clips(style.overflowX) && el.scrollWidth > el.clientWidth + 1)
    || (clips(style.overflowY) && el.scrollHeight > el.clientHeight + 1)) return result(false, "unclipped", "own content clipped");
  // Absolute and fixed boxes escape overflow between the box and its
  // containing block. A viewport-fixed control has no offset parent.
  // Follow that jump even when the positioned box wraps the target.
  const clipParent = node => {
    const position = getComputedStyle(node).position;
    return position === "fixed" || position === "absolute" ? node.offsetParent : node.parentElement;
  };
  for (let parent = clipParent(el); parent; parent = clipParent(parent)) {
    const parentStyle = getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    const x = bounds.left + parent.clientLeft, y = bounds.top + parent.clientTop;
    if ((clips(parentStyle.overflowX) && (box.left < x - 1 || box.right > x + parent.clientWidth + 1))
      || (clips(parentStyle.overflowY) && (box.top < y - 1 || box.bottom > y + parent.clientHeight + 1))) {
      return result(false, "unclipped", "ancestor clips element");
    }
  }
  return result(true, "unclipped", "unclipped");

  // This runs inside page.evaluate. Preserve native innerText exactly.
  // Dropping invisible words could turn "Not saved" into a passing "saved".
  function checkTextRuns(hidden, hasArea) {
    const walker = root.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = root.createRange();
    // Slotted text inherits paint from the slot. Follow the rendered path
    // through open shadow roots without changing which text innerText reads.
    const parent = node => node.assignedSlot ?? node.parentElement
      ?? (node.parentNode?.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? node.parentNode.host : null);
    const checked = new Set();
    let count = 0;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (++count > 10000) return { ok: false, message: "Select a smaller text container.",
        details: { unavailable: true, reason: "text_node_limit" } };
      if (!/[^\s\p{Default_Ignorable_Code_Point}]/u.test(text.nodeValue)) continue;

      // Ignore text outside the rendered layout, including closed details.
      // A display:contents wrapper can contribute text without its own box.
      const owner = parent(text);
      const style = getComputedStyle(owner);
      if (style.visibility !== "visible" || style.contentVisibility === "hidden") continue;
      if (style.display !== "contents" && !owner.checkVisibility()) continue;
      range.selectNodeContents(text);
      const rects = range.getClientRects();
      if (!rects.length) continue;
      if (!Array.from(rects).some(hasArea)) return hidden();

      // A descendant cannot override zero opacity on a containing box.
      for (let box = owner; box && !checked.has(box); box = parent(box)) {
        const css = getComputedStyle(box);
        if (css.display !== "contents" && (css.opacity === "0" || /\bopacity\(0\)/.test(css.filter))) return hidden();
        checked.add(box);
      }
      // Chromium serializes a zero-alpha fill as rgba(..., 0) or a
      // modern color function ending in / 0). Honor explicit fill overrides.
      if (/^rgba\(.+, 0\)$| \/ 0\)$/.test(style.webkitTextFillColor || style.color)) {
        let paint = owner;
        while (paint && getComputedStyle(paint).backgroundClip !== "text") paint = parent(paint);
        if (paint || style.textShadow !== "none" || parseFloat(style.webkitTextStrokeWidth) > 0) {
          return { ok: false, message: "Text uses a transparent fill with other paint. Use screenshot_matches to verify it.",
            details: { unavailable: true, retryable: true, reason: "text_paint" } };
        }
        return hidden();
      }
    }
  }
}

// Deliberately small document checks. Named roles/labels use Playwright's
// accessibility algorithms above; focus is checked after real keyboard input.
function basicAccessibility() {
  const rules = [];
  const elements = document.getElementsByTagName("*");
  if (elements.length > 10000) return { ok: false, details: { unavailable: true, reason: "document_limit" } };
  if (!document.documentElement.lang.trim()) rules.push("document-lang");
  if (!document.title.trim()) rules.push("document-title");
  const ids = new Set();
  let total = rules.length;
  for (const el of elements) {
    let rule;
    if (el.id && ids.has(el.id)) rule = "duplicate-id";
    else if ("tabIndex" in el && Number(el.tabIndex) > 0) rule = "positive-tabindex";
    else if (el.matches("img:not([alt]):not([role=presentation]):not([role=none])") && !el.closest("[hidden],[aria-hidden=true]")) rule = "img-alt";
    if (el.id) ids.add(el.id);
    if (rule) { total++; if (rules.length < 10) rules.push(rule); }
  }
  return { ok: total === 0, details: { expected: 0, observed: total, rules } };
}

// A hung renderer does not service page.evaluate. Bound the wait so the
// runner can still close the session. Only read operations use this guard.
export async function boundedPageRead(promise, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Page inspection timed out.")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
