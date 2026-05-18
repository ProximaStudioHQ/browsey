import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import {
  createChallengeReceipt,
  createReceipt,
  createUnsupportedSessionPromptReceipt,
} from "../../src/core/receipts.mjs";
import {
  DEFAULT_FIRECRAWL_CAPABILITIES,
  createSession,
  createSessionReceipt,
} from "../../src/core/sessions.mjs";
import { STATUS } from "../../src/core/statuses.mjs";

const deterministicIds = () => {
  let next = 0;
  return () => `test-${++next}`;
};

test("creates provider-neutral session models with v0 capabilities", () => {
  const session = createSession(
    { current_url: "https://example.com", live_view_url: "https://live.test" },
    { idFactory: () => "session-id" },
  );

  assert.deepEqual(session, {
    session_id: "bsn_sessionid",
    provider: "firecrawl",
    status: "running",
    current_url: "https://example.com",
    live_view_url: "https://live.test",
    capabilities: DEFAULT_FIRECRAWL_CAPABILITIES,
  });
});

test("creates the common receipt envelope", () => {
  const receipt = createReceipt(
    {
      operation: "run_command",
      ok: true,
      session_id: "bsn_123",
      current_url: "https://example.com",
    },
    { idFactory: deterministicIds() },
  );

  assert.deepEqual(receipt, {
    ok: true,
    operation: "run_command",
    session_id: "bsn_123",
    action_id: "act_test1",
    trace_id: "trc_test2",
    provider: "firecrawl",
    status: STATUS.SUCCEEDED,
    label: LABEL.TASK_SUCCEEDED,
    current_url: "https://example.com",
    evidence: {},
    challenge: null,
    retry_hint: null,
    human_required: false,
    error: null,
  });
});

test("creates a start_session success receipt with the session attached", () => {
  const session = createSession({ session_id: "bsn_fixed" });
  const receipt = createSessionReceipt(session, {}, { idFactory: deterministicIds() });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "start_session");
  assert.equal(receipt.session_id, "bsn_fixed");
  assert.equal(receipt.session, session);
});

test("creates the Firecrawl session-bound prompt unsupported receipt", () => {
  const receipt = createUnsupportedSessionPromptReceipt(
    { session_id: "bsn_123" },
    { idFactory: deterministicIds() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_prompt");
  assert.equal(receipt.status, STATUS.FAILED);
  assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.match(receipt.error.message, /does not support native prompt mode/);
  assert.match(receipt.retry_hint, /page_map plus run_command/);
});

test("creates blocked challenge receipts with human handoff fields", () => {
  const receipt = createChallengeReceipt(
    "run_command",
    LABEL.CAPTCHA_REQUIRED,
    "Captcha or bot challenge detected",
    { session_id: "bsn_123" },
    { idFactory: deterministicIds() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, STATUS.BLOCKED);
  assert.equal(receipt.label, LABEL.CAPTCHA_REQUIRED);
  assert.equal(receipt.human_required, true);
  assert.deepEqual(receipt.challenge, {
    label: LABEL.CAPTCHA_REQUIRED,
    description: "Captcha or bot challenge detected",
  });
});
