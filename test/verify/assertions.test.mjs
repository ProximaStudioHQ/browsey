import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import {
  POSTCONDITION_ASSERTION_KINDS,
  VERIFICATION_ASSERTION_KINDS,
  evaluateAssertion,
  isAssertionKind,
} from "../../src/verify/assertions.mjs";

// --- postcondition delegation --------------------------------------------

test("evaluateAssertion delegates url_contains to evaluatePostcondition", () => {
  const pass = evaluateAssertion(
    { kind: "url_contains", text: "/dashboard" },
    { after: { url: "https://app/dashboard" } },
  );
  assert.equal(pass.ok, true);
  assert.equal(pass.kind, "url_contains");

  const fail = evaluateAssertion(
    { kind: "url_contains", text: "/dashboard" },
    { after: { url: "https://app/settings" } },
  );
  assert.equal(fail.ok, false);
  assert.equal(fail.label, LABEL.POSTCONDITION_FAILED);
});

test("evaluateAssertion delegates the visible postcondition over a page_map", () => {
  const state = {
    after: { page_map: { elements: [{ ref: "e1", label: "New Project", visible: true }] } },
  };
  const pass = evaluateAssertion({ kind: "visible", target: "New Project" }, state);
  assert.equal(pass.ok, true);

  const fail = evaluateAssertion({ kind: "visible", target: "Missing" }, state);
  assert.equal(fail.ok, false);
  assert.equal(fail.label, LABEL.POSTCONDITION_FAILED);
});

test("all eight value-safe suite postcondition kinds are recognized and delegate", () => {
  const expected = [
    "url_contains",
    "url_changed",
    "text_visible",
    "visible",
    "gone",
    "checked",
    "unchecked",
    "page_changed",
  ];
  assert.deepEqual([...POSTCONDITION_ASSERTION_KINDS].sort(), [...expected].sort());
  for (const kind of expected) {
    assert.equal(isAssertionKind(kind), true, `${kind} is a known assertion kind`);
  }
  assert.equal(isAssertionKind("value_equals"), false);
});

// --- no_console_errors -----------------------------------------------------

// Defaults model a fully-watched step; attestation-specific tests override
// `watched` explicitly.
function reportWith({ console: consoleSummary, network } = {}) {
  return {
    console: { watched: true, ...(consoleSummary ?? { entries: [], issues: [] }) },
    network: { watched: true, ...(network ?? { entries: [], failing: [] }) },
  };
}

test("no_console_errors passes when there are no console errors", () => {
  const result = evaluateAssertion(
    { kind: "no_console_errors" },
    { report: reportWith({ console: { entries: [{ level: "log", text: "hi" }], issues: [] } }) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.kind, "no_console_errors");
});

test("no_console_errors fails and carries the offending console entries", () => {
  const issues = [
    { level: "error", text: "boom" },
    { level: "warn", text: "deprecated" },
  ];
  const result = evaluateAssertion(
    { kind: "no_console_errors" },
    { report: reportWith({ console: { entries: issues, issues } }) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(result.details.entries.length, 2, "offending entries attached");
});

test("no_console_errors ignore allowlist filters matching entries", () => {
  const issues = [
    { level: "error", text: "ResizeObserver loop limit exceeded" },
    { level: "error", text: "real failure" },
  ];
  const report = reportWith({ console: { entries: issues, issues } });

  const partial = evaluateAssertion(
    { kind: "no_console_errors", ignore: "ResizeObserver" },
    { report },
  );
  assert.equal(partial.ok, false, "non-ignored error still fails");
  assert.equal(partial.details.entries.length, 1);
  assert.equal(partial.details.entries[0].text, "real failure");

  const allIgnored = evaluateAssertion(
    { kind: "no_console_errors", ignore: "ResizeObserver|real failure" },
    { report },
  );
  assert.equal(allIgnored.ok, true, "all errors ignored -> passes");
});

// --- no_failed_requests ----------------------------------------------------

test("no_failed_requests passes when nothing failed", () => {
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    { report: reportWith({ network: { entries: [{ url: "/ok", status: 200 }], failing: [] } }) },
  );
  assert.equal(result.ok, true);
});

test("no_failed_requests fails and carries the offending network entries", () => {
  const failing = [{ kind: "fetch", method: "GET", url: "/api/x", status: 500 }];
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    { report: reportWith({ network: { entries: failing, failing } }) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(result.details.entries.length, 1);
  assert.equal(result.details.entries[0].status, 500);
});

test("no_failed_requests ignore allowlist filters matching request urls", () => {
  const failing = [
    { url: "/analytics/track", status: 500 },
    { url: "/api/orders", status: 502 },
  ];
  const report = reportWith({ network: { entries: failing, failing } });

  const partial = evaluateAssertion(
    { kind: "no_failed_requests", ignore: "/analytics" },
    { report },
  );
  assert.equal(partial.ok, false);
  assert.equal(partial.details.entries.length, 1);
  assert.equal(partial.details.entries[0].url, "/api/orders");

  const allIgnored = evaluateAssertion(
    { kind: "no_failed_requests", ignore: "/analytics|/api/orders" },
    { report },
  );
  assert.equal(allIgnored.ok, true);
});

test("no_failed_requests fallback filter flags status-0 entries (entries-only report)", () => {
  // Reports without a pre-shaped failing list fall back to filtering entries;
  // the fallback must agree with shapeObserverReport that status 0 (XHR
  // connection-refused / DNS / CORS) is a failure, not a clean request.
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    {
      report: reportWith({
        network: { entries: [{ kind: "xhr", url: "http://127.0.0.1:9/dead", status: 0, ok: false }] },
      }),
    },
  );
  assert.equal(result.ok, false, "status-0 XHR must fail the check");
  assert.equal(result.details.entries[0].status, 0);
});

// --- capture-window disclosure ----------------------------------------------

test("a passing no_failed_requests disclosed the step's capture window", () => {
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    {
      report: reportWith({
        network: { entries: [], failing: [], watched: true, capture_window: "post-load" },
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(
    result.details.capture_window,
    "post-load",
    "a pass names the observed window, never a silent claim of total coverage",
  );
});

test("a passing aggregate no_failed_requests lists every step's capture window", () => {
  const windows = [
    { step: 1, window: "post-load" },
    { step: 2, window: "full" },
  ];
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    {
      report: {
        network: {
          entries: [],
          failing: [],
          watched_steps: [1, 2],
          unwatched_steps: [],
          capture_windows: windows,
        },
      },
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.details.capture_windows, windows);
});

// --- failure facts: offending entries are capped -----------------------------

test("no_console_errors failure caps the attached entries at 10", () => {
  const issues = Array.from({ length: 14 }, (_, i) => ({ level: "error", text: `err ${i}` }));
  const result = evaluateAssertion(
    { kind: "no_console_errors" },
    { report: reportWith({ console: { entries: issues, issues } }) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.details.entries.length, 10, "entries capped at 10");
  assert.match(result.message, /14/, "message still reports the full count");
});

test("no_failed_requests failure caps the attached entries at 10", () => {
  const failing = Array.from({ length: 12 }, (_, i) => ({ url: `/api/${i}`, status: 500 }));
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    { report: reportWith({ network: { entries: failing, failing } }) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.details.entries.length, 10, "entries capped at 10");
  assert.match(result.message, /12/, "message still reports the full count");
});

// --- watcher attestation ------------------------------------------------------

test("no_console_errors fails when the step's console watcher was not active", () => {
  const result = evaluateAssertion(
    { kind: "no_console_errors" },
    { report: reportWith({ console: { entries: [], issues: [], watched: false } }) },
  );
  assert.equal(result.ok, false, "unwatched console can NEVER pass");
  assert.equal(result.details.watcher_inactive, true);
  assert.match(result.message, /console watcher was not active/);
  assert.match(result.message, /result unknown/);
});

test("no_failed_requests fails when the step's network watcher was not active", () => {
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    { report: reportWith({ network: { entries: [], failing: [], watched: false } }) },
  );
  assert.equal(result.ok, false, "unwatched network can NEVER pass");
  assert.equal(result.details.watcher_inactive, true);
  assert.match(result.message, /network watcher was not active/);
});

test("a report without any watched attestation fails, not passes", () => {
  // Pre-attestation report shapes (or a missing report entirely) are unverified.
  const bare = evaluateAssertion(
    { kind: "no_console_errors" },
    { report: { console: { entries: [], issues: [] }, network: { entries: [], failing: [] } } },
  );
  assert.equal(bare.ok, false);
  assert.equal(bare.details.watcher_inactive, true);

  const missing = evaluateAssertion({ kind: "no_console_errors" }, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.details.watcher_inactive, true);
});

test("the ignore allowlist cannot bypass watcher attestation", () => {
  const result = evaluateAssertion(
    { kind: "no_console_errors", ignore: ".*" },
    { report: reportWith({ console: { entries: [], issues: [], watched: false } }) },
  );
  assert.equal(result.ok, false, "ignore-everything still fails on an inactive watcher");
  assert.equal(result.details.watcher_inactive, true);
});

test("aggregate: fails and names the unwatched steps", () => {
  const result = evaluateAssertion(
    { kind: "no_console_errors" },
    {
      report: {
        console: { entries: [], issues: [], watched_steps: [1], unwatched_steps: [2, 3] },
        network: { entries: [], failing: [], watched_steps: [1, 2, 3], unwatched_steps: [] },
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.details.watcher_inactive, true);
  assert.match(result.message, /steps 2, 3/, "message names the unwatched steps");
  assert.deepEqual(result.details.unwatched_steps, [2, 3]);
});

test("aggregate: hard fail when no step carried an active watcher", () => {
  const result = evaluateAssertion(
    { kind: "no_failed_requests" },
    {
      report: {
        console: { entries: [], issues: [], watched_steps: [], unwatched_steps: [] },
        network: { entries: [], failing: [], watched_steps: [], unwatched_steps: [] },
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.details.watcher_inactive, true);
  assert.match(result.message, /any step/);
  // Names the honest cause: a provider (e.g. Firecrawl today) that carries no
  // capture evidence at all, rather than implying a transient watcher glitch.
  assert.match(result.message, /provider carried no network capture/);
});

test("aggregate: watched everywhere and clean passes; watched with entries fails on the entries", () => {
  const cleanReport = {
    console: { entries: [], issues: [], watched_steps: [1, 2], unwatched_steps: [] },
    network: { entries: [], failing: [], watched_steps: [1, 2], unwatched_steps: [] },
  };
  const clean = evaluateAssertion({ kind: "no_console_errors" }, { report: cleanReport });
  assert.equal(clean.ok, true, "watched everywhere + clean -> PASS");

  const issues = [{ level: "error", text: "boom" }];
  const dirty = evaluateAssertion(
    { kind: "no_console_errors" },
    {
      report: {
        ...cleanReport,
        console: { entries: issues, issues, watched_steps: [1, 2], unwatched_steps: [] },
      },
    },
  );
  assert.equal(dirty.ok, false, "watched + errors -> FAIL");
  assert.equal(dirty.details.watcher_inactive, undefined, "a real failure is not a watcher failure");
  assert.equal(dirty.details.entries.length, 1);
});

test("verification assertion kinds are exported and recognized", () => {
  assert.deepEqual([...VERIFICATION_ASSERTION_KINDS].sort(), [
    "no_console_errors",
    "no_failed_requests",
  ]);
  assert.equal(isAssertionKind("no_console_errors"), true);
  assert.equal(isAssertionKind("no_failed_requests"), true);
  assert.equal(isAssertionKind("not_a_kind"), false);
});

test("an unknown assertion kind evaluates to a failure, not a throw", () => {
  const result = evaluateAssertion({ kind: "bogus" }, {});
  assert.equal(result.ok, false);
});

test("an empty failure summary cannot override actual errors in the monitored stream", () => {
  const report = reportWith({
    network: { entries: [{ status: 500 }], failing: [] },
    console: { entries: [{ level: "pageerror", text: "unexpected failure" }], issues: [] },
  });
  assert.equal(evaluateAssertion({ kind: "no_failed_requests" }, { report }).ok, false);
  assert.equal(evaluateAssertion({ kind: "no_console_errors" }, { report }).ok, false);
  assert.equal(evaluateAssertion({ kind: "no_console_errors", ignore: "unexpected failure" }, { report }).details.ignored, 1);
});

test("verification matches exact targets and rejects ambiguous control state", () => {
  const control = { role: "checkbox", label: "Unsubscribe", checked: true, visible: true };
  const check = elements => evaluateAssertion({ kind: "checked", target: "Subscribe" }, { after: { page_map: { elements } } });
  assert.equal(check([control]).ok, false);
  const match = { ...control, label: "Subscribe" };
  assert.equal(check([match, { ...match, checked: false }]).ok, false);
  assert.equal(check([control, match]).ok, true);
});

test("suite text searches labels and page copy without treating a role or private form value as copy", () => {
  const page_map = { elements: [{ role: "textbox", label: "Name", value: "Sensitive", visible: true }] };
  const seen = text => evaluateAssertion({ kind: "text_visible", text }, { after: { page_map } }).ok;
  assert.equal(seen("Name"), true);
  assert.equal(seen("textbox"), false);
  assert.equal(seen("Sensitive"), false);
  page_map.content = [{ text: "Not approved", visible: true }];
  assert.equal(seen("Approved"), true, "substring search alone cannot establish approval");
});

test("gone requires a real disappearance, including a visible starting target", () => {
  const before = { page_map: { elements: [{ label: "Review", visible: true }] } };
  const after = { page_map: { elements: [] } };
  const gone = target => evaluateAssertion({ kind: "gone", target }, { before, after }).ok;
  assert.equal(gone("Review"), true);
  assert.equal(gone("Reveiw"), false);
});
