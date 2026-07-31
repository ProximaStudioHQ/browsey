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
  snapshotNativeCapabilities,
} from "../../src/core/sessions.mjs";
import { STATUS } from "../../src/core/statuses.mjs";

const deterministicIds = () => {
  let next = 0;
  return () => `test-${++next}`;
};

function nativeCapabilities(overrides = {}) {
  return {
    schema_version: 1,
    provider: "fake",
    session_prompt: false,
    sessionless_prompt: false,
    command: "raw_passthrough",
    page_map: true,
    start_options: {
      initial_url: true,
      profile_key: true,
      storage_state: true,
      viewport: true,
      live_view: false,
      network_policy: true,
    },
    residential_proxy: false,
    captcha_solving: false,
    ...overrides,
  };
}

test("creates provider-neutral session models without guessing provider capabilities", () => {
  const session = createSession(
    { current_url: "https://example.com", live_view_url: "https://live.test" },
    { idFactory: () => "session-id" },
  );

  assert.deepEqual(session, {
    session_id: "bsn_sessionid",
    provider: null,
    status: "running",
    current_url: "https://example.com",
    live_view_url: "https://live.test",
    capabilities: null,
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
    provider: null,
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
  assert.equal(derived.sessionless_prompt, false);
  // Source object is not mutated (it is frozen).
  assert.equal("prompt_loop" in DEFAULT_FIRECRAWL_CAPABILITIES, false);

  const withoutPromptLoop = deriveCapabilities(nativeCapabilities({
    command: false,
    page_map: true,
  }));
  assert.equal(withoutPromptLoop.prompt_loop, false);
  assert.deepEqual(withoutPromptLoop.action_transaction.actions, []);
  assert.equal(withoutPromptLoop.batch_execution.supported, false);
});

test("derives an honest action transaction capability without mutating provider facts", () => {
  const capabilities = Object.freeze(nativeCapabilities({ provider: "local" }));
  const derived = deriveCapabilities(capabilities, {
    action_observer: true,
    batch_helpers: true,
  });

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
  assert.equal("batch_execution" in capabilities, false);
  assert.deepEqual(derived.batch_execution, {
    schema_version: 1,
    source: "derived",
    supported: true,
    actions: ["click"],
    click_strategies: ["direct", "paced_pointer"],
    durable_ledger: true,
    max_items: 100,
  });

  assert.deepEqual(
    deriveCapabilities(nativeCapabilities(), { action_observer: false })
      .action_transaction.actions,
    [],
  );
  assert.deepEqual(
    deriveCapabilities(nativeCapabilities({ command: false })).action_transaction.actions,
    [],
  );
  assert.deepEqual(
    deriveCapabilities(nativeCapabilities({ page_map: false })).action_transaction.actions,
    [],
  );
});

test("snapshots exact native capabilities recursively and rejects drift", () => {
  const source = nativeCapabilities();
  const snapshot = snapshotNativeCapabilities(source, "fake");

  assert.notEqual(snapshot, source);
  assert.notEqual(snapshot.start_options, source.start_options);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.start_options), true);
  source.start_options.live_view = true;
  assert.equal(snapshot.start_options.live_view, false);

  for (const malformed of [
    { ...nativeCapabilities(), extra: true },
    { ...nativeCapabilities(), provider: "other" },
    { ...nativeCapabilities(), schema_version: 2 },
    { ...nativeCapabilities(), session_prompt: true },
    { ...nativeCapabilities(), command: true },
    { ...nativeCapabilities(), start_options: { ...source.start_options, extra: true } },
  ]) {
    assert.throws(() => snapshotNativeCapabilities(malformed, "fake"), TypeError);
  }
});

test("native capability snapshots reject hidden, symbolic, and accessor keys without invocation", () => {
  let getterCalls = 0;

  const hiddenTop = nativeCapabilities();
  Object.defineProperty(hiddenTop, "hidden", { value: true });

  const symbolTop = nativeCapabilities();
  symbolTop[Symbol("extra")] = true;

  const accessorTop = nativeCapabilities();
  Object.defineProperty(accessorTop, "schema_version", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 1;
    },
  });

  const hiddenStart = nativeCapabilities();
  Object.defineProperty(hiddenStart.start_options, "hidden", { value: true });

  const symbolStart = nativeCapabilities();
  symbolStart.start_options[Symbol("extra")] = true;

  const accessorStart = nativeCapabilities();
  Object.defineProperty(accessorStart.start_options, "live_view", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return false;
    },
  });

  const accessorExtra = nativeCapabilities();
  Object.defineProperty(accessorExtra.start_options, "provider_secret", {
    enumerable: false,
    get() {
      getterCalls += 1;
      return "must-not-run";
    },
  });

  for (const value of [
    hiddenTop,
    symbolTop,
    accessorTop,
    hiddenStart,
    symbolStart,
    accessorStart,
    accessorExtra,
  ]) {
    assert.throws(() => snapshotNativeCapabilities(value, "fake"), TypeError);
  }
  assert.equal(getterCalls, 0);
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
