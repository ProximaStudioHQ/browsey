import assert from "node:assert/strict";
import test from "node:test";

import { BrowseyClient } from "../../src/browsey.mjs";
import { getStartRuntimeContext } from "../../src/core/provider-context.mjs";
import { createReceipt } from "../../src/core/receipts.mjs";

const CAPTURE_ID = "bcp_0123456789abcdef";

function capabilities() {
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

function adapter() {
  const calls = [];
  return {
    name: "fake",
    calls,
    capabilities,
    async start_session(input, context) {
      calls.push({ operation: "start_session", input, context });
      const sessionId = getStartRuntimeContext(context).session_id;
      return createReceipt({
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: sessionId,
        session: {
          session_id: sessionId,
          provider: "fake",
          status: "running",
          current_url: input.url ?? null,
          live_view_url: null,
          capabilities: capabilities(),
        },
      }, context);
    },
    async run_prompt(input, context) {
      calls.push({ operation: "run_prompt", input, context });
      return createReceipt({
        ok: true,
        operation: "run_prompt",
        provider: "fake",
        session_id: input.session_id,
      }, context);
    },
    async run_command(input, context) {
      calls.push({ operation: "run_command", input, context });
      return createReceipt({
        ok: true,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        output: { stdout: "" },
      }, context);
    },
    async page_map(input, context) {
      calls.push({ operation: "page_map", input, context });
      return createReceipt({
        ok: true,
        operation: "page_map",
        provider: "fake",
        session_id: input.session_id,
        page_map: {
          source: "fake",
          scope: "viewport",
          url: "https://example.test/",
          text: "",
          text_truncated: false,
          content: [],
          content_count: 0,
          max_content_items: 100,
          content_truncated: false,
          content_complete: true,
          elements: [],
          element_count: 0,
          raw_element_count: 0,
          max_elements: 100,
          truncated: false,
        },
      }, context);
    },
    async stop_session(input, context) {
      calls.push({ operation: "stop_session", input, context });
      return createReceipt({
        ok: true,
        operation: "stop_session",
        provider: "fake",
        session_id: input.session_id,
        status: "stopped",
      }, context);
    },
  };
}

function captureStore(overrides = {}) {
  const calls = [];
  return {
    calls,
    async reserve(captureId, input) {
      calls.push(["reserve", captureId, input]);
      if (overrides.reserveError) throw overrides.reserveError;
      return { sequence: calls.filter(([kind]) => kind === "reserve").length };
    },
    async complete(captureId, sequence, record) {
      calls.push(["complete", captureId, sequence, record]);
      if (overrides.completeError) throw overrides.completeError;
      return record;
    },
  };
}

test("capture context reserves before dispatch, persists after dispatch, and never reaches the provider", async () => {
  const provider = adapter();
  const store = captureStore();
  const client = new BrowseyClient(provider, { captureStore: store });

  const receipt = await client.start_session(
    { url: "https://example.test/" },
    {
      capture_id: CAPTURE_ID,
      trace: false,
      idFactory: () => "fixed-identifier",
    },
  );

  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.capture, {
    ok: true,
    capture_id: CAPTURE_ID,
    sequence: 1,
  });
  assert.equal(store.calls[0][0], "reserve");
  assert.equal(store.calls[1][0], "complete");
  assert.equal(provider.calls.length, 1);
  assert.equal(Object.hasOwn(provider.calls[0].context, "capture_id"), false);
  assert.equal(store.calls[1][3].operation, "start_session");
  assert.equal(store.calls[1][3].candidate.url, "https://example.test/");
});

test("capture reservation failure prevents provider dispatch", async () => {
  const provider = adapter();
  const error = Object.assign(new Error("closed"), { code: "capture_finalized" });
  const client = new BrowseyClient(provider, {
    captureStore: captureStore({ reserveError: error }),
  });

  const receipt = await client.start_session({}, {
    capture_id: CAPTURE_ID,
    trace: false,
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, "task_failed");
  assert.deepEqual(receipt.capture, {
    ok: false,
    label: "capture_failed",
    capture_id: CAPTURE_ID,
    phase: "reserve",
    error: {
      code: "capture_finalized",
      message: "Browsey could not persist the operation in the requested capture.",
    },
  });
  assert.equal(provider.calls.length, 0);
});

test("capture completion failure preserves provider truth and reports the nested failure", async () => {
  const provider = adapter();
  const error = Object.assign(new Error("disk full"), { code: "capture_write_failed" });
  const client = new BrowseyClient(provider, {
    captureStore: captureStore({ completeError: error }),
  });

  const receipt = await client.start_session({}, {
    capture_id: CAPTURE_ID,
    trace: false,
    idFactory: () => "fixed-identifier",
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.capture.ok, false);
  assert.equal(receipt.capture.phase, "complete");
  assert.equal(receipt.capture.sequence, 1);
  assert.equal(receipt.capture.error.code, "capture_write_failed");
  assert.equal(provider.calls.length, 1);
});
