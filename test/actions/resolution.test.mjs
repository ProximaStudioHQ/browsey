import assert from "node:assert/strict";
import test from "node:test";

import { resolveActionTarget } from "../../src/actions/resolution.mjs";

function element(overrides = {}) {
  return {
    ref: "e1",
    role: "button",
    label: "Save changes",
    visible: true,
    enabled: true,
    checked: null,
    value: null,
    selectors: ["@e1", "#save"],
    observed: {
      visible: true,
      enabled: true,
      checked: false,
      value: false,
    },
    ...overrides,
  };
}

function observation(elements, overrides = {}) {
  return {
    url: "https://example.test/profile",
    elements,
    enumeration_complete: true,
    ...overrides,
  };
}

function target(overrides = {}) {
  return {
    role: "button",
    name: "Save changes",
    exact: true,
    ...overrides,
  };
}

test("resolves one normalized semantic identity without deciding actionability", () => {
  const hidden = element({
    role: "  BuTToN ",
    label: "  SAVE\n changes  ",
    visible: false,
    enabled: false,
  });

  const result = resolveActionTarget(
    observation([hidden]),
    target({ role: " button", name: "save   CHANGES " }),
  );

  assert.equal(result.ok, true);
  assert.equal(result.element, hidden, "the private element remains available to the runner");
  assert.deepEqual(result.resolution, {
    strategy: "semantic",
    match_count: 1,
    ref: "e1",
    re_resolved: false,
  });
  assert.deepEqual(result.candidates, [
    { ref: "e1", role: "BuTToN", name: "SAVE\n changes" },
  ]);
});

test("uses normalized containment only when exact is false", () => {
  const state = observation([
    element({ ref: "primary", label: "Save changes to profile" }),
  ]);

  const contained = resolveActionTarget(
    state,
    target({ name: "changes TO", exact: false }),
  );
  assert.equal(contained.ok, true);
  assert.equal(contained.resolution.ref, "primary");

  const exact = resolveActionTarget(state, target({ name: "changes TO" }));
  assert.equal(exact.ok, false);
  assert.equal(exact.label, "target_not_found");
});

test("guards a matching ref with semantic identity", () => {
  const result = resolveActionTarget(
    observation([element({ ref: "save" })]),
    target({ ref: "save" }),
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.resolution, {
    strategy: "ref_guarded",
    match_count: 1,
    ref: "save",
    re_resolved: false,
  });
});

test("recovers a stale ref from the same unique semantic identity", () => {
  const result = resolveActionTarget(
    observation([
      element({ ref: "old", role: "link", label: "Elsewhere" }),
      element({ ref: "new" }),
    ]),
    target({ ref: "old" }),
  );

  assert.equal(result.ok, true);
  assert.equal(result.element.ref, "new");
  assert.deepEqual(result.resolution, {
    strategy: "semantic_recovery",
    match_count: 1,
    ref: "new",
    re_resolved: true,
  });
});

test("a matching ref pins one element among repeated semantic controls", () => {
  const result = resolveActionTarget(
    observation([
      element({ ref: "first" }),
      element({ ref: "second" }),
    ]),
    target({ ref: "first" }),
  );

  assert.equal(result.ok, true);
  assert.equal(result.element.ref, "first");
  assert.deepEqual(result.resolution, {
    strategy: "ref_guarded",
    match_count: 1,
    ref: "first",
    re_resolved: false,
  });
  assert.deepEqual(result.candidates.map((candidate) => candidate.ref), ["first"]);
});

test("a stale ref cannot choose among repeated semantic controls", () => {
  const result = resolveActionTarget(
    observation([
      element({ ref: "first" }),
      element({ ref: "second" }),
    ]),
    target({ ref: "gone" }),
  );

  assert.equal(result.ok, false);
  assert.equal(result.label, "target_ambiguous");
  assert.equal(result.resolution.match_count, 2);
});

test("reports a missing semantic target without exposing private element state", () => {
  const result = resolveActionTarget(
    observation([element({ ref: "cancel", label: "Cancel", value: "private" })]),
    target(),
  );

  assert.equal(result.ok, false);
  assert.equal(result.label, "target_not_found");
  assert.equal(Object.hasOwn(result, "element"), false);
  assert.deepEqual(result.resolution, {
    strategy: "semantic",
    match_count: 0,
    ref: null,
    re_resolved: false,
  });
  assert.deepEqual(result.candidates, [
    { ref: "cancel", role: "button", name: "Cancel" },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|selector|visible|enabled|checked|value/);
});

test("fails closed when enumeration is absent, incomplete, or contradictory", () => {
  for (const state of [
    { elements: [element()] },
    observation([element()], { enumeration_complete: false }),
    observation([element()], { truncated: true }),
    observation(null),
  ]) {
    const result = resolveActionTarget(state, target());
    assert.equal(result.ok, false);
    assert.equal(result.label, "observation_failed");
    assert.equal(Object.hasOwn(result, "element"), false);
    assert.equal(result.resolution.match_count, null);
  }
});

test("caps candidates and canonically redacts their closed summaries", () => {
  const secretName = `Bearer secret-token ${"A".repeat(400)}`;
  const elements = Array.from({ length: 8 }, (_, index) => element({
    ref: index === 0 ? "token=abc123" : `e${index}`,
    role: "button",
    label: index === 0 ? secretName : `Other ${index}`,
    value: `private-${index}`,
    selectors: [`#private-${index}`],
  }));

  const result = resolveActionTarget(
    observation(elements),
    target({ name: "not present" }),
  );

  assert.equal(result.ok, false);
  assert.equal(result.candidates.length, 5);
  assert.deepEqual(Object.keys(result.candidates[0]), ["ref", "role", "name"]);
  assert.equal(result.candidates[0].ref, "token=[redacted]");
  assert.match(result.candidates[0].name, /^\[redacted-bearer-token\]/);
  assert.ok(result.candidates[0].name.length <= 200);
  assert.doesNotMatch(JSON.stringify(result), /secret-token|private-|selector|value/);
});
