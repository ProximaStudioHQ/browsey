import assert from "node:assert/strict";
import test from "node:test";

import {
  assertValidAcquisitionReceipt,
  validateAcquisitionReceipt,
} from "../../src/recipes/receipt.mjs";

function receipt(overrides = {}) {
  return {
    receipt_version: 1,
    operation: "recipe_replay",
    ok: true,
    status: "acquisition_complete",
    recipe: {
      id: "golf-friday",
      version: 1,
      digest: `sha256:${"a".repeat(64)}`,
    },
    provider: "local",
    run_id: "bsy_run_fixture",
    trace_id: "trc_fixture",
    observed_at: null,
    collected_at: "2026-07-27T00:00:00.000Z",
    output: { slots: [] },
    proofs: [{
      node_id: null,
      kind: "json_schema",
      ok: true,
      trace_id: "trc_fixture",
    }],
    evidence_refs: [{
      kind: "screenshot",
      evidence_id: "evd_fixture",
      trace_id: "trc_fixture",
      content_type: "image/png",
      ref: "opaque://fixture",
    }],
    execution: {
      browsey_model_calls: 0,
      browsey_model_tokens: 0,
      browser_ms: 10,
      proxy_bytes: null,
    },
    failure: null,
    challenge: null,
    human_required: false,
    ...overrides,
  };
}

test("Acquisition Receipt v1 accepts only the closed proved success shape", () => {
  const value = receipt();
  assert.deepEqual(validateAcquisitionReceipt(value), { ok: true, value });
  assert.equal(assertValidAcquisitionReceipt(value), value);
});

test("Acquisition Receipt v1 rejects partial output, local paths, and unknown fields", () => {
  for (const value of [
    receipt({
      ok: false,
      status: "acquisition_partial",
      failure: {
        node_id: null,
        node_index: 1,
        label: "provider_failed",
        message: "Provider failed.",
        retry_hint: null,
        details: null,
      },
    }),
    receipt({
      evidence_refs: [{
        kind: "screenshot",
        evidence_id: "evd_fixture",
        trace_id: "trc_fixture",
        content_type: "image/png",
        ref: "/private/screenshot.png",
      }],
    }),
    receipt({
      evidence_refs: [{
        kind: "screenshot",
        evidence_id: "evd_fixture",
        trace_id: "trc_fixture",
        content_type: "image/png",
        ref: "wss://cdp.provider.test/session",
      }],
    }),
    receipt({
      evidence_refs: [{
        kind: "provider_handle",
        evidence_id: "evd_fixture",
        trace_id: "trc_fixture",
        content_type: "application/json",
        ref: "opaque://fixture",
      }],
    }),
    receipt({
      evidence_refs: [{
        kind: "screenshot",
        evidence_id: "evd_fixture",
        trace_id: "trc_fixture",
        content_type: "image/png",
        ref: "opaque://fixture?token=secret",
      }],
    }),
    { ...receipt(), raw_provider: {} },
  ]) {
    assert.equal(validateAcquisitionReceipt(value).ok, false);
  }
});

test("failed replay may use the closed unresolved Recipe identity", () => {
  const value = receipt({
    ok: false,
    status: "failed",
    recipe: { id: null, version: null, digest: null },
    output: null,
    failure: {
      node_id: null,
      node_index: -1,
      label: "recipe_inactive",
      message: "No active Recipe could be resolved for replay.",
      retry_hint: "Activate a validated Recipe version before replaying.",
      details: null,
    },
  });

  assert.equal(validateAcquisitionReceipt(value).ok, true);
  assert.equal(validateAcquisitionReceipt({
    ...value,
    ok: true,
    status: "acquisition_complete",
    output: {},
    failure: null,
  }).ok, false);
});
