import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import {
  validatePageMapInput,
  validateRunCommandInput,
  validateRunPromptInput,
  validateStartSessionInput,
  validateStopSessionInput,
} from "../../src/core/validation.mjs";

const ids = () => "fixed-id";

test("validates and normalizes start_session input", () => {
  const result = validateStartSessionInput({
    url: "https://example.com/path",
    viewport: { width: 1440, height: 1024 },
    timeout_ms: 999999,
    metadata: { request_id: "abc" },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.input, {
    provider: "firecrawl",
    url: "https://example.com/path",
    profile_key: null,
    storage_state: null,
    viewport: { width: 1440, height: 1024 },
    live_view: true,
    timeout_ms: 120000,
    metadata: { request_id: "abc" },
  });
});

test("whitelists a storage_state path and rejects an empty one", () => {
  const accepted = validateStartSessionInput({ storage_state: "./fixtures/auth.storage.json" });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.input.storage_state, "./fixtures/auth.storage.json");

  const absent = validateStartSessionInput({});
  assert.equal(absent.input.storage_state, null);

  const empty = validateStartSessionInput({ storage_state: "" });
  assert.equal(empty.ok, false);
  assert.equal(empty.receipt.label, LABEL.VALIDATION_FAILED);
});

test("returns validation_failed receipts for invalid public input", () => {
  const result = validateStartSessionInput(
    { url: "javascript:alert(1)" },
    { idFactory: ids },
  );

  assert.equal(result.ok, false);
  assert.equal(result.receipt.ok, false);
  assert.equal(result.receipt.operation, "start_session");
  assert.equal(result.receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(result.receipt.action_id, "act_fixedid");
  assert.equal(result.receipt.trace_id, "trc_fixedid");
});

test("returns unsupported_capability for unsupported providers", () => {
  const result = validateStartSessionInput(
    { provider: "browserbase", url: "https://example.com" },
    { idFactory: ids },
  );

  assert.equal(result.ok, false);
  assert.equal(result.receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.match(result.receipt.error.message, /Only firecrawl is supported/);
});

test("leaves start_session viewport unset unless the caller asks for it", () => {
  const result = validateStartSessionInput({});

  assert.equal(result.ok, true);
  assert.equal(result.input.viewport, null);
});

test("validates start_session against an explicit active provider", () => {
  const accepted = validateStartSessionInput({}, {}, { provider: "fake" });

  assert.equal(accepted.ok, true);
  assert.equal(accepted.input.provider, "fake");

  const rejected = validateStartSessionInput(
    { provider: "firecrawl" },
    { idFactory: ids },
    { provider: "fake" },
  );

  assert.equal(rejected.ok, false);
  assert.equal(rejected.receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.match(rejected.receipt.error.message, /Only fake is supported/);
});

test("validates session-bound run_prompt inputs", () => {
  const accepted = validateRunPromptInput({
    session_id: "bsn_123",
    goal: "Find the checkout button.",
    max_steps: 500,
    allowed_commands: ["Open", "click"],
  });
  assert.equal(accepted.input.goal, "Find the checkout button.");
  assert.equal(accepted.input.max_steps, 50);
  assert.deepEqual(accepted.input.allowed_commands, ["open", "click"]);

  assert.equal(
    validateRunPromptInput({ session_id: "bsn_123", goal: "Do a thing." }).input.max_steps,
    12,
  );

  const result = validateRunPromptInput(
    { session_id: "bsn_123", goal: "" },
    { idFactory: ids },
  );
  assert.equal(result.ok, false);
  assert.equal(result.receipt.label, LABEL.VALIDATION_FAILED);
});

test("validates run_command input and maps command rejection to receipts", () => {
  const accepted = validateRunCommandInput({
    session_id: "bsn_123",
    command: ["find", "text", "Save", "click"],
  });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.input.command, ["find", "text", "Save", "click"]);

  const rejected = validateRunCommandInput(
    { session_id: "bsn_123", command: ["eval", "window.location"] },
    { idFactory: ids },
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.receipt.operation, "run_command");
  assert.equal(rejected.receipt.label, LABEL.COMMAND_REJECTED);
});

test("validates stop_session input", () => {
  assert.deepEqual(validateStopSessionInput({ session_id: "bsn_123" }).input, {
    session_id: "bsn_123",
    reason: "done",
    timeout_ms: 30000,
  });

  const result = validateStopSessionInput({}, { idFactory: ids });
  assert.equal(result.ok, false);
  assert.equal(result.receipt.label, LABEL.VALIDATION_FAILED);
});

test("validates and clamps page_map input", () => {
  assert.deepEqual(
    validatePageMapInput({
      session_id: "bsn_123",
      max_elements: 999,
      include_bounds: false,
    }).input,
    {
      session_id: "bsn_123",
      scope: "viewport",
      include_bounds: false,
      include_selectors: true,
      max_elements: 200,
      timeout_ms: 15000,
    },
  );

  const result = validatePageMapInput(
    { session_id: "bsn_123", scope: "whole_web" },
    { idFactory: ids },
  );
  assert.equal(result.ok, false);
  assert.equal(result.receipt.label, LABEL.VALIDATION_FAILED);
});
