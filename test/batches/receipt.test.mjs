import assert from "node:assert/strict";
import test from "node:test";

import {
  createBatchReceipt,
  validateBatchReceipt,
} from "../../src/batches/receipt.mjs";

const IDS = {
  session_id: "bsn_session",
  provider: "local",
  trace_id: "trc_trace",
  action_id: "act_action",
  ledger_id: `bld_${"a".repeat(32)}`,
  batch_run_id: "brn_run",
  plan_digest: `sha256:${"b".repeat(64)}`,
};

test("creates a closed success receipt with bounded item summaries", () => {
  const receipt = createBatchReceipt({
    ...IDS,
    stop_reason: "completed",
    discovered: 2,
    entry_guard_proofs: [{
      guard_id: "signed_in",
      kind: "visible",
      ok: true,
    }],
    items: [
      {
        item_id: `bit_${"c".repeat(32)}`,
        outcome: "confirmed",
        label: "task_succeeded",
        proofs: [{ step_id: "share", kind: "gone", ok: true }],
      },
      {
        item_id: `bit_${"d".repeat(32)}`,
        outcome: "skipped_confirmed",
        label: "task_succeeded",
        proofs: [],
      },
    ],
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.summary.confirmed, 1);
  assert.equal(receipt.summary.skipped_confirmed, 1);
  assert.equal(validateBatchReceipt(receipt).ok, true);
});

test("uncertainty remains a failed receipt with a recovery ledger", () => {
  const receipt = createBatchReceipt({
    ...IDS,
    stop_reason: "uncertain",
    label: "provider_failed",
    discovered: 1,
    items: [{
      item_id: `bit_${"c".repeat(32)}`,
      outcome: "uncertain",
      label: "provider_failed",
      proofs: [],
    }],
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, "failed");
  assert.deepEqual(receipt.recovery, {
    operation: "run_batch",
    ledger_id: IDS.ledger_id,
  });
});

test("sanitizes private evidence references instead of returning paths", () => {
  const receipt = createBatchReceipt({
    ...IDS,
    stop_reason: "completed",
    discovered: 0,
    items: [],
    evidence_refs: [
      {
        kind: "screenshot",
        evidence_id: "evd_public",
        path: "/tmp/secret.png",
        content_type: "image/png",
      },
    ],
  });

  assert.equal(JSON.stringify(receipt).includes("/tmp/secret.png"), false);
  assert.deepEqual(receipt.evidence_refs, [{
    evidence_id: "evd_public",
    kind: "screenshot",
    content_type: "image/png",
    ref: "evidence:evd_public",
  }]);
});

test("receipt validation rejects incomplete items, inconsistent labels, and oversized text", () => {
  const valid = createBatchReceipt({
    ...IDS,
    stop_reason: "completed",
    discovered: 1,
    items: [{
      item_id: `bit_${"c".repeat(32)}`,
      outcome: "confirmed",
      label: "task_succeeded",
      proofs: [],
    }],
  });
  const incomplete = structuredClone(valid);
  delete incomplete.items[0].proofs;
  assert.equal(validateBatchReceipt(incomplete).ok, false);

  const wrongLabel = structuredClone(valid);
  wrongLabel.items[0].label = "action_failed";
  assert.equal(validateBatchReceipt(wrongLabel).ok, false);

  const retryHint = createBatchReceipt({
    ...IDS,
    stop_reason: "execution_failed",
    label: "action_failed",
    discovered: 0,
  });
  retryHint.retry_hint = "x".repeat(501);
  assert.equal(validateBatchReceipt(retryHint).ok, false);

  const challenge = createBatchReceipt({
    ...IDS,
    stop_reason: "challenge",
    label: "captcha_required",
    discovered: 0,
    human_required: true,
    challenge: { label: "captcha_required", description: "captcha" },
  });
  challenge.challenge.description = "x".repeat(301);
  assert.equal(validateBatchReceipt(challenge).ok, false);
});

test("receipt validation rejects semantically incoherent summaries and duplicate items", () => {
  const valid = createBatchReceipt({
    ...IDS,
    stop_reason: "completed",
    discovered: 1,
    items: [{
      item_id: `bit_${"c".repeat(32)}`,
      outcome: "confirmed",
      label: "task_succeeded",
      proofs: [{ step_id: "share", kind: "gone", ok: true }],
    }],
  });

  const duplicate = structuredClone(valid);
  duplicate.items.push(structuredClone(duplicate.items[0]));
  duplicate.summary.confirmed = 2;
  duplicate.summary.discovered = 2;
  assert.equal(validateBatchReceipt(duplicate).ok, false);

  const tooFewDiscovered = structuredClone(valid);
  tooFewDiscovered.summary.discovered = 0;
  assert.equal(validateBatchReceipt(tooFewDiscovered).ok, false);

  const failedSuccess = structuredClone(valid);
  failedSuccess.items[0].outcome = "retryable_failure";
  failedSuccess.items[0].label = "action_failed";
  failedSuccess.summary.confirmed = 0;
  failedSuccess.summary.retryable_failed = 1;
  assert.equal(validateBatchReceipt(failedSuccess).ok, false);

  const unknownProof = structuredClone(valid);
  unknownProof.items[0].proofs[0].kind = "looks_good";
  assert.equal(validateBatchReceipt(unknownProof).ok, false);

  const failedSuccessProof = structuredClone(valid);
  failedSuccessProof.items[0].proofs[0].ok = false;
  assert.equal(validateBatchReceipt(failedSuccessProof).ok, false);

  const duplicateProof = structuredClone(valid);
  duplicateProof.items[0].proofs.push(structuredClone(
    duplicateProof.items[0].proofs[0],
  ));
  assert.equal(validateBatchReceipt(duplicateProof).ok, false);

  const unknownStop = structuredClone(valid);
  unknownStop.ok = false;
  unknownStop.status = "failed";
  unknownStop.label = "action_failed";
  unknownStop.summary.stop_reason = "something_else";
  unknownStop.recovery = {
    operation: "run_batch",
    ledger_id: valid.ledger_id,
  };
  assert.equal(validateBatchReceipt(unknownStop).ok, false);
});

test("receipt validation enforces uncertainty, failure-limit, provider, and challenge coherence", () => {
  const uncertain = createBatchReceipt({
    ...IDS,
    stop_reason: "uncertain",
    label: "provider_failed",
    discovered: 1,
    items: [{
      item_id: `bit_${"c".repeat(32)}`,
      outcome: "uncertain",
      label: "provider_failed",
      proofs: [],
    }],
  });

  const noUncertainItem = structuredClone(uncertain);
  noUncertainItem.items[0].outcome = "retryable_failure";
  noUncertainItem.items[0].label = "action_failed";
  noUncertainItem.summary.uncertain = 0;
  noUncertainItem.summary.retryable_failed = 1;
  assert.equal(validateBatchReceipt(noUncertainItem).ok, false);

  const badFailureLimit = structuredClone(noUncertainItem);
  badFailureLimit.summary.stop_reason = "failure_limit";
  badFailureLimit.items[0].outcome = "uncertain";
  badFailureLimit.items[0].label = "provider_failed";
  badFailureLimit.summary.uncertain = 1;
  badFailureLimit.summary.retryable_failed = 0;
  assert.equal(validateBatchReceipt(badFailureLimit).ok, false);

  const longProvider = structuredClone(uncertain);
  longProvider.provider = "x".repeat(129);
  assert.equal(validateBatchReceipt(longProvider).ok, false);

  const challenge = createBatchReceipt({
    ...IDS,
    stop_reason: "challenge",
    label: "captcha_required",
    discovered: 0,
    human_required: true,
    challenge: { label: "captcha_required", description: "captcha" },
  });
  const notHuman = structuredClone(challenge);
  notHuman.human_required = false;
  notHuman.status = "failed";
  assert.equal(validateBatchReceipt(notHuman).ok, false);

  const mismatchedLabel = structuredClone(challenge);
  mismatchedLabel.challenge.label = "mfa_required";
  assert.equal(validateBatchReceipt(mismatchedLabel).ok, false);

  const wrongStop = structuredClone(challenge);
  wrongStop.summary.stop_reason = "execution_failed";
  assert.equal(validateBatchReceipt(wrongStop).ok, false);

  const challengeWithoutDetails = structuredClone(challenge);
  challengeWithoutDetails.challenge = null;
  challengeWithoutDetails.human_required = false;
  challengeWithoutDetails.status = "failed";
  assert.equal(validateBatchReceipt(challengeWithoutDetails).ok, false);
});
