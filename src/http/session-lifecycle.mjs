// Provider-neutral ownership for sessions created through an HTTP surface.
// This module never reaches into provider internals: leases, explicit cleanup,
// and shutdown all converge on the public `client.stop_session` operation.

export const DEFAULT_SESSION_IDLE_LEASE_MS = 5 * 60 * 1000;
export const DEFAULT_SESSION_HARD_LEASE_MS = 30 * 60 * 1000;
export const MIN_SESSION_LEASE_MS = 1_000;
export const MAX_SESSION_IDLE_LEASE_MS = 24 * 60 * 60 * 1000;
export const MAX_SESSION_HARD_LEASE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SESSION_REAP_INTERVAL_MS = 15 * 1000;
export const DEFAULT_SESSION_STOP_TIMEOUT_MS = 10 * 1000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 15 * 1000;

const MAX_EXPIRED_SESSION_HINTS = 1_000;

/**
 * @param {{
 *   client?: import("../browsey.mjs").BrowseyClient, idleLeaseMs?: number, hardLeaseMs?: number,
 *   maxIdleLeaseMs?: number, maxHardLeaseMs?: number, reapIntervalMs?: number,
 *   stopTimeoutMs?: number, now?: () => number, setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout, onSessionReleased?: Function,
 * }} [options]
 */
export function createSessionLifecycle({
  client,
  idleLeaseMs = DEFAULT_SESSION_IDLE_LEASE_MS,
  hardLeaseMs = DEFAULT_SESSION_HARD_LEASE_MS,
  maxIdleLeaseMs = MAX_SESSION_IDLE_LEASE_MS,
  maxHardLeaseMs = MAX_SESSION_HARD_LEASE_MS,
  reapIntervalMs = DEFAULT_SESSION_REAP_INTERVAL_MS,
  stopTimeoutMs = DEFAULT_SESSION_STOP_TIMEOUT_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onSessionReleased,
} = {}) {
  if (!client || typeof client.stop_session !== "function") {
    throw new TypeError("createSessionLifecycle requires a client.stop_session function.");
  }
  requirePositive("idleLeaseMs", idleLeaseMs);
  requirePositive("hardLeaseMs", hardLeaseMs);
  requireLeaseMaximum(
    "maxIdleLeaseMs",
    maxIdleLeaseMs,
    MAX_SESSION_IDLE_LEASE_MS,
  );
  requireLeaseMaximum(
    "maxHardLeaseMs",
    maxHardLeaseMs,
    MAX_SESSION_HARD_LEASE_MS,
  );
  if (idleLeaseMs > maxIdleLeaseMs || hardLeaseMs > maxHardLeaseMs) {
    throw new TypeError("Default session leases cannot exceed their server maximums.");
  }
  requireNonNegative("reapIntervalMs", reapIntervalMs);
  requirePositive("stopTimeoutMs", stopTimeoutMs);

  const sessions = new Map();
  const expiredSessionHints = new Map();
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

  function resolveSessionLease(requestedLease) {
    if (requestedLease === undefined) {
      return Object.freeze({
        idle_ms: idleLeaseMs,
        hard_ms: hardLeaseMs,
      });
    }
    if (!isPlainObject(requestedLease)) {
      throw new TypeError("Session lease must be a JSON object.");
    }
    const keys = Object.keys(requestedLease);
    if (keys.some((key) => !["idle_ms", "hard_ms"].includes(key))) {
      throw new TypeError("Session lease contains an unsupported field.");
    }
    return Object.freeze({
      idle_ms: requestedLeaseValue(
        requestedLease.idle_ms,
        idleLeaseMs,
        maxIdleLeaseMs,
        "idle_ms",
      ),
      hard_ms: requestedLeaseValue(
        requestedLease.hard_ms,
        hardLeaseMs,
        maxHardLeaseMs,
        "hard_ms",
      ),
    });
  }

  async function trackStartedSession(receipt, requestedLease, options = {}) {
    const sessionId = ownedSessionId(receipt);
    if (!sessionId) return receipt;
    const lease = resolveSessionLease(requestedLease);
    const timestamp = now();
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        sessionId,
        provider: typeof receipt.provider === "string" ? receipt.provider : null,
        lifecycleState: receipt.ok === true ? "active" : "cleanup_failed",
        createdAt: timestamp,
        lastActivityAt: timestamp,
        idleLeaseMs: lease.idle_ms,
        hardLeaseMs: lease.hard_ms,
        startUrl: statusUrl(options.startUrl ?? receipt?.current_url),
        currentUrl: safeResumeUrl(receipt?.current_url),
        inFlight: 0,
        stopPromise: null,
        stopCaptureId: null,
        registrationPending: options.registrationPending === true,
      });
      expiredSessionHints.delete(sessionId);
    }
    notifyActivityChanged();

    // A start request may finish while shutdown is already draining. Adopt the
    // resource, then immediately release it through the same public stop rail.
    if (draining && sessions.get(sessionId)?.registrationPending !== true) {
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

  async function completeStartedSessionRegistration(sessionId) {
    const record = sessions.get(sessionId);
    if (!record) {
      // Cleanup may have won while an external route publisher was still in
      // flight. Releasing again after publication makes that race idempotent
      // and prevents a newly written stale route from surviving.
      try {
        await onSessionReleased?.(sessionId);
      } catch {
        // The provider is already released; route reconciliation stays
        // ancillary to that authoritative cleanup result.
      }
      return {
        owned: false,
        cleanup: {
          timedOut: false,
          receipt: { ok: true, operation: "stop_session", session_id: sessionId },
        },
      };
    }

    record.registrationPending = false;
    notifyActivityChanged();
    if (!draining) return { owned: true, cleanup: null };

    const remaining = drainDeadlineAt === null
      ? stopTimeoutMs
      : Math.max(1, drainDeadlineAt - Date.now());
    const cleanup = await stopWithDeadline(
      sessionId,
      "server_draining",
      Math.min(stopTimeoutMs, remaining),
    );
    return { owned: sessions.has(sessionId), cleanup };
  }

  /**
   * @param {Function} operation
   * @param {{ signal?: AbortSignal }} [options]
   */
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
    if (!record) {
      return applyExpiredSessionHint(
        await operation(),
        expiredSessionHints.get(sessionId),
      );
    }

    record.inFlight += 1;
    record.lastActivityAt = now();
    try {
      const receipt = await operation();
      const currentUrl = safeResumeUrl(receipt?.current_url);
      if (currentUrl) record.currentUrl = currentUrl;
      return receipt;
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
      ...options.context,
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
          if (isLeaseExpirationReason(options.reason)) {
            retainExpiredSessionHint(
              expiredSessionHints,
              sessionId,
              record.currentUrl,
            );
          }
          sessions.delete(sessionId);
          try {
            await onSessionReleased?.(sessionId);
          } catch {
            // Browser cleanup is authoritative. A transport-owned routing
            // record can be reconciled independently and must not turn a
            // confirmed provider stop into a false cleanup failure.
          }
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

  async function stopWithDeadline(sessionId, reason, timeoutMs = stopTimeoutMs, options = {}) {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimer(() => {
        controller.abort();
        resolve({ timedOut: true });
      }, timeoutMs);
    });
    const stopped = stopSession(sessionId, {
      ...options,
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
        const reason = expirationReason(record, timestamp);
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
    return record ? statusSnapshot(record) : null;
  }

  function listSessionStatuses() {
    return [...sessions.values()]
      .map((record) => statusSnapshot(record))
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
    resolveSessionLease,
    trackStartedSession,
    completeStartedSessionRegistration,
    runRequest,
    runSessionOperation,
    stopSession,
    stopWithDeadline,
    reapExpiredSessions,
    drain,
    getSessionStatus,
    listSessionStatuses,
    runtimeHealthStatus,
    isDraining: () => draining,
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

function expirationReason(record, timestamp) {
  if (timestamp - record.createdAt >= record.hardLeaseMs) return "hard_lease_expired";
  if (timestamp - record.lastActivityAt >= record.idleLeaseMs) return "idle_lease_expired";
  return null;
}

// Session discovery should identify a page without disclosing credentials,
// query strings or fragment tokens. This is the last observed location, not
// a live page read: listing sessions never renews their leases.
function statusUrl(value) {
  const safe = safeResumeUrl(value);
  if (!safe) return null;
  const { origin, pathname } = new URL(safe);
  return origin + pathname;
}

function statusSnapshot(record) {
  return {
    session_id: record.sessionId,
    provider: record.provider,
    lifecycle_state: record.lifecycleState,
    start_url: record.startUrl,
    current_url: statusUrl(record.currentUrl),
    created_at: new Date(record.createdAt).toISOString(),
    last_activity_at: new Date(record.lastActivityAt).toISOString(),
    idle_expires_at: new Date(record.lastActivityAt + record.idleLeaseMs).toISOString(),
    hard_expires_at: new Date(record.createdAt + record.hardLeaseMs).toISOString(),
  };
}

function requestedLeaseValue(value, fallback, maximum, field) {
  if (value === undefined) return fallback;
  if (
    !Number.isInteger(value) ||
    value < MIN_SESSION_LEASE_MS ||
    value > maximum
  ) {
    throw new TypeError(
      `Session lease ${field} must be an integer between ${MIN_SESSION_LEASE_MS} and ${maximum}.`,
    );
  }
  return value;
}

function retainExpiredSessionHint(hints, sessionId, currentUrl) {
  if (!currentUrl) return;
  hints.delete(sessionId);
  hints.set(sessionId, currentUrl);
  while (hints.size > MAX_EXPIRED_SESSION_HINTS) {
    hints.delete(hints.keys().next().value);
  }
}

function applyExpiredSessionHint(receipt, currentUrl) {
  if (
    !currentUrl ||
    receipt?.label !== "session_expired" ||
    safeResumeUrl(receipt?.current_url)
  ) {
    return receipt;
  }
  return {
    ...receipt,
    current_url: currentUrl,
    retry_hint: "Start a new browser session at the last known URL and retry.",
  };
}

function safeResumeUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192) {
    return null;
  }
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? value : null;
  } catch {
    return null;
  }
}

function isLeaseExpirationReason(reason) {
  return reason === "idle_lease_expired" || reason === "hard_lease_expired";
}

function isPlainObject(value) {
  return Boolean(value && Object.getPrototypeOf(value) === Object.prototype);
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

function requireLeaseMaximum(name, value, builtInMaximum) {
  if (
    !Number.isInteger(value) ||
    value < MIN_SESSION_LEASE_MS ||
    value > builtInMaximum
  ) {
    throw new TypeError(
      `${name} must be an integer between ${MIN_SESSION_LEASE_MS} and ${builtInMaximum}.`,
    );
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
