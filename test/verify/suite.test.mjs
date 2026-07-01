import assert from "node:assert/strict";
import test from "node:test";

import { parseSuite } from "../../src/verify/suite.mjs";

// --- happy path ------------------------------------------------------------

test("parseSuite normalizes a full suite into a plan", () => {
  const plan = parseSuite({
    suite: "login-and-create",
    target: "http://localhost:3000",
    session: { profile_key: "clerk-dev-user" },
    expect: ["no_console_errors", { no_failed_requests: { ignore: "/analytics" } }],
    steps: [
      { open: "http://localhost:3000/login" },
      {
        run: ["find", "text", "Sign in", "click"],
        expect: { url_contains: "/dashboard" },
      },
      {
        click: "@e1",
        expect: [{ visible: { target: "New Project" } }, "no_console_errors"],
      },
    ],
  });

  assert.equal(plan.suite, "login-and-create");
  assert.equal(plan.target, "http://localhost:3000");
  assert.deepEqual(plan.session, { profile_key: "clerk-dev-user" });

  // Suite-level checks normalize to assertion objects.
  assert.deepEqual(plan.runChecks, [
    { kind: "no_console_errors" },
    { kind: "no_failed_requests", ignore: "/analytics" },
  ]);

  // string-sugar -> [verb, value]
  assert.deepEqual(plan.steps[0].command, ["open", "http://localhost:3000/login"]);
  assert.deepEqual(plan.steps[0].expects, []);

  // `run:` array -> raw argv passthrough; single assertion -> [assertion]
  assert.deepEqual(plan.steps[1].command, ["find", "text", "Sign in", "click"]);
  assert.deepEqual(plan.steps[1].expects, [{ kind: "url_contains", text: "/dashboard" }]);

  // verb with @ref value sugar; assertion array preserved + normalized
  assert.deepEqual(plan.steps[2].command, ["click", "@e1"]);
  assert.deepEqual(plan.steps[2].expects, [
    { kind: "visible", target: "New Project" },
    { kind: "no_console_errors" },
  ]);
});

test("parseSuite accepts a storage_state session", () => {
  const plan = parseSuite({
    suite: "s",
    target: "http://localhost:3000",
    session: { storage_state: "./fixtures/auth.storage.json" },
    steps: [{ open: "http://localhost:3000" }],
  });
  assert.deepEqual(plan.session, { storage_state: "./fixtures/auth.storage.json" });
});

test("parseSuite defaults an absent session to null and absent expect to empty", () => {
  const plan = parseSuite({
    suite: "anon",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });
  assert.equal(plan.session, null);
  assert.deepEqual(plan.runChecks, []);
});

test("parseSuite passes a non-run verb argv through unchanged", () => {
  const plan = parseSuite({
    suite: "argv",
    target: "http://localhost:3000",
    steps: [{ type: ["type", "@e1", "hello world"] }],
  });
  assert.deepEqual(plan.steps[0].command, ["type", "@e1", "hello world"]);
});

// --- rejections ------------------------------------------------------------

function rejects(obj, pattern) {
  assert.throws(() => parseSuite(obj), pattern);
}

test("parseSuite rejects a missing target", () => {
  rejects(
    { suite: "x", steps: [{ open: "http://localhost:3000" }] },
    /target/i,
  );
});

test("parseSuite rejects empty steps", () => {
  rejects({ suite: "x", target: "http://localhost:3000", steps: [] }, /step/i);
  rejects({ suite: "x", target: "http://localhost:3000" }, /step/i);
});

test("parseSuite rejects a session with both profile_key and storage_state", () => {
  rejects(
    {
      suite: "x",
      target: "http://localhost:3000",
      session: { profile_key: "a", storage_state: "./b.json" },
      steps: [{ open: "http://localhost:3000" }],
    },
    /exactly one of/i,
  );
});

test("parseSuite rejects a session with neither profile_key nor storage_state", () => {
  rejects(
    {
      suite: "x",
      target: "http://localhost:3000",
      session: {},
      steps: [{ open: "http://localhost:3000" }],
    },
    /exactly one of/i,
  );
});

test("parseSuite rejects an unknown assertion kind", () => {
  rejects(
    {
      suite: "x",
      target: "http://localhost:3000",
      steps: [{ open: "http://localhost:3000", expect: { not_a_kind: {} } }],
    },
    /unknown assertion kind/i,
  );
  rejects(
    {
      suite: "x",
      target: "http://localhost:3000",
      expect: ["definitely_bogus"],
      steps: [{ open: "http://localhost:3000" }],
    },
    /unknown assertion kind/i,
  );
});

test("parseSuite unknown-kind error lists the valid assertion kinds", () => {
  try {
    parseSuite({
      suite: "x",
      target: "http://localhost:3000",
      steps: [{ open: "http://localhost:3000", expect: "text_visable" }],
    });
    assert.fail("expected parseSuite to throw");
  } catch (error) {
    assert.match(error.message, /unknown assertion kind/i);
    // The menu comes from the kind registry: postcondition + verification kinds.
    assert.match(error.message, /url_contains/);
    assert.match(error.message, /text_visible/);
    assert.match(error.message, /page_changed/);
    assert.match(error.message, /no_console_errors/);
    assert.match(error.message, /no_failed_requests/);
  }
});

test("parseSuite rejects a step with multiple verb keys", () => {
  rejects(
    {
      suite: "x",
      target: "http://localhost:3000",
      steps: [{ open: "http://localhost:3000", click: "@e1" }],
    },
    /single verb/i,
  );
});

test("parseSuite rejects a non-object suite", () => {
  rejects(null, /suite/i);
  rejects("nope", /suite/i);
});
