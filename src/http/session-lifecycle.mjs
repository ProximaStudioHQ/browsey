// Provider-neutral ownership for sessions created through an HTTP surface.
// This module never reaches into provider internals: leases, explicit cleanup,
// and shutdown all converge on the public `client.stop_session` operation.

export const DEFAULT_SESSION_IDLE_LEASE_MS = 5 * 60 * 1000;
export const DEFAULT_SESSION_HARD_LEASE_MS = 30 * 60 * 1000;
export const DEFAULT_SESSION_REAP_INTERVAL_MS = 15 * 1000;
export const DEFAULT_SESSION_STOP_TIMEOUT_MS = 10 * 1000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 15 * 1000;

export function createSessionLifecycle({
  client,
  idleLeaseMs = DEFAULT_SESSION_IDLE_LEASE_MS,
  hardLeaseMs = DEFAULT_SESSION_HARD_LEASE_MS,
  reapIntervalMs = DEFAULT_SESSION_REAP_INTERVAL_MS,
  stopTimeoutMs = DEFAULT_SESSION_STOP_TIMEOUT_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!client || typeof client.stop_session !== "function") {
    throw new TypeError("createSessionLifecycle requires a client.stop_session function.");
  }
  requirePositive("idleLeaseMs", idleLeaseMs);
  requirePositive("hardLeaseMs", hardLeaseMs);
  requireNonNegative("reapIntervalMs", reapIntervalMs);
  requirePositive("stopTimeoutMs", stopTimeoutMs);

  const sessions = new Map();
  const activityWaiters = new Set();
  const activeRequestControllers = new Set();
  let activeRequests = 0;
  let draining = false;
  let drainDeadlineAt = null;
  let drainPromise = null;
  let reapPromise = null;
  let reapTimer = null;

  function scheduleReaper() {
    if (draining || reapIntervalMs === 0 || reapTimer) return;
    reapTimer = setTimer(async () => {
      reapTimer = null;
      try {
        await reapExpiredSessions();
      } finally {
        scheduleReaper();
      }
    }, reapIntervalMs);
    reapTimer?.unref?.();
  }

  function notifyActivityChanged() {
    for (const resolve of activityWaiters) resolve();
    activityWaiters.clear();
  }

  async function trackStartedSession(receipt) {
    const sessionId = ownedSessionId(receipt);
    if (!sessionId) return receipt;
    const timestamp = now();
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        sessionId,
        provider: typeof receipt.provider === "string" ? receipt.provider : null,
        lifecycleState: receipt.ok === true ? "active" : "cleanup_failed",
        createdAt: timestamp,
        lastActivityAt: timestamp,
        inFlight: 0,
        stopPromise: null,
        stopCaptureId: null,
      });
    }
    notifyActivityChanged();

    // A start request may finish while shutdown is already draining. Adopt the
    // resource, then immediately release it through the same public stop rail.
    if (draining) {
      const remaining = drainDeadlineAt === null
        ? stopTimeoutMs
        : Math.max(1, drainDeadlineAt - Date.now());
      await stopWithDeadline(
        sessionId,
        "server_draining",
        Math.min(stopTimeoutMs, remaining),
      );
    }
    return receipt;
  }

  async function runRequest(operation, { signal } = {}) {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal?.reason);
    if (isAbortSignalLike(signal)) {
      if (signal.aborted) abortFromCaller();
      else signal.addEventListener("abort", abortFromCaller, { once: true });
    }
    if (draining) controller.abort(new Error("Browsey server is draining."));
    activeRequestControllers.add(controller);
    activeRequests += 1;
    try {
      return await operation(controller.signal);
    } finally {
      activeRequestControllers.delete(controller);
      if (isAbortSignalLike(signal)) {
        signal.removeEventListener("abort", abortFromCaller);
      }
      activeRequests -= 1;
      notifyActivityChanged();
    }
  }

  async function runSessionOperation(sessionId, operation) {
    const record = sessions.get(sessionId);
    if (!record) return operation();

    record.inFlight += 1;
    record.lastActivityAt = now();
    try {
      return await operation();
    } finally {
      record.inFlight -= 1;
      record.lastActivityAt = now();
      notifyActivityChanged();
    }
  }

  async function stopSession(sessionId, options = {}) {
    const record = sessions.get(sessionId);
    const requestedCaptureId = captureIdFromContext(options.context);
    if (record?.stopPromise) {
      // Sharing an already-captured stop is safe for an uncaptured caller, and
      // duplicate calls for the same capture must collapse to one record.
      // A captured caller cannot share an uncaptured stop (or a stop for a
      // different capture), because doing so would silently omit its terminal
      // capture record. Serialize one idempotent stop behind the in-flight call
      // so the provider is never stopped concurrently.
      if (
        requestedCaptureId !== null &&
        requestedCaptureId !== record.stopCaptureId
      ) {
        return record.stopPromise.then(
          () => stopSession(sessionId, options),
          () => stopSession(sessionId, options),
        );
      }
      return record.stopPromise;
    }

    const input = { session_id: sessionId };
    if (options.reason !== undefined) input.reason = options.reason;
    if (options.timeout_ms !== undefined) input.timeout_ms = options.timeout_ms;
    const context = {
      ...(options.context ?? {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };

    const promise = Promise.resolve().then(() => client.stop_session(input, context));
    if (record) {
      record.lifecycleState = "stopping";
      record.stopPromise = promise;
      record.stopCaptureId = requestedCaptureId;
      notifyActivityChanged();
    }
    try {
      const receipt = await promise;
      if (record) {
        if (receipt?.ok === true || receipt?.label === "session_expired") {
          sessions.delete(sessionId);
        } else {
          record.lifecycleState = "cleanup_failed";
        }
        notifyActivityChanged();
      }
      return receipt;
    } catch (error) {
      if (record) {
        record.lifecycleState = "cleanup_failed";
        notifyActivityChanged();
      }
      throw error;
    } finally {
      const retained = sessions.get(sessionId);
      if (retained?.stopPromise === promise) {
        retained.stopPromise = null;
        retained.stopCaptureId = null;
      }
    }
  }

  async function stopWithDeadline(sessionId, reason, timeoutMs) {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimer(() => {
        controller.abort();
        resolve({ timedOut: true });
      }, timeoutMs);
    });
    const stopped = stopSession(sessionId, {
      reason,
      timeout_ms: timeoutMs,
      signal: controller.signal,
    }).then(
      (receipt) => ({ timedOut: false, receipt }),
      (error) => ({ timedOut: false, error }),
    );
    const result = await Promise.race([stopped, timeout]);
    clearTimer(timer);
    return result;
  }

  async function reapExpiredSessions() {
    if (draining) return { stopped_session_ids: [] };
    if (reapPromise) return reapPromise;
    reapPromise = (async () => {
      const timestamp = now();
      const candidates = [];
      for (const record of sessions.values()) {
        if (record.inFlight > 0 || record.stopPromise) continue;
        const reason = expirationReason(record, timestamp, idleLeaseMs, hardLeaseMs);
        if (reason) candidates.push({ sessionId: record.sessionId, reason });
      }
      await Promise.all(candidates.map(({ sessionId, reason }) =>
        stopWithDeadline(sessionId, reason, stopTimeoutMs)));
      return {
        stopped_session_ids: candidates
          .map(({ sessionId }) => sessionId)
          .filter((sessionId) => !sessions.has(sessionId)),
      };
    })();
    try {
      return await reapPromise;
    } finally {
      reapPromise = null;
    }
  }

  async function drain({ timeout_ms = DEFAULT_DRAIN_TIMEOUT_MS, reason = "server_shutdown" } = {}) {
    requirePositive("timeout_ms", timeout_ms);
    if (drainPromise) return drainPromise;
    draining = true;
    drainDeadlineAt = Date.now() + timeout_ms;
    for (const controller of activeRequestControllers) {
      controller.abort(new Error("Browsey server is draining."));
    }
    if (reapTimer) {
      clearTimer(reapTimer);
      reapTimer = null;
    }

    drainPromise = (async () => {
      const deadline = drainDeadlineAt;
      const controller = new AbortController();
      let timedOut = false;
      let deadlineTimer;
      const deadlineReached = new Promise((resolve) => {
        deadlineTimer = setTimer(() => {
          timedOut = true;
          controller.abort();
          resolve("timeout");
        }, timeout_ms);
      });

      const quiescenceDeadline = Math.min(
        deadline,
        Date.now() + Math.max(1, Math.floor(timeout_ms / 2)),
      );
      await waitForQuiescence(quiescenceDeadline);
      const attempted = [...sessions.keys()];
      const remainingMs = Math.max(1, deadline - Date.now());
      const stops = Promise.allSettled(attempted.map((sessionId) =>
        stopSession(sessionId, {
          reason,
          timeout_ms: remainingMs,
          signal: controller.signal,
        })));
      await Promise.race([stops, deadlineReached]);
      if (!timedOut) {
        await Promise.race([waitForQuiescence(deadline), deadlineReached]);
      }
      const quiescent = isQuiescent();
      if (!quiescent) {
        timedOut = true;
        controller.abort();
      }
      clearTimer(deadlineTimer);

      const remaining = [...sessions.keys()].sort();
      const stopped = attempted.filter((sessionId) => !sessions.has(sessionId)).sort();
      return {
        ok: !timedOut && quiescent && remaining.length === 0,
        timed_out: timedOut,
        stopped_session_ids: stopped,
        remaining_session_ids: remaining,
      };
    })();
    return drainPromise;
  }

  async function waitForQuiescence(deadline) {
    while (!isQuiescent()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await new Promise((resolve) => {
        let timer;
        const done = () => {
          clearTimer(timer);
          activityWaiters.delete(done);
          resolve();
        };
        activityWaiters.add(done);
        timer = setTimer(done, remaining);
      });
    }
  }

  function isQuiescent() {
    return activeRequests === 0 && ![...sessions.values()].some((record) => record.inFlight > 0);
  }

  function getSessionStatus(sessionId) {
    const record = sessions.get(sessionId);
    return record ? statusSnapshot(record, idleLeaseMs, hardLeaseMs) : null;
  }

  function listSessionStatuses() {
    return [...sessions.values()]
      .map((record) => statusSnapshot(record, idleLeaseMs, hardLeaseMs))
      .sort((a, b) => a.session_id.localeCompare(b.session_id));
  }

  function runtimeHealthStatus() {
    return {
      active_session_count: sessions.size,
      active_request_count: activeRequests,
    };
  }

  scheduleReaper();

  return Object.freeze({
    trackStartedSession,
    runRequest,
    runSessionOperation,
    stopSession,
    reapExpiredSessions,
    drain,
    getSessionStatus,
    listSessionStatuses,
    runtimeHealthStatus,
  });
}

function ownedSessionId(receipt) {
  const ownsCleanup = receipt?.ok === true || (
    receipt?.operation === "start_session" && receipt?.label === "cleanup_failed"
  );
  if (!ownsCleanup) return null;
  const sessionId = receipt.session_id ?? receipt.session?.session_id;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

function captureIdFromContext(context) {
  const captureId = context?.capture_id;
  return typeof captureId === "string" && captureId.length > 0
    ? captureId
    : null;
}

function expirationReason(record, timestamp, idleLeaseMs, hardLeaseMs) {
  if (timestamp - record.createdAt >= hardLeaseMs) return "hard_lease_expired";
  if (timestamp - record.lastActivityAt >= idleLeaseMs) return "idle_lease_expired";
  return null;
}

function statusSnapshot(record, idleLeaseMs, hardLeaseMs) {
  return {
    session_id: record.sessionId,
    provider: record.provider,
    lifecycle_state: record.lifecycleState,
    created_at: new Date(record.createdAt).toISOString(),
    last_activity_at: new Date(record.lastActivityAt).toISOString(),
    idle_expires_at: new Date(record.lastActivityAt + idleLeaseMs).toISOString(),
    hard_expires_at: new Date(record.createdAt + hardLeaseMs).toISOString(),
  };
}

function requirePositive(name, value) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive finite number.`);
  }
}

function requireNonNegative(name, value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number.`);
  }
}

function isAbortSignalLike(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.aborted === "boolean" &&
      typeof value.addEventListener === "function" &&
      typeof value.removeEventListener === "function",
  );
}
