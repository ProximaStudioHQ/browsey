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

test("all nine postcondition kinds are recognized and delegate", () => {
  const expected = [
    "url_contains",
    "url_changed",
    "text_visible",
    "visible",
    "gone",
    "value_equals",
    "checked",
    "unchecked",
    "page_changed",
  ];
  assert.deepEqual([...POSTCONDITION_ASSERTION_KINDS].sort(), [...expected].sort());
  for (const kind of expected) {
    assert.equal(isAssertionKind(kind), true, `${kind} is a known assertion kind`);
  }
});

// --- no_console_errors -----------------------------------------------------

function reportWith({ console: consoleSummary, network } = {}) {
  return {
    console: consoleSummary ?? { entries: [], issues: [] },
    network: network ?? { entries: [], failing: [] },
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
