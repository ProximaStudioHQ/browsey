import assert from "node:assert/strict";
import test from "node:test";

import { evaluateEntryGuards } from "../../src/batches/guards.mjs";

const completeState = {
  url: "https://example.test/closet/yusuf",
  url_observed: true,
  text: "My Closet\nSigned in",
  text_observed: true,
  text_truncated: false,
  content: [],
  content_complete: true,
  elements: [
    {
      ref: "e1",
      role: "button",
      label: "Share",
      selectors: ["button[aria-label='Share']"],
      value: null,
      visible: true,
      enabled: true,
      checked: null,
      observed: {
        visible: true,
        enabled: true,
        checked: false,
        value: false,
      },
    },
    {
      ref: "e2",
      role: "checkbox",
      label: "Automation enabled",
      selectors: ["#automation-enabled"],
      value: null,
      visible: true,
      enabled: true,
      checked: true,
      observed: {
        visible: true,
        enabled: true,
        checked: true,
        value: false,
      },
    },
  ],
  enumeration_complete: true,
};

test("passes all guards from one current-state observation", async () => {
  let observations = 0;
  const result = await evaluateEntryGuards({
    guards: [
      {
        id: "route",
        proof: { kind: "url_contains", text: "/closet/" },
        failure_label: "page_drifted",
      },
      {
        id: "auth",
        proof: { kind: "text_visible", text: "My Closet" },
        failure_label: "auth_required",
      },
    ],
    observe: async () => {
      observations += 1;
      return { ok: true, state: completeState };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(observations, 1);
  assert.deepEqual(
    result.proofs.map((proof) => [proof.guard_id, proof.ok]),
    [["route", true], ["auth", true]],
  );
});

test("maps a mismatch to the guard's explicit failure label", async () => {
  const result = await evaluateEntryGuards({
    guards: [{
      id: "auth",
      proof: { kind: "text_visible", text: "Account Settings" },
      failure_label: "auth_required",
    }],
    observe: async () => ({ ok: true, state: completeState }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, "auth_required");
  assert.equal(result.guard_id, "auth");
  assert.equal(result.human_required, true);
  assert.deepEqual(result.proofs, [{
    guard_id: "auth",
    kind: "text_visible",
    ok: false,
  }]);
});

test("selector-backed visible, gone, and checked guards use one direct inspection", async () => {
  let observations = 0;
  const result = await evaluateEntryGuards({
    guards: [
      {
        id: "share_visible",
        proof: { kind: "visible", target: "button[aria-label='Share']" },
        failure_label: "page_drifted",
      },
      {
        id: "login_gone",
        proof: { kind: "gone", target: "form[data-login]" },
        failure_label: "auth_required",
      },
      {
        id: "enabled",
        proof: { kind: "checked", target: "#automation-enabled" },
        failure_label: "page_drifted",
      },
    ],
    observe: async () => {
      observations += 1;
      return { ok: true, state: completeState };
    },
    inspect: async () => ({
      ok: true,
      proofs: [
        { guard_id: "share_visible", kind: "visible", ok: true },
        { guard_id: "login_gone", kind: "gone", ok: true },
        { guard_id: "enabled", kind: "checked", ok: true },
      ],
    }),
  });

  assert.equal(result.ok, true);
  assert.equal(observations, 0);
  assert.deepEqual(
    result.proofs.map((proof) => [proof.guard_id, proof.ok]),
    [
      ["share_visible", true],
      ["login_gone", true],
      ["enabled", true],
    ],
  );
});

test("an accessibility snapshot cannot prove an arbitrary selector is gone", async () => {
  const result = await evaluateEntryGuards({
    guards: [{
      id: "spinner_gone",
      proof: { kind: "gone", target: ".spinner" },
      failure_label: "page_drifted",
    }],
    observe: async () => ({ ok: true, state: completeState }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, "page_drifted");
});

test("selector-backed guards require exact selector identity", async () => {
  const collisionState = {
    ...completeState,
    elements: [{
      ...completeState.elements[1],
      selectors: ["#automation-enabled-extra"],
    }],
  };
  const result = await evaluateEntryGuards({
    guards: [{
      id: "exact_selector",
      proof: { kind: "visible", target: "#automation-enabled" },
      failure_label: "page_drifted",
    }],
    observe: async () => ({ ok: true, state: collisionState }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, "page_drifted");
});

test("gone requires complete selector enumeration", async () => {
  const result = await evaluateEntryGuards({
    guards: [{
      id: "login_gone",
      proof: { kind: "gone", target: "form[data-login]" },
      failure_label: "auth_required",
    }],
    observe: async () => ({
      ok: true,
      state: { ...completeState, enumeration_complete: false },
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, "auth_required");
});

test("preserves an observation failure without pretending a guard mismatched", async () => {
  const result = await evaluateEntryGuards({
    guards: [{
      id: "route",
      proof: { kind: "url_contains", text: "/closet/" },
      failure_label: "page_drifted",
    }],
    observe: async () => ({
      ok: false,
      label: "session_expired",
      human_required: false,
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, "session_expired");
  assert.equal(result.guard_id, null);
  assert.deepEqual(result.proofs, []);
});

test("zero guards do not observe the browser", async () => {
  const result = await evaluateEntryGuards({
    guards: [],
    observe: async () => {
      throw new Error("must not run");
    },
  });
  assert.deepEqual(result, { ok: true, proofs: [] });
});
