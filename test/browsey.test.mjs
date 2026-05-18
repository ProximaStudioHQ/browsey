import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../src/core/labels.mjs";
import { createBrowsey } from "browsey";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

function createFakeAdapter() {
  const calls = [];
  const adapter = {
    calls,
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input) {
      calls.push(["start_session", input]);
      return { ok: true, operation: "start_session", input };
    },
    async run_prompt(input) {
      calls.push(["run_prompt", input]);
      return { ok: true, operation: "run_prompt", input };
    },
    async run_command(input) {
      calls.push(["run_command", input]);
      return { ok: true, operation: "run_command", input };
    },
    async page_map(input) {
      calls.push(["page_map", input]);
      return { ok: true, operation: "page_map", input };
    },
    async stop_session(input) {
      calls.push(["stop_session", input]);
      return { ok: true, operation: "stop_session", input };
    },
  };
  return adapter;
}

test("createBrowsey exposes a stable provider-backed operation surface", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });

  assert.deepEqual(browsey.capabilities(), { provider: "fake" });

  await browsey.start_session({ live_view: false, metadata: { task: "smoke" } });
  await browsey.run_prompt({
    session_id: "bsn_1",
    prompt: "Summarize this page",
  });
  await browsey.run_command({
    session_id: "bsn_1",
    command: "click",
    target: "Save",
  });
  await browsey.stop_session({ session_id: "bsn_1" });

  assert.deepEqual(adapter.calls, [
    [
      "start_session",
      {
        provider: "firecrawl",
        url: null,
        profile_key: null,
        viewport: { width: 1440, height: 1024 },
        live_view: false,
        timeout_ms: 60000,
        metadata: { task: "smoke" },
      },
    ],
    [
      "run_prompt",
      {
        session_id: "bsn_1",
        prompt: "Summarize this page",
        url: null,
        max_steps: 10,
        timeout_ms: 120000,
        evidence: {},
        metadata: {},
      },
    ],
    [
      "run_command",
      {
        session_id: "bsn_1",
        command: "click",
        target: "Save",
        value: null,
        url: null,
        postcondition: { kind: "none" },
        timeout_ms: 30000,
        metadata: {},
      },
    ],
    [
      "stop_session",
      {
        session_id: "bsn_1",
        reason: "done",
        timeout_ms: 30000,
      },
    ],
  ]);
});

test("createBrowsey validates public input before provider calls", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_command(null, { idFactory: ids() });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_command");
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(receipt.action_id, "act_fixed1");
  assert.deepEqual(adapter.calls, []);
});

test("createBrowsey rejects unsupported public providers before provider calls", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.start_session({ provider: "steel" });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.deepEqual(adapter.calls, []);
});

test("run_command page_map routes through the page_map helper after normalization", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_command({
    session_id: "bsn_1",
    command: " page_map ",
    max_elements: 2,
    include_selectors: false,
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "page_map");
  assert.deepEqual(adapter.calls, [
    [
      "page_map",
      {
        session_id: "bsn_1",
        scope: "viewport",
        include_bounds: true,
        include_selectors: false,
        max_elements: 2,
        timeout_ms: 15000,
      },
    ],
  ]);
});

test("package exports expose Browsey's public entrypoints", async () => {
  const root = await import("browsey");
  const core = await import("browsey/core");
  const providers = await import("browsey/providers");

  assert.equal(typeof root.createBrowsey, "function");
  assert.equal(typeof core.validateRunCommandInput, "function");
  assert.equal(typeof providers.firecrawl.createFirecrawlAdapter, "function");
});
