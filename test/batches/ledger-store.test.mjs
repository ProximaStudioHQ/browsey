import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BATCH_ITEM_STATUS,
  createBatchItemId,
  createFileBatchLedgerStore,
  ledgerFilePath,
} from "../../src/batches/ledger-store.mjs";

const IDENTITY = {
  batch_id: "share-visible-items",
  run_key: "job-2026-07-29",
  plan_digest: `sha256:${"a".repeat(64)}`,
};
const ITEM_ONE = createBatchItemId("listing-1", "ledger-test");
const ITEM_TWO = createBatchItemId("listing-2", "ledger-test");

test("resolves one private idempotent ledger for batch ID and run key", async () => {
  const root = await temporaryRoot();
  const store = createFileBatchLedgerStore({ root });
  const first = await store.resolve(IDENTITY);
  const second = await store.resolve(IDENTITY);

  assert.equal(second.ledger_id, first.ledger_id);
  assert.deepEqual(second, first);
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.equal(
    (await stat(ledgerFilePath({ root }, first.ledger_id))).mode & 0o777,
    0o600,
  );
});

test("same run key with a different plan digest fails closed", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  await store.resolve(IDENTITY);

  await assert.rejects(
    store.resolve({
      ...IDENTITY,
      plan_digest: `sha256:${"b".repeat(64)}`,
    }),
    (error) => error?.code === "ledger_plan_mismatch",
  );
});

test("checkpoints dispatch before accepting a confirmed outcome", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const ledger = await store.resolve(IDENTITY);
  await store.registerItems(ledger.ledger_id, [ITEM_ONE, ITEM_TWO]);

  const dispatching = await store.markDispatching(ledger.ledger_id, {
    item_id: ITEM_ONE,
    batch_run_id: "brn_first",
  });
  assert.equal(dispatching.item.status, BATCH_ITEM_STATUS.DISPATCHING);
  assert.equal(dispatching.item.attempts, 1);

  const completed = await store.markOutcome(ledger.ledger_id, {
    item_id: ITEM_ONE,
    batch_run_id: "brn_first",
    status: BATCH_ITEM_STATUS.CONFIRMED,
    label: "task_succeeded",
    proofs: [{ step_id: "share", kind: "text_visible", ok: true }],
  });
  assert.equal(completed.item.status, BATCH_ITEM_STATUS.CONFIRMED);

  const skipped = await store.markDispatching(ledger.ledger_id, {
    item_id: ITEM_ONE,
    batch_run_id: "brn_second",
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.item.attempts, 1);
});

test("ledger proof summaries are closed, unique, and truthful for confirmation", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const ledger = await store.resolve(IDENTITY);
  await store.registerItems(ledger.ledger_id, [ITEM_ONE]);
  await store.markDispatching(ledger.ledger_id, {
    item_id: ITEM_ONE,
    batch_run_id: "brn_proof_validation",
  });

  for (const proofs of [
    [{ step_id: "share", kind: "looks_good", ok: true }],
    [
      { step_id: "share", kind: "visible", ok: true },
      { step_id: "share", kind: "visible", ok: true },
    ],
    [{ step_id: "share", kind: "visible", ok: false }],
  ]) {
    await assert.rejects(
      store.markOutcome(ledger.ledger_id, {
        item_id: ITEM_ONE,
        batch_run_id: "brn_proof_validation",
        status: BATCH_ITEM_STATUS.CONFIRMED,
        label: "task_succeeded",
        proofs,
      }),
      (error) => error?.code === "invalid_ledger_proofs",
    );
  }
});

test("retryable failures can dispatch again but uncertainty cannot", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const ledger = await store.resolve(IDENTITY);
  const retryId = createBatchItemId("retry", "ledger-test");
  const uncertainId = createBatchItemId("uncertain", "ledger-test");
  await store.registerItems(ledger.ledger_id, [retryId, uncertainId]);

  await store.markDispatching(ledger.ledger_id, {
    item_id: retryId,
    batch_run_id: "brn_one",
  });
  await store.markOutcome(ledger.ledger_id, {
    item_id: retryId,
    batch_run_id: "brn_one",
    status: BATCH_ITEM_STATUS.RETRYABLE_FAILURE,
    label: "target_not_found",
    proofs: [],
  });
  const retried = await store.markDispatching(ledger.ledger_id, {
    item_id: retryId,
    batch_run_id: "brn_two",
  });
  assert.equal(retried.item.attempts, 2);

  await store.markDispatching(ledger.ledger_id, {
    item_id: uncertainId,
    batch_run_id: "brn_one",
  });
  await store.markOutcome(ledger.ledger_id, {
    item_id: uncertainId,
    batch_run_id: "brn_one",
    status: BATCH_ITEM_STATUS.UNCERTAIN,
    label: "provider_failed",
    proofs: [],
  });
  await assert.rejects(
    store.markDispatching(ledger.ledger_id, {
      item_id: uncertainId,
      batch_run_id: "brn_two",
    }),
    (error) => error?.code === "ledger_item_uncertain",
  );
});

test("recovery converts every interrupted dispatch into uncertainty", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const ledger = await store.resolve(IDENTITY);
  await store.registerItems(ledger.ledger_id, [ITEM_ONE]);
  await store.markDispatching(ledger.ledger_id, {
    item_id: ITEM_ONE,
    batch_run_id: "brn_crashed",
  });

  const recovery = await store.recoverDispatching(ledger.ledger_id);
  assert.equal(recovery.recovered, 1);
  assert.equal(recovery.ledger.items[0].status, BATCH_ITEM_STATUS.UNCERTAIN);
  assert.equal(recovery.ledger.items[0].label, "interrupted_after_dispatch");
});

test("registration rejects duplicate and invalid opaque IDs before mutation", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const ledger = await store.resolve(IDENTITY);

  await assert.rejects(
    store.registerItems(ledger.ledger_id, [ITEM_ONE, ITEM_ONE]),
    (error) => error?.code === "invalid_item_ids",
  );
  await assert.rejects(
    store.registerItems(ledger.ledger_id, [""]),
    (error) => error?.code === "invalid_item_ids",
  );
  assert.deepEqual((await store.read(ledger.ledger_id)).items, []);
});

test("raw stable keys become opaque IDs and never enter ledger artifacts", async () => {
  const root = await temporaryRoot();
  const store = createFileBatchLedgerStore({ root });
  const ledger = await store.resolve(IDENTITY);
  const secret = "https://example.test/listing/1?token=secret-sentinel";
  const itemId = createBatchItemId(secret, "ledger-test");

  assert.match(itemId, /^bit_[a-f0-9]{32}$/);
  await store.registerItems(ledger.ledger_id, [itemId]);
  const raw = await readFile(
    ledgerFilePath({ root }, ledger.ledger_id),
    "utf8",
  );
  assert.equal(raw.includes("secret-sentinel"), false);
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes(itemId), true);
});

test("registration reports only newly inserted item IDs", async () => {
  const store = createFileBatchLedgerStore({ root: await temporaryRoot() });
  const ledger = await store.resolve(IDENTITY);
  assert.equal(
    (await store.registerItems(ledger.ledger_id, [ITEM_ONE, ITEM_TWO])).registered,
    2,
  );
  assert.equal(
    (await store.registerItems(ledger.ledger_id, [ITEM_ONE, ITEM_TWO])).registered,
    0,
  );
});

test("individual ledger mutations honor a shorter caller lock deadline", async () => {
  const root = await temporaryRoot();
  const store = createFileBatchLedgerStore({
    root,
    lock_timeout_ms: 5_000,
    lock_retry_ms: 5,
    lock_stale_ms: 30_000,
  });
  const ledger = await store.resolve(IDENTITY);
  const mutationLock = `${ledgerFilePath({ root }, ledger.ledger_id)}.lock`;
  const handle = await import("node:fs/promises").then(({ open }) =>
    open(mutationLock, "wx", 0o600));
  await handle.writeFile(`${JSON.stringify({ owner: "live" })}\n`);
  await handle.close();

  const startedAt = Date.now();
  await assert.rejects(
    store.registerItems(
      ledger.ledger_id,
      [ITEM_ONE],
      { timeout_ms: 30 },
    ),
    (error) => error?.code === "ledger_locked",
  );
  assert.ok(
    Date.now() - startedAt < 1_000,
    "the mutation must not inherit the store's five-second lock timeout",
  );
});

test("run lock serializes concurrent owners and reclaims a stale lock", async () => {
  const root = await temporaryRoot();
  const store = createFileBatchLedgerStore({
    root,
    lock_retry_ms: 1,
    lock_stale_ms: 30_000,
  });
  const ledger = await store.resolve(IDENTITY);
  const order = [];
  let release;
  let notifyAcquired;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const acquired = new Promise((resolve) => {
    notifyAcquired = resolve;
  });

  const first = store.withRun(ledger.ledger_id, async () => {
    order.push("first-start");
    notifyAcquired();
    await held;
    order.push("first-end");
  });
  await acquired;
  const second = store.withRun(ledger.ledger_id, async () => {
    order.push("second");
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second"]);

  const runLock = `${ledgerFilePath({ root }, ledger.ledger_id)}.run.lock`;
  // withRun removed its lock. This is an independent stale-owner fixture.
  const handle = await import("node:fs/promises").then(({ open }) =>
    open(runLock, "wx", 0o600));
  await handle.writeFile(`${JSON.stringify({ owner: "dead" })}\n`);
  await handle.close();
  const old = new Date(Date.now() - 5_000);
  await utimes(runLock, old, old);

  const reclaimingStore = createFileBatchLedgerStore({
    root,
    lock_retry_ms: 1,
    lock_stale_ms: 100,
  });
  let reclaimed = false;
  await reclaimingStore.withRun(ledger.ledger_id, async () => {
    reclaimed = true;
  });
  assert.equal(reclaimed, true);
});

test("a live run lock heartbeats past its stale threshold and is never reclaimed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-batch-ledger-"));
  const store = createFileBatchLedgerStore({
    root,
    lock_timeout_ms: 140,
    lock_retry_ms: 2,
    lock_stale_ms: 100,
  });
  try {
    const ledger = await store.resolve(IDENTITY);
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let markEntered;
    const entered = new Promise((resolve) => {
      markEntered = resolve;
    });
    const active = store.withRun(ledger.ledger_id, async () => {
      markEntered();
      await held;
    });
    await entered;
    await assert.rejects(
      store.withRun(ledger.ledger_id, async () => {}),
      (error) => error?.code === "ledger_locked",
    );
    release();
    await active;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a zero stale interval instead of permitting concurrent lock owners", async () => {
  assert.throws(
    () => createFileBatchLedgerStore({
      root: "/tmp/browsey-invalid-lock-config",
      lock_stale_ms: 0,
    }),
    /lock duration/,
  );
});

test("opaque item IDs are scoped to one ledger namespace", () => {
  assert.notEqual(
    createBatchItemId("listing-1", "ledger-one"),
    createBatchItemId("listing-1", "ledger-two"),
  );
  assert.throws(
    () => createBatchItemId("listing-1"),
    (error) => error?.code === "invalid_item_keys",
  );
});

async function temporaryRoot() {
  return mkdtemp(path.join(tmpdir(), "browsey-batch-ledger-"));
}
