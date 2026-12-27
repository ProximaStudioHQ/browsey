// Value-safe page-map checks share the command postcondition evaluator. Channel
// checks consume an attested window; checks.mjs dispatches the remaining kinds.

import { LABEL } from "../core/labels.mjs";
import { evaluatePostcondition } from "../core/postconditions.mjs";
import { PAGE_ASSERTION_KINDS } from "./page-assertions.mjs";
import { RESULT_ASSERTION_KINDS } from "./result-assertions.mjs";

export const POSTCONDITION_ASSERTION_KINDS = Object.freeze([
  "url_contains",
  "url_changed",
  "text_visible",
  "visible",
  "gone",
  "checked",
  "unchecked",
  "page_changed",
]);

export const VERIFICATION_ASSERTION_KINDS = Object.freeze([
  "no_console_errors",
  "no_failed_requests",
]);

export const ASSERTION_KINDS = Object.freeze([
  ...POSTCONDITION_ASSERTION_KINDS,
  ...VERIFICATION_ASSERTION_KINDS,
  ...RESULT_ASSERTION_KINDS,
  ...PAGE_ASSERTION_KINDS,
]);

export function isAssertionKind(kind) {
  return ASSERTION_KINDS.includes(kind);
}

// A failure attaches the offending entries so the caller sees the facts, capped
// so a noisy page cannot bloat the result. The message keeps the full count.
const FAILURE_ENTRY_LIMIT = 10;

export function evaluateAssertion(assertion = { kind: "none" }, state = {}) {
  const condition = assertion ?? { kind: "none" };
  const kind = condition.kind ?? "none";

  if (kind === "no_console_errors") {
    return evaluateNoConsoleErrors(condition, state.report);
  }
  if (kind === "no_failed_requests") {
    return evaluateNoFailedRequests(condition, state.report);
  }

  // Keep text_visible as a substring search over public copy. It can match
  // "Approved" in "Not approved". Use element_text for exact status text.
  if (kind === "text_visible" && state.after?.page_map) {
    const map = state.after.page_map;
    const publicText = {
      elements: (map.elements ?? []).filter(e => e.visible !== false).map(({ label, text }) => ({ label, text })),
      content: (map.content ?? []).filter(e => e.visible !== false).map(({ text }) => ({ text })),
    };
    return evaluatePostcondition(condition, { after: { ...state.after, page_map: publicText } });
  }
  if (["visible", "gone", "checked", "unchecked"].includes(kind)) {
    if (kind === "gone") {
      // Disappearance is a transition. Checking only the final map lets
      // a typo pass without ever observing the intended target.
      const before = evaluateMapTarget({ ...condition, kind: "visible" }, state.before?.page_map);
      if (!before.ok) return failed(kind, "Target was not uniquely visible before the step.", before.details);
    }
    return evaluateMapTarget(condition, state.after?.page_map);
  }
  return evaluatePostcondition(condition, state);
}

// A target, in contrast to a text search, must match an entire descriptor.
// A checkbox named "Unsubscribe" cannot stand in for "Subscribe".
function evaluateMapTarget({ kind, target = undefined }, map) {
  const normalize = text => String(text ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  const wanted = normalize(target);
  const matches = item => [item.label, item.text, item.role, item.ref,
    ...(item.ref ? ["@" + item.ref] : []), ...(item.selectors ?? []),
    ...(item.role ? [`${item.role} "${item.label ?? item.text}"`] : [])].some(term => normalize(term) === wanted);
  if (!map || !wanted) return failed(kind, "A page map and target are required.", { target });
  const controls = (map.elements ?? []).filter(matches);
  const content = (map.content ?? []).filter(matches);
  const candidates = controls.length || ["checked", "unchecked"].includes(kind) ? controls : content;
  const observed = candidates.slice(0, 5).map(({ role, label, ref, visible, checked }) => ({ role, label, ref, visible, checked }));
  let ok;
  if (kind === "gone") ok = [...controls, ...content].every(item => item.visible === false);
  else if (kind === "visible") ok = candidates.length === 1 && candidates[0].visible === true;
  else ok = candidates.length === 1 && candidates[0].checked === (kind === "checked");
  return ok ? passed(kind, { target })
    : failed(kind, `Expected ${kind} for an exact page-map target.`, { target, matches: candidates.length, observed });
}

function evaluateNoConsoleErrors(condition, report) {
  const inactive = watcherInactiveFailure("no_console_errors", "console", report?.console);
  if (inactive) return inactive;

  const issues = consoleIssues(report);
  const matcher = ignoreMatcher(condition.ignore);
  const offending = issues.filter((entry) => !matcher(consoleText(entry)));

  return offending.length === 0
    ? passed("no_console_errors", { ignored: issues.length })
    : failed(
        "no_console_errors",
        `Expected no console errors; found ${offending.length}.`,
        { entries: offending.slice(0, FAILURE_ENTRY_LIMIT), ignored: issues.length - offending.length },
      );
}

function evaluateNoFailedRequests(condition, report) {
  const summary = report?.network;
  const inactive = watcherInactiveFailure("no_failed_requests", "network", summary);
  if (inactive) return inactive;

  const failing = failingRequests(report);
  const matcher = ignoreMatcher(condition.ignore);
  const offending = failing.filter((entry) => !matcher(requestText(entry)));

  // Include the observed window with a passing absence check.
  return offending.length === 0
    ? passed("no_failed_requests", { ...captureWindowDetails(summary), ignored: failing.length })
    : failed(
        "no_failed_requests",
        `Expected no failed requests; found ${offending.length}.`,
        { entries: offending.slice(0, FAILURE_ENTRY_LIMIT), ignored: failing.length - offending.length },
      );
}

function captureWindowDetails(summary) {
  if (Array.isArray(summary?.capture_windows)) {
    return { capture_windows: summary.capture_windows };
  }
  if (typeof summary?.capture_window === "string") {
    return { capture_window: summary.capture_window };
  }
  return {};
}

// --- watcher attestation gate ------------------------------------------------

// Returns a failure result when the channel's watcher was not verified active,
// or null when the check may proceed to evaluate entries. Absence of any
// attestation (older shapes, missing report) is UNWATCHED — the check must
// never pass by default.
function watcherInactiveFailure(kind, channel, summary) {
  if (Array.isArray(summary?.watched_steps) || Array.isArray(summary?.unwatched_steps)) {
    const unwatched = Array.isArray(summary.unwatched_steps) ? summary.unwatched_steps : [];
    const watchedSteps = Array.isArray(summary.watched_steps) ? summary.watched_steps : [];
    if (unwatched.length > 0) {
      return failed(
        kind,
        `${channel} watcher was not active for steps ${unwatched.join(", ")} — result unknown.`,
        { watcher_inactive: true, unwatched_steps: unwatched },
      );
    }
    if (watchedSteps.length === 0) {
      return failed(
        kind,
        `${channel} watcher was not active for any step — the provider carried no ${channel} capture evidence; result unknown.`,
        { watcher_inactive: true, watched_steps: [] },
      );
    }
    return null;
  }

  if (summary?.watched === true) return null;
  return failed(
    kind,
    `${channel} watcher was not active for this step — result unknown.`,
    { watcher_inactive: true },
  );
}

// --- report readers --------------------------------------------------------

// Do not let a provider's empty issue summary overrule a recorded failure.
// Preserve duplicate events from the native stream, which supplies both lists.
function failures(summary, key, predicate) {
  const entries = (summary.entries ?? []).filter(predicate);
  const known = new Set(entries.map(entry => JSON.stringify(entry)));
  return entries.concat((summary[key] ?? []).filter(entry => !known.has(JSON.stringify(entry))));
}

function consoleIssues(report) {
  return failures(report.console, "issues", entry =>
    ["error", "warn", "warning", "assert", "pageerror"].includes(entry?.level));
}

function failingRequests(report) {
  return failures(report.network, "failing", entry => entry?.error || entry?.state === "failed" ||
    entry?.status >= 400 || (entry?.status === 0 && entry?.ok !== true));
}

function consoleText(entry) {
  return [entry?.level, entry?.text].filter(Boolean).join(" ");
}

function requestText(entry) {
  return [entry?.method, entry?.url, entry?.status, entry?.error]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(" ");
}

// --- ignore allowlist ------------------------------------------------------

// JSON suites validate patterns before launch. A malformed direct API
// argument must never hide a failure.
function ignoreMatcher(ignore) {
  if (!ignore) return () => false;
  try {
    const regex = new RegExp(ignore);
    return text => { regex.lastIndex = 0; return regex.test(text); };
  } catch { return () => false; }
}

// --- result shaping (mirrors postconditions.mjs) ---------------------------

function passed(kind, details = {}) {
  return { ok: true, kind, label: LABEL.TASK_SUCCEEDED, message: null, details };
}

function failed(kind, message, details = {}) {
  return { ok: false, kind, label: LABEL.POSTCONDITION_FAILED, message, details };
}
