import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { getInternalActionContext } from "../src/actions/internal-context.mjs";
import { createFileBatchLedgerStore } from "../src/batches/ledger-store.mjs";
import { createBrowsey } from "../src/browsey.mjs";
import { createReceipt } from "../src/core/receipts.mjs";

function plan(overrides = {}) {
  return {
    schema_version: 1,
    batch_id: "verify-visible-items",
    run_key: "fixture-run",
    entry_guards: [],
    collection: {
      container_selector: "[data-item]",
      key: {
        selector: "[data-key]",
        source: "attribute",
        attribute: "data-key",
      },
    },
    steps: [{
      id: "mark",
      action: "click",
      target: { scope: "item", selector: "button.mark" },
      proof: {
        kind: "visible",
        target: { scope: "item", selector: ".marked" },
      },
    }],
    policy: {
      max_items: 10,
      max_failures: 1,
      between_items_ms: { min: 0, max: 0 },
      settle_ms: 0,
      click_strategy: "direct",
    },
    ...overrides,
  };
}

function nativeCapabilities() {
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
  };
}

function createBatchAdapter({ items = ["private-item-key"] } = {}) {
  const calls = [];
  let evalCalls = 0;
  const adapter = {
    name: "fake",
    calls,
    capabilities: nativeCapabilities,
    async start_session() {
      throw new Error("not used");
    },
    async run_prompt() {
      throw new Error("not used");
    },
    async run_command(input, context) {
      calls.push({ operation: "run_command", input, context });
      evalCalls += 1;
      const value = evalCalls === 1
        ? { ok: true, items: items.map((key) => ({ key })), truncated: false }
        : {
            ok: true,
            dispatched: true,
            label: null,
            proofs: [{ step_id: "mark", kind: "visible", ok: true }],
          };
      return createReceipt({
        operation: "run_command",
        ok: true,
        session_id: input.session_id,
        provider: "fake",
        output: {
          stdout: JSON.stringify(value),
          stderr: "",
          result: null,
          exit_code: 0,
          killed: false,
        },
      }, context);
    },
    async page_map() {
      throw new Error("not used");
    },
    async stop_session() {
      throw new Error("not used");
    },
    async observe_action_state(input, context) {
      calls.push({ operation: "observe_action_state", input, context });
      return {
        ok: true,
        state: {
          url: "https://example.test/items",
          url_observed: true,
          text: "",
          text_observed: true,
          text_truncated: false,
          content: [],
          content_complete: true,
          elements: [],
          enumeration_complete: true,
        },
      };
    },
  };
  return adapter;
}

async function ledgerStore() {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-client-batch-"));
  return createFileBatchLedgerStore({ root });
}

test("run_batch executes the fixed helper behind one derived client operation", async () => {
  const adapter = createBatchAdapter();
  const store = await ledgerStore();
  const browsey = createBrowsey({
    adapter,
    batchHelpers: true,
    batchLedgerStore: store,
    batchDelay: async () => {},
  });

  const result = await browsey.run_batch(
    { session_id: "bsn_fixture", plan: plan() },
    { trace: false, idFactory: () => "fixed" },
  );

  assert.equal(result.ok, true);
  assert.equal(result.operation, "run_batch");
  assert.equal(
    result.summary.confirmed,
    1,
    JSON.stringify({
      result,
      commands: adapter.calls.map((call) => call.input?.command),
    }),
  );
  assert.equal(result.summary.uncertain, 0);
  assert.match(result.ledger_id, /^bld_[a-f0-9]{32}$/);
  assert.match(result.items[0].item_id, /^bit_[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(result), /private-item-key/);

  const commands = adapter.calls.filter(({ operation }) => operation === "run_command");
  assert.equal(commands.length, 2);
  assert.ok(commands.every(({ input }) => input.command[0] === "eval"));
  assert.equal(getInternalActionContext(commands[0].context).mode, "observation");
  assert.equal(getInternalActionContext(commands[1].context).mode, "dispatch");
  assert.deepEqual(getInternalActionContext(commands[1].context).trace_command, [
    "eval",
    "[browsey-batch-helper]",
  ]);
});

test("batch_status returns a bounded public ledger without raw stable keys", async () => {
  const adapter = createBatchAdapter();
  const store = await ledgerStore();
  const browsey = createBrowsey({
    adapter,
    batchHelpers: true,
    batchLedgerStore: store,
  });
  const run = await browsey.run_batch(
    { session_id: "bsn_fixture", plan: plan() },
    { trace: false, idFactory: () => "fixed" },
  );

  const status = await browsey.batch_status({ ledger_id: run.ledger_id });

  assert.equal(status.ok, true);
  assert.equal(status.operation, "batch_status");
  assert.equal(status.ledger.ledger_id, run.ledger_id);
  assert.equal(status.ledger.run_key, undefined);
  assert.doesNotMatch(JSON.stringify(status), /private-item-key|fixture-run/);
});

test("run_batch fails closed when the provider lacks the derived batch capability", async () => {
  const adapter = createBatchAdapter();
  adapter.capabilities = () => ({
    ...nativeCapabilities(),
    command: false,
    page_map: false,
  });
  delete adapter.observe_action_state;
  const browsey = createBrowsey({
    adapter,
    batchHelpers: true,
    batchLedgerStore: await ledgerStore(),
  });

  const result = await browsey.run_batch(
    { session_id: "bsn_fixture", plan: plan() },
    { trace: false },
  );

  assert.equal(result.ok, false);
  assert.equal(result.label, "unsupported_capability");
  assert.equal(adapter.calls.length, 0);
});

test("run_batch rejects malformed input before creating a ledger or calling the provider", async () => {
  const adapter = createBatchAdapter();
  const browsey = createBrowsey({
    adapter,
    batchHelpers: true,
    batchLedgerStore: await ledgerStore(),
  });
  const result = await browsey.run_batch(
    { session_id: "bsn_fixture", plan: { ...plan(), extra: true } },
    { trace: false },
  );

  assert.equal(result.ok, false);
  assert.equal(result.label, "validation_failed");
  assert.equal(adapter.calls.length, 0);
});

test("paced_pointer remains click semantics with target recheck and required proof", async () => {
  const calls = [];
  const adapter = createBatchAdapter();
  adapter.calls = calls;
  adapter.run_command = async (input, context) => {
    calls.push({ operation: "run_command", input, context });
    let value = { ok: true };
    if (input.command[0] === "eval") {
      const source = Buffer.from(input.command[2], "base64").toString("utf8");
      if (source.includes('"max_items"')) {
        value = { ok: true, items: [{ key: "pointer-item" }], truncated: false };
      } else if (source.includes("viewport")) {
        value = {
          ok: true,
          bounds: { x: 100, y: 80, width: 40, height: 20 },
          viewport: { width: 800, height: 600 },
        };
      } else if (source.includes("proof:{step_id")) {
        value = {
          ok: true,
          label: null,
          proof: { step_id: "mark", kind: "visible", ok: true },
        };
      }
    }
    return createReceipt({
      operation: "run_command",
      ok: true,
      session_id: input.session_id,
      provider: "fake",
      output: {
        stdout: JSON.stringify(value),
        stderr: "",
        result: null,
        exit_code: 0,
        killed: false,
      },
    }, context);
  };
  const browsey = createBrowsey({
    adapter,
    batchHelpers: true,
    batchLedgerStore: await ledgerStore(),
    batchDelay: async () => {},
    batchRandom: () => 0.5,
  });
  const pointerPlan = plan({
    policy: {
      ...plan().policy,
      click_strategy: "paced_pointer",
    },
  });

  const result = await browsey.run_batch(
    { session_id: "bsn_fixture", plan: pointerPlan },
    { trace: false, idFactory: () => "pointer" },
  );

  assert.equal(result.ok, true);
  assert.equal(
    result.summary.confirmed,
    1,
    JSON.stringify({
      result,
      commands: calls.map((call) => call.input?.command),
    }),
  );
  assert.ok(calls.some(({ input }) =>
    input.command[0] === "mouse" && input.command[1] === "down"));
  assert.ok(calls.some(({ input }) =>
    input.command[0] === "mouse" && input.command[1] === "up"));
  assert.deepEqual(
    browsey.capabilities().batch_execution.click_strategies,
    ["direct", "paced_pointer"],
  );
});

test("paced pointer settle cannot overrun the absolute batch deadline", async () => {
  const adapter = createBatchAdapter();
  adapter.run_command = async (input, context) => {
    let value = { ok: true };
    if (input.command[0] === "eval") {
      const source = Buffer.from(input.command[2], "base64").toString("utf8");
      if (source.includes('"max_items"')) {
        value = { ok: true, items: [{ key: "pointer-item" }], truncated: false };
      } else if (source.includes("viewport")) {
        value = {
          ok: true,
          bounds: { x: 100, y: 80, width: 40, height: 20 },
          viewport: { width: 800, height: 600 },
        };
      }
    }
    return createReceipt({
      operation: "run_command",
      ok: true,
      session_id: input.session_id,
      provider: "fake",
      output: {
        stdout: JSON.stringify(value),
        stderr: "",
        result: null,
        exit_code: 0,
        killed: false,
      },
    }, context);
  };
  const browsey = createBrowsey({
    adapter,
    batchHelpers: true,
    batchLedgerStore: await ledgerStore(),
    batchDelay: () => new Promise(() => {}),
    batchRandom: () => 0.5,
    setTimeout: (callback, delay) =>
      globalThis.setTimeout(callback, Math.min(delay, 10)),
    clearTimeout: globalThis.clearTimeout,
  });
  const pointerPlan = plan({
    policy: {
      ...plan().policy,
      click_strategy: "paced_pointer",
      settle_ms: 1,
    },
  });

  const started = Date.now();
  const result = await browsey.run_batch(
    { session_id: "bsn_fixture", plan: pointerPlan, timeout_ms: 2_000 },
    { trace: false, idFactory: () => "pointer-timeout" },
  );

  assert.equal(result.ok, false);
  assert.equal(result.summary.stop_reason, "uncertain");
  assert.equal(result.summary.uncertain, 1);
  assert.ok(Date.now() - started < 500);
});
