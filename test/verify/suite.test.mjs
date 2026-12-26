import assert from "node:assert/strict";
import test from "node:test";

import { outcomeCount, parseSuite, SuiteError } from "../../src/verify/suite.mjs";

test("zero matching elements can support a positive outcome without counting as one", () => {
  const plan = parseSuite({
    target: "https://app.test",
    steps: [{ click: "#submit", expect: [
      { element_count: { selector: ".save-error", equals: 0 } },
      { element_count: { selector: ".saved-row", equals: 1 } },
    ] }],
  });
  assert.equal(plan.steps[0].expects.length, 2);
  assert.equal(outcomeCount(plan), 1);
});

// --- happy path ------------------------------------------------------------

test("parseSuite normalizes a full suite into a plan", () => {
  const plan = parseSuite({
    suite: "login-and-create",
    target: "http://localhost:3000",
    viewport: { width: 390, height: 844 },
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
  assert.deepEqual(plan.viewport, { width: 390, height: 844 });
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

test("parseSuite adds a typed action step without inventing a second action schema", () => {
  const action = {
    type: "click",
    target: { ref: "e7", role: "button", name: "Save", exact: true },
  };
  const postcondition = { kind: "text_visible", text: "Saved" };
  const plan = parseSuite({
    suite: "proved-save",
    target: "http://localhost:3000",
    steps: [{ action, postcondition, expect: "no_console_errors" }],
  });

  assert.deepEqual(plan.steps[0], {
    kind: "action",
    action,
    postcondition,
    expects: [{ kind: "no_console_errors" }],
  });
});

test("parseSuite rejects a typed click without its required outcome proof", () => {
  rejects(
    {
      suite: "unproved-click",
      target: "http://localhost:3000",
      steps: [{
        action: { type: "click", target: { role: "button", name: "Save" } },
      }],
    },
    /postcondition/i,
  );
});

test("parseSuite defaults an absent session to null and absent expect to empty", () => {
  const plan = parseSuite({
    suite: "anon",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });
  assert.equal(plan.session, null);
  assert.equal(plan.viewport, null);
  assert.deepEqual(plan.runChecks, []);
});

test("parseSuite validates and normalizes an optional top-level viewport", () => {
  const base = {
    suite: "responsive",
    target: "http://localhost:3000",
    steps: [{ snapshot: "-i" }],
  };

  assert.deepEqual(
    parseSuite({ ...base, viewport: { width: 1, height: 10000 } }).viewport,
    { width: 1, height: 10000 },
  );

  for (const viewport of [
    {},
    null,
    "390x844",
    { width: 0, height: 844 },
    { width: 390, height: 10001 },
    { width: 390.5, height: 844 },
    { width: 390, height: 844, device_scale_factor: 2 },
  ]) {
    rejects({ ...base, viewport }, /viewport/i);
  }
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

test("parseSuite rejects value_equals because public suite observations omit values", () => {
  rejects(
    {
      suite: "x",
      target: "http://localhost:3000",
      steps: [{
        snapshot: "-i",
        expect: { value_equals: { target: "Email", value: "person@example.com" } },
      }],
    },
    /unknown assertion kind "value_equals"/i,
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

test("positional arrays preserve their named verb and closed assertions reject missing proof inputs", () => {
  const steps = [{ fill: ["#email", "Ada"] }, { type: ["type", "#name", "Grace"] }];
  const parsed = parseSuite({ target: "https://app.test", steps });
  assert.deepEqual(parsed.steps.map(step => step.command), [["fill", "#email", "Ada"], ["type", "#name", "Grace"]]);
  for (const expect of ["gone", { gone: { kind: "visible", target: "absent" } }, { request: { path: "/api", field: "auth.token", equals: "x" } }]) {
    assert.throws(() => parseSuite({ target: "https://app.test", steps, expect }), /Invalid|Nested/);
  }
});

test("invalid and universal ignore patterns fail before launch", () => {
  for (const ignore of ["[", ".", ".*", ".+", "^.*", "^.+$", "(a)?", ""]) {
    assert.throws(() => parseSuite({ target: "https://app.test", steps: [
      { expect: { no_failed_requests: { ignore } } },
    ] }), /ignore pattern/);
  }
});

test("the set command only admits two bounded viewport dimensions without emulation", () => {
  const suite = set => ({ target: "https://app.test", steps: [{ set }] });
  assert.deepEqual(parseSuite(suite(["viewport", "414", "896"])).steps[0].command, ["set", "viewport", "414", "896"]);
  for (const args of [["headers", "test"], ["viewport", "0", "400"], ["viewport", "10001", "300"],
    ["viewport", "10", "400", "--headers"], ["viewport", "1e3", "500"]]) assert.throws(() => parseSuite(suite(args)));
  assert.throws(() => parseSuite({ ...suite(["viewport", "414", "896"]), viewport: { width: 600, height: 700 },
    emulation: { isMobile: true } }), /emulation/);
});

test("parseSuite takes secret on a command step and inside an action", () => {
  const suite = (step) => ({ suite: "x", target: "http://localhost:3000", steps: [step] });
  const action = { type: "fill", target: { role: "textbox", name: "Search" }, value: "kiln", secret: false };

  assert.equal(parseSuite(suite({ command: ["fill", "#search", "kiln"], secret: false })).steps[0].secret, false);
  assert.equal(parseSuite(suite({ action })).steps[0].action.secret, false);
  rejects(suite({ command: ["fill", "#search", "kiln"], secret: "no" }), /secret must be a boolean/);
  rejects(suite({ action, secret: false }), /inside the action/);
});

test("open_requests names exact endpoints and says why", () => {
  const suite = open_requests => parseSuite({ target: "https://app.test", steps: [{ run: ["snapshot"] }], open_requests });
  const beacon = { method: "POST", path: "/beacon", reason: "Never read." };
  assert.deepEqual(suite([beacon]).open_requests, [beacon]);
  assert.equal("open_requests" in suite(undefined), false);
  for (const invalid of [[], beacon, [null], Array(17).fill(beacon), [{ ...beacon, reason: " " }], [{ ...beacon, reason: undefined }],
    [{ ...beacon, method: undefined }], [{ ...beacon, method: "*" }], [{ ...beacon, path: "/beacon?all" }], [{ ...beacon, path: ".*" }],
    [{ ...beacon, origin: "https://app.test/api" }], [{ ...beacon, status: 200 }]]) {
    assert.throws(() => suite(invalid), SuiteError, JSON.stringify(invalid));
  }
});
