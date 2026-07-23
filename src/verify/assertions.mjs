// Verification assertions.
//
// Two families share one evaluator:
//   1. Eight value-safe command postconditions (url_contains, visible, ...).
//      `value_equals` stays on the core command/action rail because public page
//      maps intentionally omit form values; suites reject it rather than
//      manufacturing a false failure from unavailable state. These are
//      delegated VERBATIM to `evaluatePostcondition` so verification and the
//      command rail agree field-for-field — verification adds no second
//      postcondition language.
//   2. Two verification-level checks the rail does not have: `no_console_errors`
//      and `no_failed_requests`, evaluated over the inline console/network
//      summary that the local adapter surfaces on each receipt
//      (`evidence.console` / `evidence.network`). Each accepts an optional
//      `{ ignore }` allowlist (string -> RegExp). A failure returns a
//      postcondition_failed-style label plus the offending entries.
//
// Watcher attestation: a console/network check may only PASS over evidence
// whose watcher was VERIFIED active — a pass MEANS "watched everywhere and
// clean", never "saw nothing". The gate runs before the ignore allowlist, so
// `{ ignore }` cannot bypass it, and its failures carry a distinct
// `watcher_inactive: true` detail.
//
// `state` carries `{ before, after }` (for postconditions) and `report`
// (for the console/network checks). Two report shapes are accepted:
//   - step-level (the adapter's inline summary via the runner):
//     `{ console: { entries, issues, watched }, network: { entries, failing,
//     watched } }` — `watched` must be exactly true.
//   - aggregate (the runner's whole-run rollup): channels additionally carry
//     `watched_steps` / `unwatched_steps` (1-based step numbers); any unwatched
//     step fails the check, and zero watched steps is a hard fail.

import { LABEL } from "../core/labels.mjs";
import { evaluatePostcondition } from "../core/postconditions.mjs";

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

  // Everything else is a command postcondition; delegate verbatim. Unknown
  // kinds fall through to evaluatePostcondition's default failure (no throw).
  return evaluatePostcondition(condition, state);
}

function evaluateNoConsoleErrors(condition, report) {
  const inactive = watcherInactiveFailure("no_console_errors", "console", report?.console);
  if (inactive) return inactive;

  const issues = consoleIssues(report);
  const matcher = ignoreMatcher(condition.ignore);
  const offending = issues.filter((entry) => !matcher(consoleText(entry)));

  return offending.length === 0
    ? passed("no_console_errors")
    : failed(
        "no_console_errors",
        `Expected no console errors; found ${offending.length}.`,
        { entries: offending.slice(0, FAILURE_ENTRY_LIMIT) },
      );
}

function evaluateNoFailedRequests(condition, report) {
  const summary = report?.network;
  const inactive = watcherInactiveFailure("no_failed_requests", "network", summary);
  if (inactive) return inactive;

  const failing = failingRequests(report);
  const matcher = ignoreMatcher(condition.ignore);
  const offending = failing.filter((entry) => !matcher(requestText(entry)));

  // A pass discloses the observed capture window(s): the eval-injected observer
  // attaches post-load on open steps, so a pass means "clean within the
  // observed windows", never a silent claim of total coverage.
  return offending.length === 0
    ? passed("no_failed_requests", captureWindowDetails(summary))
    : failed(
        "no_failed_requests",
        `Expected no failed requests; found ${offending.length}.`,
        { entries: offending.slice(0, FAILURE_ENTRY_LIMIT) },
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

function consoleIssues(report) {
  const summary = report?.console;
  if (Array.isArray(summary?.issues)) return summary.issues;
  // Fall back to filtering entries if a pre-shaped issues list is absent.
  const entries = Array.isArray(summary?.entries) ? summary.entries : [];
  return entries.filter((entry) => ["error", "warn"].includes(entry?.level));
}

function failingRequests(report) {
  const summary = report?.network;
  if (Array.isArray(summary?.failing)) return summary.failing;
  // Fallback filter for reports without a pre-shaped failing list. Mirrors
  // shapeObserverReport: status 0 (XHR connection-refused/DNS/CORS) is failing.
  const entries = Array.isArray(summary?.entries) ? summary.entries : [];
  return entries.filter(
    (entry) =>
      entry?.error ||
      (Number.isFinite(entry?.status) &&
        (entry.status >= 400 || (entry.status === 0 && entry.ok !== true))),
  );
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

// An `ignore` value is a string compiled to a RegExp (so `"a|b"` ignores
// either). A bad pattern degrades to a literal substring match rather than
// throwing, so a malformed suite cannot crash the runner.
function ignoreMatcher(ignore) {
  if (ignore === undefined || ignore === null || ignore === "") {
    return () => false;
  }
  if (ignore instanceof RegExp) {
    return (text) => ignore.test(text);
  }
  const pattern = String(ignore);
  let regex = null;
  try {
    regex = new RegExp(pattern);
  } catch {
    regex = null;
  }
  return (text) =>
    regex ? regex.test(text) : String(text).includes(pattern);
}

// --- result shaping (mirrors postconditions.mjs) ---------------------------

function passed(kind, details = {}) {
  return { ok: true, kind, label: LABEL.TASK_SUCCEEDED, message: null, details };
}

function failed(kind, message, details = {}) {
  return { ok: false, kind, label: LABEL.POSTCONDITION_FAILED, message, details };
}
