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
import { randomUUID } from "node:crypto";
import path from "node:path";

import { browseyRoot } from "../core/artifacts.mjs";
import {
  reclaimStaleFileLock,
  releaseOwnedFileLock,
} from "../core/file-lock.mjs";
import {
  CAPTURE_LIMITS,
  CAPTURE_STATE,
  CaptureValidationError,
  computeCaptureDigest,
  createCaptureDocument,
  createCaptureReservation,
  normalizeCaptureDocument,
  normalizeCaptureRecord,
  validateCaptureId,
  verifyCaptureDigest,
} from "./schema.mjs";

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_RETRY_MS = 10;
const DEFAULT_LOCK_STALE_MS = 30_000;

export class CaptureStoreError extends Error {
  constructor(message, code, options = {}) {
    super(message, options);
    this.name = "CaptureStoreError";
    this.code = code;
  }
}

export function createFileCaptureStore(options = {}) {
  const root = captureRoot(options);
  const limits = Object.freeze({
    ...CAPTURE_LIMITS,
    ...(options.limits ?? {}),
  });
  const now = options.now;
  const lockTimeoutMs = normalizeNonNegativeInteger(
    options.lock_timeout_ms ?? options.lockTimeoutMs,
    DEFAULT_LOCK_TIMEOUT_MS,
  );
  const lockRetryMs = normalizeNonNegativeInteger(
    options.lock_retry_ms ?? options.lockRetryMs,
    DEFAULT_LOCK_RETRY_MS,
  );
  const lockStaleMs = normalizeNonNegativeInteger(
    options.lock_stale_ms ?? options.lockStaleMs,
    DEFAULT_LOCK_STALE_MS,
  );
  const lockOptions = {
    timeoutMs: lockTimeoutMs,
    retryMs: lockRetryMs,
    staleMs: lockStaleMs,
  };

  async function create(input = {}) {
    const source = typeof input === "string" ? { capture_id: input } : input;
    let document;
    try {
      document = createCaptureDocument({
        ...source,
        now: source?.now ?? now,
      });
    } catch (error) {
      throw storeError(error);
    }
    await ensurePrivateDirectory(root);
    const filePath = captureFilePath({ root }, document.capture_id);
    assertWithinByteLimit(document, limits);
    try {
      await atomicExclusiveWrite(filePath, serializeDocument(document));
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new CaptureStoreError(
          `Capture already exists: ${document.capture_id}`,
          "capture_exists",
        );
      }
      throw error;
    }
    return document;
  }

  async function read(captureId) {
    const filePath = captureFilePath({ root }, captureId);
    return readDocument(filePath, captureId, limits);
  }

  async function reserve(captureId, input = {}) {
    const filePath = captureFilePath({ root }, captureId);
    return withCaptureLock(
      filePath,
      lockOptions,
      async () => {
        const document = await readDocument(filePath, captureId, limits);
        assertOpen(document, captureId);
        if (document.operation_count >= limits.MAX_OPERATIONS) {
          throw new CaptureStoreError(
            "Capture exceeds the maximum operation count.",
            "capture_limit_exceeded",
          );
        }
        const operation = input.operation;
        if (typeof operation !== "string" || operation.trim() === "") {
          throw new CaptureStoreError(
            "Capture operation must be a non-empty string.",
            "invalid_capture",
          );
        }
        if (
          operation === "start_session" &&
          document.records.some((record) => record.operation === "start_session")
        ) {
          throw new CaptureStoreError(
            "Capture already has a start_session reservation.",
            "capture_session_already_reserved",
          );
        }
        if (
          operation !== "start_session" &&
          document.binding.provider === null
        ) {
          throw new CaptureStoreError(
            "Capture must complete a successful start_session first.",
            "capture_session_required",
          );
        }
        assertBindingCompatibility(document.binding, input);
        let reservation;
        try {
          reservation = createCaptureReservation({
            capture_id: captureId,
            sequence: document.next_sequence,
            operation: input.operation,
            provider: input.provider,
            session_id: input.session_id,
            idFactory: options.idFactory,
            now,
          });
        } catch (error) {
          throw storeError(error);
        }
        const updated = {
          ...document,
          updated_at: timestampFrom(now),
          operation_count: document.operation_count + 1,
          next_sequence: document.next_sequence + 1,
          records: [...document.records, reservation],
        };
        assertWithinByteLimit(updated, limits);
        await atomicReplace(filePath, serializeDocument(updated));
        return {
          sequence: reservation.sequence,
          record_id: reservation.record_id,
        };
      },
    );
  }

  async function complete(captureId, sequence, record) {
    if (!Number.isInteger(sequence) || sequence < 1) {
      throw new CaptureStoreError(
        "Capture record sequence must be positive.",
        "invalid_capture",
      );
    }
    let normalized;
    try {
      normalized = normalizeCaptureRecord(record);
    } catch (error) {
      throw storeError(error);
    }
    if (normalized.capture_id !== captureId) {
      throw new CaptureStoreError(
        "Capture record belongs to a different capture.",
        "invalid_capture",
      );
    }

    const filePath = captureFilePath({ root }, captureId);
    return withCaptureLock(
      filePath,
      lockOptions,
      async () => {
        const document = await readDocument(filePath, captureId, limits);
        assertOpen(document, captureId);
        const reservation = document.records[sequence - 1];
        if (!reservation || reservation.sequence !== sequence) {
          throw new CaptureStoreError(
            `Capture reservation does not exist: ${sequence}`,
            "capture_record_not_found",
          );
        }
        if (reservation.state !== "pending") {
          throw new CaptureStoreError(
            `Capture reservation is already completed: ${sequence}`,
            "capture_record_completed",
          );
        }
        if (reservation.operation !== normalized.operation) {
          throw new CaptureStoreError(
            "Completed operation does not match its reservation.",
            "invalid_capture",
          );
        }
        assertReservationCompatibility(reservation, normalized);

        const completed = {
          ...normalized,
          sequence,
          record_id: reservation.record_id,
          state: "completed",
          reserved_at: reservation.reserved_at,
        };
        const binding = nextBinding(document, completed);
        const records = [...document.records];
        records[sequence - 1] = completed;
        const updated = {
          ...document,
          binding,
          updated_at: timestampFrom(now),
          records,
        };
        assertWithinByteLimit(updated, limits);
        await atomicReplace(filePath, serializeDocument(updated));
        return completed;
      },
    );
  }

  async function append(captureId, record) {
    let normalized;
    try {
      normalized = normalizeCaptureRecord(record);
    } catch (error) {
      throw storeError(error);
    }
    if (normalized.capture_id !== captureId) {
      throw new CaptureStoreError(
        "Capture record belongs to a different capture.",
        "invalid_capture",
      );
    }
    const reservation = await reserve(captureId, {
      operation: normalized.operation,
      provider: normalized.provider,
      session_id: normalized.session_id,
    });
    return complete(captureId, reservation.sequence, normalized);
  }

  async function finalize(captureId) {
    const filePath = captureFilePath({ root }, captureId);
    return withCaptureLock(
      filePath,
      lockOptions,
      async () => {
        const document = await readDocument(filePath, captureId, limits);
        if (document.state === CAPTURE_STATE.FINALIZED) return document;
        if (document.records.some((record) => record.state === "pending")) {
          throw new CaptureStoreError(
            "Capture has operations whose results were never recorded.",
            "capture_incomplete",
          );
        }
        const timestamp = timestampFrom(now);
        const finalized = {
          ...document,
          state: CAPTURE_STATE.FINALIZED,
          updated_at: timestamp,
          finalized_at: timestamp,
          final_digest: computeCaptureDigest(document),
        };
        assertWithinByteLimit(finalized, limits);
        await atomicReplace(filePath, serializeDocument(finalized));
        return finalized;
      },
    );
  }

  async function deleteCapture(captureId, deleteOptions = {}) {
    const filePath = captureFilePath({ root }, captureId);
    return withCaptureLock(filePath, lockOptions, async () => {
      const document = await readDocument(filePath, captureId, limits);
      const pending = document.records.some(
        (record) => record.state === "pending",
      );
      if (pending && deleteOptions.abandon !== true) {
        throw new CaptureStoreError(
          "Capture has operations whose results were never recorded.",
          "capture_incomplete",
        );
      }
      await unlink(filePath);
      return {
        ok: true,
        capture_id: captureId,
        abandoned: pending,
      };
    });
  }

  return Object.freeze({
    kind: "file",
    root,
    create,
    read,
    reserve,
    complete,
    append,
    finalize,
    delete: deleteCapture,
    deleteCapture,
  });
}

export function captureRoot(options = {}) {
  if (typeof options.root === "string" && options.root !== "") {
    return path.resolve(options.root);
  }
  return path.join(browseyRoot(options.context ?? options), "captures");
}

export function captureFilePath(options = {}, captureId) {
  const validId = validateCaptureId(captureId);
  return path.join(captureRoot(options), `${validId}.json`);
}

async function readDocument(filePath, captureId, limits) {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new CaptureStoreError(
        `Capture does not exist: ${captureId}`,
        "capture_not_found",
      );
    }
    throw error;
  }
  if (!info.isFile()) {
    throw new CaptureStoreError(
      `Capture artifact is not a file: ${captureId}`,
      "invalid_capture",
    );
  }
  if (info.size > limits.MAX_CAPTURE_BYTES) {
    throw new CaptureStoreError(
      "Capture exceeds the maximum byte size.",
      "capture_limit_exceeded",
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new CaptureStoreError(
        `Capture does not exist: ${captureId}`,
        "capture_not_found",
      );
    }
    throw new CaptureStoreError(
      `Capture artifact is not valid JSON: ${captureId}`,
      "invalid_capture",
      { cause: error },
    );
  }

  let document;
  try {
    document = normalizeCaptureDocument(parsed, limits);
  } catch (error) {
    throw storeError(error);
  }
  if (document.capture_id !== captureId) {
    throw new CaptureStoreError(
      "Capture artifact identity does not match its file.",
      "invalid_capture",
    );
  }
  if (
    document.state === CAPTURE_STATE.FINALIZED &&
    !verifyCaptureDigest(document)
  ) {
    throw new CaptureStoreError(
      "Finalized capture digest does not match its records.",
      "capture_digest_mismatch",
    );
  }
  return document;
}

async function withCaptureLock(filePath, options, callback) {
  const lockPath = `${filePath}.lock`;
  const startedAt = Date.now();
  const owner = `${process.pid}:${randomUUID()}`;
  let handle;
  for (;;) {
    try {
      handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(
          `${JSON.stringify({ owner, acquired_at: new Date().toISOString() })}\n`,
        );
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => {});
        handle = null;
        await releaseOwnedFileLock(lockPath, owner).catch(() => {});
        throw error;
      }
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (await reclaimStaleFileLock(lockPath, {
        staleMs: options.staleMs,
      })) continue;
      if (Date.now() - startedAt >= options.timeoutMs) {
        throw new CaptureStoreError(
          `Timed out acquiring capture lock: ${path.basename(filePath)}`,
          "capture_locked",
        );
      }
      await delay(options.retryMs);
    }
  }

  try {
    return await callback();
  } finally {
    try {
      await handle?.close();
    } finally {
      await releaseOwnedFileLock(lockPath, owner);
    }
  }
}

async function atomicExclusiveWrite(filePath, data) {
  const temporaryPath = temporaryFilePath(filePath);
  await writePrivateTemporary(temporaryPath, data);
  try {
    await link(temporaryPath, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await unlink(temporaryPath).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}

async function atomicReplace(filePath, data) {
  const temporaryPath = temporaryFilePath(filePath);
  await writePrivateTemporary(temporaryPath, data);
  try {
    await rename(temporaryPath, filePath);
    await chmod(filePath, 0o600);
  } catch (error) {
    await unlink(temporaryPath).catch((cleanupError) => {
      if (cleanupError?.code !== "ENOENT") throw cleanupError;
    });
    throw error;
  }
}

async function writePrivateTemporary(filePath, data) {
  const handle = await open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
}

function temporaryFilePath(filePath) {
  return `${filePath}.tmp-${process.pid}-${randomUUID()}`;
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

function assertWithinByteLimit(document, limits) {
  const serialized = serializeDocument(document);
  if (Buffer.byteLength(serialized, "utf8") > limits.MAX_CAPTURE_BYTES) {
    throw new CaptureStoreError(
      "Capture exceeds the maximum byte size.",
      "capture_limit_exceeded",
    );
  }
}

function assertOpen(document, captureId) {
  if (document.state !== CAPTURE_STATE.OPEN) {
    throw new CaptureStoreError(
      `Capture is finalized: ${captureId}`,
      "capture_finalized",
    );
  }
}

function assertBindingCompatibility(binding, value) {
  if (!binding?.provider) return;
  for (const [field, expected] of [
    ["provider", binding.provider],
    ["session_id", binding.session_id],
  ]) {
    if (value?.[field] !== expected) {
      throw new CaptureStoreError(
        `Capture is bound to a different ${field}.`,
        "capture_binding_mismatch",
      );
    }
  }
}

function assertReservationCompatibility(reservation, completed) {
  for (const field of ["provider", "session_id"]) {
    if (
      reservation[field] !== null &&
      reservation[field] !== completed[field]
    ) {
      throw new CaptureStoreError(
        `Completed operation ${field} does not match its reservation.`,
        "capture_binding_mismatch",
      );
    }
  }
}

function nextBinding(document, completed) {
  if (document.binding.provider !== null) {
    assertCompletedMatchesBinding(document.binding, completed);
    return document.binding;
  }
  if (!(completed.operation === "start_session" && completed.ok === true)) {
    return document.binding;
  }
  if (!completed.provider || !completed.session_id) {
    throw new CaptureStoreError(
      "A successful start must identify its provider and session.",
      "capture_binding_mismatch",
    );
  }
  const binding = {
    provider: completed.provider,
    session_id: completed.session_id,
  };
  for (const record of document.records) {
    if (record.record_id === completed.record_id) continue;
    if (record.state === "completed") {
      assertCompletedMatchesBinding(binding, record);
    } else {
      assertBindingCompatibility(binding, record);
    }
  }
  return binding;
}

function assertCompletedMatchesBinding(binding, completed) {
  if (
    completed.provider !== binding.provider ||
    completed.session_id !== binding.session_id
  ) {
    throw new CaptureStoreError(
      "Completed operation does not match the capture provider/session binding.",
      "capture_binding_mismatch",
    );
  }
}

function serializeDocument(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

function storeError(error) {
  if (error instanceof CaptureStoreError) return error;
  if (error instanceof CaptureValidationError) {
    return new CaptureStoreError(error.message, error.code, { cause: error });
  }
  return error;
}

function normalizeNonNegativeInteger(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function timestampFrom(now) {
  const value = typeof now === "function" ? now() : new Date().toISOString();
  const date = typeof value === "string" ? new Date(value) : value;
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new CaptureStoreError(
      "Capture timestamp is invalid.",
      "invalid_capture",
    );
  }
  return typeof value === "string" ? value : date.toISOString();
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
