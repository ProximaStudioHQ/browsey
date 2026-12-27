import { sanitizePublicEvidenceOutput } from "../core/evidence.mjs";

const LEDGER_ID = /^bld_[a-f0-9]{32}$/;
const ITEM_ID = /^bit_[a-f0-9]{32}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z][A-Za-z0-9_-]{1,127}$/;
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/;

export const BATCH_STOP_REASONS = Object.freeze([
  "completed",
  "no_items",
  "max_items",
  "timeout",
  "failure_limit",
  "uncertain",
  "auth_required",
  "page_drifted",
  "challenge",
  "rate_limited",
  "session_expired",
  "unsupported_pointer",
  "discovery_failed",
  "execution_failed",
]);

const SUCCESS_STOPS = new Set(["completed", "no_items", "max_items"]);
const ITEM_OUTCOMES = new Set([
  "confirmed",
  "retryable_failure",
  "uncertain",
  "skipped_confirmed",
]);
const GUARD_PROOF_KINDS = new Set([
  "url_contains",
  "text_visible",
  "visible",
  "gone",
  "checked",
  "unchecked",
]);
const STEP_PROOF_KINDS = new Set([
  "url_contains",
  "text_visible",
  "visible",
  "gone",
  "checked",
  "unchecked",
]);

export function createBatchReceipt(fields = {}) {
  const stopReason = BATCH_STOP_REASONS.includes(fields.stop_reason)
    ? fields.stop_reason
    : "execution_failed";
  const ok = SUCCESS_STOPS.has(stopReason);
  const humanRequired = fields.human_required === true ||
    fields.challenge !== null && fields.challenge !== undefined;
  const items = normalizeItems(fields.items ?? []);
  const summary = {
    discovered: nonNegative(fields.discovered),
    confirmed: items.filter((item) => item.outcome === "confirmed").length,
    retryable_failed: items.filter(
      (item) => item.outcome === "retryable_failure",
    ).length,
    uncertain: items.filter((item) => item.outcome === "uncertain").length,
    skipped_confirmed: items.filter(
      (item) => item.outcome === "skipped_confirmed",
    ).length,
    stop_reason: stopReason,
  };
  const receipt = {
    receipt_version: 1,
    operation: "run_batch",
    ok,
    status: humanRequired ? "blocked" : ok ? "succeeded" : "failed",
    label: ok ? "task_succeeded" : safeLabel(fields.label),
    session_id: safeId(fields.session_id),
    provider: safeProvider(fields.provider),
    trace_id: safeId(fields.trace_id),
    action_id: safeId(fields.action_id),
    ledger_id: safeLedgerId(fields.ledger_id),
    batch_run_id: safeId(fields.batch_run_id),
    plan_digest: safeDigest(fields.plan_digest),
    entry_guard_proofs: normalizeGuardProofs(fields.entry_guard_proofs ?? []),
    summary,
    items,
    evidence_refs: normalizeEvidenceRefs(fields.evidence_refs ?? []),
    challenge: normalizeChallenge(fields.challenge),
    human_required: humanRequired,
    retry_hint: typeof fields.retry_hint === "string"
      ? fields.retry_hint.slice(0, 500)
      : null,
    recovery: ok
      ? null
      : { operation: "run_batch", ledger_id: safeLedgerId(fields.ledger_id) },
  };
  return assertValidBatchReceipt(receipt);
}

export function validateBatchReceipt(value) {
  try {
    if (!plain(value)) throw new TypeError();
    const fields = new Set([
      "receipt_version", "operation", "ok", "status", "label", "session_id",
      "provider", "trace_id", "action_id", "ledger_id", "batch_run_id",
      "plan_digest", "entry_guard_proofs", "summary", "items",
      "evidence_refs", "challenge", "human_required", "retry_hint", "recovery",
    ]);
    if (
      Object.keys(value).length !== fields.size ||
      Object.keys(value).some((key) => !fields.has(key)) ||
      value.receipt_version !== 1 ||
      value.operation !== "run_batch" ||
      typeof value.ok !== "boolean" ||
      !["succeeded", "failed", "blocked"].includes(value.status) ||
      !LABEL.test(value.label) ||
      !SAFE_ID.test(value.session_id) ||
      typeof value.provider !== "string" ||
      value.provider === "" ||
      value.provider.length > 128 ||
      !SAFE_ID.test(value.trace_id) ||
      !SAFE_ID.test(value.action_id) ||
      !LEDGER_ID.test(value.ledger_id) ||
      !SAFE_ID.test(value.batch_run_id) ||
      !DIGEST.test(value.plan_digest) ||
      !Array.isArray(value.entry_guard_proofs) ||
      !plain(value.summary) ||
      !Array.isArray(value.items) ||
      !Array.isArray(value.evidence_refs) ||
      typeof value.human_required !== "boolean" ||
      (value.retry_hint !== null && (
        typeof value.retry_hint !== "string" ||
        value.retry_hint.length > 500
      ))
    ) throw new TypeError();
    const expectedStatus = value.ok
      ? "succeeded"
      : value.human_required ? "blocked" : "failed";
    if (
      (value.ok !== SUCCESS_STOPS.has(value.summary?.stop_reason)) ||
      value.status !== expectedStatus ||
      (value.ok && value.label !== "task_succeeded") ||
      (!value.ok && value.label === "task_succeeded")
    ) throw new TypeError();
    requireExactNormalization(
      value.entry_guard_proofs,
      normalizeGuardProofs(value.entry_guard_proofs),
    );
    const items = normalizeItems(value.items);
    requireExactNormalization(value.items, items);
    if (new Set(items.map((item) => item.item_id)).size !== items.length) {
      throw new TypeError();
    }
    const expected = {
      discovered: nonNegative(value.summary?.discovered),
      confirmed: items.filter((item) => item.outcome === "confirmed").length,
      retryable_failed: items.filter((item) => item.outcome === "retryable_failure").length,
      uncertain: items.filter((item) => item.outcome === "uncertain").length,
      skipped_confirmed: items.filter((item) => item.outcome === "skipped_confirmed").length,
      stop_reason: value.summary?.stop_reason,
    };
    if (JSON.stringify(expected) !== JSON.stringify(value.summary)) throw new TypeError();
    if (
      !BATCH_STOP_REASONS.includes(value.summary.stop_reason) ||
      items.length > value.summary.discovered
    ) throw new TypeError();
    assertCoherentOutcome(value, items);
    requireExactNormalization(value.evidence_refs, normalizeEvidenceRefs(value.evidence_refs));
    if (value.challenge !== null) {
      requireExactNormalization(value.challenge, normalizeChallenge(value.challenge));
    }
    if (
      value.challenge !== null && (
        value.human_required !== true ||
        value.summary.stop_reason !== "challenge" ||
        value.challenge.label !== value.label
      )
    ) throw new TypeError();
    if (
      value.human_required &&
      !["auth_required", "challenge"].includes(value.summary.stop_reason)
    ) throw new TypeError();
    if (
      ["auth_required", "challenge"].includes(value.summary.stop_reason) &&
      value.human_required !== true
    ) throw new TypeError();
    if (value.ok ? value.recovery !== null : (
      !plain(value.recovery) ||
      Object.keys(value.recovery).length !== 2 ||
      value.recovery.operation !== "run_batch" ||
      value.recovery.ledger_id !== value.ledger_id
    )) throw new TypeError();
    return { ok: true, value };
  } catch {
    return { ok: false, errors: ["Batch receipt is invalid."] };
  }
}

export function assertValidBatchReceipt(value) {
  const result = validateBatchReceipt(value);
  if (result.ok) return value;
  /** @type {TypeError & { code?: string }} */
  const error = new TypeError(result.errors[0]);
  error.code = "INVALID_BATCH_RECEIPT";
  throw error;
}

function normalizeItems(value) {
  if (!Array.isArray(value) || value.length > 100) throw new TypeError();
  return value.map((item) => {
    if (
      !plain(item) ||
      Object.keys(item).length !== 4 ||
      !["item_id", "outcome", "label", "proofs"].every(
        (key) => Object.hasOwn(item, key),
      ) ||
      !ITEM_ID.test(item.item_id) ||
      !ITEM_OUTCOMES.has(item.outcome) ||
      typeof item.label !== "string" ||
      !LABEL.test(item.label) ||
      (
        ["confirmed", "skipped_confirmed"].includes(item.outcome) &&
        item.label !== "task_succeeded"
      ) ||
      (
        !["confirmed", "skipped_confirmed"].includes(item.outcome) &&
        item.label === "task_succeeded"
      )
    ) throw new TypeError();
    const proofs = normalizeStepProofs(item.proofs);
    if (
      ["confirmed", "skipped_confirmed"].includes(item.outcome) &&
      proofs.some((proof) => proof.ok !== true)
    ) throw new TypeError();
    return {
      item_id: item.item_id,
      outcome: item.outcome,
      label: item.label,
      proofs,
    };
  });
}

function normalizeStepProofs(value) {
  if (!Array.isArray(value) || value.length > 16) throw new TypeError();
  const seen = new Set();
  return value.map((proof) => {
    if (
      !plain(proof) ||
      Object.keys(proof).length !== 3 ||
      !SAFE_ID.test(proof.step_id) ||
      !STEP_PROOF_KINDS.has(proof.kind) ||
      seen.has(proof.step_id) ||
      typeof proof.ok !== "boolean"
    ) throw new TypeError();
    seen.add(proof.step_id);
    return { step_id: proof.step_id, kind: proof.kind, ok: proof.ok };
  });
}

function normalizeGuardProofs(value) {
  if (!Array.isArray(value) || value.length > 16) throw new TypeError();
  const seen = new Set();
  return value.map((proof) => {
    if (
      !plain(proof) ||
      Object.keys(proof).length !== 3 ||
      !SAFE_ID.test(proof.guard_id) ||
      !GUARD_PROOF_KINDS.has(proof.kind) ||
      seen.has(proof.guard_id) ||
      typeof proof.ok !== "boolean"
    ) throw new TypeError();
    seen.add(proof.guard_id);
    return { guard_id: proof.guard_id, kind: proof.kind, ok: proof.ok };
  });
}

function normalizeEvidenceRefs(value) {
  if (!Array.isArray(value) || value.length > 50) throw new TypeError();
  const sanitized = sanitizePublicEvidenceOutput({
    evidence_refs: value,
  }).evidence_refs;
  if (!Array.isArray(sanitized) || sanitized.length > 50) throw new TypeError();
  return sanitized.map((item) => {
    if (!plain(item)) throw new TypeError();
    const copy = JSON.parse(JSON.stringify(item));
    if (JSON.stringify(copy).length > 4_096) throw new TypeError();
    return copy;
  });
}

function normalizeChallenge(value) {
  if (value === null || value === undefined) return null;
  if (
    !plain(value) ||
    Object.keys(value).length !== 2 ||
    !LABEL.test(value.label) ||
    typeof value.description !== "string"
  ) throw new TypeError();
  return {
    label: value.label,
    description: value.description.slice(0, 300),
  };
}

function requireExactNormalization(original, normalized) {
  if (JSON.stringify(original) !== JSON.stringify(normalized)) {
    throw new TypeError();
  }
}

function assertCoherentOutcome(receipt, items) {
  const { stop_reason: stopReason, discovered } = receipt.summary;
  const successfulItem = (item) =>
    item.outcome === "confirmed" || item.outcome === "skipped_confirmed";

  if (stopReason === "no_items") {
    if (discovered !== 0 || items.length !== 0) throw new TypeError();
    return;
  }
  if (stopReason === "completed" || stopReason === "max_items") {
    if (
      items.length !== discovered ||
      items.some((item) => !successfulItem(item))
    ) throw new TypeError();
    return;
  }
  if (
    stopReason === "uncertain" &&
    !items.some((item) => item.outcome === "uncertain")
  ) throw new TypeError();
  if (
    stopReason === "failure_limit" &&
    !items.some((item) => item.outcome === "retryable_failure")
  ) throw new TypeError();
}

function safeLabel(value) {
  return typeof value === "string" && LABEL.test(value)
    ? value
    : "task_failed";
}

function safeId(value) {
  if (typeof value !== "string" || !SAFE_ID.test(value)) throw new TypeError();
  return value;
}

function safeLedgerId(value) {
  if (typeof value !== "string" || !LEDGER_ID.test(value)) throw new TypeError();
  return value;
}

function safeDigest(value) {
  if (typeof value !== "string" || !DIGEST.test(value)) throw new TypeError();
  return value;
}

function safeProvider(value) {
  if (typeof value !== "string" || value === "" || value.length > 128) {
    throw new TypeError();
  }
  return value;
}

function nonNegative(value) {
  if (!Number.isInteger(value) || value < 0 || value > 1_000) {
    throw new TypeError();
  }
  return value;
}

function plain(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
