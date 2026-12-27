import { redactEvidenceString } from "../core/evidence.mjs";
import { LABEL } from "../core/labels.mjs";

// Give the client's normal 30s deadline a second to return its own receipt.
// A provider can ignore cancellation, so bound our wait independently.
const STOP_MS = 30_000;
const OBSERVER_MS = 5_000;
const TIMED_OUT = Symbol("cleanup timed out");

async function bounded(work, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => { timer = setTimeout(() => reject(TIMED_OUT), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function closeVerification({ client, sessionId, context, observation }) {
  // Never let a cancelled action prevent teardown. Close our CDP connection
  // even when the provider could not confirm that its session stopped.
  const { signal: _signal, ...cleanupContext } = context;
  const stop = await stopSessionWithRetry(client, sessionId, cleanupContext);
  try {
    await bounded(observation.close(), OBSERVER_MS);
    return stop;
  } catch (error) {
    const message = error === TIMED_OUT
      ? "Verification observer cleanup timed out."
      : "Verification observer cleanup was not confirmed.";
    if (!stop.ok) return { ...stop, observer_error: message };
    return { ...stop, ok: false, label: LABEL.CLEANUP_FAILED, error: message, observer_error: message };
  }
}

// Only retry a settled failure. A timed-out call may still own the session.
export async function stopSessionWithRetry(client, sessionId, context = {}) {
  const input = { session_id: sessionId, timeout_ms: STOP_MS };
  let receipt;
  for (let attempts = 1; attempts <= 2; attempts += 1) {
    try {
      const stop = client.stop_session(input, context);
      receipt = await bounded(stop, STOP_MS + 1000);
    } catch (error) {
      if (error === TIMED_OUT) {
        return cleanupSummary({
          label: LABEL.TIMEOUT,
          error: { message: "Browser shutdown timed out. The session may still be running." },
          retry_hint: "Check the session before retrying stop_session.",
        }, false, attempts);
      }
      // Transport exceptions can contain sensitive data.
      receipt = { error: { message: "Browser shutdown threw an error. Cleanup was not confirmed." } };
    }
    if (receipt?.ok === true) return cleanupSummary(receipt, true, attempts);
  }
  return cleanupSummary(receipt, false, 2);
}

function cleanupSummary(receipt, ok, attempts) {
  const label = publicString(receipt?.label ?? receipt?.error?.label)
    ?? (ok ? LABEL.TASK_SUCCEEDED : LABEL.PROVIDER_FAILED);
  const message = ok
    ? null
    : publicString(receipt?.error?.message)
      ?? "Browser provider cleanup was not confirmed.";
  const retryHint = ok
    ? null
    : publicString(receipt?.retry_hint)
      ?? "Retry stop_session to finish cleanup.";

  return {
    ok,
    attempted: true,
    attempts,
    label,
    trace_id: publicString(receipt?.trace_id),
    retry_hint: retryHint,
    error: message,
  };
}

function publicString(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  return redactEvidenceString(value);
}
