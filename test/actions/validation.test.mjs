import assert from "node:assert/strict";
import test from "node:test";

import { validateRunActionInput } from "../../src/actions/validation.mjs";
import { LABEL } from "../../src/core/labels.mjs";

const ids = () => "fixed-id";

function assertInvalid(input) {
  const result = validateRunActionInput(input, { idFactory: ids });
  assert.equal(result.ok, false);
  assert.equal(result.receipt.operation, "run_action");
  assert.equal(result.receipt.label, LABEL.VALIDATION_FAILED);
  return result.receipt;
}

test("accepts and normalizes all six action union members", () => {
  const cases = [
    {
      action: { type: "navigate", url: "https://example.com" },
      expected: { type: "navigate", url: "https://example.com/" },
    },
    {
      action: {
        type: "click",
        target: { ref: "@e7", role: "button", name: "Save" },
      },
      postcondition: { kind: "text_visible", text: "Saved" },
      expected: {
        type: "click",
        target: { ref: "e7", role: "button", name: "Save", exact: true },
      },
    },
    {
      action: {
        type: "fill",
        target: { role: "textbox", name: "Email", exact: false },
        value: "person@example.com",
      },
      expected: {
        type: "fill",
        target: { role: "textbox", name: "Email", exact: false },
        value: "person@example.com",
      },
    },
    {
      action: {
        type: "select",
        target: { role: "combobox", name: "Country" },
        value: "Canada",
      },
      expected: {
        type: "select",
        target: { role: "combobox", name: "Country", exact: true },
        value: "Canada",
      },
    },
    {
      action: {
        type: "check",
        target: { role: "checkbox", name: "Accept terms" },
      },
      expected: {
        type: "check",
        target: { role: "checkbox", name: "Accept terms", exact: true },
      },
    },
    {
      action: {
        type: "uncheck",
        target: { role: "checkbox", name: "Accept terms" },
      },
      expected: {
        type: "uncheck",
        target: { role: "checkbox", name: "Accept terms", exact: true },
      },
    },
  ];

  for (const entry of cases) {
    const result = validateRunActionInput({
      session_id: " bsn_123 ",
      action: entry.action,
      ...(entry.postcondition ? { postcondition: entry.postcondition } : {}),
      metadata: { request_id: "req_1" },
    });

    assert.equal(result.ok, true, entry.action.type);
    assert.deepEqual(result.input, {
      session_id: "bsn_123",
      action: entry.expected,
      postcondition: entry.postcondition ?? { kind: "none" },
      timeout_ms: 30000,
      metadata: { request_id: "req_1" },
    });
  }
});

test("rejects unknown fields at every closed action input level", () => {
  const validTarget = { role: "button", name: "Save" };
  const validClick = { type: "click", target: validTarget };
  const proof = { kind: "url_changed" };

  for (const input of [
    { session_id: "bsn_1", action: validClick, postcondition: proof, extra: true },
    {
      session_id: "bsn_1",
      action: { ...validClick, url: "https://example.com" },
      postcondition: proof,
    },
    {
      session_id: "bsn_1",
      action: { ...validClick, target: { ...validTarget, selector: "#save" } },
      postcondition: proof,
    },
    {
      session_id: "bsn_1",
      action: validClick,
      postcondition: { ...proof, text: "unexpected" },
    },
    {
      session_id: "bsn_1",
      action: { type: "navigate", url: "https://example.com", target: validTarget },
    },
    {
      session_id: "bsn_1",
      action: { type: "check", target: validTarget, value: "yes" },
    },
  ]) {
    assertInvalid(input);
  }

  const metadataBag = validateRunActionInput({
    session_id: "bsn_1",
    action: { type: "navigate", url: "https://example.com" },
    metadata: { caller_defined: { nested: true } },
  });
  assert.equal(metadataBag.ok, true);
});

test("requires a portable role and accessible-name target", () => {
  const proof = { kind: "url_changed" };

  for (const target of [
    undefined,
    null,
    "@e7",
    {},
    { ref: "e7" },
    { role: "button" },
    { name: "Save" },
    { role: "", name: "Save" },
    { role: "button", name: " " },
    { role: "button", name: "Save", exact: "true" },
    { role: "button", name: "Save", exact: null },
    { role: "button", name: "Save", ref: "@" },
    { role: "button", name: "Save", ref: "#save" },
  ]) {
    assertInvalid({
      session_id: "bsn_1",
      action: { type: "click", ...(target === undefined ? {} : { target }) },
      postcondition: proof,
    });
  }
});

test("normalizes optional target refs and defaults exact to true", () => {
  for (const [ref, expected] of [
    ["e7", "e7"],
    ["@e7", "e7"],
    [" @save ", "save"],
  ]) {
    const result = validateRunActionInput({
      session_id: "bsn_1",
      action: {
        type: "check",
        target: { ref, role: " checkbox ", name: " Accept terms " },
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.input.action.target, {
      ref: expected,
      role: "checkbox",
      name: "Accept terms",
      exact: true,
    });
  }
});

test("requires a non-none caller postcondition for click", () => {
  const action = {
    type: "click",
    target: { role: "button", name: "Save" },
  };

  for (const postcondition of [undefined, null, { kind: "none" }]) {
    assertInvalid({
      session_id: "bsn_1",
      action,
      ...(postcondition === undefined ? {} : { postcondition }),
    });
  }

  assert.equal(
    validateRunActionInput({
      session_id: "bsn_1",
      action,
      postcondition: { kind: "page_changed" },
    }).ok,
    true,
  );
});

test("postcondition discriminator errors name kind, list accepted values, and guide retry", () => {
  const action = { type: "navigate", url: "https://example.com" };
  const accepted = [
    "none",
    "url_contains",
    "url_matches",
    "url_changed",
    "text_visible",
    "visible",
    "gone",
    "value_equals",
    "checked",
    "unchecked",
    "page_changed",
  ];

  for (const postcondition of [
    { type: "page_map" },
    { kind: "custom-proof" },
    { kind: 42 },
  ]) {
    const receipt = assertInvalid({ session_id: "bsn_1", action, postcondition });
    assert.match(receipt.error.message, /postcondition\.kind/);
    for (const kind of accepted) assert.match(receipt.error.message, new RegExp(`\\b${kind}\\b`));
    assert.match(receipt.retry_hint, /postcondition\.kind/);
    assert.doesNotMatch(JSON.stringify(receipt), /custom-proof|page_map/);
  }
});

test("accepts only closed canonical url_matches proofs", () => {
  const accepted = validateRunActionInput({
    session_id: "bsn_1",
    action: { type: "navigate", url: "https://example.test/search?date=2026-08-01" },
    postcondition: {
      kind: "url_matches",
      url: "https://example.test/search?date=2026-08-01",
      ignore_query_order: true,
    },
  });
  assert.equal(accepted.ok, true);

  for (const postcondition of [
    {
      kind: "url_matches",
      url: "file:///private",
      ignore_query_order: true,
    },
    {
      kind: "url_matches",
      url: "https://example.test/",
      ignore_query_order: "yes",
    },
    {
      kind: "url_matches",
      url: "https://example.test/",
      ignore_query_order: true,
      extra: true,
    },
  ]) {
    assert.equal(validateRunActionInput({
      session_id: "bsn_1",
      action: { type: "navigate", url: "https://example.test/" },
      postcondition,
    }).ok, false);
  }
});

test("accepts only normalized HTTP(S) navigate URLs", () => {
  const https = validateRunActionInput({
    session_id: "bsn_1",
    action: { type: "navigate", url: "HTTPS://EXAMPLE.COM/path?q=one" },
  });
  assert.equal(https.ok, true);
  assert.equal(https.input.action.url, "https://example.com/path?q=one");

  for (const url of [
    undefined,
    null,
    "",
    "/relative",
    "example.com",
    "ftp://example.com/file",
    "javascript:alert(1)",
    42,
  ]) {
    assertInvalid({
      session_id: "bsn_1",
      action: { type: "navigate", ...(url === undefined ? {} : { url }) },
    });
  }
});

test("preserves fill/select strings in normalized memory, including empty strings", () => {
  for (const type of ["fill", "select"]) {
    for (const value of ["", "  keep whitespace  ", "person@example.com"]) {
      const result = validateRunActionInput({
        session_id: "bsn_1",
        action: {
          type,
          target: { role: "textbox", name: "Value" },
          value,
        },
      });
      assert.equal(result.ok, true, `${type}:${JSON.stringify(value)}`);
      assert.equal(result.input.action.value, value);
    }

    for (const value of [undefined, null, 42, false, {}]) {
      assertInvalid({
        session_id: "bsn_1",
        action: {
          type,
          target: { role: "textbox", name: "Value" },
          ...(value === undefined ? {} : { value }),
        },
      });
    }
  }
});

test("strictly rejects invalid timeouts instead of clamping them", () => {
  const action = { type: "navigate", url: "https://example.com" };

  for (const timeout_ms of [null, 999, 120001, 1000.5, "1000", Number.NaN]) {
    assertInvalid({ session_id: "bsn_1", action, timeout_ms });
  }

  for (const timeout_ms of [1000, 120000]) {
    const result = validateRunActionInput({ session_id: "bsn_1", action, timeout_ms });
    assert.equal(result.ok, true);
    assert.equal(result.input.timeout_ms, timeout_ms);
  }
});

test("validation errors never echo typed or postcondition values", () => {
  const secret = "never-echo-this-value-7f26";
  const invalidInputs = [
    {
      session_id: "bsn_1",
      action: {
        type: "fill",
        target: { role: "textbox", name: "Email" },
        value: secret,
        unexpected: true,
      },
    },
    {
      session_id: "bsn_1",
      action: {
        type: "select",
        target: { role: "", name: "Country" },
        value: secret,
      },
    },
    {
      session_id: "bsn_1",
      action: {
        type: "click",
        target: { role: "button", name: "Save" },
      },
      postcondition: {
        kind: "value_equals",
        target: "@e1",
        value: secret,
        unexpected: true,
      },
    },
  ];

  for (const input of invalidInputs) {
    const receipt = assertInvalid(input);
    assert.equal(JSON.stringify(receipt).includes(secret), false);
  }
});

test("rejects invalid envelopes, unions, metadata, and postconditions", () => {
  for (const input of [
    undefined,
    null,
    [],
    {},
    { session_id: "", action: { type: "navigate", url: "https://example.com" } },
    { session_id: "bsn_1" },
    { session_id: "bsn_1", action: [] },
    { session_id: "bsn_1", action: { type: "hover" } },
    {
      session_id: "bsn_1",
      action: { type: "navigate", url: "https://example.com" },
      metadata: [],
    },
    {
      session_id: "bsn_1",
      action: { type: "navigate", url: "https://example.com" },
      postcondition: { kind: "custom" },
    },
  ]) {
    assertInvalid(input);
  }
});

test("fill and select can say that their value is not a secret", () => {
  const check = (action) => validateRunActionInput({
    session_id: "bsn_1", action, postcondition: { kind: action.type === "click" ? "url_changed" : "none" },
  });
  const target = { role: "textbox", name: "Search" };
  assert.equal(check({ type: "fill", target, value: "kiln", secret: false }).input.action.secret, false);
  assert.equal(Object.hasOwn(check({ type: "fill", target, value: "kiln" }).input.action, "secret"), false);
  assert.equal(check({ type: "select", target, value: "kiln", secret: "no" }).ok, false);
  assert.equal(check({ type: "click", target, secret: false }).ok, false);
});
