import assert from "node:assert/strict";
import {
  access,
  mkdtemp,
  readFile,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CAPTURE_LIMITS,
  createCaptureRecord,
  verifyCaptureDigest,
} from "../../src/capture/schema.mjs";
import {
  captureFilePath,
  createFileCaptureStore,
} from "../../src/capture/store.mjs";

const CAPTURE_ID = "bcp_0123456789abcdef";

test("file capture store creates private artifacts exclusively", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root });
  const created = await store.create({
    capture_id: CAPTURE_ID,
    now: () => "2026-07-27T10:00:00.000Z",
  });

  assert.equal(created.state, "open");
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.equal((await stat(captureFilePath({ root }, CAPTURE_ID))).mode & 0o777, 0o600);
  await assert.rejects(
    store.create({ capture_id: CAPTURE_ID }),
    (error) => error?.code === "capture_exists",
  );
});

test("append assigns monotonic sequences under concurrent writers", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root, lock_retry_ms: 1 });
  await store.create({ capture_id: CAPTURE_ID });
  await bindStore(store);

  const records = Array.from({ length: 20 }, (_, index) =>
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "page_map",
      input: { session_id: "bsn_session" },
      receipt: successfulPageMap(`Page ${index}`),
    }));

  const appended = await Promise.all(
    records.map((record) => store.append(CAPTURE_ID, record)),
  );
  const document = await store.read(CAPTURE_ID);

  assert.deepEqual(
    appended.map((record) => record.sequence).sort((a, b) => a - b),
    Array.from({ length: 20 }, (_, index) => index + 2),
  );
  assert.deepEqual(
    document.records.slice(1).map((record) => record.sequence),
    Array.from({ length: 20 }, (_, index) => index + 2),
  );
  assert.equal(document.operation_count, 21);
  assert.equal(document.next_sequence, 22);
});

test("reserve fixes operation order before dispatch and complete can arrive out of order", async () => {
  const root = await temporaryRoot();
  let id = 0;
  const store = createFileCaptureStore({
    root,
    idFactory: () => `00000000-0000-0000-0000-${String(++id).padStart(12, "0")}`,
  });
  await store.create({ capture_id: CAPTURE_ID });

  const first = await store.reserve(CAPTURE_ID, {
    operation: "start_session",
    provider: "local",
  });
  assert.match(first.record_id, /^bcr_[a-z0-9]+$/);

  await store.complete(
    CAPTURE_ID,
    first.sequence,
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "start_session",
      provider: "local",
      input: {},
      receipt: {
        ...successfulPageMap("unused"),
        operation: "start_session",
      },
    }),
  );
  const second = await store.reserve(CAPTURE_ID, {
    operation: "page_map",
    provider: "local",
    session_id: "bsn_session",
  });
  const third = await store.reserve(CAPTURE_ID, {
    operation: "page_map",
    provider: "local",
    session_id: "bsn_session",
  });
  await store.complete(
    CAPTURE_ID,
    third.sequence,
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "page_map",
      provider: "local",
      input: { session_id: "bsn_session" },
      receipt: successfulPageMap("Third"),
    }),
  );
  await store.complete(
    CAPTURE_ID,
    second.sequence,
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "page_map",
      provider: "local",
      input: { session_id: "bsn_session" },
      receipt: successfulPageMap("Second"),
    }),
  );

  const document = await store.read(CAPTURE_ID);
  assert.deepEqual(
    document.records.map((record) => [record.sequence, record.state]),
    [[1, "completed"], [2, "completed"], [3, "completed"]],
  );
});

test("one start is reserved and no other operation is accepted before it binds", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root });
  await store.create({ capture_id: CAPTURE_ID });
  await store.reserve(CAPTURE_ID, {
    operation: "start_session",
    provider: "local",
  });

  await assert.rejects(
    store.reserve(CAPTURE_ID, {
      operation: "start_session",
      provider: "local",
    }),
    (error) => error?.code === "capture_session_already_reserved",
  );
  await assert.rejects(
    store.reserve(CAPTURE_ID, {
      operation: "page_map",
      provider: "local",
      session_id: "bsn_session",
    }),
    (error) => error?.code === "capture_session_required",
  );
});

test("finalize rejects pending reservations", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root });
  await store.create({ capture_id: CAPTURE_ID });
  await store.reserve(CAPTURE_ID, {
    operation: "start_session",
    provider: "local",
  });

  await assert.rejects(
    store.finalize(CAPTURE_ID),
    (error) => error?.code === "capture_incomplete",
  );
});

test("first successful start binds one provider and session", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root });
  await store.create({ capture_id: CAPTURE_ID });

  const start = await store.reserve(CAPTURE_ID, {
    operation: "start_session",
    provider: "local",
  });
  await store.complete(
    CAPTURE_ID,
    start.sequence,
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "start_session",
      provider: "local",
      input: {},
      receipt: {
        ...successfulPageMap("unused"),
        operation: "start_session",
        provider: "local",
        session_id: "bsn_session",
      },
    }),
  );
  assert.deepEqual((await store.read(CAPTURE_ID)).binding, {
    provider: "local",
    session_id: "bsn_session",
  });

  await assert.rejects(
    store.reserve(CAPTURE_ID, {
      operation: "page_map",
      provider: "steel",
      session_id: "bsn_other",
    }),
    (error) => error?.code === "capture_binding_mismatch",
  );

  const reserved = await store.reserve(CAPTURE_ID, {
    operation: "page_map",
    provider: "local",
    session_id: "bsn_session",
  });
  await assert.rejects(
    store.complete(
      CAPTURE_ID,
      reserved.sequence,
      createCaptureRecord({
        capture_id: CAPTURE_ID,
        operation: "page_map",
        provider: "steel",
        input: { session_id: "bsn_other" },
        receipt: {
          ...successfulPageMap("wrong"),
          provider: "steel",
          session_id: "bsn_other",
        },
      }),
    ),
    (error) => error?.code === "capture_binding_mismatch",
  );
});

test("a bounded stale lock is reclaimed after a crashed writer", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({
    root,
    lock_timeout_ms: 100,
    lock_retry_ms: 1,
    lock_stale_ms: 5,
  });
  await store.create({ capture_id: CAPTURE_ID });
  const lockPath = `${captureFilePath({ root }, CAPTURE_ID)}.lock`;
  await writeFile(lockPath, '{"owner":"crashed"}\n', { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);

  const reserved = await store.reserve(CAPTURE_ID, {
    operation: "start_session",
    provider: "local",
  });
  assert.equal(reserved.sequence, 1);
});

test("finalize is atomic, immutable, and uses a reusable verified digest", async () => {
  const root = await temporaryRoot();
  let tick = 0;
  const store = createFileCaptureStore({
    root,
    now: () => `2026-07-27T10:00:0${tick++}.000Z`,
  });
  await store.create({ capture_id: CAPTURE_ID });
  await store.append(
    CAPTURE_ID,
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "start_session",
      input: { url: "https://example.test/" },
      receipt: {
        ...successfulPageMap("unused"),
        operation: "start_session",
      },
    }),
  );

  const finalized = await store.finalize(CAPTURE_ID);
  assert.equal(finalized.state, "finalized");
  assert.match(finalized.final_digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyCaptureDigest(finalized), true);
  assert.deepEqual(await store.finalize(CAPTURE_ID), finalized);
  await assert.rejects(
    store.append(
      CAPTURE_ID,
      createCaptureRecord({
        capture_id: CAPTURE_ID,
        operation: "stop_session",
        input: { session_id: "bsn_session" },
        receipt: { ...successfulPageMap("unused"), operation: "stop_session" },
      }),
    ),
    (error) => error?.code === "capture_finalized",
  );
});

test("store rejects path traversal, cross-capture appends, and tampered files", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root });

  await assert.rejects(
    store.create({ capture_id: "../../escape" }),
    (error) => error?.code === "invalid_capture",
  );
  await store.create({ capture_id: CAPTURE_ID });
  const otherRecord = createCaptureRecord({
    capture_id: "bcp_fedcba9876543210",
    operation: "page_map",
    input: { session_id: "bsn_session" },
    receipt: successfulPageMap("Other"),
  });
  await assert.rejects(
    store.append(CAPTURE_ID, otherRecord),
    (error) => error?.code === "invalid_capture",
  );

  const filePath = captureFilePath({ root }, CAPTURE_ID);
  await writeFile(filePath, '{"schema_version":1,"capture_id":"tampered"}\n');
  await assert.rejects(
    store.read(CAPTURE_ID),
    (error) => error?.code === "invalid_capture",
  );
});

test("append enforces operation and total-byte limits without mutating the file", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({
    root,
    limits: {
      ...CAPTURE_LIMITS,
      MAX_OPERATIONS: 2,
      MAX_CAPTURE_BYTES: 1_000_000,
    },
  });
  await store.create({ capture_id: CAPTURE_ID });
  await bindStore(store);
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "page_map",
    input: { session_id: "bsn_session" },
    receipt: successfulPageMap("First"),
  });
  await store.append(CAPTURE_ID, record);
  const before = await readFile(captureFilePath({ root }, CAPTURE_ID), "utf8");

  await assert.rejects(
    store.append(CAPTURE_ID, record),
    (error) => error?.code === "capture_limit_exceeded",
  );
  assert.equal(
    await readFile(captureFilePath({ root }, CAPTURE_ID), "utf8"),
    before,
  );
});

test("read detects a finalized digest that no longer matches its records", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root });
  await store.create({ capture_id: CAPTURE_ID });
  await bindStore(store);
  await store.append(
    CAPTURE_ID,
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "page_map",
      input: { session_id: "bsn_session" },
      receipt: successfulPageMap("Original"),
    }),
  );
  await store.finalize(CAPTURE_ID);

  const filePath = captureFilePath({ root }, CAPTURE_ID);
  const document = JSON.parse(await readFile(filePath, "utf8"));
  document.records[1].candidate.page_map.text = "Tampered";
  await writeFile(filePath, `${JSON.stringify(document)}\n`);

  await assert.rejects(
    store.read(CAPTURE_ID),
    (error) => error?.code === "capture_digest_mismatch",
  );
});

test("delete removes one exact capture and abandon makes pending deletion terminal", async () => {
  const root = await temporaryRoot();
  const store = createFileCaptureStore({ root });
  await store.create({ capture_id: CAPTURE_ID });
  await store.reserve(CAPTURE_ID, {
    operation: "start_session",
    provider: "local",
  });
  await assert.rejects(
    store.delete(CAPTURE_ID),
    (error) => error?.code === "capture_incomplete",
  );
  const pendingResult = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "start_session",
    provider: "local",
    input: {},
    receipt: {
      ...successfulPageMap("unused"),
      operation: "start_session",
    },
  });
  assert.deepEqual(await store.delete(CAPTURE_ID, { abandon: true }), {
    ok: true,
    capture_id: CAPTURE_ID,
    abandoned: true,
  });
  await assert.rejects(
    store.complete(CAPTURE_ID, 1, pendingResult),
    (error) => error?.code === "capture_not_found",
  );

  const otherId = "bcp_fedcba9876543210";
  await store.create({ capture_id: otherId });
  assert.deepEqual(await store.delete(otherId), {
    ok: true,
    capture_id: otherId,
    abandoned: false,
  });
  await assert.rejects(access(captureFilePath({ root }, otherId)));
});

async function temporaryRoot() {
  return mkdtemp(path.join(tmpdir(), "browsey-captures-"));
}

function successfulPageMap(text) {
  return {
    ok: true,
    operation: "page_map",
    session_id: "bsn_session",
    action_id: "act_action",
    trace_id: "trc_trace",
    provider: "local",
    status: "succeeded",
    label: "task_succeeded",
    current_url: "https://example.test/",
    evidence: {},
    page_map: {
      url: "https://example.test/",
      text,
      content_complete: true,
      elements: [],
      content: [],
    },
  };
}

async function bindStore(store) {
  const reserved = await store.reserve(CAPTURE_ID, {
    operation: "start_session",
    provider: "local",
  });
  await store.complete(
    CAPTURE_ID,
    reserved.sequence,
    createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "start_session",
      provider: "local",
      input: {},
      receipt: {
        ...successfulPageMap("unused"),
        operation: "start_session",
      },
    }),
  );
}
