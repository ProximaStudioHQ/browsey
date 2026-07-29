import assert from "node:assert/strict";
import test from "node:test";

import {
  assertValidBatchPlan,
  computeBatchPlanDigest,
  validateBatchPlan,
} from "../../src/batches/schema.mjs";

function batchPlan(overrides = {}) {
  return {
    schema_version: 1,
    batch_id: "share-visible-items",
    run_key: "job-2026-07-29",
    entry_guards: [
      {
        id: "signed_in",
        proof: { kind: "text_visible", text: "My Closet" },
        failure_label: "auth_required",
      },
    ],
    collection: {
      container_selector: "[data-listing-id]",
      key: {
        selector: "a[href*='/listing/']",
        source: "attribute",
        attribute: "href",
      },
    },
    steps: [
      {
        id: "open_share",
        action: "click",
        target: { scope: "item", selector: "button[aria-label='Share']" },
        proof: {
          kind: "text_visible",
          text: "To My Followers",
        },
      },
      {
        id: "confirm_share",
        action: "click",
        target: {
          scope: "page",
          selector: "button[data-test='share-followers']",
        },
        proof: {
          kind: "gone",
          target: {
            scope: "page",
            selector: "button[data-test='share-followers']",
          },
        },
      },
    ],
    policy: {
      max_items: 25,
      max_failures: 3,
      between_items_ms: { min: 500, max: 1500 },
      settle_ms: 250,
      click_strategy: "direct",
    },
    ...overrides,
  };
}

test("accepts a closed bounded click-only Batch Plan", () => {
  const plan = batchPlan();
  const result = validateBatchPlan(plan);

  assert.equal(result.ok, true);
  assert.deepEqual(result.value, plan);
  assert.notEqual(result.value, plan);
  assert.notEqual(result.value.steps, plan.steps);
});

test("digest excludes only run_key and changes with behavior", () => {
  const first = batchPlan();
  const anotherRun = batchPlan({ run_key: "job-2026-07-30" });
  const anotherPolicy = batchPlan();
  anotherPolicy.policy.max_items = 10;

  assert.equal(computeBatchPlanDigest(first), computeBatchPlanDigest(anotherRun));
  assert.notEqual(
    computeBatchPlanDigest(first),
    computeBatchPlanDigest(anotherPolicy),
  );
});

test("rejects unknown fields, caller code, non-click actions, and unbounded policy", () => {
  const unknown = batchPlan({ javascript: "document.body.innerHTML" });
  assert.equal(validateBatchPlan(unknown).ok, false);

  const callerCode = batchPlan();
  callerCode.steps[0].source = "() => true";
  assert.equal(validateBatchPlan(callerCode).ok, false);

  const fill = batchPlan();
  fill.steps[0].action = "fill";
  assert.ok(
    validateBatchPlan(fill).errors.some((error) => error.code === "unsupported_action"),
  );

  const unbounded = batchPlan();
  unbounded.policy.max_items = 10000;
  assert.ok(
    validateBatchPlan(unbounded).errors.some((error) => error.code === "invalid_bound"),
  );
});

test("rejects change-relative guards and value-bearing key attributes", () => {
  const changed = batchPlan();
  changed.entry_guards[0].proof = { kind: "page_changed" };
  assert.ok(
    validateBatchPlan(changed).errors.some((error) => error.code === "invalid_guard"),
  );

  const valueKey = batchPlan();
  valueKey.collection.key.attribute = "value";
  assert.ok(
    validateBatchPlan(valueKey).errors.some(
      (error) => error.code === "unsafe_key_attribute",
    ),
  );
});

test("rejects a click without a deterministic postcondition", () => {
  const plan = batchPlan();
  plan.steps[0].proof = null;

  assert.ok(
    validateBatchPlan(plan).errors.some((error) => error.code === "missing_proof"),
  );
});

test("rejects accessors, cycles, and inherited objects without invoking code", () => {
  let invoked = false;
  const accessor = batchPlan();
  Object.defineProperty(accessor, "batch_id", {
    enumerable: true,
    get() {
      invoked = true;
      return "bad";
    },
  });
  assert.equal(validateBatchPlan(accessor).ok, false);
  assert.equal(invoked, false);

  const cyclic = batchPlan();
  cyclic.loop = cyclic;
  assert.equal(validateBatchPlan(cyclic).ok, false);

  const inherited = batchPlan();
  inherited.policy = Object.create(inherited.policy);
  assert.equal(validateBatchPlan(inherited).ok, false);
});

test("assertValidBatchPlan throws a typed validation error", () => {
  assert.throws(
    () => assertValidBatchPlan(batchPlan({ batch_id: "../escape" })),
    (error) => error?.code === "INVALID_BATCH_PLAN",
  );
});

export { batchPlan };
