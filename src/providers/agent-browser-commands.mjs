// Shared agent-browser command helpers.
//
// Both the Firecrawl adapter (remote: POST the command string to
// /v2/browser/{id}/execute) and the local adapter (run the same command string
// through `/bin/sh -c` against a local agent-browser daemon) build identical
// agent-browser command strings and normalize identical snapshot/screenshot
// output. This module owns that shared construction so the two adapters share,
// not fork, the logic.
//
// Redaction differs per provider (Firecrawl redacts session cdp/live-view
// secrets; local has none), so the page-map normalizer takes an injected
// `redact(value) -> value` string redactor. It defaults to identity.

import { renderedTextNormalizedExpression } from "../core/rendered-text.mjs";

// Full accessibility snapshot: `-i` drops ordinary rendered text (paragraphs,
// KPI values, summaries). Browsey parses this into separate bounded content and
// actionable-element collections, excluding value-bearing control subtrees.
export const PAGE_MAP_SNAPSHOT_COMMAND = "agent-browser --json snapshot --urls -d 5";
// Action resolution must enumerate the whole accessibility tree. The result is
// still capped in memory and explicitly marked incomplete when that cap is hit.
export const ACTION_OBSERVATION_SNAPSHOT_COMMAND = "agent-browser --json snapshot --urls";
export const ACTION_OBSERVATION_MAX_ELEMENTS = 1000;
export const SCREENSHOT_COMMAND =
  [
    'tmp="$(mktemp /tmp/browsey-screenshot-XXXXXX.png)"',
    'cleanup(){ rm -f "$tmp"; }',
    "trap cleanup EXIT HUP INT TERM",
    'agent-browser screenshot "$tmp" >/dev/null',
    "status=$?",
    'if [ "$status" -eq 0 ]; then base64 "$tmp"; status=$?; fi',
    'exit "$status"',
  ].join("; ");
export const PAGE_MAP_SOURCE = "agent-browser-snapshot";

const INTERACTIVE_PAGE_MAP_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

const VALUE_BEARING_ROLES = new Set([
  "combobox",
  "searchbox",
  "slider",
  "spinbutton",
  "textbox",
]);
const PAGE_MAP_CONTENT_MAX_ITEMS = 200;
const PAGE_MAP_TEXT_MAX_CHARS = 20000;

const identity = (value) => value;

export function commandVerb(command) {
  return Array.isArray(command) && typeof command[0] === "string"
    ? command[0].toLowerCase()
    : null;
}

export function buildExecuteCode(command, screenshotOptions = null) {
  const verb = commandVerb(command);

  if (verb === "screenshot") {
    return {
      code: screenshotOptions === null
        ? SCREENSHOT_COMMAND
        : buildScreenshotCommand(screenshotOptions),
      verb,
      evidence_kind: "screenshot",
    };
  }

  const renderedTextWait = buildRenderedTextWait(command, verb);
  if (renderedTextWait) {
    return {
      code: `agent-browser ${renderedTextWait.map(shellQuote).join(" ")}`,
      verb,
    };
  }

  const protectedInput = protectDashPrefixedInputValue(command, verb);
  if (protectedInput) return { code: protectedInput, verb };
  return { code: `agent-browser ${command.map(shellQuote).join(" ")}`, verb };
}

function buildRenderedTextWait(command, verb) {
  if (verb !== "wait") return null;

  let expected = null;
  const remaining = [];
  for (let index = 1; index < command.length; index += 1) {
    const token = command[index];
    const normalized = String(token).toLowerCase();
    if (normalized === "--text" || normalized === "-t") {
      if (index + 1 >= command.length) return null;
      expected = command[index + 1];
      index += 1;
      continue;
    }
    if (normalized.startsWith("--text=")) {
      expected = token.slice(token.indexOf("=") + 1);
      continue;
    }
    remaining.push(token);
  }

  if (expected === null) return null;
  return ["wait", "--fn", renderedTextNormalizedExpression(expected), ...remaining];
}

function buildScreenshotCommand(options) {
  const args = ["agent-browser", "screenshot"];
  if (options.full_page) args.push("--full");
  if (options.annotate) args.push("--annotate");
  if (options.target) {
    const target = options.target.startsWith("-")
      ? `css=${options.target}`
      : options.target;
    args.push(shellQuote(target));
  }
  args.push('"$tmp"');
  return [
    'tmp="$(mktemp /tmp/browsey-screenshot-XXXXXX.png)"',
    'cleanup(){ rm -f "$tmp"; }',
    "trap cleanup EXIT HUP INT TERM",
    `${args.join(" ")} >/dev/null`,
    "status=$?",
    'if [ "$status" -eq 0 ]; then base64 "$tmp"; status=$?; fi',
    'exit "$status"',
  ].join("; ");
}

export function parseOpenUrl(command) {
  const token = command[1];
  if (!hasText(token)) return null;
  try {
    return new URL(token).href;
  } catch {
    return null;
  }
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function protectDashPrefixedInputValue(command, verb) {
  let valueIndex = null;
  if (verb === "fill" || verb === "type") {
    valueIndex = 2;
  } else if (
    verb === "keyboard" &&
    ["type", "inserttext"].includes(String(command[1] ?? "").toLowerCase())
  ) {
    valueIndex = 2;
  } else if (verb === "find") {
    const actionIndex = String(command[1] ?? "").toLowerCase() === "nth" ? 4 : 3;
    if (String(command[actionIndex] ?? "").toLowerCase() === "fill") {
      valueIndex = actionIndex + 1;
    }
  }

  const hasDashValue = valueIndex !== null &&
    command.slice(valueIndex).some((token) => String(token).startsWith("-"));
  if (valueIndex === null || !hasDashValue) return null;

  // Agent Browser's ordinary CLI parser treats dash-leading input as options.
  // JSON batch keeps argv boundaries explicit. Encode the JSON before building
  // shell code so Steel's command decorator can only see and rewrite the one
  // real `agent-browser` invocation, never a user value containing that text.
  const payload = Buffer.from(JSON.stringify([command]), "utf8").toString("base64");
  const decoder = "process.stdout.write(Buffer.from(process.argv[1],'base64'))";
  return `node -e ${shellQuote(decoder)} ${shellQuote(payload)} | ` +
    "agent-browser batch --bail --json";
}

export function decodeScreenshotBytes(stdout) {
  const base64 = typeof stdout === "string" ? stdout.replace(/\s+/g, "") : "";
  if (base64 === "") {
    throw new Error("Screenshot output was empty.");
  }

  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength === 0) {
    throw new Error("Screenshot output was malformed.");
  }
  return bytes;
}

export function summarizeScreenshotExecuteOutput(output, byteLength = null) {
  return {
    ...output,
    stdout: byteLength === null
      ? `[screenshot-output:${String(output.stdout ?? "").length}]`
      : `[screenshot-bytes:${byteLength}]`,
    result: null,
  };
}

export function summarizePageMapExecuteOutput(output, redact = identity) {
  const stderr = redact(String(output?.stderr ?? "")).slice(0, 2000);
  return {
    ...output,
    stdout: `[page-map-output:${String(output?.stdout ?? "").length}]`,
    stderr,
    result: null,
  };
}

export function normalizePageMap(raw, output, session, options, redact = identity) {
  const extracted = extractAgentBrowserSnapshotPayload(raw, output);
  if (!extracted.ok) {
    return { ok: false, message: "Agent Browser snapshot output was not valid JSON." };
  }

  const payload = extracted.payload;
  if (payload?.success === false || payload?.error) {
    return { ok: false, message: "Agent Browser snapshot failed." };
  }

  const data = isPlainObject(payload?.data) ? payload.data : payload;
  const refs = isPlainObject(data?.refs) ? data.refs : {};
  const snapshot = typeof data?.snapshot === "string" ? data.snapshot : "";
  const actionMode = options.mode === "action";
  const snapshotEntries = extractSnapshotEntries(snapshot);
  const allContent = extractSnapshotContent(snapshot, {
    deduplicate: !actionMode,
  });
  const elementRefs = orderedElementRefs(refs, snapshotEntries).filter(
    actionMode ? () => true : isInteractivePageMapEntry,
  );
  const url = firstString(data?.origin, data?.url, session.current_url);
  const elements = elementRefs
    .slice(0, options.max_elements)
    .map((entry) => normalizePageMapElement(entry, options, redact))
    .filter(Boolean);

  const normalizedContent = allContent.map((item) => ({
    ...item,
    visible: actionMode ? observedContentVisibility(item, refs) : true,
  }));
  const content = normalizedContent
    .slice(0, PAGE_MAP_CONTENT_MAX_ITEMS)
    .map((item) => ({
      ...item,
      text: redact(item.text),
      ...(item.ref ? { ref: redact(item.ref) } : {}),
    }));
  const textContent = actionMode
    ? normalizedContent.filter((item) => item.visible === true)
    : normalizedContent;
  const visibleText = textContent.map((item) => item.text).join("\n");
  const redactedText = visibleText ? redact(visibleText) : "";
  const boundedText = redactedText.slice(0, PAGE_MAP_TEXT_MAX_CHARS);
  const contentTruncated = allContent.length > content.length;
  const textTruncated = redactedText.length > boundedText.length;
  const sourceTruncated = snapshotEnumerationTruncated(payload, data);

  if (actionMode) {
    return {
      ok: true,
      page_map: {
        url: url ? redact(url) : null,
        url_observed: hasText(data?.origin) || hasText(data?.url),
        text: boundedText,
        text_observed: typeof data?.snapshot === "string",
        text_truncated: textTruncated,
        content,
        content_complete: !contentTruncated && !textTruncated && !sourceTruncated,
        elements,
        enumeration_complete: elementRefs.length === elements.length && !sourceTruncated,
      },
    };
  }

  return {
    ok: true,
    page_map: {
      source: PAGE_MAP_SOURCE,
      scope: options.scope,
      url: url ? redact(url) : null,
      text: boundedText || null,
      text_truncated: textTruncated,
      content,
      content_count: allContent.length,
      max_content_items: PAGE_MAP_CONTENT_MAX_ITEMS,
      content_truncated: contentTruncated,
      content_complete: !contentTruncated && !textTruncated && !sourceTruncated,
      elements,
      element_count: elements.length,
      raw_element_count: elementRefs.length,
      max_elements: options.max_elements,
      truncated: elementRefs.length > elements.length,
    },
  };
}

export function snapshotText(raw, output) {
  const extracted = extractAgentBrowserSnapshotPayload(raw, output);
  if (!extracted.ok) return output?.stdout ?? "";

  const payload = extracted.payload;
  const data = isPlainObject(payload?.data) ? payload.data : payload;
  return firstString(data?.snapshot, data?.text, output?.stdout) ?? "";
}

function isInteractivePageMapEntry(entry) {
  return isInteractiveEntry(entry) && isVisiblePageMapEntry(entry.raw);
}

function isInteractiveEntry(entry) {
  const role = firstString(entry.raw.role, entry.role);
  return role ? INTERACTIVE_PAGE_MAP_ROLES.has(role.toLowerCase()) : false;
}

function isVisiblePageMapEntry(raw) {
  const hidden = firstBoolean(raw.hidden, raw.isHidden, raw.ariaHidden, raw["aria-hidden"]);
  if (hidden === true) return false;

  const visible = firstBoolean(raw.visible, raw.isVisible);
  return visible ?? true;
}

function extractAgentBrowserSnapshotPayload(raw, output) {
  for (const candidate of [raw?.result, output?.result, raw?.stdout, output?.stdout]) {
    const parsed = parseMaybeJson(candidate);
    if (!parsed.ok) continue;
    if (looksLikeAgentBrowserSnapshot(parsed.value)) {
      return { ok: true, payload: parsed.value };
    }
  }

  return { ok: false };
}

function parseMaybeJson(value) {
  if (isPlainObject(value)) return { ok: true, value };

  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false };
  }

  try {
    return { ok: true, value: JSON.parse(value.trim()) };
  } catch {
    return { ok: false };
  }
}

function looksLikeAgentBrowserSnapshot(value) {
  if (!isPlainObject(value)) return false;
  if (isPlainObject(value.data)) {
    return isPlainObject(value.data.refs) || typeof value.data.snapshot === "string";
  }
  return isPlainObject(value.refs) || typeof value.snapshot === "string";
}

function extractSnapshotEntries(snapshot) {
  const entries = new Map();

  for (const line of snapshot.split(/\r?\n/)) {
    // Real agent-browser emits the ref anywhere in the annotation bracket, e.g.
    // `[level=1, ref=e1]` (ref last) as well as `[ref=e2, url=...]` (ref first).
    // Match `ref=` on a word boundary so leading attributes don't hide it; `\b`
    // still excludes `href=`.
    const ref = line.match(/\bref=([^,\]\s]+)/)?.[1];
    if (!ref || entries.has(ref)) continue;

    const role = line.match(/^\s*-\s*([^\s"]+)/)?.[1] ?? null;
    const label = extractQuotedSnapshotLabel(line);
    entries.set(ref, { ref, role, label });
  }

  return entries;
}

// Full snapshots expose form values as descendant StaticText nodes. Parse the
// indentation tree so content under value-bearing controls is excluded while
// ordinary page copy remains observable. Accessible control labels still
// appear elsewhere in the tree and actionable elements retain their labels.
function extractSnapshotContent(snapshot, { deduplicate = true } = {}) {
  const content = [];
  const seenText = new Set();
  let excludedSubtreeIndent = null;

  const addContent = (role, text, ref) => {
    if (!hasText(text)) return;
    const key = text.replace(/\s+/g, " ").trim();
    if (deduplicate && seenText.has(key)) return;
    if (deduplicate) seenText.add(key);
    content.push({
      role: role.toLowerCase(),
      text: text.trim(),
      ...(ref ? { ref } : {}),
    });
  };

  for (const line of snapshot.split(/\r?\n/)) {
    const node = line.match(/^(\s*)-\s*([^\s"]+)/);
    if (!node) continue;

    const indent = node[1].length;
    if (excludedSubtreeIndent !== null) {
      if (indent > excludedSubtreeIndent) continue;
      excludedSubtreeIndent = null;
    }

    const role = node[2];
    const text = extractQuotedSnapshotLabel(line);
    const ref = line.match(/\bref=([^,\]\s]+)/)?.[1] ?? null;
    if (VALUE_BEARING_ROLES.has(role.toLowerCase())) {
      // The quoted accessible name is a label, not the value after `:`.
      addContent(role, text, ref);
      excludedSubtreeIndent = indent;
      continue;
    }

    addContent(role, text, ref);
  }

  return content;
}

function observedContentVisibility(item, refs) {
  if (!hasText(item?.ref)) return null;
  const raw = isPlainObject(refs[item.ref]) ? refs[item.ref] : {};
  return normalizeObservedVisible(raw).value;
}

function extractQuotedSnapshotLabel(line) {
  const match = line.match(/"((?:\\.|[^"\\])*)"/);
  if (!match) return null;

  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

function orderedElementRefs(refs, snapshotEntries) {
  const ordered = [];
  const seen = new Set();

  for (const entry of snapshotEntries.values()) {
    ordered.push({ ...entry, raw: isPlainObject(refs[entry.ref]) ? refs[entry.ref] : {} });
    seen.add(entry.ref);
  }

  for (const [ref, raw] of Object.entries(refs)) {
    if (seen.has(ref)) continue;
    ordered.push({ ref, raw: isPlainObject(raw) ? raw : {} });
  }

  return ordered;
}

function normalizePageMapElement(entry, options, redact) {
  const raw = entry.raw;
  const element = {
    ref: redact(entry.ref),
  };
  const role = firstString(raw.role, entry.role);
  const label = firstString(raw.name, raw.label, entry.label);
  const text = firstString(raw.text);
  const selectors = options.include_selectors
    ? normalizeSelectorCandidates(entry.ref, raw, redact)
    : [];
  const actionMode = options.mode === "action";
  const observedVisible = normalizeObservedVisible(raw);
  const observedEnabled = normalizeObservedEnabled(raw);
  const visible = actionMode ? observedVisible.value : observedVisible.value ?? true;
  const enabled = actionMode ? observedEnabled.value : observedEnabled.value ?? true;
  const checked = firstBoolean(raw.checked, raw.isChecked);
  const value = options.include_values && typeof raw.value === "string" ? raw.value : null;
  const bounds = options.include_bounds ? normalizeBounds(raw.bounds ?? raw.boundingBox ?? raw.box) : null;

  if (role) element.role = redact(role);
  if (label) element.label = redact(label);
  if (text && text !== label) element.text = redact(text);
  if (actionMode || value !== null) element.value = value;
  if (selectors.length > 0) element.selectors = selectors;
  if (actionMode || visible !== null) element.visible = visible;
  if (actionMode || enabled !== null) element.enabled = enabled;
  if (actionMode || checked !== null) element.checked = checked;
  if (bounds) element.bounds = bounds;
  if (actionMode) {
    element.observed = {
      visible: observedVisible.observed,
      enabled: observedEnabled.observed,
      checked: checked !== null,
      value: typeof raw.value === "string",
    };
  }

  return element;
}

function normalizeSelectorCandidates(ref, raw, redact) {
  const candidates = [];
  if (hasText(ref)) candidates.push(`@${ref}`);

  for (const selector of [raw.selector, raw.css, raw.xpath]) {
    if (hasText(selector)) candidates.push(selector.trim());
  }

  if (Array.isArray(raw.selectors)) {
    for (const selector of raw.selectors) {
      if (hasText(selector)) candidates.push(selector.trim());
    }
  }

  return Array.from(new Set(candidates))
    .slice(0, 5)
    .map((selector) => redact(selector));
}

function normalizeObservedVisible(raw) {
  const visible = firstBoolean(raw.visible, raw.isVisible);
  if (visible !== null) return { value: visible, observed: true };

  const hidden = firstBoolean(raw.hidden, raw.isHidden, raw.ariaHidden, raw["aria-hidden"]);
  if (hidden === true) return { value: false, observed: true };
  return { value: null, observed: false };
}

function normalizeObservedEnabled(raw) {
  const enabled = firstBoolean(raw.enabled, raw.isEnabled);
  if (enabled !== null) return { value: enabled, observed: true };
  if (typeof raw.disabled === "boolean") return { value: !raw.disabled, observed: true };
  return { value: null, observed: false };
}

function snapshotEnumerationTruncated(payload, data) {
  return [
    payload?.truncated,
    payload?.isTruncated,
    payload?.is_truncated,
    data?.truncated,
    data?.isTruncated,
    data?.is_truncated,
  ].some((value) => value === true);
}

function normalizeBounds(bounds) {
  if (!isPlainObject(bounds)) return null;

  const x = numberOrNull(bounds.x ?? bounds.left);
  const y = numberOrNull(bounds.y ?? bounds.top);
  const width = numberOrNull(bounds.width);
  const height = numberOrNull(bounds.height);
  if (x === null || y === null || width === null || height === null) return null;

  return { x, y, width, height };
}

function firstString(...values) {
  for (const value of values) {
    if (hasText(value)) return value.trim();
  }
  return null;
}

function firstBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return null;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function hasText(value) {
  return typeof value === "string" && value.trim() !== "";
}
