import assert from "node:assert/strict";
import test from "node:test";

import {
  createSafeTargetFacts,
  evaluateCallerProof,
  evaluateIntrinsicProof,
  findNormalizedRawTextMatch,
  parseBooleanProbe,
  validatePrivateActionObservation,
} from "../../src/actions/observation.mjs";
import { LABEL } from "../../src/core/labels.mjs";

function actionElement(overrides = {}) {
  return {
    ref: "e1",
    role: "button",
    label: "Save",
    text: "Save changes",
    visible: true,
    enabled: true,
    checked: null,
    value: null,
    observed: {
      visible: true,
      enabled: true,
      checked: false,
      value: false,
    },
    ...overrides,
  };
}

function actionState(overrides = {}) {
  return {
    url: "https://example.test/profile",
    url_observed: true,
    text: "Profile\nSave changes",
    text_observed: true,
    text_truncated: false,
    content: [{ role: "heading", text: "Profile", visible: true }],
    content_complete: true,
    elements: [actionElement()],
    enumeration_complete: true,
    ...overrides,
  };
}

test("private action observations accept the exact recursively closed shape", () => {
  const state = actionState({
    elements: [actionElement({
      value: "",
      selectors: ["@e1", "#save"],
      bounds: { x: 1, y: 2, width: 100, height: 30 },
    })],
  });
  const result = validatePrivateActionObservation({ ok: true, state });

  assert.deepEqual(result, { ok: true, state });
  assert.notEqual(result.state, state);
  assert.equal(result.state.elements[0].value, "");
});

test("private action observations reject extra or malformed nested fields", () => {
  const state = actionState();
  const cases = [
    { ok: true, state, raw_provider: { id: "secret" } },
    { ok: true, state: { ...state, extra: true } },
    {
      ok: true,
      state: {
        ...state,
        content: [{ ...state.content[0], provider_response: "secret" }],
      },
    },
    {
      ok: true,
      state: {
        ...state,
        elements: [{ ...state.elements[0], observed: { ...state.elements[0].observed, extra: true } }],
      },
    },
    {
      ok: true,
      state: {
        ...state,
        elements: [{ ...state.elements[0], bounds: { x: 0, y: 0, width: Infinity, height: 1 } }],
      },
    },
  ];

  for (const value of cases) {
    assert.deepEqual(validatePrivateActionObservation(value), {
      ok: false,
      label: LABEL.PROVIDER_FAILED,
      message: "Provider action observation was invalid.",
    });
  }
});

test("private action observation failures preserve safe terminal expiration", () => {
  const terminal = validatePrivateActionObservation({
    ok: false,
    label: LABEL.SESSION_EXPIRED,
    message: "Session expired token=provider-secret " + "x".repeat(1000),
  });

  assert.equal(terminal.ok, false);
  assert.equal(terminal.label, LABEL.SESSION_EXPIRED);
  assert.ok(terminal.message.length <= 500);
  assert.doesNotMatch(terminal.message, /provider-secret/);

  assert.deepEqual(
    validatePrivateActionObservation({
      ok: false,
      label: LABEL.TASK_SUCCEEDED,
      message: "contradictory",
    }),
    {
      ok: false,
      label: LABEL.PROVIDER_FAILED,
      message: "Provider action observation was invalid.",
    },
  );
});

test("private action observation getters fail without being evaluated", () => {
  let getterCalls = 0;
  const value = { ok: true };
  Object.defineProperty(value, "state", {
    enumerable: true,
    get() {
      getterCalls += 1;
      throw new Error("secret");
    },
  });

  const result = validatePrivateActionObservation(value);
  assert.equal(result.label, LABEL.PROVIDER_FAILED);
  assert.equal(getterCalls, 0);
});

test("parses only unambiguous successful boolean probe output", () => {
  for (const [output, value] of [
    [true, true],
    [false, false],
    [" true\n", true],
    ["FALSE", false],
    [{ stdout: "true" }, true],
    [{ result: { value: false } }, false],
    [JSON.stringify({ value: true }), true],
  ]) {
    assert.deepEqual(parseBooleanProbe(output), { observed: true, value });
  }

  for (const output of [
    null,
    undefined,
    "",
    "truthy",
    "result: true",
    { success: true },
    { ok: false, stdout: "true" },
    { success: false, result: false },
    { exit_code: 1, stdout: "true" },
    { stdout: "true", result: false },
    "x".repeat(300),
  ]) {
    assert.deepEqual(parseBooleanProbe(output), { observed: false, value: null });
  }
});

test("creates an exact capped and redacted target fact summary", () => {
  const facts = createSafeTargetFacts(actionElement({
    ref: "token=abc123",
    role: "button",
    label: `Bearer super-secret ${"A".repeat(400)}`,
    value: "must-never-leak",
    visible: false,
    checked: true,
    observed: {
      visible: true,
      enabled: false,
      checked: false,
      value: true,
    },
    selectors: ["#private"],
  }));

  assert.deepEqual(Object.keys(facts), [
    "ref",
    "role",
    "name",
    "visible",
    "enabled",
    "checked",
  ]);
  assert.equal(facts.ref, "token=[redacted]");
  assert.match(facts.name, /^\[redacted-bearer-token\]/);
  assert.ok(facts.name.length <= 200);
  assert.equal(facts.visible, false);
  assert.equal(facts.enabled, null);
  assert.equal(facts.checked, null);
  assert.doesNotMatch(JSON.stringify(facts), /must-never-leak|#private/);

  assert.equal(createSafeTargetFacts(null), null);
});

test("intrinsic proof is tri-state and never returns expected or observed values", () => {
  const secret = "person-secret@example.test";
  const valueState = actionState({
    elements: [actionElement({
      ref: "field",
      role: "textbox",
      label: "Email",
      value: secret,
      observed: {
        visible: true,
        enabled: true,
        checked: false,
        value: true,
      },
    })],
  });

  assert.deepEqual(
    evaluateIntrinsicProof(
      { kind: "navigation_observed", dispatch_completed: true },
      actionState(),
    ),
    { state: "passed", details: { url_observed: true } },
  );
  assert.equal(
    evaluateIntrinsicProof(
      { kind: "navigation_observed", dispatch_completed: false },
      actionState(),
    ).state,
    "unobservable",
  );

  const passed = evaluateIntrinsicProof(
    { kind: "value_equals", ref: "field", value: secret },
    valueState,
  );
  assert.deepEqual(passed, { state: "passed", details: { equality: true } });
  assert.doesNotMatch(JSON.stringify(passed), /person-secret/);

  assert.deepEqual(
    evaluateIntrinsicProof(
      { kind: "selected_value_equals", ref: "field", value: "different" },
      valueState,
    ),
    { state: "mismatch", details: { equality: false } },
  );

  const missingAttestation = structuredClone(valueState);
  missingAttestation.elements[0].observed.value = false;
  assert.equal(
    evaluateIntrinsicProof(
      { kind: "value_equals", ref: "field", value: secret },
      missingAttestation,
    ).state,
    "unobservable",
  );

  assert.equal(
    evaluateIntrinsicProof(
      { kind: "value_equals", ref: "field", value: secret },
      { ...valueState, enumeration_complete: false },
    ).state,
    "unobservable",
  );
});

test("intrinsic checked proof requires an explicitly observed checked fact", () => {
  const checkbox = actionElement({
    ref: "terms",
    role: "checkbox",
    label: "Accept terms",
    checked: true,
    observed: {
      visible: true,
      enabled: true,
      checked: true,
      value: false,
    },
  });
  const state = actionState({ elements: [checkbox] });

  assert.deepEqual(
    evaluateIntrinsicProof({ kind: "checked", ref: "terms" }, state),
    { state: "passed", details: { checked: true } },
  );
  assert.deepEqual(
    evaluateIntrinsicProof({ kind: "unchecked", ref: "terms" }, state),
    { state: "mismatch", details: { checked: true } },
  );

  checkbox.observed.checked = false;
  assert.equal(
    evaluateIntrinsicProof({ kind: "checked", ref: "terms" }, state).state,
    "unobservable",
  );
});

test("caller URL and text proofs preserve matching semantics only when attested", () => {
  const before = actionState({ url: "https://example.test/start" });
  const after = actionState({
    url: "https://example.test/Profile?mode=EDIT",
    text: "Welcome   Back",
  });

  assert.equal(
    evaluateCallerProof(
      { kind: "url_contains", text: "/profile?MODE=edit" },
      { before, after },
    ).state,
    "passed",
  );
  assert.equal(
    evaluateCallerProof({ kind: "url_changed" }, { before, after }).state,
    "passed",
  );
  assert.equal(
    evaluateCallerProof(
      {
        kind: "url_matches",
        url: "https://example.test/Profile?extra=1&mode=EDIT",
        ignore_query_order: true,
      },
      {
        before,
        after: actionState({
          url: "https://example.test/Profile?mode=EDIT&extra=1",
        }),
      },
    ).state,
    "passed",
  );
  assert.equal(
    evaluateCallerProof(
      {
        kind: "url_matches",
        url: "https://example.test/admin?mode=EDIT&extra=1",
        ignore_query_order: true,
      },
      {
        before,
        after: actionState({
          url: "https://example.test/Profile?mode=EDIT&extra=1",
        }),
      },
    ).state,
    "mismatch",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "text_visible", text: "welcome back" },
      { before, after },
    ).state,
    "passed",
  );

  assert.equal(
    evaluateCallerProof(
      { kind: "url_contains", text: "missing" },
      { before, after },
    ).state,
    "mismatch",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "url_contains", text: "profile" },
      { before, after: { ...after, url_observed: false } },
    ).state,
    "unobservable",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "text_visible", text: "missing" },
      { before, after: { ...after, text_truncated: true } },
    ).state,
    "unobservable",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "text_visible", text: "welcome" },
      { before, after: { ...after, enumeration_complete: false } },
    ).state,
    "unobservable",
  );
});

test("maps normalized case and whitespace matches back to literal raw text", () => {
  assert.equal(
    findNormalizedRawTextMatch(
      "Action fixture\n  SAVED \n\t now\nReady",
      "saved   now",
    ),
    "SAVED \n\t now",
  );
});

test("keeps quotes, shell metacharacters, and line separators literal", () => {
  const literal = "'\"$()`\\\n\u2028\u2029Next";
  assert.equal(
    findNormalizedRawTextMatch(`prefix ${literal} suffix`, "'\"$()`\\ next"),
    literal,
  );
});

test("returns null when normalized text does not match", () => {
  for (const [value, expected] of [
    ["Action fixture\nReady", "Saved"],
    ["Saved", ""],
    ["Saved", " \n\t "],
    [" \n\t ", "saved"],
    [null, "saved"],
    ["Saved", null],
  ]) {
    assert.equal(findNormalizedRawTextMatch(value, expected), null);
  }
});

test("excludes leading and trailing whitespace outside the normalized match", () => {
  assert.equal(
    findNormalizedRawTextMatch(" \n\t Saved now \u2028 ", "  saved now  "),
    "Saved now",
  );
});

test("maps every expanded lowercase code unit to its raw Unicode character", () => {
  assert.equal(findNormalizedRawTextMatch("😀 İSTANBUL", "i̇stanbul"), "İSTANBUL");
  assert.equal(findNormalizedRawTextMatch("😀 İSTANBUL", "i"), "İ");
  assert.equal(findNormalizedRawTextMatch("😀 İSTANBUL", "̇"), "İ");
  assert.equal(findNormalizedRawTextMatch("ΟΣ", "ος"), "ΟΣ");
});

test("text proof can match attested form values but never returns them", () => {
  const secret = "form-value-secret";
  const after = actionState({
    text: "Profile",
    elements: [actionElement({
      role: "textbox",
      label: "Name",
      value: secret,
      observed: {
        visible: true,
        enabled: true,
        checked: false,
        value: true,
      },
    })],
  });

  const result = evaluateCallerProof(
    { kind: "text_visible", text: secret },
    { before: actionState(), after },
  );
  assert.equal(result.state, "passed");
  assert.doesNotMatch(JSON.stringify(result), /form-value-secret/);

  after.elements[0].observed.value = false;
  after.elements[0].value = null;
  assert.equal(
    evaluateCallerProof(
      { kind: "text_visible", text: "not-there" },
      { before: actionState(), after },
    ).state,
    "unobservable",
  );
});

test("hidden and unknown action content cannot prove visible text or visibility", () => {
  const hidden = actionState({
    text: "",
    content: [{ ref: "h1", role: "heading", text: "Secret hidden", visible: false }],
    elements: [actionElement({
      ref: "h1",
      role: "heading",
      label: "Secret hidden",
      visible: false,
      enabled: null,
      observed: { visible: true, enabled: false, checked: false, value: false },
    })],
  });

  assert.equal(
    evaluateCallerProof(
      { kind: "text_visible", text: "Secret hidden" },
      { before: actionState(), after: hidden },
    ).state,
    "mismatch",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "visible", target: "Secret hidden" },
      { before: actionState(), after: hidden },
    ).state,
    "mismatch",
  );

  const unknown = actionState({
    text: "",
    content: [{ ref: "h1", role: "heading", text: "Maybe visible", visible: null }],
    elements: [actionElement({
      ref: "h1",
      role: "heading",
      label: "Maybe visible",
      visible: null,
      enabled: null,
      observed: { visible: false, enabled: false, checked: false, value: false },
    })],
  });

  assert.equal(
    evaluateCallerProof(
      { kind: "text_visible", text: "Maybe visible" },
      { before: actionState(), after: unknown },
    ).state,
    "unobservable",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "visible", target: "Maybe visible" },
      { before: actionState(), after: unknown },
    ).state,
    "unobservable",
  );
});

test("caller target proofs distinguish absence, mismatch, and unavailable facts", () => {
  const before = actionState();
  const hidden = actionElement({
    ref: "save",
    visible: false,
    observed: {
      visible: true,
      enabled: true,
      checked: false,
      value: false,
    },
  });
  const after = actionState({ elements: [hidden] });

  assert.equal(
    evaluateCallerProof(
      { kind: "visible", target: 'button "Save"' },
      { before, after },
    ).state,
    "mismatch",
  );
  assert.deepEqual(
    evaluateCallerProof(
      { kind: "gone", target: "@save" },
      { before, after },
    ),
    { state: "passed", details: { target_found: true, visible: false } },
  );

  hidden.observed.visible = false;
  assert.equal(
    evaluateCallerProof(
      { kind: "visible", target: "Save" },
      { before, after },
    ).state,
    "unobservable",
  );

  const absent = actionState({ elements: [], content: [] });
  assert.equal(
    evaluateCallerProof(
      { kind: "visible", target: "Missing" },
      { before, after: absent },
    ).state,
    "mismatch",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "gone", target: "Missing" },
      { before, after: absent },
    ).state,
    "passed",
  );
  assert.equal(
    evaluateCallerProof(
      { kind: "gone", target: "Missing" },
      { before, after: { ...absent, content_complete: false } },
    ).state,
    "unobservable",
  );
});

test("caller value and checked proofs require explicit field attestations", () => {
  const secret = "secret-selection";
  const checkbox = actionElement({
    ref: "terms",
    role: "checkbox",
    label: "Accept terms",
    checked: false,
    observed: { visible: true, enabled: true, checked: true, value: false },
  });
  const field = actionElement({
    ref: "country",
    role: "combobox",
    label: "Country",
    value: secret,
    observed: { visible: true, enabled: true, checked: false, value: true },
  });
  const state = actionState({ elements: [checkbox, field] });

  assert.equal(
    evaluateCallerProof(
      { kind: "unchecked", target: "Accept terms" },
      { before: actionState(), after: state },
    ).state,
    "passed",
  );
  const value = evaluateCallerProof(
    { kind: "value_equals", target: "Country", value: secret },
    { before: actionState(), after: state },
  );
  assert.deepEqual(value, { state: "passed", details: { equality: true } });
  assert.doesNotMatch(JSON.stringify(value), /secret-selection/);

  field.observed.value = false;
  assert.equal(
    evaluateCallerProof(
      { kind: "value_equals", target: "Country", value: secret },
      { before: actionState(), after: state },
    ).state,
    "unobservable",
  );
});

test("page_changed reports a known change but refuses a guessed non-change", () => {
  const before = actionState();
  const urlChanged = actionState({ url: "https://example.test/next" });
  assert.equal(
    evaluateCallerProof({ kind: "page_changed" }, { before, after: urlChanged }).state,
    "passed",
  );

  assert.equal(
    evaluateCallerProof(
      { kind: "page_changed" },
      { before, after: structuredClone(before) },
    ).state,
    "mismatch",
  );

  const cssOnlyChange = { ...structuredClone(before), page_signature: "v1:4:bbbb" };
  assert.equal(
    evaluateCallerProof(
      { kind: "page_changed" },
      { before: { ...before, page_signature: "v1:4:aaaa" }, after: cssOnlyChange },
    ).state,
    "passed",
  );

  const unknown = structuredClone(before);
  unknown.elements[0].observed.visible = false;
  assert.equal(
    evaluateCallerProof(
      { kind: "page_changed" },
      { before, after: unknown },
    ).state,
    "unobservable",
  );
});
