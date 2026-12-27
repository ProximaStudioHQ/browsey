// These predicates consume facts from a run. They have no access to a browser,
// filesystem, or clock, so replaying the same evidence yields the same verdict.
import { LABEL } from "../core/labels.mjs";

export const RESULT_ASSERTION_KINDS = ["request", "action_duration", "project_check"];
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const RESTRICTED = /password|secret|token|cookie|authorization|api.?key|__proto__|constructor|prototype/i;

export function validateResultAssertion(a) {
  const keys = {
    request: ["path", "origin", "method", "status", "failed", "field", "equals", "max_duration_ms", "count"],
    action_duration: ["max_ms"],
    project_check: ["name"],
  }[a.kind];
  if (!keys) return;
  if (Object.keys(a).some(key => key !== "kind" && !keys.includes(key))) {
    throw new TypeError("Unknown field in " + a.kind + " assertion.");
  }
  if (a.kind === "project_check") {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(a.name ?? "")) throw new TypeError("Invalid project check name.");
    return;
  }
  if (a.kind === "action_duration") {
    if (!Number.isFinite(a.max_ms) || a.max_ms < 0) throw new TypeError("action_duration requires a nonnegative max_ms.");
    return;
  }
  if (typeof a.path !== "string" || !/^\/(?!\/)[^?#\\]{0,1023}$/.test(a.path)) {
    throw new TypeError("request.path must be an exact URL pathname.");
  }
  if (a.origin !== undefined) {
    let origin;
    try { origin = new URL(a.origin); } catch {}
    if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.origin !== a.origin) {
      throw new TypeError("request.origin must be an HTTP(S) origin.");
    }
  }
  if (a.method !== undefined && !METHODS.has(a.method)) throw new TypeError("Invalid request.method.");
  if (a.status !== undefined && (!Number.isInteger(a.status) || a.status < 100 || a.status > 599)) throw new TypeError("Invalid request.status.");
  if (a.failed !== undefined && typeof a.failed !== "boolean") throw new TypeError("request.failed must be boolean.");
  if (a.count !== undefined && (!Number.isSafeInteger(a.count) || a.count < 0 || a.field !== undefined)) {
    throw new TypeError("request.count requires a nonnegative integer and metadata-only matching.");
  }
  if (a.max_duration_ms !== undefined && (!Number.isFinite(a.max_duration_ms) || a.max_duration_ms < 0)) throw new TypeError("Invalid request.max_duration_ms.");
  if (Object.hasOwn(a, "field") || Object.hasOwn(a, "equals")) {
    if (typeof a.field !== "string" || a.field.length > 120 || !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(a.field) || RESTRICTED.test(a.field)) {
      throw new TypeError("request.field requires a non-sensitive dotted JSON field.");
    }
    if (!Object.hasOwn(a, "equals") || !(a.equals === null || ["string", "number", "boolean"].includes(typeof a.equals))) {
      throw new TypeError("request.field requires a scalar equals.");
    }
  }
}

export function verdict(kind, ok, message, details = {}) {
  return { kind, ok, label: ok ? LABEL.TASK_SUCCEEDED : LABEL.POSTCONDITION_FAILED, message: ok ? null : message, details };
}

export function evaluateRequest(check, { report, fieldChecks, requestChecks, target }) {
  const channel = report.network;
  if (channel?.watched !== true) {
    const message = channel?.reason === "pending_requests" && channel.capture_window === "step"
      ? "Requests were still running. Check the outcome before repeating a write. Use within_ms to allow more time."
      : "Request observation was incomplete.";
    return verdict(check.kind, false, message, { watcher_inactive: true, reason: channel?.reason });
  }
  const origin = check.origin ?? new URL(target).origin;
  const route = requestChecks?.indexOf(check);
  const candidates = channel.entries.filter(entry => {
    if (requestChecks && Array.isArray(entry.route_checks)) return entry.route_checks.includes(route);
    try {
      const url = new URL(entry.url);
      return url.origin === origin && url.pathname === check.path;
    } catch { return false; }
  });
  const matches = candidates.filter(entry => entry.started_in_window !== false && (!check.method || entry.method === check.method));
  const index = fieldChecks.indexOf(check);
  const satisfying = matches.filter(entry => (
    (check.status === undefined || entry.status === check.status)
    && (check.failed === undefined || Boolean(entry.error || entry.state === "failed" || entry.status >= 400) === check.failed)
    && (!check.field || entry.fields?.some(proof => proof.check_index === index && proof.matched === true))
  ));
  const enough = check.count === undefined ? satisfying.length > 0 : satisfying.length === check.count;
  const ok = enough && (check.max_duration_ms === undefined || matches.every(entry =>
    Number.isFinite(entry.duration_ms) && entry.duration_ms <= check.max_duration_ms));
  const { kind, equals: _equals, ...expected } = check;
  // Field values (including the expected value) stay private. The native
  // collector retains an equality proof for this particular assertion.
  return verdict(kind, ok, "Observed requests did not satisfy the declared conditions.", ok ? { matched_requests: satisfying.length } : {
    expected, matched_requests: satisfying.length, observed: candidates.slice(-5).map(({ method, status, duration_ms, error, fields }) =>
      ({ method, status, duration_ms, ...(error ? { error } : {}), ...(check.field ? { field_matched: fields?.find(item => item.check_index === index)?.matched ?? null } : {}) })),
  });
}
