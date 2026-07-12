import assert from "node:assert/strict";
import test from "node:test";

import { interpolateEnv, parseSuite, SuiteError } from "../../src/verify/suite.mjs";

// --- interpolateEnv: direct unit coverage ----------------------------------

test("interpolateEnv replaces a single ${VAR} in a string", () => {
  assert.equal(interpolateEnv("${FOO}", { FOO: "bar" }), "bar");
});

test("interpolateEnv replaces multiple refs with surrounding literal text", () => {
  const result = interpolateEnv("Bearer ${TOKEN} for ${USER}", { TOKEN: "abc123", USER: "alice" });
  assert.equal(result, "Bearer abc123 for alice");
});

test("interpolateEnv walks nested objects and arrays", () => {
  const result = interpolateEnv(
    {
      target: "${TARGET_URL}",
      session: { storage_state: "${STATE_PATH}" },
      steps: [
        { command: ["fill", "#password-field", "${APP_TEST_PASSWORD}"] },
        { open: "${TARGET_URL}/login" },
      ],
    },
    { TARGET_URL: "http://localhost:3000", STATE_PATH: "./auth.json", APP_TEST_PASSWORD: "hunter2" },
  );

  assert.deepEqual(result, {
    target: "http://localhost:3000",
    session: { storage_state: "./auth.json" },
    steps: [
      { command: ["fill", "#password-field", "hunter2"] },
      { open: "http://localhost:3000/login" },
    ],
  });
});

test("interpolateEnv throws SuiteError naming a single missing var", () => {
  assert.throws(
    () => interpolateEnv("${MISSING_VAR}", {}),
    (error) => error instanceof SuiteError && /MISSING_VAR/.test(error.message),
  );
});

test("interpolateEnv collects and lists ALL missing vars across the tree, not just the first", () => {
  try {
    interpolateEnv({ a: "${ONE}", b: ["${TWO}", "${THREE}"] }, {});
    assert.fail("expected interpolateEnv to throw");
  } catch (error) {
    assert.ok(error instanceof SuiteError);
    assert.match(error.message, /ONE/);
    assert.match(error.message, /TWO/);
    assert.match(error.message, /THREE/);
  }
});

test("interpolateEnv $${VAR} escape yields a literal ${VAR} and does not consume the env var", () => {
  const result = interpolateEnv("$${FOO}", {});
  assert.equal(result, "${FOO}");
});

test("interpolateEnv escape does not require the escaped var to be present", () => {
  // If the escape consumed the env lookup, this would throw for a missing FOO.
  // It must not: the escaped form is never interpolated.
  const result = interpolateEnv("prefix $${FOO} suffix", { UNRELATED: "x" });
  assert.equal(result, "prefix ${FOO} suffix");
});

test("interpolateEnv leaves non-string leaves untouched", () => {
  const result = interpolateEnv({ n: 42, b: true, nil: null, list: [1, false, null] }, {});
  assert.deepEqual(result, { n: 42, b: true, nil: null, list: [1, false, null] });
});

test("interpolateEnv is a no-op on a tree with no ${} references", () => {
  const input = { suite: "x", target: "http://localhost:3000", steps: [{ open: "http://localhost:3000" }] };
  assert.deepEqual(interpolateEnv(input, {}), input);
});

// --- parseSuite wiring: env is injected, not read from real process.env ----

test("parseSuite interpolates target/session/step values from the injected env", () => {
  const plan = parseSuite(
    {
      suite: "login",
      target: "${TARGET_URL}",
      session: { storage_state: "${STATE_PATH}" },
      steps: [{ command: ["fill", "#password-field", "${APP_TEST_PASSWORD}"] }],
    },
    { env: { TARGET_URL: "http://localhost:3000", STATE_PATH: "./auth.json", APP_TEST_PASSWORD: "hunter2" } },
  );

  assert.equal(plan.target, "http://localhost:3000");
  assert.deepEqual(plan.session, { storage_state: "./auth.json" });
  assert.deepEqual(plan.steps[0].command, ["fill", "#password-field", "hunter2"]);
});

test("parseSuite throws SuiteError naming a missing var referenced in the suite", () => {
  assert.throws(
    () =>
      parseSuite(
        { suite: "x", target: "http://localhost:3000", steps: [{ open: "${MISSING_HOST}" }] },
        { env: {} },
      ),
    (error) => error instanceof SuiteError && /MISSING_HOST/.test(error.message),
  );
});

test("parseSuite does not read real process.env — only the injected env is consulted", () => {
  const originalValue = process.env.BROWSEY_TEST_INTERPOLATION_PROBE;
  process.env.BROWSEY_TEST_INTERPOLATION_PROBE = "should-not-be-used";
  try {
    assert.throws(
      () =>
        parseSuite(
          {
            suite: "x",
            target: "http://localhost:3000",
            steps: [{ open: "${BROWSEY_TEST_INTERPOLATION_PROBE}" }],
          },
          { env: {} },
        ),
      /BROWSEY_TEST_INTERPOLATION_PROBE/,
    );
  } finally {
    if (originalValue === undefined) {
      delete process.env.BROWSEY_TEST_INTERPOLATION_PROBE;
    } else {
      process.env.BROWSEY_TEST_INTERPOLATION_PROBE = originalValue;
    }
  }
});

test("parseSuite with a suite containing no ${} references is unchanged (regression)", () => {
  const plan = parseSuite(
    {
      suite: "plain",
      target: "http://localhost:3000",
      steps: [{ open: "http://localhost:3000" }],
    },
    { env: {} },
  );
  assert.equal(plan.target, "http://localhost:3000");
  assert.deepEqual(plan.steps[0].command, ["open", "http://localhost:3000"]);
});

test("parseSuite single-arg call sites still work (default env param)", () => {
  // No second argument at all — must not throw due to a missing env param.
  const plan = parseSuite({
    suite: "x",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });
  assert.equal(plan.target, "http://localhost:3000");
});
