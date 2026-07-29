import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";

import { browseyRoot } from "../core/artifacts.mjs";
import {
  reclaimStaleFileLock,
  releaseOwnedFileLock,
} from "../core/file-lock.mjs";

const LEDGER_ID = /^bld_[a-f0-9]{32}$/;
const BATCH_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const PLAN_DIGEST = /^sha256:[a-f0-9]{64}$/;
const BATCH_RUN_ID = /^[A-Za-z][A-Za-z0-9_-]{1,127}$/;
const ITEM_ID = /^bit_[a-f0-9]{32}$/;
const ITEM_KEY_MAX = 2_048;
const ITEM_LIMIT = 1_000;
const PROOF_LIMIT = 16;
const LEDGER_BYTE_LIMIT = 2 * 1024 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_RETRY_MS = 10;
const DEFAULT_LOCK_STALE_MS = 30_000;
const MIN_LOCK_STALE_MS = 100;

export const BATCH_LEDGER_SCHEMA_VERSION = 1;
export const BATCH_ITEM_STATUS = Object.freeze({
  PENDING: "pending",
  DISPATCHING: "dispatching",
  CONFIRMED: "confirmed",
  RETRYABLE_FAILURE: "retryable_failure",
  UNCERTAIN: "uncertain",
});

const ITEM_STATUSES = new Set(Object.values(BATCH_ITEM_STATUS));
const TERMINAL_OUTCOMES = new Set([
  BATCH_ITEM_STATUS.CONFIRMED,
  BATCH_ITEM_STATUS.RETRYABLE_FAILURE,
  BATCH_ITEM_STATUS.UNCERTAIN,
]);
const PROOF_KINDS = new Set([
  "url_contains",
  "text_visible",
  "visible",
  "gone",
  "checked",
  "unchecked",
]);

export class BatchLedgerStoreError extends Error {
  constructor(message, code, options = {}) {
    super(message, options);
    this.name = "BatchLedgerStoreError";
    this.code = code;
  }
}

export function createFileBatchLedgerStore(options = {}) {
  const root = batchLedgerRoot(options);
  const now = options.now ?? (() => new Date());
  const lockOptions = {
    timeoutMs: boundedPositiveInteger(
      options.lock_timeout_ms ?? options.lockTimeoutMs,
      DEFAULT_LOCK_TIMEOUT_MS,
      1,
    ),
    retryMs: boundedPositiveInteger(
      options.lock_retry_ms ?? options.lockRetryMs,
      DEFAULT_LOCK_RETRY_MS,
      1,
    ),
    staleMs: boundedPositiveInteger(
      options.lock_stale_ms ?? options.lockStaleMs,
      DEFAULT_LOCK_STALE_MS,
      MIN_LOCK_STALE_MS,
    ),
  };
  if (lockOptions.retryMs >= lockOptions.staleMs) {
    throw new TypeError("Batch ledger lock retry must be shorter than its stale interval.");
  }

  async function resolve(identity = {}) {
    const checked = validateIdentity(identity);
    const ledgerId = deriveLedgerId(checked.batch_id, checked.run_key);
    await ensurePrivateDirectory(root);
    const filePath = ledgerFilePath({ root }, ledgerId);
    const timestamp = timestampFrom(now);
    const candidate = {
      schema_version: BATCH_LEDGER_SCHEMA_VERSION,
      ledger_id: ledgerId,
      batch_id: checked.batch_id,
      run_key: checked.run_key,
      plan_digest: checked.plan_digest,
      created_at: timestamp,
      updated_at: timestamp,
      items: [],
    };

    try {
      await atomicExclusiveWrite(filePath, serialize(candidate));
      return clone(candidate);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }

    const existing = await readLedger(filePath, ledgerId);
    if (
      existing.batch_id !== checked.batch_id ||
      existing.run_key !== checked.run_key
    ) {
      throw storeError(
        "Ledger identity does not match the requested batch and run key.",
        "ledger_identity_mismatch",
      );
    }
    if (existing.plan_digest !== checked.plan_digest) {
      throw storeError(
        "The run key is already bound to a different Batch Plan digest.",
        "ledger_plan_mismatch",
      );
    }
    return existing;
  }

  async function read(ledgerId) {
    const id = validateLedgerId(ledgerId);
    return readLedger(ledgerFilePath({ root }, id), id);
  }

  async function registerItems(ledgerId, itemIds, mutationOptions = {}) {
    const ids = validateItemIds(itemIds);
    return mutate(ledgerId, (ledger) => {
      const byId = new Map(ledger.items.map((item) => [item.item_id, item]));
      const timestamp = timestampFrom(now);
      let registered = 0;
      for (const itemId of ids) {
        if (byId.has(itemId)) continue;
        if (ledger.items.length >= ITEM_LIMIT) {
          throw storeError("Ledger exceeds its item limit.", "ledger_limit_exceeded");
        }
        const item = {
          item_id: itemId,
          status: BATCH_ITEM_STATUS.PENDING,
          attempts: 0,
          batch_run_id: null,
          label: null,
          proofs: [],
          updated_at: timestamp,
        };
        ledger.items.push(item);
        byId.set(itemId, item);
        registered += 1;
      }
      return { ledger, result: { registered, ledger } };
    }, mutationOptions);
  }

  async function recoverDispatching(ledgerId, mutationOptions = {}) {
    return mutate(ledgerId, (ledger) => {
      let recovered = 0;
      const timestamp = timestampFrom(now);
      for (const item of ledger.items) {
        if (item.status !== BATCH_ITEM_STATUS.DISPATCHING) continue;
        item.status = BATCH_ITEM_STATUS.UNCERTAIN;
        item.label = "interrupted_after_dispatch";
        item.proofs = [];
        item.updated_at = timestamp;
        recovered += 1;
      }
      return { ledger, result: { recovered, ledger } };
    }, mutationOptions);
  }

  async function markDispatching(ledgerId, input = {}, mutationOptions = {}) {
    const itemId = validateItemId(input.item_id);
    const batchRunId = validateBatchRunId(input.batch_run_id);
    return mutate(ledgerId, (ledger) => {
      const item = ledger.items.find((candidate) => candidate.item_id === itemId);
      if (!item) throw storeError("Ledger item does not exist.", "ledger_item_not_found");
      if (item.status === BATCH_ITEM_STATUS.CONFIRMED) {
        return { ledger, changed: false, result: { skipped: true, item } };
      }
      if (item.status === BATCH_ITEM_STATUS.UNCERTAIN) {
        throw storeError(
          "Uncertain ledger items require reconciliation before retry.",
          "ledger_item_uncertain",
        );
      }
      if (item.status === BATCH_ITEM_STATUS.DISPATCHING) {
        throw storeError(
          "Ledger item is already dispatching.",
          "ledger_item_dispatching",
        );
      }
      if (![
        BATCH_ITEM_STATUS.PENDING,
        BATCH_ITEM_STATUS.RETRYABLE_FAILURE,
      ].includes(item.status)) {
        throw storeError("Ledger item transition is invalid.", "ledger_transition_invalid");
      }

      item.status = BATCH_ITEM_STATUS.DISPATCHING;
      item.attempts += 1;
      item.batch_run_id = batchRunId;
      item.label = null;
      item.proofs = [];
      item.updated_at = timestampFrom(now);
      return { ledger, result: { skipped: false, item } };
    }, mutationOptions);
  }

  async function markOutcome(ledgerId, input = {}, mutationOptions = {}) {
    const itemId = validateItemId(input.item_id);
    const batchRunId = validateBatchRunId(input.batch_run_id);
    if (!TERMINAL_OUTCOMES.has(input.status)) {
      throw storeError("Ledger outcome status is invalid.", "ledger_transition_invalid");
    }
    const label = validateLabel(input.label);
    const proofs = validateProofs(input.proofs);
    if (
      input.status === BATCH_ITEM_STATUS.CONFIRMED &&
      proofs.some((proof) => proof.ok !== true)
    ) {
      throw storeError(
        "Confirmed ledger outcomes require successful proofs.",
        "invalid_ledger_proofs",
      );
    }

    return mutate(ledgerId, (ledger) => {
      const item = ledger.items.find((candidate) => candidate.item_id === itemId);
      if (!item) throw storeError("Ledger item does not exist.", "ledger_item_not_found");
      if (
        item.status !== BATCH_ITEM_STATUS.DISPATCHING ||
        item.batch_run_id !== batchRunId
      ) {
        throw storeError(
          "Ledger outcome does not match the current dispatch checkpoint.",
          "ledger_transition_conflict",
        );
      }
      item.status = input.status;
      item.label = label;
      item.proofs = proofs;
      item.updated_at = timestampFrom(now);
      return { ledger, result: { item, ledger } };
    }, mutationOptions);
  }

  async function withRun(ledgerId, callback, runOptions = {}) {
    const id = validateLedgerId(ledgerId);
    if (typeof callback !== "function") {
      throw new TypeError("withRun callback must be a function.");
    }
    if (!isPlainObject(runOptions)) {
      throw new TypeError("withRun options must be an object.");
    }
    const keys = Object.keys(runOptions);
    if (keys.some((key) => key !== "timeout_ms")) {
      throw new TypeError("withRun options contain unsupported fields.");
    }
    const runLockOptions = Object.hasOwn(runOptions, "timeout_ms")
      ? {
          ...lockOptions,
          timeoutMs: boundedPositiveInteger(runOptions.timeout_ms, null, 1),
        }
      : lockOptions;
    const filePath = ledgerFilePath({ root }, id);
    // Prove the ledger exists before acquiring a run lease.
    await readLedger(filePath, id);
    return withFileLock(`${filePath}.run.lock`, runLockOptions, callback);
  }

  async function mutate(ledgerId, update, mutationOptions = {}) {
    const id = validateLedgerId(ledgerId);
    const filePath = ledgerFilePath({ root }, id);
    return withFileLock(
      `${filePath}.lock`,
      resolveLockOptions(mutationOptions),
      async () => {
        const ledger = await readLedger(filePath, id);
        const mutation = update(ledger);
        const next = mutation?.ledger ?? ledger;
        next.updated_at = timestampFrom(now);
        validateLedger(next);
        if (mutation?.changed !== false) {
          await atomicReplace(filePath, serialize(next));
        }
        return clone(mutation?.result ?? next);
      },
    );
  }

  function resolveLockOptions(value) {
    if (!isPlainObject(value)) {
      throw new TypeError("Batch ledger mutation options must be an object.");
    }
    const keys = Object.keys(value);
    if (keys.some((key) => key !== "timeout_ms")) {
      throw new TypeError("Batch ledger mutation options contain unsupported fields.");
    }
    return Object.hasOwn(value, "timeout_ms")
      ? {
          ...lockOptions,
          timeoutMs: boundedPositiveInteger(value.timeout_ms, null, 1),
        }
      : lockOptions;
  }

  return Object.freeze({
    kind: "file",
    root,
    resolve,
    read,
    registerItems,
    recoverDispatching,
    markDispatching,
    markOutcome,
    withRun,
  });
}

export function batchLedgerRoot(options = {}) {
  if (typeof options.root === "string" && options.root !== "") {
    return path.resolve(options.root);
  }
  return path.join(browseyRoot(options.context ?? options), "batches");
}

export function ledgerFilePath(options = {}, ledgerId) {
  const id = validateLedgerId(ledgerId);
  return path.join(batchLedgerRoot(options), `${id}.json`);
}

export function createBatchItemId(rawKey, namespace) {
  validateRawItemKey(rawKey);
  if (
    typeof namespace !== "string" ||
    namespace === "" ||
    namespace.length > 512 ||
    namespace.includes("\0")
  ) {
    throw storeError("Item ID namespace is invalid.", "invalid_item_keys");
  }
  return `bit_${createHash("sha256")
    .update(namespace)
    .update("\0")
    .update(rawKey)
    .digest("hex")
    .slice(0, 32)}`;
}

function deriveLedgerId(batchId, runKey) {
  const digest = createHash("sha256")
    .update(`${batchId}\0${runKey}`)
    .digest("hex")
    .slice(0, 32);
  return `bld_${digest}`;
}

function validateIdentity(value) {
  if (!isPlainObject(value)) {
    throw storeError("Ledger identity must be an object.", "invalid_ledger_identity");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !["batch_id", "run_key", "plan_digest"].every((key) => Object.hasOwn(value, key))
  ) {
    throw storeError(
      "Ledger identity must contain batch_id, run_key, and plan_digest.",
      "invalid_ledger_identity",
    );
  }
  if (typeof value.batch_id !== "string" || !BATCH_ID.test(value.batch_id)) {
    throw storeError("Ledger batch_id is invalid.", "invalid_ledger_identity");
  }
  if (typeof value.run_key !== "string" || !RUN_KEY.test(value.run_key)) {
    throw storeError("Ledger run_key is invalid.", "invalid_ledger_identity");
  }
  if (typeof value.plan_digest !== "string" || !PLAN_DIGEST.test(value.plan_digest)) {
    throw storeError("Ledger plan_digest is invalid.", "invalid_ledger_identity");
  }
  return {
    batch_id: value.batch_id,
    run_key: value.run_key,
    plan_digest: value.plan_digest,
  };
}

async function readLedger(filePath, ledgerId) {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw storeError(`Batch ledger does not exist: ${ledgerId}`, "ledger_not_found");
    }
    throw error;
  }
  if (!info.isFile() || info.size > LEDGER_BYTE_LIMIT) {
    throw storeError("Batch ledger artifact is invalid.", "invalid_ledger");
  }

  let value;
  try {
    value = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    throw storeError("Batch ledger is not valid JSON.", "invalid_ledger", error);
  }
  validateLedger(value);
  if (value.ledger_id !== ledgerId) {
    throw storeError("Batch ledger identity does not match its path.", "invalid_ledger");
  }
  return value;
}

function validateLedger(value) {
  if (!isPlainObject(value)) throw storeError("Batch ledger must be an object.", "invalid_ledger");
  const fields = new Set([
    "schema_version",
    "ledger_id",
    "batch_id",
    "run_key",
    "plan_digest",
    "created_at",
    "updated_at",
    "items",
  ]);
  if (
    Object.keys(value).length !== fields.size ||
    Object.keys(value).some((key) => !fields.has(key))
  ) {
    throw storeError("Batch ledger contains unsupported fields.", "invalid_ledger");
  }
  if (
    value.schema_version !== BATCH_LEDGER_SCHEMA_VERSION ||
    typeof value.ledger_id !== "string" ||
    !LEDGER_ID.test(value.ledger_id) ||
    typeof value.batch_id !== "string" ||
    !BATCH_ID.test(value.batch_id) ||
    typeof value.run_key !== "string" ||
    !RUN_KEY.test(value.run_key) ||
    typeof value.plan_digest !== "string" ||
    !PLAN_DIGEST.test(value.plan_digest)
  ) {
    throw storeError("Batch ledger identity is invalid.", "invalid_ledger");
  }
  timestamp(value.created_at);
  timestamp(value.updated_at);
  if (!Array.isArray(value.items) || value.items.length > ITEM_LIMIT) {
    throw storeError("Batch ledger items are invalid.", "invalid_ledger");
  }
  const itemIds = new Set();
  for (const item of value.items) {
    validateItem(item);
    if (itemIds.has(item.item_id)) {
      throw storeError("Batch ledger item IDs are not unique.", "invalid_ledger");
    }
    itemIds.add(item.item_id);
  }
  return value;
}

function validateItem(item) {
  if (!isPlainObject(item)) throw storeError("Batch ledger item is invalid.", "invalid_ledger");
  const fields = new Set([
    "item_id",
    "status",
    "attempts",
    "batch_run_id",
    "label",
    "proofs",
    "updated_at",
  ]);
  if (
    Object.keys(item).length !== fields.size ||
    Object.keys(item).some((key) => !fields.has(key)) ||
    !ITEM_STATUSES.has(item.status) ||
    !Number.isInteger(item.attempts) ||
    item.attempts < 0
  ) {
    throw storeError("Batch ledger item shape is invalid.", "invalid_ledger");
  }
  validateItemId(item.item_id);
  if (item.batch_run_id !== null) validateBatchRunId(item.batch_run_id);
  if (item.label !== null) validateLabel(item.label);
  validateProofs(item.proofs);
  timestamp(item.updated_at);
}

function validateItemIds(value) {
  if (!Array.isArray(value) || value.length > ITEM_LIMIT) {
    throw storeError("Opaque item IDs are invalid.", "invalid_item_ids");
  }
  const ids = value.map(validateItemId);
  if (new Set(ids).size !== ids.length) {
    throw storeError("Opaque item IDs must be unique.", "invalid_item_ids");
  }
  return ids;
}

function validateItemId(value) {
  if (typeof value !== "string" || !ITEM_ID.test(value)) {
    throw storeError("Opaque item ID is invalid.", "invalid_item_ids");
  }
  return value;
}

function validateRawItemKey(value) {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value !== value.trim() ||
    value.length > ITEM_KEY_MAX ||
    value.includes("\0")
  ) {
    throw storeError("Stable item key is invalid.", "invalid_item_keys");
  }
  return value;
}

function validateProofs(value) {
  if (!Array.isArray(value) || value.length > PROOF_LIMIT) {
    throw storeError("Ledger proof summaries are invalid.", "invalid_ledger_proofs");
  }
  const stepIds = new Set();
  return value.map((proof) => {
    if (
      !isPlainObject(proof) ||
      Object.keys(proof).length !== 3 ||
      !["step_id", "kind", "ok"].every((key) => Object.hasOwn(proof, key)) ||
      typeof proof.step_id !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(proof.step_id) ||
      !PROOF_KINDS.has(proof.kind) ||
      stepIds.has(proof.step_id) ||
      typeof proof.ok !== "boolean"
    ) {
      throw storeError("Ledger proof summary is invalid.", "invalid_ledger_proofs");
    }
    stepIds.add(proof.step_id);
    return { step_id: proof.step_id, kind: proof.kind, ok: proof.ok };
  });
}

function validateLedgerId(value) {
  if (typeof value !== "string" || !LEDGER_ID.test(value)) {
    throw storeError("ledger_id is invalid.", "invalid_ledger_id");
  }
  return value;
}

function validateBatchRunId(value) {
  if (typeof value !== "string" || !BATCH_RUN_ID.test(value)) {
    throw storeError("batch_run_id is invalid.", "invalid_batch_run_id");
  }
  return value;
}

function validateLabel(value) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value)) {
    throw storeError("Ledger outcome label is invalid.", "invalid_ledger_label");
  }
  return value;
}

async function withFileLock(lockPath, options, callback) {
  const owner = `${process.pid}:${randomUUID()}`;
  const startedAt = Date.now();
  let handle = null;
  let heartbeat = null;
  let heartbeatRunning = false;
  for (;;) {
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(
        `${JSON.stringify({ owner, acquired_at: new Date().toISOString() })}\n`,
      );
      await handle.sync();
      break;
    } catch (error) {
      await handle?.close().catch(() => {});
      handle = null;
      if (error?.code !== "EEXIST") throw error;
      if (await reclaimStaleFileLock(lockPath, {
        staleMs: options.staleMs,
      })) continue;
      const remainingMs = options.timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw storeError("Timed out acquiring the batch ledger lock.", "ledger_locked");
      }
      await delay(Math.min(options.retryMs, remainingMs));
    }
  }

  try {
    const heartbeatMs = Math.max(1, Math.min(10_000, Math.floor(options.staleMs / 3)));
    heartbeat = setInterval(async () => {
      if (heartbeatRunning || !handle) return;
      heartbeatRunning = true;
      try {
        const timestamp = new Date();
        await handle.utimes(timestamp, timestamp);
      } catch {
        // The callback remains authoritative. A failed heartbeat makes the
        // lease conservatively reclaimable if the owner has actually died.
      } finally {
        heartbeatRunning = false;
      }
    }, heartbeatMs);
    heartbeat.unref?.();
    return await callback();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    try {
      await handle?.close();
    } finally {
      await releaseOwnedFileLock(lockPath, owner);
    }
  }
}

async function atomicExclusiveWrite(filePath, data) {
  const temporary = temporaryPath(filePath);
  await writePrivate(temporary, data);
  try {
    await link(temporary, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function atomicReplace(filePath, data) {
  const temporary = temporaryPath(filePath);
  await writePrivate(temporary, data);
  try {
    await rename(temporary, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function writePrivate(filePath, data) {
  const handle = await open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

function temporaryPath(filePath) {
  return `${filePath}.${process.pid}.${randomUUID()}.tmp`;
}

function serialize(value) {
  const output = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(output) > LEDGER_BYTE_LIMIT) {
    throw storeError("Batch ledger exceeds its byte limit.", "ledger_limit_exceeded");
  }
  return output;
}

function timestampFrom(now) {
  return timestamp(typeof now === "function" ? now() : now);
}

function timestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw storeError("Batch ledger timestamp is invalid.", "invalid_ledger");
  }
  return date.toISOString();
}

function boundedPositiveInteger(value, fallback, minimum) {
  if (value === undefined || value === null) {
    if (fallback !== null) return fallback;
    throw new TypeError("Batch ledger lock duration is required.");
  }
  if (!Number.isInteger(value) || value < minimum || value > 60_000) {
    throw new TypeError(
      `Batch ledger lock duration must be an integer from ${minimum} to 60000.`,
    );
  }
  return value;
}

function storeError(message, code, cause) {
  return new BatchLedgerStoreError(
    message,
    code,
    cause ? { cause } : undefined,
  );
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
