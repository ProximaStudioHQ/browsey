import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import { createProviderContext } from "../../src/core/provider-context.mjs";
import { DEFAULT_FIRECRAWL_CAPABILITIES } from "../../src/core/sessions.mjs";
import {
  validatePageMapInput,
  validateRunCommandInput,
  validateRunPromptInput,
  validateStartSessionInput,
  validateStopSessionInput,
} from "../../src/core/validation.mjs";

const ids = () => "fixed-id";
const firecrawlOptions = {
  provider: "firecrawl",
  capabilities: DEFAULT_FIRECRAWL_CAPABILITIES,
};

test("validates and normalizes start_session input", () => {
  const result = validateStartSessionInput({
    timeout_ms: 999999,
    metadata: { request_id: "abc" },
  }, {}, firecrawlOptions);

  assert.equal(result.ok, true);
  assert.deepEqual(result.input, {
    provider: "firecrawl",
    url: null,
    profile_key: null,
    storage_state: null,
    viewport: null,
    live_view: true,
    network_policy: null,
    timeout_ms: 120000,
    metadata: { request_id: "abc" },
  });
});

test("whitelists a storage_state path and rejects an empty one", () => {
  const localOptions = {
    provider: "local",
    capabilities: {
      ...DEFAULT_FIRECRAWL_CAPABILITIES,
      provider: "local",
      start_options: {
        initial_url: true,
        profile_key: true,
        storage_state: true,
        viewport: true,
        live_view: false,
        network_policy: true,
      },
    },
  };
  const accepted = validateStartSessionInput(
    { storage_state: "./fixtures/auth.storage.json" },
    {},
    localOptions,
  );
  assert.equal(accepted.ok, true);
  assert.equal(accepted.input.storage_state, "./fixtures/auth.storage.json");

  const absent = validateStartSessionInput({}, {}, localOptions);
  assert.equal(absent.input.storage_state, null);

  const empty = validateStartSessionInput({ storage_state: "" }, {}, localOptions);
  assert.equal(empty.ok, false);
  assert.equal(empty.receipt.label, LABEL.VALIDATION_FAILED);
});

test("returns validation_failed receipts for invalid public input", () => {
  const result = validateStartSessionInput(
    { url: "javascript:alert(1)" },
    createProviderContext({ idFactory: ids }, "firecrawl"),
    firecrawlOptions,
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
    createProviderContext({ idFactory: ids }, "firecrawl"),
    firecrawlOptions,
  );

  assert.equal(result.ok, false);
  assert.equal(result.receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.match(result.receipt.error.message, /Only firecrawl is supported/);
});

test("leaves start_session viewport unset unless the caller asks for it", () => {
  const result = validateStartSessionInput({}, {}, firecrawlOptions);

  assert.equal(result.ok, true);
  assert.equal(result.input.viewport, null);
});

test("validates start_session against an explicit active provider", () => {
  const capabilities = {
    ...DEFAULT_FIRECRAWL_CAPABILITIES,
    provider: "fake",
  };
  const accepted = validateStartSessionInput({}, {}, {
    provider: "fake",
    capabilities,
  });

  assert.equal(accepted.ok, true);
  assert.equal(accepted.input.provider, "fake");

  const rejected = validateStartSessionInput(
    { provider: "firecrawl" },
    createProviderContext({ idFactory: ids }, "fake"),
    { provider: "fake", capabilities },
  );

  assert.equal(rejected.ok, false);
  assert.equal(rejected.receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.match(rejected.receipt.error.message, /Only fake is supported/);
});

test("enforces exact start-option capabilities and provider-aware live-view defaults", () => {
  const localCapabilities = {
    ...DEFAULT_FIRECRAWL_CAPABILITIES,
    provider: "local",
    start_options: {
      initial_url: true,
      profile_key: true,
      storage_state: true,
      viewport: true,
      live_view: false,
      network_policy: true,
    },
  };
  const localContext = createProviderContext({ idFactory: ids }, "local");

  const defaults = validateStartSessionInput({}, localContext, {
    provider: "local",
    capabilities: localCapabilities,
  });
  assert.equal(defaults.ok, true);
  assert.equal(defaults.input.live_view, false);

  const unsupported = validateStartSessionInput(
    { live_view: true },
    localContext,
    { provider: "local", capabilities: localCapabilities },
  );
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(unsupported.receipt.provider, "local");

  const explicitFalse = validateStartSessionInput(
    { live_view: false },
    localContext,
    { provider: "local", capabilities: localCapabilities },
  );
  assert.equal(explicitFalse.ok, true);

  const firecrawlUrl = validateStartSessionInput(
    { url: "https://example.test" },
    createProviderContext({}, "firecrawl"),
    firecrawlOptions,
  );
  assert.equal(firecrawlUrl.ok, false);
  assert.equal(firecrawlUrl.receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
});

test("network policy is normalized and unsupported providers fail before dispatch", () => {
  const policy = {
    allowed_hosts: ["golf.example"],
    allow_private_networks: false,
  };
  const localCapabilities = {
    ...DEFAULT_FIRECRAWL_CAPABILITIES,
    provider: "local",
    start_options: {
      ...DEFAULT_FIRECRAWL_CAPABILITIES.start_options,
      initial_url: true,
      live_view: false,
      network_policy: true,
    },
  };
  const accepted = validateStartSessionInput(
    { network_policy: policy },
    {},
    { provider: "local", capabilities: localCapabilities },
  );
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.input.network_policy, policy);

  const rejected = validateStartSessionInput(
    { network_policy: policy },
    {},
    firecrawlOptions,
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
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

test("validates typed screenshot options without changing the legacy command", () => {
  const legacy = validateRunCommandInput({
    session_id: "bsn_123",
    command: ["screenshot"],
  });
  assert.equal(legacy.ok, true);
  assert.equal(Object.hasOwn(legacy.input, "screenshot"), false);

  const typed = validateRunCommandInput({
    session_id: "bsn_123",
    command: ["screenshot"],
    screenshot: {
      detail: "low",
      full_page: true,
      format: "jpeg",
      quality: 60,
    },
  });
  assert.equal(typed.ok, true);
  assert.deepEqual(typed.input.screenshot, {
    detail: "low",
    target: null,
    region: null,
    full_page: true,
    format: "jpeg",
    quality: 60,
    annotate: false,
  });

  const invalid = validateRunCommandInput({
    session_id: "bsn_123",
    command: ["click", "@e1"],
    screenshot: { detail: "low" },
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.receipt.label, LABEL.VALIDATION_FAILED);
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

test("validates progressive page_map structure and semantic drill-down inputs", () => {
  const structure = validatePageMapInput({
    session_id: "bsn_123",
    detail: "structure",
    max_structure: 999,
  });
  assert.equal(structure.ok, true);
  assert.equal(structure.input.detail, "structure");
  assert.equal(structure.input.max_structure, 200);

  const scoped = validatePageMapInput({
    session_id: "bsn_123",
    within: {
      role: "region",
      name: "Available tee times",
      exact: true,
      occurrence: 2,
    },
  });
  assert.equal(scoped.ok, true);
  assert.deepEqual(scoped.input.within, {
    role: "region",
    name: "Available tee times",
    exact: true,
    occurrence: 2,
  });

  for (const input of [
    { session_id: "bsn_123", detail: "everything" },
    { session_id: "bsn_123", within: { role: "button", name: "Save" } },
    { session_id: "bsn_123", within: { role: "region", selector: "#secret" } },
    { session_id: "bsn_123", within: { role: "region", occurrence: 0 } },
  ]) {
    const rejected = validatePageMapInput(input);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.receipt.label, LABEL.VALIDATION_FAILED);
  }

  const highOccurrence = validatePageMapInput({
    session_id: "bsn_123",
    within: { role: "region", occurrence: 200 },
  });
  assert.equal(highOccurrence.ok, true);
});
