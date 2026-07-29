import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { executeBatch } from "../../src/batches/executor.mjs";
import {
  BATCH_ITEM_STATUS,
  createFileBatchLedgerStore,
  ledgerFilePath,
} from "../../src/batches/ledger-store.mjs";
import { computeBatchPlanDigest } from "../../src/batches/schema.mjs";

function plan(overrides = {}) {
  return {
    schema_version: 1,
    batch_id: "share-visible-items",
    run_key: "job-2026-07-29",
    entry_guards: [],
    collection: {
      container_selector: "[data-listing-id]",
      key: {
        selector: "a[href]",
        source: "attribute",
        attribute: "href",
      },
    },
    steps: [{
      id: "share",
      action: "click",
      target: { scope: "item", selector: "button.share" },
      proof: { kind: "text_visible", text: "Shared" },
    }],
    policy: {
      max_items: 10,
      max_failures: 2,
      between_items_ms: { min: 5, max: 5 },
      settle_ms: 0,
      click_strategy: "direct",
    },
    ...overrides,
  };
}

const identity = {
  session_id: "bsn_session",
  provider: "local",
  trace_id: "trc_trace",
  action_id: "act_action",
};

function confirmed() {
  return {
    ok: true,
    dispatched: true,
    label: null,
    proofs: [{ step_id: "share", kind: "text_visible", ok: true }],
  };
}

test("checkpoints before dispatch, paces, and keeps raw keys out of receipts and ledgers", async () => {
  const root = await temporaryRoot();
  const store = createFileBatchLedgerStore({ root });
  const secret = "https://example.test/listing/one?token=secret-sentinel";
  const delays = [];
  let observedDispatching = 0;
  const executionPlan = plan();
  const prepared = await store.resolve({
    batch_id: executionPlan.batch_id,
    run_key: executionPlan.run_key,
    plan_digest: computeBatchPlanDigest(executionPlan),
  });

  const result = await executeBatch({
    plan: executionPlan,
    ...identity,
    ledger_store: store,
    observe: async () => {
      throw new Error("zero guards must not observe");
    },
    discover: async () => ({
      ok: true,
      items: [{ key: secret }, { key: "listing-two" }],
      truncated: false,
    }),
    execute_item: async ({ item_id: itemId }) => {
      const ledger = await store.read(prepared.ledger_id);
      assert.equal(
        ledger.items.find((item) => item.item_id === itemId).status,
        BATCH_ITEM_STATUS.DISPATCHING,
      );
      observedDispatching += 1;
      return confirmed();
    },
    context: {
      idFactory: () => "executor-success",
      random: () => 0,
      delay: async (milliseconds) => delays.push(milliseconds),
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.summary.confirmed, 2);
  assert.equal(observedDispatching, 2);
  assert.deepEqual(delays, [5]);
  assert.equal(JSON.stringify(result).includes("secret-sentinel"), false);
  const stored = await readFile(
    ledgerFilePath({ root }, result.ledger_id),
    "utf8",
  );
  assert.equal(stored.includes(secret), false);
  assert.equal(stored.includes("secret-sentinel"), false);
});

test("entry guard failure stops before discovery or mutation", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  let discoveryCalls = 0;
  let executionCalls = 0;
  const guarded = plan({
    entry_guards: [{
      id: "signed_in",
      proof: { kind: "visible", target: "#account-menu" },
      failure_label: "auth_required",
    }],
  });

  const result = await executeBatch({
    plan: guarded,
    ...identity,
    ledger_store: store,
    observe: async () => ({
      ok: true,
      state: completeObservation([]),
    }),
    discover: async () => {
      discoveryCalls += 1;
      return { ok: true, items: [], truncated: false };
    },
    execute_item: async () => {
      executionCalls += 1;
      return confirmed();
    },
    context: { idFactory: () => "guard-failure" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.summary.stop_reason, "auth_required");
  assert.equal(result.human_required, true);
  assert.equal(discoveryCalls, 0);
  assert.equal(executionCalls, 0);
  assert.deepEqual((await store.read(result.ledger_id)).items, []);
});

test("guard observation failures are infrastructure stops, not page drift", async () => {
  const guarded = plan({
    entry_guards: [{
      id: "signed_in",
      proof: { kind: "visible", target: "#account-menu" },
      failure_label: "auth_required",
    }],
  });
  const result = await executeBatch({
    plan: guarded,
    ...identity,
    ledger_store: createFileBatchLedgerStore({ root: await temporaryRoot() }),
    observe: async () => ({ ok: false, label: "provider_failed" }),
    discover: async () => {
      throw new Error("must not discover");
    },
    execute_item: async () => confirmed(),
    context: { idFactory: () => "guard-provider-failure" },
  });

  assert.equal(result.summary.stop_reason, "discovery_failed");
  assert.equal(result.label, "provider_failed");
});

test("a thrown item callback becomes uncertain and blocks automatic replay", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  let executionCalls = 0;
  const common = {
    plan: plan(),
    ...identity,
    ledger_store: store,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }],
      truncated: false,
    }),
    execute_item: async () => {
      executionCalls += 1;
      throw new Error("connection lost");
    },
  };

  const first = await executeBatch({
    ...common,
    context: { idFactory: () => "uncertain-first" },
  });
  const second = await executeBatch({
    ...common,
    context: { idFactory: () => "uncertain-second" },
  });

  assert.equal(first.summary.stop_reason, "uncertain");
  assert.equal(second.summary.stop_reason, "uncertain");
  assert.equal(executionCalls, 1);
  assert.equal(
    (await store.read(first.ledger_id)).items[0].status,
    BATCH_ITEM_STATUS.UNCERTAIN,
  );
});

test("a replay blocked by uncertainty still reports already confirmed work", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  let firstCalls = 0;
  const first = await executeBatch({
    plan: plan(),
    ...identity,
    ledger_store: store,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }, { key: "listing-two" }],
      truncated: false,
    }),
    execute_item: async () => {
      firstCalls += 1;
      if (firstCalls === 1) return confirmed();
      throw new Error("transport disappeared after dispatch");
    },
    context: {
      idFactory: () => "partial-then-uncertain",
      delay: async () => {},
      random: () => 0,
    },
  });
  const second = await executeBatch({
    plan: plan(),
    ...identity,
    ledger_store: store,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }, { key: "listing-two" }],
      truncated: false,
    }),
    execute_item: async () => {
      throw new Error("must not dispatch while uncertainty is unresolved");
    },
    context: { idFactory: () => "blocked-replay" },
  });

  assert.equal(first.summary.confirmed, 1);
  assert.equal(first.summary.uncertain, 1);
  assert.equal(second.summary.stop_reason, "uncertain");
  assert.equal(second.summary.discovered, 2);
  assert.equal(second.summary.skipped_confirmed, 1);
  assert.equal(second.summary.uncertain, 1);
});

test("a proved pre-dispatch failure may retry and later confirm", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  let succeeds = false;
  const retryPlan = plan({
    policy: {
      ...plan().policy,
      max_failures: 1,
    },
  });
  const common = {
    plan: retryPlan,
    ...identity,
    ledger_store: store,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }],
      truncated: false,
    }),
    execute_item: async () => succeeds
      ? confirmed()
      : {
          ok: false,
          dispatched: false,
          label: "target_not_found",
          proofs: [],
        },
  };

  const first = await executeBatch({
    ...common,
    context: { idFactory: () => "retry-first" },
  });
  succeeds = true;
  const second = await executeBatch({
    ...common,
    context: { idFactory: () => "retry-second" },
  });

  assert.equal(first.summary.stop_reason, "failure_limit");
  assert.equal(first.items[0].outcome, "retryable_failure");
  assert.equal(second.ok, true);
  assert.equal(second.items[0].outcome, "confirmed");
});

test("retryable failures below the ceiling still prevent a success receipt", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const result = await executeBatch({
    plan: plan(),
    ...identity,
    ledger_store: store,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }, { key: "listing-two" }],
      truncated: false,
    }),
    execute_item: async ({ raw_key: rawKey }) => rawKey === "listing-one"
      ? {
          ok: false,
          dispatched: false,
          label: "target_not_found",
          proofs: [],
        }
      : confirmed(),
    context: {
      idFactory: () => "partial-failure",
      delay: async () => {},
      random: () => 0,
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.summary.stop_reason, "execution_failed");
  assert.equal(result.summary.retryable_failed, 1);
  assert.equal(result.summary.confirmed, 1);
});

test("confirmed items skip on the same run key and plan digest", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  let calls = 0;
  const common = {
    plan: plan(),
    ...identity,
    ledger_store: store,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }],
      truncated: false,
    }),
    execute_item: async () => {
      calls += 1;
      return confirmed();
    },
  };

  await executeBatch({
    ...common,
    context: { idFactory: () => "confirmed-first" },
  });
  const replay = await executeBatch({
    ...common,
    context: { idFactory: () => "confirmed-second" },
  });

  assert.equal(calls, 1);
  assert.equal(replay.ok, true);
  assert.equal(replay.items[0].outcome, "skipped_confirmed");
});

test("a click cannot confirm without every declared proof", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const result = await executeBatch({
    plan: plan(),
    ...identity,
    ledger_store: store,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }],
      truncated: false,
    }),
    execute_item: async () => ({
      ok: true,
      dispatched: true,
      label: null,
      proofs: [],
    }),
    context: { idFactory: () => "missing-proof" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.items[0].outcome, "uncertain");
  assert.equal(result.summary.stop_reason, "uncertain");
});

test("unsupported paced pointer stops before observation or discovery", async () => {
  let calls = 0;
  const pointerPlan = plan({
    policy: { ...plan().policy, click_strategy: "paced_pointer" },
  });
  const result = await executeBatch({
    plan: pointerPlan,
    ...identity,
    ledger_store: createFileBatchLedgerStore({ root: await temporaryRoot() }),
    observe: async () => {
      calls += 1;
      return { ok: true, state: completeObservation([]) };
    },
    discover: async () => {
      calls += 1;
      return { ok: true, items: [], truncated: false };
    },
    execute_item: async () => {
      calls += 1;
      return confirmed();
    },
    context: { idFactory: () => "unsupported-pointer" },
  });

  assert.equal(result.summary.stop_reason, "unsupported_pointer");
  assert.equal(result.label, "unsupported_capability");
  assert.equal(calls, 0);
});

test("reports a successful bounded slice when discovery hit max_items", async () => {
  const result = await executeBatch({
    plan: plan(),
    ...identity,
    ledger_store: createFileBatchLedgerStore({ root: await temporaryRoot() }),
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }],
      truncated: true,
    }),
    execute_item: async () => confirmed(),
    context: { idFactory: () => "bounded-slice" },
  });

  assert.equal(result.ok, true);
  assert.equal(result.summary.stop_reason, "max_items");
});

test("the overall deadline stops before pacing can dispatch another item", async () => {
  let now = 0;
  let executions = 0;
  const result = await executeBatch({
    plan: plan({
      policy: {
        ...plan().policy,
        between_items_ms: { min: 600, max: 600 },
      },
    }),
    ...identity,
    deadline_at: 500,
    ledger_store: createFileBatchLedgerStore({ root: await temporaryRoot() }),
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }, { key: "listing-two" }],
      truncated: false,
    }),
    execute_item: async () => {
      executions += 1;
      return confirmed();
    },
    context: {
      idFactory: () => "deadline",
      clock: () => now,
      random: () => 0,
      delay: async (milliseconds) => {
        now += milliseconds;
      },
    },
  });

  assert.equal(result.summary.stop_reason, "timeout");
  assert.equal(result.summary.confirmed, 1);
  assert.equal(executions, 1);
  assert.ok(result.recovery);
});

test("a deadline crossed while checkpointing never reaches provider dispatch", async () => {
  let now = 0;
  let executions = 0;
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const observedMutationTimeouts = [];
  const deadlineStore = {
    ...store,
    async registerItems(...args) {
      observedMutationTimeouts.push(args[2]?.timeout_ms);
      return store.registerItems(...args);
    },
    async recoverDispatching(...args) {
      observedMutationTimeouts.push(args[1]?.timeout_ms);
      return store.recoverDispatching(...args);
    },
    async markDispatching(...args) {
      observedMutationTimeouts.push(args[2]?.timeout_ms);
      const result = await store.markDispatching(...args);
      now = 100;
      return result;
    },
  };

  const result = await executeBatch({
    plan: plan(),
    ...identity,
    deadline_at: 50,
    ledger_store: deadlineStore,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }],
      truncated: false,
    }),
    execute_item: async () => {
      executions += 1;
      return confirmed();
    },
    context: {
      idFactory: () => "checkpoint-deadline",
      clock: () => now,
    },
  });

  assert.equal(result.summary.stop_reason, "timeout");
  assert.equal(result.summary.retryable_failed, 1);
  assert.equal(result.summary.uncertain, 0);
  assert.equal(executions, 0);
  assert.ok(observedMutationTimeouts.length >= 3);
  assert.ok(observedMutationTimeouts.every(
    (timeoutMs) => Number.isInteger(timeoutMs) && timeoutMs <= 50,
  ));
  assert.deepEqual(
    (await store.read(result.ledger_id)).items.map(({ status }) => status),
    [BATCH_ITEM_STATUS.RETRYABLE_FAILURE],
  );
});

test("a failed pre-dispatch unwind is reported as uncertainty without dispatching", async () => {
  let now = 0;
  let executions = 0;
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const deadlineStore = {
    ...store,
    async markDispatching(...args) {
      const result = await store.markDispatching(...args);
      now = 100;
      return result;
    },
    async markOutcome() {
      throw new Error("cleanup checkpoint failed");
    },
  };

  const result = await executeBatch({
    plan: plan(),
    ...identity,
    deadline_at: 50,
    ledger_store: deadlineStore,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }],
      truncated: false,
    }),
    execute_item: async () => {
      executions += 1;
      return confirmed();
    },
    context: {
      idFactory: () => "failed-unwind",
      clock: () => now,
    },
  });

  assert.equal(executions, 0);
  assert.equal(result.summary.stop_reason, "uncertain");
  assert.equal(result.summary.uncertain, 1);
  assert.deepEqual(
    (await store.read(result.ledger_id)).items.map(({ status }) => status),
    [BATCH_ITEM_STATUS.DISPATCHING],
  );
});

test("post-ledger failures preserve confirmed work and surface dispatching as uncertain", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  let outcomes = 0;
  const failingStore = {
    ...store,
    async markOutcome(...args) {
      outcomes += 1;
      if (outcomes === 1) return store.markOutcome(...args);
      throw Object.assign(new Error("disk failed"), { code: "ledger_write_failed" });
    },
  };
  const result = await executeBatch({
    plan: plan(),
    ...identity,
    ledger_store: failingStore,
    observe: async () => ({ ok: true, state: completeObservation([]) }),
    discover: async () => ({
      ok: true,
      items: [{ key: "listing-one" }, { key: "listing-two" }],
      truncated: false,
    }),
    execute_item: async () => confirmed(),
    context: {
      idFactory: () => "post-ledger-failure",
      delay: async () => {},
      random: () => 0,
    },
  });

  assert.equal(result.summary.stop_reason, "uncertain");
  assert.equal(result.summary.discovered, 2);
  assert.equal(result.summary.confirmed, 1);
  assert.equal(result.summary.uncertain, 1);
  assert.deepEqual(
    result.items.map(({ outcome }) => outcome),
    ["confirmed", "uncertain"],
  );
  assert.match(result.ledger_id, /^bld_/);
  assert.deepEqual(result.recovery, {
    operation: "run_batch",
    ledger_id: result.ledger_id,
  });
  assert.deepEqual(
    (await store.read(result.ledger_id)).items.map(({ status }) => status),
    [BATCH_ITEM_STATUS.CONFIRMED, BATCH_ITEM_STATUS.DISPATCHING],
  );
});

function completeObservation(elements) {
  return {
    url: "https://example.test/closet",
    url_observed: true,
    text: "",
    text_observed: true,
    text_truncated: false,
    content: [],
    content_complete: true,
    elements,
    enumeration_complete: true,
  };
}

async function temporaryRoot() {
  return mkdtemp(path.join(tmpdir(), "browsey-batch-executor-"));
}
