import assert from "node:assert/strict";
import test from "node:test";

import {
  createSessionLifecycle,
  MAX_SESSION_HARD_LEASE_MS,
  MAX_SESSION_IDLE_LEASE_MS,
} from "../../src/http/session-lifecycle.mjs";

function successfulStart(sessionId) {
  return { ok: true, operation: "start_session", session_id: sessionId };
}

function failedStart(sessionId) {
  return { ok: false, operation: "start_session", session_id: sessionId };
}

function cleanupFailedStart(sessionId) {
  return {
    ok: false,
    operation: "start_session",
    session_id: sessionId,
    provider: "steel",
    label: "cleanup_failed",
  };
}

function createClient(stopImpl) {
  const calls = [];
  return {
    calls,
    async stop_session(input, context) {
      calls.push({ input, context });
      if (stopImpl) return stopImpl(input, context);
      return { ok: true, operation: "stop_session", session_id: input.session_id };
    },
  };
}

test("tracks only successful start receipts and drains them through stop_session", async () => {
  const client = createClient();
  const lifecycle = createSessionLifecycle({ client, reapIntervalMs: 0 });

  await lifecycle.trackStartedSession(failedStart("bsn_failed"));
  await lifecycle.trackStartedSession(successfulStart("bsn_owned"));

  const result = await lifecycle.drain({ timeout_ms: 100, reason: "test_shutdown" });

  assert.equal(result.ok, true);
  assert.deepEqual(client.calls.map((call) => call.input.session_id), ["bsn_owned"]);
  assert.equal(client.calls[0].input.reason, "test_shutdown");
  assert.deepEqual(result.stopped_session_ids, ["bsn_owned"]);
});

test("adopts failed-start cleanup handles and drains them through stop_session", async () => {
  const client = createClient();
  const lifecycle = createSessionLifecycle({ client, reapIntervalMs: 0 });

  await lifecycle.trackStartedSession(cleanupFailedStart("bsn_cleanup_owned"));

  assert.equal(
    lifecycle.getSessionStatus("bsn_cleanup_owned").lifecycle_state,
    "cleanup_failed",
  );
  const result = await lifecycle.drain({ timeout_ms: 100, reason: "test_shutdown" });

  assert.equal(result.ok, true);
  assert.deepEqual(client.calls.map((call) => call.input.session_id), ["bsn_cleanup_owned"]);
  assert.deepEqual(result.stopped_session_ids, ["bsn_cleanup_owned"]);
});

test("idle leases reset after session activity and reap through stop_session", async () => {
  let now = 0;
  const client = createClient();
  const lifecycle = createSessionLifecycle({
    client,
    idleLeaseMs: 100,
    hardLeaseMs: 1_000,
    reapIntervalMs: 0,
    now: () => now,
  });
  await lifecycle.trackStartedSession(successfulStart("bsn_idle"));

  now = 80;
  const value = await lifecycle.runSessionOperation("bsn_idle", async () => "done");
  assert.equal(value, "done");

  now = 179;
  await lifecycle.reapExpiredSessions();
  assert.equal(client.calls.length, 0);

  now = 180;
  await lifecycle.reapExpiredSessions();
  assert.equal(client.calls.length, 1);
  assert.deepEqual(client.calls[0].input, {
    session_id: "bsn_idle",
    reason: "idle_lease_expired",
    timeout_ms: 10_000,
  });
});

test("hard leases are absolute even when activity refreshed the idle lease", async () => {
  let now = 0;
  const client = createClient();
  const lifecycle = createSessionLifecycle({
    client,
    idleLeaseMs: 100,
    hardLeaseMs: 200,
    reapIntervalMs: 0,
    now: () => now,
  });
  await lifecycle.trackStartedSession(successfulStart("bsn_hard"));

  now = 150;
  await lifecycle.runSessionOperation("bsn_hard", async () => null);
  now = 200;
  await lifecycle.reapExpiredSessions();

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].input.reason, "hard_lease_expired");
});

test("resolves a closed bounded lease per session without changing server defaults", () => {
  const lifecycle = createSessionLifecycle({
    client: createClient(),
    idleLeaseMs: 5_000,
    hardLeaseMs: 10_000,
    maxIdleLeaseMs: 20_000,
    maxHardLeaseMs: 30_000,
    reapIntervalMs: 0,
  });

  assert.deepEqual(lifecycle.resolveSessionLease(), {
    idle_ms: 5_000,
    hard_ms: 10_000,
  });
  assert.deepEqual(lifecycle.resolveSessionLease({ idle_ms: 12_000 }), {
    idle_ms: 12_000,
    hard_ms: 10_000,
  });
  assert.deepEqual(lifecycle.resolveSessionLease({ hard_ms: 25_000 }), {
    idle_ms: 5_000,
    hard_ms: 25_000,
  });

  for (const invalid of [
    null,
    [],
    { unknown: 5_000 },
    { idle_ms: 999 },
    { idle_ms: 20_001 },
    { hard_ms: 30_001 },
    { idle_ms: 1_000.5 },
  ]) {
    assert.throws(
      () => lifecycle.resolveSessionLease(invalid),
      /lease/i,
    );
  }

  assert.equal(MAX_SESSION_IDLE_LEASE_MS, 24 * 60 * 60_000);
  assert.equal(MAX_SESSION_HARD_LEASE_MS, 7 * 24 * 60 * 60_000);
  assert.throws(
    () => createSessionLifecycle({
      client: createClient(),
      maxIdleLeaseMs: MAX_SESSION_IDLE_LEASE_MS + 1,
      reapIntervalMs: 0,
    }),
    /maxIdleLeaseMs/,
  );
  assert.throws(
    () => createSessionLifecycle({
      client: createClient(),
      maxHardLeaseMs: MAX_SESSION_HARD_LEASE_MS + 1,
      reapIntervalMs: 0,
    }),
    /maxHardLeaseMs/,
  );
});

test("reaps sessions against their own effective idle and hard leases", async () => {
  let now = 0;
  const client = createClient();
  const lifecycle = createSessionLifecycle({
    client,
    idleLeaseMs: 5_000,
    hardLeaseMs: 10_000,
    reapIntervalMs: 0,
    now: () => now,
  });
  await lifecycle.trackStartedSession(
    successfulStart("bsn_short"),
    { idle_ms: 2_000, hard_ms: 8_000 },
  );
  await lifecycle.trackStartedSession(
    successfulStart("bsn_long"),
    { idle_ms: 6_000, hard_ms: 12_000 },
  );

  now = 2_000;
  await lifecycle.reapExpiredSessions();

  assert.deepEqual(client.calls.map(({ input }) => input.session_id), ["bsn_short"]);
  assert.equal(lifecycle.getSessionStatus("bsn_short"), null);
  assert.equal(
    lifecycle.getSessionStatus("bsn_long").idle_expires_at,
    "1970-01-01T00:00:06.000Z",
  );
  assert.equal(
    lifecycle.getSessionStatus("bsn_long").hard_expires_at,
    "1970-01-01T00:00:12.000Z",
  );
});

test("lease expiration preserves one bounded safe resume URL hint", async () => {
  let now = 0;
  const client = createClient();
  const lifecycle = createSessionLifecycle({
    client,
    idleLeaseMs: 2_000,
    hardLeaseMs: 10_000,
    reapIntervalMs: 0,
    now: () => now,
  });
  await lifecycle.trackStartedSession({
    ...successfulStart("bsn_hint"),
    current_url: "https://example.test/start",
  });
  await lifecycle.runSessionOperation("bsn_hint", async () => ({
    ok: true,
    current_url: "https://example.test/last-safe-page",
  }));

  now = 2_000;
  await lifecycle.reapExpiredSessions();
  const expired = await lifecycle.runSessionOperation("bsn_hint", async () => ({
    ok: false,
    label: "session_expired",
    current_url: null,
    retry_hint: "Start a new browser session.",
  }));

  assert.equal(expired.current_url, "https://example.test/last-safe-page");
  assert.match(expired.retry_hint, /last known URL/i);
});

test("status snapshots expose lifecycle metadata without touching the idle lease", async () => {
  let now = 0;
  const client = createClient();
  const lifecycle = createSessionLifecycle({
    client,
    idleLeaseMs: 100,
    hardLeaseMs: 200,
    reapIntervalMs: 0,
    now: () => now,
  });
  await lifecycle.trackStartedSession({ ...successfulStart("bsn_status"), provider: "steel" });

  now = 50;
  assert.deepEqual(lifecycle.getSessionStatus("bsn_status"), {
    session_id: "bsn_status",
    start_url: null,
    current_url: null,
    provider: "steel",
    lifecycle_state: "active",
    created_at: "1970-01-01T00:00:00.000Z",
    last_activity_at: "1970-01-01T00:00:00.000Z",
    idle_expires_at: "1970-01-01T00:00:00.100Z",
    hard_expires_at: "1970-01-01T00:00:00.200Z",
  });
  assert.deepEqual(lifecycle.listSessionStatuses(), [lifecycle.getSessionStatus("bsn_status")]);

  now = 100;
  await lifecycle.reapExpiredSessions();
  assert.equal(client.calls[0].input.reason, "idle_lease_expired", "reading status never refreshes activity");
  assert.equal(lifecycle.getSessionStatus("bsn_status"), null);
});

test("a failed stop remains visible as cleanup_failed until a retry succeeds", async () => {
  const client = createClient(async (input) => ({
    ok: false,
    operation: "stop_session",
    session_id: input.session_id,
  }));
  const lifecycle = createSessionLifecycle({ client, reapIntervalMs: 0 });
  await lifecycle.trackStartedSession({ ...successfulStart("bsn_cleanup"), provider: "local" });

  await lifecycle.stopSession("bsn_cleanup");

  assert.equal(lifecycle.getSessionStatus("bsn_cleanup").lifecycle_state, "cleanup_failed");
});

test("explicit stop uses the lifecycle timeout and remains retryable after timeout", async () => {
  let attempts = 0;
  const client = createClient(async (input, context) => {
    attempts += 1;
    if (attempts === 1) {
      await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
      return { ok: false, operation: "stop_session", session_id: input.session_id };
    }
    return { ok: true, operation: "stop_session", session_id: input.session_id };
  });
  const lifecycle = createSessionLifecycle({
    client,
    reapIntervalMs: 0,
    stopTimeoutMs: 10,
  });
  await lifecycle.trackStartedSession(successfulStart("bsn_bounded_stop"));

  const timedOut = await lifecycle.stopWithDeadline("bsn_bounded_stop", "explicit_stop", 10);
  assert.equal(timedOut.timedOut, true);
  assert.equal(client.calls[0].input.timeout_ms, 10);
  await new Promise((resolve) => setImmediate(resolve));

  const retried = await lifecycle.stopWithDeadline("bsn_bounded_stop", "explicit_stop", 50);
  assert.equal(retried.timedOut, false);
  assert.equal(retried.receipt.ok, true);
  assert.equal(lifecycle.getSessionStatus("bsn_bounded_stop"), null);
});

test("confirmed cleanup invokes the transport release hook for explicit and reaped sessions", async () => {
  let now = 0;
  const released = [];
  const lifecycle = createSessionLifecycle({
    client: createClient(),
    idleLeaseMs: 100,
    hardLeaseMs: 1_000,
    reapIntervalMs: 0,
    now: () => now,
    onSessionReleased: async (sessionId) => released.push(sessionId),
  });
  await lifecycle.trackStartedSession(successfulStart("bsn_explicit"));
  await lifecycle.trackStartedSession(successfulStart("bsn_reaped"));

  await lifecycle.stopSession("bsn_explicit");
  now = 100;
  await lifecycle.reapExpiredSessions();

  assert.deepEqual(released.sort(), ["bsn_explicit", "bsn_reaped"]);
});

test("reaper never stops a session while a routed operation is in flight", async () => {
  let now = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const client = createClient();
  const lifecycle = createSessionLifecycle({
    client,
    idleLeaseMs: 100,
    hardLeaseMs: 1_000,
    reapIntervalMs: 0,
    now: () => now,
  });
  await lifecycle.trackStartedSession(successfulStart("bsn_busy"));

  now = 50;
  const operation = lifecycle.runSessionOperation("bsn_busy", () => pending);
  now = 200;
  await lifecycle.reapExpiredSessions();
  assert.equal(client.calls.length, 0);

  release("finished");
  assert.equal(await operation, "finished");
  await lifecycle.reapExpiredSessions();
  assert.equal(client.calls.length, 0, "completion refreshes idle activity");
});

test("bounded drain returns when stop_session ignores timeout and abort", async () => {
  const client = createClient(() => new Promise(() => {}));
  const lifecycle = createSessionLifecycle({ client, reapIntervalMs: 0 });
  await lifecycle.trackStartedSession(successfulStart("bsn_hung"));

  const startedAt = Date.now();
  const result = await lifecycle.drain({ timeout_ms: 20, reason: "test_timeout" });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, false);
  assert.equal(result.timed_out, true);
  assert.deepEqual(result.remaining_session_ids, ["bsn_hung"]);
  assert.ok(elapsed < 250, `drain should be bounded, took ${elapsed}ms`);
  assert.equal(client.calls[0].context.signal.aborted, true);
});

test("drain aborts active request work before starting owned-session cleanup", async () => {
  const order = [];
  let operationSignal;
  const client = createClient(async () => {
    order.push("stop");
    return { ok: true, operation: "stop_session", session_id: "bsn_busy" };
  });
  const lifecycle = createSessionLifecycle({ client, reapIntervalMs: 0 });
  await lifecycle.trackStartedSession(successfulStart("bsn_busy"));

  const pending = lifecycle.runRequest(async (signal) => {
    operationSignal = signal;
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    order.push("operation_aborted");
  });
  await new Promise((resolve) => setImmediate(resolve));

  const drained = lifecycle.drain({ timeout_ms: 100, reason: "test_shutdown" });
  await pending;
  const result = await drained;

  assert.equal(operationSignal.aborted, true);
  assert.deepEqual(order, ["operation_aborted", "stop"]);
  assert.equal(result.ok, true);
});

test("an external caller abort is composed into request cancellation", async () => {
  const lifecycle = createSessionLifecycle({ client: createClient(), reapIntervalMs: 0 });
  const caller = new AbortController();
  let observed;
  const pending = lifecycle.runRequest(async (signal) => {
    observed = signal;
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return "cancelled";
  }, { signal: caller.signal });

  caller.abort();

  assert.equal(await pending, "cancelled");
  assert.equal(observed.aborted, true);
});

test("drain cannot report success while an aborted request still ignores cancellation", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const lifecycle = createSessionLifecycle({ client: createClient(), reapIntervalMs: 0 });
  const pending = lifecycle.runRequest(async () => {
    await gate;
  });

  const result = await lifecycle.drain({ timeout_ms: 20 });

  assert.equal(result.ok, false);
  assert.equal(result.timed_out, true);
  release();
  await pending;
});

test("late route publication is released again after cleanup wins registration", async () => {
  let routePresent = false;
  const releases = [];
  const lifecycle = createSessionLifecycle({
    client: createClient(),
    reapIntervalMs: 0,
    onSessionReleased: async (sessionId) => {
      releases.push(sessionId);
      routePresent = false;
    },
  });
  await lifecycle.trackStartedSession(
    successfulStart("bsn_registering"),
    undefined,
    { registrationPending: true },
  );

  const drained = await lifecycle.drain({ timeout_ms: 100 });
  assert.equal(drained.ok, true);
  routePresent = true;
  const registration = await lifecycle.completeStartedSessionRegistration("bsn_registering");

  assert.equal(registration.owned, false);
  assert.equal(routePresent, false);
  assert.deepEqual(releases, ["bsn_registering", "bsn_registering"]);
});

test("explicit stop is de-duplicated and a failed cleanup remains owned", async () => {
  let succeeds = false;
  const client = createClient(async (input) => ({
    ok: succeeds,
    operation: "stop_session",
    session_id: input.session_id,
  }));
  const lifecycle = createSessionLifecycle({ client, reapIntervalMs: 0 });
  await lifecycle.trackStartedSession(successfulStart("bsn_retry"));

  const first = lifecycle.stopSession("bsn_retry");
  const concurrent = lifecycle.stopSession("bsn_retry");
  assert.equal(await first, await concurrent);
  assert.equal(client.calls.length, 1);

  succeeds = true;
  const drained = await lifecycle.drain({ timeout_ms: 100, reason: "test_retry" });
  assert.equal(drained.ok, true);
  assert.equal(client.calls.length, 2, "drain retries the still-owned failed cleanup");
});

test("an in-flight uncaptured reaper stop cannot swallow a captured explicit stop", async () => {
  let now = 0;
  let releaseFirstStop;
  let stopCount = 0;
  const firstStop = new Promise((resolve) => {
    releaseFirstStop = resolve;
  });
  const client = createClient(async (input) => {
    stopCount += 1;
    if (stopCount === 1) return firstStop;
    return {
      ok: true,
      operation: "stop_session",
      session_id: input.session_id,
    };
  });
  const lifecycle = createSessionLifecycle({
    client,
    idleLeaseMs: 100,
    hardLeaseMs: 1_000,
    reapIntervalMs: 0,
    now: () => now,
  });
  await lifecycle.trackStartedSession(successfulStart("bsn_captured_stop"));

  now = 100;
  const reaping = lifecycle.reapExpiredSessions();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].context.capture_id, undefined);

  const captured = lifecycle.stopSession("bsn_captured_stop", {
    context: { capture_id: "bcp_01234567" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    client.calls.length,
    1,
    "captured cleanup waits instead of racing the provider stop",
  );

  releaseFirstStop({
    ok: true,
    operation: "stop_session",
    session_id: "bsn_captured_stop",
  });
  await reaping;
  const receipt = await captured;

  assert.equal(receipt.ok, true);
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].context.capture_id, "bcp_01234567");
});

test("an uncaptured concurrent caller can share an already captured stop", async () => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const client = createClient(() => pending);
  const lifecycle = createSessionLifecycle({ client, reapIntervalMs: 0 });
  await lifecycle.trackStartedSession(successfulStart("bsn_capture_primary"));

  const captured = lifecycle.stopSession("bsn_capture_primary", {
    context: { capture_id: "bcp_01234567" },
  });
  const uncaptured = lifecycle.stopSession("bsn_capture_primary");
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].context.capture_id, "bcp_01234567");
  release({
    ok: true,
    operation: "stop_session",
    session_id: "bsn_capture_primary",
  });

  assert.equal(await captured, await uncaptured);
  assert.equal(client.calls.length, 1);
});

test("session registry shows the start and latest observed page without URL secrets", async () => {
  const lifecycle = createSessionLifecycle({ client: createClient(), reapIntervalMs: 0 });
  await lifecycle.trackStartedSession({ ...successfulStart("bsn_urls"), current_url: "https://app.test/start" },
    undefined, { startUrl: "https://user:password@app.test/start?code=canary" });
  await lifecycle.runSessionOperation("bsn_urls", async () => ({ current_url: "https://app.test/end#canary" }));
  const status = lifecycle.getSessionStatus("bsn_urls");
  assert.equal(status.start_url, "https://app.test/start");
  assert.equal(status.current_url, "https://app.test/end");
  assert.ok(!JSON.stringify(lifecycle.listSessionStatuses()).includes("canary"));
  await lifecycle.drain({ timeout_ms: 100 });
});
