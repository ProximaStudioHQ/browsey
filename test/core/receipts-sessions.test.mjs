import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import {
  createBrainRequiredReceipt,
  createChallengeReceipt,
  createReceipt,
  createUnsupportedSessionPromptReceipt,
} from "../../src/core/receipts.mjs";
import {
  DEFAULT_FIRECRAWL_CAPABILITIES,
  createSession,
  createSessionReceipt,
  deriveCapabilities,
  hasPromptLoopCapability,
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

test("preserves an action transaction summary on the common receipt envelope", () => {
  const action = { schema_version: 1, type: "navigate" };
  const receipt = createReceipt(
    {
      operation: "run_action",
      ok: false,
      session_id: "bsn_123",
      label: LABEL.POSTCONDITION_FAILED,
      action,
    },
    { idFactory: deterministicIds() },
  );

  assert.equal(receipt.action, action);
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

test("creates the brain_required unsupported receipt for run_prompt", () => {
  const receipt = createBrainRequiredReceipt(
    { session_id: "bsn_123", provider: "local" },
    { idFactory: deterministicIds() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_prompt");
  assert.equal(receipt.status, STATUS.FAILED);
  assert.equal(receipt.label, LABEL.BRAIN_REQUIRED);
  assert.equal(receipt.provider, "local");
  assert.match(receipt.error.message, /requires an injected brain/);
  assert.match(receipt.retry_hint, /context\.brain/);
});

test("derives the prompt_loop capability without flipping native prompt flags", () => {
  assert.equal(hasPromptLoopCapability(DEFAULT_FIRECRAWL_CAPABILITIES), true);
  assert.equal(hasPromptLoopCapability({ command: false, page_map: true }), false);
  assert.equal(hasPromptLoopCapability({ command: "raw_passthrough", page_map: true }), true);

  const derived = deriveCapabilities(DEFAULT_FIRECRAWL_CAPABILITIES);
  assert.equal(derived.prompt_loop, true);
  // Native flags are untouched.
  assert.equal(derived.session_prompt, false);
  assert.equal(derived.sessionless_prompt, "scrape_interact_optional");
  // Source object is not mutated (it is frozen).
  assert.equal("prompt_loop" in DEFAULT_FIRECRAWL_CAPABILITIES, false);

  assert.deepEqual(deriveCapabilities({ provider: "fake" }), {
    provider: "fake",
    prompt_loop: false,
  });
});

test("derives an honest action transaction capability without mutating provider facts", () => {
  const capabilities = Object.freeze({
    provider: "local",
    command: "raw_passthrough",
    page_map: true,
  });
  const derived = deriveCapabilities(capabilities, { action_observer: true });

  assert.deepEqual(derived.action_transaction, {
    schema_version: 1,
    source: "derived",
    actions: ["navigate", "click", "fill", "select", "check", "uncheck"],
    effects: {
      navigation: "not_watchable",
      popup: "not_watchable",
      download: "not_watchable",
      dialog: "not_watchable",
    },
  });
  assert.equal("action_transaction" in capabilities, false);

  assert.deepEqual(
    deriveCapabilities({ command: true, page_map: true }, { action_observer: false })
      .action_transaction.actions,
    [],
  );
  assert.equal(
    "action_transaction" in deriveCapabilities({ command: false, page_map: true }),
    false,
  );
  assert.equal(
    "action_transaction" in deriveCapabilities({ command: "raw_passthrough", page_map: false }),
    false,
  );
});

test("defines action failure labels as non-challenge labels", () => {
  assert.equal(LABEL.TARGET_NOT_FOUND, "target_not_found");
  assert.equal(LABEL.TARGET_AMBIGUOUS, "target_ambiguous");
  assert.equal(LABEL.TARGET_NOT_ACTIONABLE, "target_not_actionable");
  assert.equal(LABEL.OBSERVATION_FAILED, "observation_failed");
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
