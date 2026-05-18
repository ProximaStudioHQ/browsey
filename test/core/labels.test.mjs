import assert from "node:assert/strict";
import test from "node:test";

import {
  CHALLENGE_LABELS,
  LABEL,
  LABELS,
  isChallengeLabel,
  isCoreLabel,
} from "../../src/core/labels.mjs";
import { STATUS, STATUSES, isReceiptStatus } from "../../src/core/statuses.mjs";

test("exports the Firecrawl v0 receipt statuses", () => {
  assert.deepEqual(STATUSES, ["succeeded", "failed", "blocked", "stopped"]);
  assert.equal(STATUS.SUCCEEDED, "succeeded");
  assert.equal(isReceiptStatus("blocked"), true);
  assert.equal(isReceiptStatus("running"), false);
});

test("exports normalized provider-neutral labels only", () => {
  assert.equal(LABEL.TASK_SUCCEEDED, "task_succeeded");
  assert.equal(LABEL.UNSUPPORTED_CAPABILITY, "unsupported_capability");
  assert.equal(LABEL.COMMAND_REJECTED, "command_rejected");
  assert.equal(LABEL.CAPTCHA_REQUIRED, "captcha_required");
  assert.equal(isCoreLabel("provider_failed"), true);
  assert.equal(isCoreLabel("stack_blocked: runtime_failed"), false);
  assert.equal(isCoreLabel("missing_tool"), false);
  assert.equal(LABELS.includes("browser_failed"), false);
});

test("marks challenge labels separately", () => {
  assert.deepEqual(CHALLENGE_LABELS, [
    "auth_required",
    "email_verification_required",
    "mfa_required",
    "captcha_required",
    "human_required",
  ]);
  assert.equal(isChallengeLabel("captcha_required"), true);
  assert.equal(isChallengeLabel("task_failed"), false);
});
