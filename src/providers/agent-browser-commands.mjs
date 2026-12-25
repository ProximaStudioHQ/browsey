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
import {
  PAGE_MAP_DRILLABLE_ROLES,
  PAGE_MAP_STRUCTURE_ROLES,
} from "../core/page-map.mjs";

// Full accessibility snapshot: `-i` drops ordinary rendered text (paragraphs,
// KPI values, summaries). Browsey bounds the normalized public result instead
// of depth-capping the source; a depth-limited source cannot truthfully prove
// structure completeness or semantic-scope absence.
export const PAGE_MAP_SNAPSHOT_COMMAND = "agent-browser --json snapshot --urls";
export const ACTIVE_SURFACE_SNAPSHOT_COMMAND =
  "agent-browser --json snapshot --urls -s ':modal, [role=\"dialog\"][aria-modal=\"true\"], [role=\"alertdialog\"][aria-modal=\"true\"]'";
// Action resolution must enumerate the whole accessibility tree. The result is
// still capped in memory and explicitly marked incomplete when that cap is hit.
export const ACTION_OBSERVATION_SNAPSHOT_COMMAND = "agent-browser --json snapshot --urls";
export const ACTION_OBSERVATION_MAX_ELEMENTS = 1000;
export const SCREENSHOT_COMMAND = buildScreenshotCommand({});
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
    // BSD mktemp only randomizes trailing Xs. Give every capture a private
    // directory and keep the extension the browser needs on the inner file.
    'dir="$(mktemp -d "${TMPDIR:-/tmp}/browsey-screenshot-XXXXXXXX")" || exit 1',
    'tmp="$dir/capture.png"',
    'cleanup(){ rm -f "$tmp" && rmdir "$dir" || exit 1; }',
    "trap cleanup EXIT",
    "trap 'exit 1' HUP INT TERM",
    `${args.join(" ")} >/dev/null`,
    "status=$?",
    'if [ "$status" -eq 0 ]; then base64 < "$tmp"; status=$?; fi',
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

export function normalizePageMap(
  raw,
  output,
  session,
  options,
  redact = identity,
  activeRaw = null,
) {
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
  const url = firstString(data?.origin, data?.url, session.current_url);
  const sourceTruncated = snapshotEnumerationTruncated(payload, data);
  const selected = selectSnapshotScope(snapshot, options.within);
  const activeSnapshot = activeRaw
    ? snapshotText(activeRaw.raw ?? activeRaw, activeRaw.output ?? activeRaw)
    : "";
  const active = prioritizeActiveSurface(selected.snapshot, refs, activeSnapshot);

  if (!actionMode && options.detail === "structure") {
    return normalizePageMapStructure({
      snapshot: selected.snapshot,
      active,
      selected,
      refs,
      url,
      options,
      sourceTruncated,
      redact,
    });
  }

  const observationSnapshot = active.snapshot;
  const snapshotEntries = extractSnapshotEntries(observationSnapshot);
  const allContent = extractSnapshotContent(observationSnapshot, {
    // Preserve repeated labels inside explicit `within` subtrees so dense lists
    // do not silently lose repeated tags, statuses, or subsystem labels.
    deduplicate: !actionMode && !options.within,
    includeDisclosureState: !actionMode,
    skipOwnLabelText: !actionMode,
  });
  const elementRefs = orderedElementRefs(refs, snapshotEntries, {
    includeUnlisted: actionMode || !options.within,
  }).filter(
    actionMode ? () => true : isInteractivePageMapEntry,
  );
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
      scope: selected.scope
        ? redactPageMapScope(selected.scope, redact)
        : options.scope,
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
      ...(active.active_surface
        ? { active_surface: redactActiveSurface(active.active_surface, redact) }
        : {}),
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

export function snapshotHasDialog(raw, output) {
  return parseSnapshotNodes(snapshotText(raw, output)).some((node) =>
    node.role === "dialog" || node.role === "alertdialog");
}

function selectSnapshotScope(snapshot, within) {
  if (!within) return { snapshot, scope: null };

  const nodes = parseSnapshotNodes(snapshot);
  const matches = nodes.filter((node) => {
    if (node.role !== within.role) return false;
    if (within.name === null) return true;
    const actual = normalizeSemanticText(node.name);
    const expected = normalizeSemanticText(within.name);
    return within.exact ? actual === expected : actual.includes(expected);
  });
  const match = matches[within.occurrence - 1] ?? null;

  return {
    snapshot: match ? snapshotLines(snapshot).slice(match.line, match.end_line).join("\n") : "",
    scope: {
      kind: "semantic_subtree",
      requested: { ...within },
      match_count: matches.length,
      selected: match !== null,
      ...(match
        ? {
            matched: {
              role: match.role,
              name: match.name,
              occurrence: within.occurrence,
            },
          }
        : {}),
    },
  };
}

function prioritizeActiveSurface(snapshot, refs, activeSnapshot) {
  const nodes = parseSnapshotNodes(snapshot);
  const modalNodes = parseSnapshotNodes(activeSnapshot).filter((node) =>
    ["alertdialog", "dialog"].includes(node.role));
  const visibleDialogs = nodes.filter((node) =>
    ["alertdialog", "dialog"].includes(node.role) && nodeIsVisible(node, refs));
  const exactMatches = visibleDialogs.filter((node) =>
    node.ref && modalNodes.some((modal) => modal.ref === node.ref));
  const exactKeys = new Set(exactMatches.map(semanticNodeKey));
  const sourceByKey = groupSemanticNodes(visibleDialogs);
  const modalByKey = groupSemanticNodes(modalNodes);
  const fallbackMatches = [];
  for (const [key, matchingModalNodes] of modalByKey) {
    if (exactKeys.has(key)) continue;
    const matchingSourceNodes = sourceByKey.get(key) ?? [];
    if (matchingSourceNodes.length !== 1 || matchingModalNodes.length !== 1) continue;
    const sourceNode = matchingSourceNodes[0];
    const modalNode = matchingModalNodes[0];
    // Refs are authoritative when both observations provide them. A mismatch
    // must not fall back to a coincidentally identical accessible name.
    if (sourceNode.ref && modalNode.ref && sourceNode.ref !== modalNode.ref) continue;
    fallbackMatches.push(sourceNode);
  }
  const candidates = [...exactMatches, ...fallbackMatches];
  const selected = candidates.sort((left, right) =>
    right.depth - left.depth || right.line - left.line)[0] ?? null;
  if (!selected) {
    return { snapshot, active_surface: null, range: null };
  }

  const lines = snapshotLines(snapshot);
  const activeLines = lines.slice(selected.line, selected.end_line);
  const backgroundLines = [
    ...lines.slice(0, selected.line),
    ...lines.slice(selected.end_line),
  ];
  return {
    snapshot: [...activeLines, ...backgroundLines].join("\n"),
    active_surface: { role: selected.role, name: selected.name },
    range: { start: selected.line, end: selected.end_line },
  };
}

function semanticNodeKey(node) {
  return `${node.role}\u0000${normalizeSemanticText(node.name)}`;
}

function groupSemanticNodes(nodes) {
  const grouped = new Map();
  for (const node of nodes) {
    const key = semanticNodeKey(node);
    const group = grouped.get(key) ?? [];
    group.push(node);
    grouped.set(key, group);
  }
  return grouped;
}

function normalizePageMapStructure({
  snapshot,
  active,
  selected,
  refs,
  url,
  options,
  sourceTruncated,
  redact,
}) {
  const nodes = parseSnapshotNodes(snapshot);
  const roleOccurrences = new Map();
  const namedOccurrences = new Map();
  const entries = nodes
    .filter((node) =>
      PAGE_MAP_STRUCTURE_ROLES.includes(node.role) && nodeIsVisible(node, refs))
    .map((node) => {
      const roleOccurrence = (roleOccurrences.get(node.role) ?? 0) + 1;
      roleOccurrences.set(node.role, roleOccurrence);
      const namedKey = `${node.role}\u0000${normalizeSemanticText(node.name)}`;
      const namedOccurrence = (namedOccurrences.get(namedKey) ?? 0) + 1;
      namedOccurrences.set(namedKey, namedOccurrence);
      // A named drill filters by role + name, so its occurrence is within that
      // identity. An unnamed drill filters by role alone, so it must use the
      // role-wide occurrence to select the same node.
      const occurrence = node.name ? namedOccurrence : roleOccurrence;
      return {
        role: node.role,
        ...(node.name ? { name: redact(node.name) } : {}),
        occurrence,
        drillable: PAGE_MAP_DRILLABLE_ROLES.includes(node.role),
        ...(node.level === null ? {} : { level: node.level }),
        active: active.range !== null &&
          node.line >= active.range.start && node.line < active.range.end,
      };
    });
  const prioritized = [
    ...entries.filter((entry) => entry.active),
    ...entries.filter((entry) => !entry.active),
  ];
  const maxStructure = options.max_structure ?? 60;
  const structure = prioritized.slice(0, maxStructure).map(({ active: _active, ...entry }) => entry);
  const truncated = entries.length > structure.length;

  return {
    ok: true,
    page_map: {
      source: PAGE_MAP_SOURCE,
      detail: "structure",
      scope: selected.scope
        ? redactPageMapScope(selected.scope, redact)
        : options.scope,
      url: url ? redact(url) : null,
      structure,
      structure_count: entries.length,
      max_structure: maxStructure,
      truncated,
      complete: !truncated && !sourceTruncated,
      ...(active.active_surface
        ? { active_surface: redactActiveSurface(active.active_surface, redact) }
        : {}),
    },
  };
}

function parseSnapshotNodes(snapshot) {
  const nodes = [];
  const stack = [];
  const lines = snapshotLines(snapshot);

  for (let line = 0; line < lines.length; line += 1) {
    const match = lines[line].match(/^(\s*)-\s*([^\s"]+)/);
    if (!match) continue;
    const indent = match[1].length;
    while (stack.length > 0 && stack.at(-1).indent >= indent) {
      stack.pop().end_line = line;
    }
    const node = {
      line,
      end_line: lines.length,
      indent,
      depth: stack.length,
      role: match[2].toLowerCase(),
      name: extractQuotedSnapshotLabel(lines[line]),
      ref: lines[line].match(/\bref=([^,\]\s]+)/)?.[1] ?? null,
      level: Number.isInteger(Number(lines[line].match(/\blevel=(\d+)/)?.[1]))
        ? Number(lines[line].match(/\blevel=(\d+)/)?.[1])
        : null,
    };
    nodes.push(node);
    stack.push(node);
  }

  while (stack.length > 0) stack.pop().end_line = lines.length;
  return nodes;
}

function snapshotLines(snapshot) {
  return snapshot === "" ? [] : snapshot.split(/\r?\n/);
}

function nodeIsVisible(node, refs) {
  if (!node.ref) return true;
  return isVisiblePageMapEntry(isPlainObject(refs[node.ref]) ? refs[node.ref] : {});
}

function normalizeSemanticText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().toLowerCase() : "";
}

function redactActiveSurface(surface, redact) {
  return {
    role: surface.role,
    ...(surface.name ? { name: redact(surface.name) } : {}),
  };
}

function redactPageMapScope(scope, redact) {
  const redactTarget = (target) => ({
    ...target,
    ...(typeof target?.name === "string" ? { name: redact(target.name) } : {}),
  });
  return {
    ...scope,
    requested: redactTarget(scope.requested),
    ...(scope.matched ? { matched: redactTarget(scope.matched) } : {}),
  };
}

function isInteractivePageMapEntry(entry) {
  return isInteractiveEntry(entry) && isVisiblePageMapEntry(entry.raw);
}

function isInteractiveEntry(entry) {
  const role = firstString(entry.raw.role, entry.role);
  return role ? INTERACTIVE_PAGE_MAP_ROLES.has(role.toLowerCase()) : false;
}

function isVisiblePageMapEntry(raw) {
  if ([
    raw.hidden,
    raw.isHidden,
    raw.ariaHidden,
    raw["aria-hidden"],
    raw.inert,
  ].some((value) => value === true)) return false;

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
  const frames = [];

  for (const line of snapshot.split(/\r?\n/)) {
    // Real agent-browser emits the ref anywhere in the annotation bracket, e.g.
    // `[level=1, ref=e1]` (ref last) as well as `[ref=e2, url=...]` (ref first).
    // Match `ref=` on a word boundary so leading attributes don't hide it; `\b`
    // still excludes `href=`.
    const indent = line.search(/\S/);
    if (indent === -1) continue;
    while (frames.length && frames.at(-1).indent >= indent) frames.pop();
    const ref = line.match(/\bref=([^,\]\s]+)/)?.[1];
    if (!ref || entries.has(ref)) continue;

    const role = line.match(/^\s*-\s*([^\s"]+)/)?.[1] ?? null;
    const label = extractQuotedSnapshotLabel(line);
    entries.set(ref, { ref, role, label, framePath: frames.map(frame => frame.ref) });
    if (role?.toLowerCase() === "iframe") frames.push({ ref, indent });
  }

  return entries;
}

// Their label is the text inside them. The label of a region or a list isn't.
const NAMED_BY_OWN_TEXT = new Set(["button", "heading", "link", "menuitem", "tab"]);

// Full snapshots expose form values as descendant StaticText nodes. Parse the
// indentation tree so content under value-bearing controls is excluded while
// ordinary page copy remains observable. Accessible control labels still
// appear elsewhere in the tree and actionable elements retain their labels.
function extractSnapshotContent(snapshot, {
  deduplicate = true, includeDisclosureState = false, skipOwnLabelText = false,
} = {}) {
  const content = [];
  const seenText = new Set();
  const labeled = [];
  const keyOf = (text) => text.replace(/\s+/g, " ").trim();
  let excludedSubtreeIndent = null;

  const addContent = (role, text, ref, expanded) => {
    if (!hasText(text)) return;
    const key = keyOf(text);
    if (deduplicate && seenText.has(key)) return;
    if (deduplicate) seenText.add(key);
    content.push({
      role: role.toLowerCase(),
      text: text.trim(),
      ...(ref ? { ref } : {}),
      ...(expanded !== undefined ? { expanded } : {}),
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
    // Chromium repeats the words of a link, button or heading in a StaticText
    // below it. That is the same label again, not a second one.
    while (labeled.length && labeled.at(-1).indent >= indent) labeled.pop();
    if (skipOwnLabelText && hasText(text)) {
      if (role.toLowerCase() === "statictext" && labeled.at(-1)?.key === keyOf(text)) continue;
      if (NAMED_BY_OWN_TEXT.has(role.toLowerCase())) labeled.push({ indent, key: keyOf(text) });
    }
    const ref = line.match(/\bref=([^,\]\s]+)/)?.[1] ?? null;
    if (VALUE_BEARING_ROLES.has(role.toLowerCase())) {
      // The quoted accessible name is a label, not the value after `:`.
      addContent(role, text, ref);
      excludedSubtreeIndent = indent;
      continue;
    }

    // Chromium exposes native summaries as DisclosureTriangle nodes, often
    // without an actionable ref. Preserve the observed bit without inventing one.
    const expanded = includeDisclosureState && role.toLowerCase() === "disclosuretriangle"
      ? line.match(/\[expanded=(true|false)\]\s*$/)?.[1] : undefined;
    addContent(role, text, ref, expanded === undefined ? undefined : expanded === "true");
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

function orderedElementRefs(refs, snapshotEntries, { includeUnlisted = true } = {}) {
  const ordered = [];
  const seen = new Set();

  for (const entry of snapshotEntries.values()) {
    ordered.push({ ...entry, raw: isPlainObject(refs[entry.ref]) ? refs[entry.ref] : {} });
    seen.add(entry.ref);
  }

  if (includeUnlisted) {
    for (const [ref, raw] of Object.entries(refs)) {
      if (seen.has(ref)) continue;
      ordered.push({ ref, raw: isPlainObject(raw) ? raw : {} });
    }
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

  if (!actionMode && entry.framePath?.length) element.frame_path = entry.framePath.map(id => redact(id));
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
