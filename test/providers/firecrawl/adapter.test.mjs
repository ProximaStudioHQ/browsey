import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import sharp from "sharp";

import { createBrowsey } from "../../../src/browsey.mjs";
import { LABEL } from "../../../src/core/labels.mjs";
import {
  createOperationRuntimeContext,
  createProviderContext,
  createStartRuntimeContext,
  createStopRuntimeContext,
} from "../../../src/core/provider-context.mjs";
import { STATUS } from "../../../src/core/statuses.mjs";
import { ACTIVE_SURFACE_SNAPSHOT_COMMAND } from "../../../src/providers/agent-browser-commands.mjs";
import { createFirecrawlAdapter } from "../../../src/providers/firecrawl/adapter.mjs";
import { createFirecrawlClient } from "../../../src/providers/firecrawl/client.mjs";
import { FirecrawlProviderError } from "../../../src/providers/firecrawl/errors.mjs";

const API_KEY = "fc_test_secret";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

function createJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    async json() {
      return body;
    },
  };
}

function createBadJsonResponse(status) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      throw new Error("not json");
    },
  };
}

function createNoContentResponse() {
  return {
    ok: true,
    status: 204,
    async json() {
      throw new Error("no content");
    },
  };
}

function createFetch(responses = []) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? createJsonResponse(200, {});
  };
  fetch.calls = calls;
  return fetch;
}

function createTraceStore() {
  const writes = [];
  return {
    writes,
    store: {
      async appendTraceEvent(traceId, event) {
        writes.push({ traceId, event });
      },
    },
  };
}

function strictRejectingTraceContext(rejectedType) {
  return {
    trace_id: "trc_strict_rejection",
    action_id: "act_strict_rejection",
    trace: { strict: true },
    artifact_store: {
      async appendTraceEvent(_traceId, event) {
        if (event.type === rejectedType) {
          throw new Error("synthetic strict trace rejection");
        }
      },
    },
  };
}

function strictAlwaysRejectingTraceContext() {
  return {
    idFactory: ids(),
    trace: { strict: true },
    artifact_store: {
      async appendTraceEvent() {
        throw new Error("synthetic strict trace rejection");
      },
    },
  };
}

test("start_session posts to Firecrawl Browser Sandbox with explicit lifecycle fields", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      liveViewUrl: "https://live.firecrawl.test/view",
      interactiveLiveViewUrl: "https://live.firecrawl.test/interactive",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });

  const receipt = await adapter.start_session(
    {
      live_view: true,
      profile_key: "buyer-account",
      metadata: { ignored_by_provider: true },
    },
    { idFactory: ids() },
  );

  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, "https://api.firecrawl.test/v2/browser");
  assert.equal(fetch.calls[0].init.method, "POST");
  assert.deepEqual(fetch.calls[0].init.headers, {
    authorization: "Bearer fc_test_secret",
    "content-type": "application/json",
  });
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), {
    ttl: 600,
    activityTtl: 300,
    streamWebView: true,
    profile: {
      name: "buyer-account",
      saveChanges: true,
    },
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "start_session");
  assert.equal(receipt.session_id, "bsn_fixed1");
  assert.deepEqual(receipt.session, {
    session_id: "bsn_fixed1",
    provider: "firecrawl",
    status: "running",
    current_url: null,
    live_view_url: "https://live.firecrawl.test/interactive",
    capabilities: adapter.capabilities(),
  });
  assertNoProviderSecrets(receipt);
});

test("start_session records redacted provider call traces", async () => {
  const trace = createTraceStore();
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      liveViewUrl: "https://live.firecrawl.test/view",
      interactiveLiveViewUrl: "https://live.firecrawl.test/interactive",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });

  const receipt = await adapter.start_session(
    { live_view: true, profile_key: "buyer-account" },
    {
      trace_id: "trc_provider",
      action_id: "act_provider",
      artifact_store: trace.store,
      idFactory: ids(),
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(trace.writes.length, 1);
  assert.equal(trace.writes[0].traceId, "trc_provider");
  assert.equal(trace.writes[0].event.type, "provider.call");
  assert.equal(trace.writes[0].event.operation, "start_session");
  assert.equal(trace.writes[0].event.provider, "firecrawl");
  assert.equal(trace.writes[0].event.ok, true);
  assert.deepEqual(trace.writes[0].event.input, {
    provider_operation: "browser.create",
    method: "POST",
    request: {
      live_view: true,
      has_profile: true,
      timeout_ms: null,
    },
    response: {
      has_cdp_url: true,
      has_live_view_url: true,
      has_interactive_live_view_url: true,
      has_expires_at: true,
    },
  });
  assertNoProviderSecrets(trace.writes);
});

test("start_session records redacted provider error traces", async () => {
  const trace = createTraceStore();
  const fetch = createFetch([
    createJsonResponse(500, { error: "server exploded", token: "fc_test_secret" }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const receipt = await adapter.start_session(
    {},
    {
      trace_id: "trc_provider_error",
      action_id: "act_provider_error",
      artifact_store: trace.store,
    },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
  assert.equal(trace.writes.length, 1);
  assert.equal(trace.writes[0].event.type, "provider.error");
  assert.equal(trace.writes[0].event.operation, "start_session");
  assert.equal(trace.writes[0].event.label, LABEL.PROVIDER_FAILED);
  assert.deepEqual(trace.writes[0].event.input, {
    provider_operation: "browser.create",
    method: "POST",
    request: {
      live_view: null,
      has_profile: false,
      timeout_ms: null,
    },
    error: {
      label: LABEL.PROVIDER_FAILED,
      status: 500,
      has_retry_hint: true,
    },
  });
  assertNoProviderSecrets(trace.writes);
  assert.doesNotMatch(JSON.stringify(trace.writes), /server exploded/);
});

test("run_command records provider execution traces without provider secrets", async () => {
  const trace = createTraceStore();
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: "filled password",
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const context = {
    trace_id: "trc_execute",
    action_id: "act_execute",
    artifact_store: trace.store,
    idFactory: ids(),
  };
  const start = await adapter.start_session({}, context);

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["fill", "@e3", "secret"],
      timeout_ms: 120000,
    },
    context,
  );

  assert.equal(receipt.ok, true);
  assert.equal(trace.writes.length, 2);
  assert.deepEqual(
    trace.writes.map((write) => write.event.input.provider_operation),
    ["browser.create", "browser.execute"],
  );
  assert.deepEqual(trace.writes[1].event.input, {
    provider_operation: "browser.execute",
    method: "POST",
    session_id: start.session_id,
    request: {
      command: ["fill", "@e3", "[redacted]"],
      timeout_ms: 120000,
    },
    response: {
      exit_code: 0,
      killed: false,
      stdout_length: 15,
      stderr_length: 0,
      has_result: false,
    },
  });
  assert.doesNotMatch(JSON.stringify(trace.writes), /"secret"/);
  assertNoProviderSecrets(trace.writes);
});

test("failed command execution records a failed provider-call trace", async () => {
  const trace = createTraceStore();
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: "",
      stderr: "execution failed",
      exitCode: 1,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["click", "@e1"] },
    {
      trace_id: "trc_failed_provider_call",
      action_id: "act_failed_provider_call",
      artifact_store: trace.store,
    },
  );

  assert.equal(receipt.label, LABEL.ACTION_FAILED);
  assert.equal(trace.writes.length, 1);
  assert.equal(trace.writes[0].event.type, "provider.call");
  assert.equal(trace.writes[0].event.provider, "firecrawl");
  assert.equal(trace.writes[0].event.ok, false);
  assert.equal(trace.writes[0].event.label, LABEL.ACTION_FAILED);
  assertNoProviderSecrets(trace.writes);
});

test("start_session uses the client-owned Browsey ID and rebinds configured context", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  let context = createProviderContext({ provider: "caller-spoof" }, "steel");
  context = createStartRuntimeContext(context, { session_id: "bsn_client_owned" });

  const receipt = await adapter.start_session({}, context);

  assert.equal(receipt.provider, "firecrawl");
  assert.equal(receipt.session_id, "bsn_client_owned");
  assert.equal(receipt.session.session_id, "bsn_client_owned");
  assert.equal(receipt.session.provider, "firecrawl");
  assert.deepEqual(receipt.session.capabilities, adapter.capabilities());
});

test("Firecrawl forwards operation cancellation to create and cleans acquired starts once", async () => {
  const controller = new AbortController();
  const calls = { create: [], delete: [] };
  const adapter = createFirecrawlAdapter({
    client: {
      async createBrowserSession(input) {
        calls.create.push(input);
        controller.abort();
        return { id: "fc_cancelled" };
      },
      async executeBrowserSession() {
        throw new Error("execute should not run");
      },
      async deleteBrowserSession(id, input) {
        calls.delete.push({ id, input });
        return {};
      },
    },
  });
  const context = createOperationRuntimeContext(
    createStartRuntimeContext({ idFactory: ids() }, { session_id: "bsn_cancelled" }),
    { signal: controller.signal },
  );

  const receipt = await adapter.start_session({}, context);

  assert.equal(receipt.ok, false);
  assert.equal(calls.create[0].signal, controller.signal);
  assert.deepEqual(calls.delete.map((call) => call.id), ["fc_cancelled"]);
  assert.equal(calls.delete[0].input.signal, undefined);
});

test("Firecrawl retains failed-start cleanup ownership for retry without leaking provider errors", async () => {
  const controller = new AbortController();
  let deleteCalls = 0;
  const adapter = createFirecrawlAdapter({
    client: {
      async createBrowserSession() {
        controller.abort();
        return { id: "fc_cleanup_owned" };
      },
      async executeBrowserSession() {
        throw new Error("execute should not run");
      },
      async deleteBrowserSession(id) {
        deleteCalls += 1;
        assert.equal(id, "fc_cleanup_owned");
        if (deleteCalls === 1) throw new Error("PRIVATE_DELETE_TOKEN");
        return {};
      },
    },
  });
  const context = createOperationRuntimeContext(
    createStartRuntimeContext({ idFactory: ids() }, { session_id: "bsn_cleanup_owned" }),
    { signal: controller.signal },
  );

  const started = await adapter.start_session({}, context);

  assert.equal(started.ok, false);
  assert.equal(started.label, LABEL.CLEANUP_FAILED);
  assert.equal(started.session_id, "bsn_cleanup_owned");
  assert.equal(JSON.stringify(started).includes("PRIVATE_DELETE_TOKEN"), false);

  const gated = await adapter.run_command({
    session_id: started.session_id,
    command: ["snapshot"],
  });
  assert.equal(gated.label, LABEL.SESSION_EXPIRED);

  const stopped = await adapter.stop_session({ session_id: started.session_id });
  assert.equal(stopped.ok, true);
  assert.equal(deleteCalls, 2, "stop retries the retained provider delete handle");
});

test("strict final tracing cannot hide a Firecrawl failed-start cleanup handle", async () => {
  const controller = new AbortController();
  let deleteCalls = 0;
  const browsey = createBrowsey({
    adapter: createFirecrawlAdapter({
      client: {
        async createBrowserSession() {
          controller.abort();
          return { id: "fc_strict_cleanup" };
        },
        async executeBrowserSession() {
          throw new Error("execute should not run");
        },
        async deleteBrowserSession(id) {
          deleteCalls += 1;
          assert.equal(id, "fc_strict_cleanup");
          if (deleteCalls === 1) throw new Error("PRIVATE_STRICT_DELETE_TOKEN");
          return {};
        },
      },
    }),
  });

  const started = await browsey.start_session({}, {
    ...strictAlwaysRejectingTraceContext(),
    signal: controller.signal,
  });

  assert.equal(started.ok, false);
  assert.equal(started.label, LABEL.CLEANUP_FAILED);
  assert.equal(JSON.stringify(started).includes("PRIVATE_STRICT_DELETE_TOKEN"), false);
  const stopped = await browsey.stop_session(
    { session_id: started.session_id },
    { trace: false },
  );
  assert.equal(stopped.ok, true);
  assert.equal(deleteCalls, 2);
});

test("Firecrawl forwards operation cancellation to browser execution", async () => {
  const controller = new AbortController();
  let executeInput;
  const adapter = createFirecrawlAdapter({
    client: {
      async createBrowserSession() {
        return { id: "fc_active" };
      },
      async executeBrowserSession(_id, input) {
        executeInput = input;
        return { success: true, stdout: "", stderr: "", exitCode: 0 };
      },
      async deleteBrowserSession() {
        return {};
      },
    },
  });
  const started = await adapter.start_session({}, createStartRuntimeContext(
    { idFactory: ids() },
    { session_id: "bsn_active" },
  ));
  const context = createOperationRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
  });

  await adapter.run_command({
    session_id: started.session_id,
    command: ["click", "@e1"],
  }, context);

  assert.equal(executeInput.signal, controller.signal);
});

test("strict start-trace rejection returns owned lifecycle for cleanup", async () => {
  let createCalls = 0;
  let deleteCalls = 0;
  const client = {
    async createBrowserSession() {
      createCalls += 1;
      return { id: "fc_raw_session" };
    },
    async executeBrowserSession() {
      throw new Error("execute should not run");
    },
    async deleteBrowserSession(rawSessionId) {
      deleteCalls += 1;
      assert.equal(rawSessionId, "fc_raw_session");
      return {};
    },
  };
  const adapter = createFirecrawlAdapter({ client });
  const context = createStartRuntimeContext(
    strictRejectingTraceContext("provider.call"),
    { session_id: "bsn_strict_start" },
  );

  const started = await adapter.start_session({}, context);
  assert.equal(started.ok, true);
  assert.equal(started.session_id, "bsn_strict_start");
  assert.equal(createCalls, 1);

  const stopped = await adapter.stop_session({ session_id: "bsn_strict_start" });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status, STATUS.STOPPED);
  assert.equal(deleteCalls, 1, "strict tracing must not orphan confirmed creation");
});

test("public strict rejecting trace returns the created session ID for exact cleanup", async () => {
  let createCalls = 0;
  let deleteCalls = 0;
  const adapter = createFirecrawlAdapter({
    client: {
      async createBrowserSession() {
        createCalls += 1;
        return { id: "fc_raw_session" };
      },
      async executeBrowserSession() {
        throw new Error("execute should not run");
      },
      async deleteBrowserSession(rawSessionId) {
        deleteCalls += 1;
        assert.equal(rawSessionId, "fc_raw_session");
        return {};
      },
    },
  });
  const browsey = createBrowsey({ adapter });

  const started = await browsey.start_session({}, strictAlwaysRejectingTraceContext());
  assert.equal(started.ok, true);
  assert.match(started.session_id, /^bsn_[a-z0-9]+$/);
  assert.equal(createCalls, 1);

  const stopped = await browsey.stop_session(
    { session_id: started.session_id },
    { trace: false },
  );
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status, STATUS.STOPPED);
  assert.equal(deleteCalls, 1);

  await browsey.stop_session(
    { session_id: started.session_id },
    { trace: false },
  );
  assert.equal(deleteCalls, 1, "returned ID must clean up the created session exactly once");
});

test("start_session rejects initial navigation and viewport until command support lands", async () => {
  const fetch = createFetch([]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const initialUrl = await adapter.start_session({ url: "https://example.com/" });
  const viewport = await adapter.start_session({
    viewport: { width: 1440, height: 1024 },
  });

  assert.equal(fetch.calls.length, 0);
  assert.equal(initialUrl.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(viewport.label, LABEL.UNSUPPORTED_CAPABILITY);
  assertNoProviderSecrets(initialUrl);
  assertNoProviderSecrets(viewport);
});

test("start_session rejects storage_state as unsupported (use the local provider)", async () => {
  const fetch = createFetch([]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const receipt = await adapter.start_session({ storage_state: "./fixtures/auth.storage.json" });

  assert.equal(fetch.calls.length, 0, "no provider call for an unsupported option");
  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(receipt.provider, "firecrawl");
  assertNoProviderSecrets(receipt);
});

test("start_session can disable live view and profile saveChanges from input", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  await adapter.start_session({
    live_view: false,
    profile_key: "readonly-profile",
    profile_save_changes: false,
  });

  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), {
    ttl: 600,
    activityTtl: 300,
    streamWebView: false,
    profile: {
      name: "readonly-profile",
      saveChanges: false,
    },
  });
});

test("start_session maps non-json HTTP errors by status without leaking bodies", async () => {
  const fetch = createFetch([createBadJsonResponse(401)]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const receipt = await adapter.start_session({});

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.AUTH_REQUIRED);
  assertNoProviderSecrets(receipt);
});

test("stop_session deletes the raw Firecrawl session and returns a provider-neutral stopped receipt", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
    createNoContentResponse(),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const stopped = await adapter.stop_session(
    { session_id: start.session_id },
    { idFactory: ids() },
  );

  assert.equal(fetch.calls[1].url, "https://api.firecrawl.test/v2/browser/fc_raw_session");
  assert.equal(fetch.calls[1].init.method, "DELETE");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status, STATUS.STOPPED);
  assert.equal(stopped.label, LABEL.TASK_SUCCEEDED);
  assert.equal(stopped.session_id, "bsn_fixed1");
  assertNoProviderSecrets(stopped);
});

test("stop_session is deterministic for already stopped or unknown Browsey sessions", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
    createJsonResponse(200, { success: true }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  await adapter.stop_session({ session_id: start.session_id });
  const alreadyStopped = await adapter.stop_session({ session_id: start.session_id });
  const unknown = await adapter.stop_session({ session_id: "bsn_missing" });

  assert.equal(fetch.calls.length, 2);
  assert.equal(alreadyStopped.ok, true);
  assert.equal(alreadyStopped.status, STATUS.STOPPED);
  assert.equal(alreadyStopped.session_id, start.session_id);
  assert.equal(unknown.ok, true);
  assert.equal(unknown.status, STATUS.STOPPED);
  assert.equal(unknown.session_id, "bsn_missing");
  assertNoProviderSecrets(alreadyStopped);
  assertNoProviderSecrets(unknown);
});

test("stop_session keeps generic delete failure retryable and gates non-stop work", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(500, { error: "delete failed" }),
    createNoContentResponse(),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const failed = await adapter.stop_session({ session_id: start.session_id });
  assert.equal(failed.ok, false);
  assert.equal(failed.label, LABEL.PROVIDER_FAILED);
  assert.equal(failed.provider, "firecrawl");

  const gated = await adapter.run_command({
    session_id: start.session_id,
    command: ["snapshot"],
  });
  assert.equal(gated.label, LABEL.SESSION_EXPIRED);
  assert.equal(fetch.calls.length, 2, "cleanup_failed must gate provider work");

  const retried = await adapter.stop_session({ session_id: start.session_id });
  assert.equal(retried.ok, true);
  assert.equal(retried.status, STATUS.STOPPED);
  assert.equal(retried.provider, "firecrawl");
  assert.equal(fetch.calls.length, 3, "later stop retries the retained delete handle once");

  const idempotent = await adapter.stop_session({ session_id: start.session_id });
  assert.equal(idempotent.ok, true);
  assert.equal(fetch.calls.length, 3);
});

test("Firecrawl client propagates an external abort signal into delete", async () => {
  let requestSignal = null;
  const fetch = async (_url, init) => new Promise((_resolve, reject) => {
    requestSignal = init.signal;
    init.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  });
  const client = createFirecrawlClient({ apiKey: API_KEY, fetch });
  const controller = new AbortController();
  const pending = client.deleteBrowserSession("fc_raw_session", {
    timeout_ms: 25,
    signal: controller.signal,
  });

  await Promise.resolve();
  assert.equal(requestSignal?.aborted, false);
  controller.abort();
  await Promise.resolve();
  assert.equal(requestSignal?.aborted, true, "external abort reaches the active fetch immediately");
  await assert.rejects(pending, (error) => error?.name === "AbortError");
});

test("stop_session forwards abort, quiesces, and retains cleanup for retry", async () => {
  let deleteCalls = 0;
  let firstSettled = false;
  const client = {
    async createBrowserSession() {
      return { id: "fc_raw_session" };
    },
    async executeBrowserSession() {
      throw new Error("execute should not run");
    },
    async deleteBrowserSession(_rawSessionId, input) {
      deleteCalls += 1;
      if (deleteCalls > 1) return {};
      return new Promise((_resolve, reject) => {
        input.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          firstSettled = true;
          reject(error);
        }, { once: true });
      });
    },
  };
  const adapter = createFirecrawlAdapter({ client });
  const start = await adapter.start_session({}, { idFactory: ids() });
  const controller = new AbortController();
  const stopContext = createStopRuntimeContext({}, {
    signal: controller.signal,
    deadline_at: Date.now() + 1000,
  });

  const pending = adapter.stop_session({ session_id: start.session_id }, stopContext);
  await Promise.resolve();
  const closing = await adapter.page_map({ session_id: start.session_id });
  assert.equal(closing.label, LABEL.SESSION_EXPIRED);
  assert.equal(deleteCalls, 1, "closing state gates non-stop provider work");
  controller.abort();
  const timedOut = await pending;

  assert.equal(firstSettled, true, "stop waits for aborted delete to settle");
  assert.equal(timedOut.label, LABEL.TIMEOUT);
  assert.equal(deleteCalls, 1);

  const gated = await adapter.page_map({ session_id: start.session_id });
  assert.equal(gated.label, LABEL.SESSION_EXPIRED);
  assert.equal(deleteCalls, 1);

  const retried = await adapter.stop_session({ session_id: start.session_id });
  assert.equal(retried.ok, true);
  assert.equal(deleteCalls, 2);
});

test("pre-aborted stop starts zero provider calls and remains retryable", async () => {
  let deleteCalls = 0;
  const client = {
    async createBrowserSession() {
      return { id: "fc_raw_session" };
    },
    async executeBrowserSession() {
      throw new Error("execute should not run");
    },
    async deleteBrowserSession() {
      deleteCalls += 1;
      return {};
    },
  };
  const adapter = createFirecrawlAdapter({ client });
  const start = await adapter.start_session({}, { idFactory: ids() });
  const controller = new AbortController();
  controller.abort();
  const context = createStopRuntimeContext({}, {
    signal: controller.signal,
    deadline_at: Date.now() - 1,
  });

  const timedOut = await adapter.stop_session({ session_id: start.session_id }, context);
  assert.equal(timedOut.label, LABEL.TIMEOUT);
  assert.equal(deleteCalls, 0);

  const retried = await adapter.stop_session({ session_id: start.session_id });
  assert.equal(retried.ok, true);
  assert.equal(deleteCalls, 1);
});

test("successful delete remains stopped when strict success-trace persistence rejects", async () => {
  let deleteCalls = 0;
  const client = {
    async createBrowserSession() {
      return { id: "fc_raw_session" };
    },
    async executeBrowserSession() {
      throw new Error("execute should not run");
    },
    async deleteBrowserSession() {
      deleteCalls += 1;
      return {};
    },
  };
  const adapter = createFirecrawlAdapter({ client });
  const start = await adapter.start_session({}, { idFactory: ids() });

  await assert.rejects(
    adapter.stop_session(
      { session_id: start.session_id },
      strictRejectingTraceContext("provider.call"),
    ),
    /synthetic strict trace rejection/,
  );
  assert.equal(deleteCalls, 1);

  const stopped = await adapter.stop_session({ session_id: start.session_id });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status, STATUS.STOPPED);
  assert.equal(deleteCalls, 1, "confirmed delete must never be repeated by diagnostics");
});

test("generic delete failure remains cleanup_failed when strict error-trace persistence rejects", async () => {
  let deleteCalls = 0;
  let executeCalls = 0;
  const client = {
    async createBrowserSession() {
      return { id: "fc_raw_session" };
    },
    async executeBrowserSession() {
      executeCalls += 1;
      return {};
    },
    async deleteBrowserSession() {
      deleteCalls += 1;
      if (deleteCalls === 1) throw new Error("synthetic delete failure");
      return {};
    },
  };
  const adapter = createFirecrawlAdapter({ client });
  const start = await adapter.start_session({}, { idFactory: ids() });

  await assert.rejects(
    adapter.stop_session(
      { session_id: start.session_id },
      strictRejectingTraceContext("provider.error"),
    ),
    /synthetic strict trace rejection/,
  );
  assert.equal(deleteCalls, 1);

  const gated = await adapter.run_command({
    session_id: start.session_id,
    command: ["get", "url"],
  });
  assert.equal(gated.label, LABEL.SESSION_EXPIRED);
  assert.equal(executeCalls, 0);

  const retried = await adapter.stop_session({ session_id: start.session_id });
  assert.equal(retried.status, STATUS.STOPPED);
  assert.equal(deleteCalls, 2);
});

test("run_command passes the raw agent-browser command string through to execute", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
    createJsonResponse(200, {
      stdout: "clicked",
      stderr: "",
      result: { ok: true },
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["find", "text", "Save", "click"],
      timeout_ms: 120000,
    },
    { idFactory: ids() },
  );

  assert.equal(fetch.calls.length, 2);
  assert.equal(
    fetch.calls[1].url,
    "https://api.firecrawl.test/v2/browser/fc_raw_session/execute",
  );
  assert.equal(fetch.calls[1].init.method, "POST");
  assert.deepEqual(JSON.parse(fetch.calls[1].init.body), {
    code: "agent-browser 'find' 'text' 'Save' 'click'",
    language: "bash",
    timeout: 120,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "run_command");
  assert.deepEqual(receipt.output, {
    stdout: "clicked",
    stderr: "",
    result: { ok: true },
    exit_code: 0,
    killed: false,
  });
  assertNoProviderSecrets(receipt);
});

test("public value-bearing command receipts never echo submitted values", async () => {
  const secret = "ARBITRARY-PASSWORD-9xQ";
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: `provider echoed ${secret}`,
      stderr: `provider rejected ${secret}`,
      result: { submitted: secret },
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["fill", "@e1", secret],
  });

  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.output, {
    stdout: `[command-output:${`provider echoed ${secret}`.length}]`,
    stderr: `[command-error-output:${`provider rejected ${secret}`.length}]`,
    result: null,
    exit_code: 0,
    killed: false,
  });
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
});

test("run_command open updates current_url to the parsed URL argument", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "opened", stderr: "", exitCode: 0, killed: false }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["open", "https://example.com/account"],
  });

  assert.equal(
    JSON.parse(fetch.calls[1].init.body).code,
    "agent-browser 'open' 'https://example.com/account'",
  );
  assert.equal(receipt.ok, true);
  assert.equal(receipt.current_url, "https://example.com/account");
  assertNoProviderSecrets(receipt);
});

test("run_command rejects a missing open URL before provider execution", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["open"],
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.COMMAND_REJECTED);
  assert.equal(receipt.current_url, null);
  assert.equal(fetch.calls.length, 1);
  assertNoProviderSecrets(receipt);
});

test("run_command evaluates URL postconditions against fresh browser state", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: { origin: "https://example.com/account", refs: {}, snapshot: "" },
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: { origin: "https://example.com/account", refs: {}, snapshot: "" },
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const passed = await adapter.run_command({
    session_id: start.session_id,
    command: ["open", "https://example.com/account"],
    postcondition: { kind: "url_contains", text: "/account" },
  });
  const failed = await adapter.run_command({
    session_id: start.session_id,
    command: ["open", "https://example.com/account"],
    postcondition: { kind: "url_contains", text: "/checkout" },
  });

  assert.equal(fetch.calls.length, 5);
  assert.equal(
    JSON.parse(fetch.calls[2].init.body).code,
    "agent-browser --json snapshot --urls",
  );
  assert.equal(passed.ok, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.label, LABEL.POSTCONDITION_FAILED);
  assertNoProviderSecrets(failed);
});

test("url_changed compares fresh before and after browser observations", async () => {
  const snapshot = createJsonResponse(200, {
    stdout: JSON.stringify({
      success: true,
      data: { origin: "https://example.com/live", refs: {}, snapshot: "" },
    }),
    stderr: "",
    exitCode: 0,
    killed: false,
  });
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    snapshot,
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    snapshot,
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["wait", "0"],
    postcondition: { kind: "url_changed" },
  });

  assert.equal(fetch.calls.length, 4);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
});

test("Firecrawl passes selector data through stdin even with quotes and shell syntax", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_session" }),
    createJsonResponse(200, { stdout: "Example", exitCode: 0 }),
    createJsonResponse(200, { stdout: "true", exitCode: 0 }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({});
  const target = "[data-name='$(echo sample)']";
  await adapter.run_command({
    session_id: start.session_id,
    command: ["get", "title"],
    postcondition: { kind: "visible", target },
  });
  // Run the outgoing script in Bash and observe both sides of its process boundary.
  const { code } = JSON.parse(fetch.calls[2].init.body);
  const script = 'function agent-browser() { echo "$@"; cat; }\n' + code;
  const [args, ...input] = execFileSync("bash", ["-s"], { input: script, encoding: "utf8" }).split("\n");
  assert.doesNotMatch(args, /data-name/);
  assert.ok(input.join("\n").includes(target));
});

test("run_command observes page state for text postconditions", async () => {
  const trace = createTraceStore();
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: {
          origin: "https://example.com/account",
          refs: {},
          snapshot: '- text "Saved successfully"',
        },
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const context = {
    trace_id: "trc_postcondition",
    action_id: "act_postcondition",
    artifact_store: trace.store,
    idFactory: ids(),
  };
  const start = await adapter.start_session({}, context);

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["find", "text", "Save", "click"],
      postcondition: { kind: "text_visible", text: "Saved" },
    },
    context,
  );

  assert.equal(receipt.ok, true);
  assert.equal(fetch.calls.length, 3);
  assert.deepEqual(
    trace.writes.map((write) => write.event.type),
    ["provider.call", "provider.call", "provider.call", "postcondition"],
  );
  assert.equal(trace.writes[2].event.input.request.command, "postcondition.observe");
  assert.equal(trace.writes[3].event.ok, true);
  assertNoProviderSecrets(trace.writes);
});

test("run_command returns postcondition_failed when observed state does not match", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: {
          origin: "https://example.com/account",
          refs: {},
          snapshot: '- text "Still editing"',
        },
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["find", "text", "Save", "click"],
    postcondition: { kind: "text_visible", text: "Saved" },
  });

  assert.equal(fetch.calls.length, 3);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
  assert.match(receipt.error.message, /Expected visible text/);
  assertNoProviderSecrets(receipt);
});

test("run_command evaluates value postconditions without leaking observed values", async () => {
  const trace = createTraceStore();
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: {
          origin: "https://example.com/account",
          refs: {
            e1: {
              role: "textbox",
              name: "Password",
              value: "super-secret",
              visible: true,
              enabled: true,
            },
          },
          snapshot: '- textbox "Password" [ref=e1]: super-secret',
        },
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const context = {
    trace_id: "trc_value_postcondition",
    action_id: "act_value_postcondition",
    artifact_store: trace.store,
    idFactory: ids(),
  };
  const start = await adapter.start_session({}, context);

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["fill", "@e1", "x"],
      postcondition: {
        kind: "value_equals",
        target: "Password",
        value: "super-secret",
      },
    },
    context,
  );

  assert.equal(receipt.ok, true);
  assertNoProviderSecrets(trace.writes);
  assert.doesNotMatch(JSON.stringify(receipt), /super-secret/);
});

test("run_command rejects code-execution verbs before provider execute", async () => {
  const fetch = createFetch([createJsonResponse(200, { id: "fc_raw_session" })]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["eval", "window.location"],
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.COMMAND_REJECTED);
  assert.equal(fetch.calls.length, 1);
  assertNoProviderSecrets(receipt);
});

test("run_command single-quotes argv tokens so metacharacters reach the provider literally", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "opened", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, { stdout: "clicked", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, { stdout: "filled", stderr: "", exitCode: 0, killed: false }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const queryUrl = await adapter.run_command({
    session_id: start.session_id,
    command: ["open", "https://x.com/?a=1&b=2"],
  });
  const cssSelector = await adapter.run_command({
    session_id: start.session_id,
    command: ["click", "div > span"],
  });
  const shellChars = await adapter.run_command({
    session_id: start.session_id,
    command: ["fill", "@e3", "$HOME and `whoami`; rm -rf /"],
  });

  assert.equal(queryUrl.ok, true);
  assert.equal(cssSelector.ok, true);
  assert.equal(shellChars.ok, true);
  assert.equal(fetch.calls.length, 4);

  assert.equal(
    JSON.parse(fetch.calls[1].init.body).code,
    "agent-browser 'open' 'https://x.com/?a=1&b=2'",
  );
  assert.equal(
    JSON.parse(fetch.calls[2].init.body).code,
    "agent-browser 'click' 'div > span'",
  );
  assert.equal(
    JSON.parse(fetch.calls[3].init.body).code,
    "agent-browser 'fill' '@e3' '$HOME and `whoami`; rm -rf /'",
  );
});

test("run_command screenshot captures binary and writes evidence without leaking base64 or paths", async () => {
  const screenshotBytes = Buffer.from("fake-png");
  const evidenceWrites = [];
  const artifactStore = {
    async writeEvidenceArtifact(artifact) {
      evidenceWrites.push(artifact);
      return {
        kind: "memory",
        id: artifact.evidence_id,
        content_type: artifact.content_type,
      };
    },
  };
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: screenshotBytes.toString("base64"),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const screenshot = await adapter.run_command(
    { session_id: start.session_id, command: ["screenshot"] },
    {
      artifact_store: artifactStore,
      trace_id: "trc_screenshot",
      action_id: "act_screenshot",
      idFactory: ids(),
    },
  );

  const screenshotCode = JSON.parse(fetch.calls[1].init.body).code;
  assert.match(screenshotCode, /agent-browser screenshot "\$tmp"/);
  assert.match(screenshotCode, /base64/);
  assert.equal(screenshot.ok, true);
  assert.equal(screenshot.evidence.screenshot.kind, "screenshot");
  assert.equal(screenshot.evidence.screenshot.content_type, "image/png");
  assert.equal(screenshot.evidence.screenshot.byte_length, screenshotBytes.byteLength);
  assert.equal(screenshot.output.stdout, `[screenshot-bytes:${screenshotBytes.byteLength}]`);
  assert.equal(evidenceWrites.length, 1);
  assert.equal(evidenceWrites[0].kind, "screenshot");
  assert.equal(evidenceWrites[0].content_type, "image/png");
  assert.equal(Buffer.from(evidenceWrites[0].data).toString("utf8"), "fake-png");
  assert.equal(fetch.calls.length, 2);
  assert.doesNotMatch(JSON.stringify(screenshot), new RegExp(screenshotBytes.toString("base64")));
  assertNoProviderSecrets(screenshot);
});

test("typed Firecrawl screenshot uses the shared bounded transform and safe metadata", async () => {
  const source = await sharp({
    create: {
      width: 1_600,
      height: 900,
      channels: 3,
      background: { r: 12, g: 34, b: 56 },
    },
  }).png().toBuffer();
  const evidenceWrites = [];
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_typed_screenshot" }),
    createJsonResponse(200, {
      stdout: source.toString("base64"),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });
  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["screenshot"],
      screenshot: {
        detail: "low",
        target: null,
        region: null,
        full_page: true,
        format: "jpeg",
        quality: 60,
        annotate: true,
      },
    },
    {
      idFactory: ids(),
      artifact_store: {
        async writeEvidenceArtifact(artifact) {
          evidenceWrites.push(artifact);
          return { kind: "memory", evidence_id: artifact.evidence_id };
        },
      },
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.evidence.screenshot.content_type, "image/jpeg");
  assert.equal(receipt.evidence.screenshot.detail, "low");
  assert.equal(receipt.evidence.screenshot.annotated, true);
  assert.ok(
    receipt.evidence.screenshot.width * receipt.evidence.screenshot.height <= 500_000,
  );
  assert.equal((await sharp(evidenceWrites[0].data).metadata()).format, "jpeg");
  const code = JSON.parse(fetch.calls[1].init.body).code;
  assert.match(code, /screenshot --full --annotate/);
  assert.match(code, /trap cleanup EXIT; trap 'exit 1' HUP INT TERM/);
  assertNoProviderSecrets(receipt);
});

test("page_map executes agent-browser snapshot and returns a capped provider-neutral element map", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      liveViewUrl: "https://live.firecrawl.test/view",
    }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: {
          origin: "https://example.com/account",
          refs: {
            e0: {
              role: "heading",
              name: "Ignored account heading",
            },
            e1: {
              role: "button",
              name: "Save changes",
              visible: true,
              enabled: true,
              bounds: { x: 12, y: 20, width: 140, height: 32 },
            },
            e2: {
              role: "textbox",
              name: "Password",
              value: "secret123",
              visible: true,
              enabled: true,
            },
            e3: {
              role: "link",
              name: "Account settings",
              selector: "a[href='/settings']",
            },
          },
          snapshot:
            '- heading "Ignored account heading" [ref=e0]\n' +
            '- button "Save changes" [ref=e1]\n' +
            '- textbox "Password" [ref=e2]: secret123\n' +
            '- link "Account settings" [ref=e3, url=/settings]',
        },
        error: null,
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.page_map(
    {
      session_id: start.session_id,
      max_elements: 2,
      timeout_ms: 120000,
    },
    { idFactory: ids() },
  );

  assert.equal(fetch.calls.length, 2);
  assert.equal(
    fetch.calls[1].url,
    "https://api.firecrawl.test/v2/browser/fc_raw_session/execute",
  );
  assert.deepEqual(JSON.parse(fetch.calls[1].init.body), {
    code: "agent-browser --json snapshot --urls",
    language: "bash",
    timeout: 120,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "page_map");
  assert.equal(receipt.current_url, "https://example.com/account");
  assert.deepEqual(receipt.page_map, {
    source: "agent-browser-snapshot",
    scope: "viewport",
    url: "https://example.com/account",
    text: "Ignored account heading\nSave changes\nPassword\nAccount settings",
    text_truncated: false,
    content: [
      { ref: "e0", role: "heading", text: "Ignored account heading", visible: true },
      { ref: "e1", role: "button", text: "Save changes", visible: true },
      { ref: "e2", role: "textbox", text: "Password", visible: true },
      { ref: "e3", role: "link", text: "Account settings", visible: true },
    ],
    content_count: 4,
    max_content_items: 200,
    content_truncated: false,
    content_complete: true,
    elements: [
      {
        ref: "e1",
        role: "button",
        label: "Save changes",
        selectors: ["@e1"],
        visible: true,
        enabled: true,
        bounds: { x: 12, y: 20, width: 140, height: 32 },
      },
      {
        ref: "e2",
        role: "textbox",
        label: "Password",
        selectors: ["@e2"],
        visible: true,
        enabled: true,
      },
    ],
    element_count: 2,
    raw_element_count: 3,
    max_elements: 2,
    truncated: true,
  });
  assert.doesNotMatch(JSON.stringify(receipt), /secret123/);
  assertNoProviderSecrets(receipt);
});

test("page_map prioritizes only a dialog proved by the fixed modal probe", async () => {
  const fullPayload = {
    success: true,
    data: {
      origin: "https://example.com/booking",
      snapshot: [
        '- main "Booking"',
        '  - button "Background action" [ref=e1]',
        '- dialog "Confirm booking" [ref=e2]',
        '  - button "Confirm" [ref=e3]',
      ].join("\n"),
      refs: {
        e1: { role: "button", name: "Background action", visible: true },
        e2: { role: "dialog", name: "Confirm booking", visible: true },
        e3: { role: "button", name: "Confirm", visible: true },
      },
    },
  };
  const activePayload = {
    success: true,
    data: {
      snapshot: [
        '- dialog "Confirm booking" [ref=e2]',
        '  - button "Confirm" [ref=e3]',
      ].join("\n"),
      refs: fullPayload.data.refs,
    },
  };
  const executeResponse = (payload) => createJsonResponse(200, {
    stdout: JSON.stringify(payload),
    stderr: "",
    exitCode: 0,
    killed: false,
  });
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      liveViewUrl: "https://live.firecrawl.test/view",
    }),
    executeResponse(fullPayload),
    executeResponse(activePayload),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });
  const started = await adapter.start_session({}, { idFactory: ids() });
  const receipt = await adapter.page_map({
    session_id: started.session_id,
    max_elements: 1,
  });

  assert.equal(fetch.calls.length, 3);
  assert.equal(
    JSON.parse(fetch.calls[2].init.body).code,
    ACTIVE_SURFACE_SNAPSHOT_COMMAND,
  );
  assert.deepEqual(receipt.page_map.active_surface, {
    role: "dialog",
    name: "Confirm booking",
  });
  assert.equal(receipt.page_map.elements[0].label, "Confirm");
});

test("observe_action_state returns state only from an unbounded full snapshot", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: {
          origin: "https://example.com/action",
          refs: {
            e1: { role: "button", name: "Hidden action", hidden: true, enabled: false },
            e2: { role: "textbox", name: "Search", value: "" },
          },
          snapshot: [
            '- button "Hidden action" [ref=e1]',
            '- textbox "Search" [ref=e2]',
          ].join("\n"),
        },
        error: null,
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const observation = await adapter.observe_action_state(
    { session_id: start.session_id, timeout_ms: 5000 },
    { idFactory: ids() },
  );

  assert.deepEqual(JSON.parse(fetch.calls[1].init.body), {
    code: "agent-browser --json snapshot --urls",
    language: "bash",
    timeout: 5,
  });
  assert.equal(observation.ok, true);
  assert.equal(Object.hasOwn(observation, "output"), false);
  assert.equal(Object.hasOwn(observation.state, "page_map"), false);
  assert.equal(observation.state.url, "https://example.com/action");
  assert.equal(observation.state.enumeration_complete, true);
  assert.deepEqual(
    observation.state.elements.map((element) => element.ref),
    ["e1", "e2"],
  );
  assert.equal(observation.state.elements[0].visible, false);
  assert.equal(observation.state.elements[0].observed.visible, true);
  assert.equal(observation.state.elements[1].value, "");
  assert.equal(observation.state.elements[1].observed.value, true);
  assertNoProviderSecrets(observation);
});

test("observe_action_state returns a state-only failure for an expired Firecrawl session", async () => {
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch: createFetch([]) });
  const observation = await adapter.observe_action_state({ session_id: "bsn_missing" });

  assert.deepEqual(observation, {
    ok: false,
    label: LABEL.SESSION_EXPIRED,
    message: "Browser session is unknown, stopped, or expired.",
  });
});

test("provider expiration during private action observation becomes terminal", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(404, { error: "expired" }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const expired = await adapter.observe_action_state({
    session_id: start.session_id,
    timeout_ms: 5000,
  });
  assert.deepEqual(expired, {
    ok: false,
    label: LABEL.SESSION_EXPIRED,
    message: "Firecrawl session was not found or expired.",
  });

  const again = await adapter.observe_action_state({ session_id: start.session_id });
  assert.equal(again.label, LABEL.SESSION_EXPIRED);
  assert.equal(fetch.calls.length, 2, "terminal observation expiry must not poll again");
});

test("run_command routes page_map through the page_map helper", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: {
          origin: "https://example.com/",
          refs: { e1: { role: "button", name: "Save" } },
          snapshot: '- button "Save" [ref=e1]',
        },
        error: null,
      }),
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["page_map"],
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "page_map");
  assert.equal(receipt.page_map.element_count, 1);
  assert.deepEqual(receipt.page_map.elements[0], {
    ref: "e1",
    role: "button",
    label: "Save",
    selectors: ["@e1"],
    visible: true,
    enabled: true,
  });
  assertNoProviderSecrets(receipt);
});

test("page_map validates input before calling Firecrawl execute", async () => {
  const fetch = createFetch([createJsonResponse(200, { id: "fc_raw_session" })]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.page_map({
    session_id: start.session_id,
    scope: "whole_page",
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(fetch.calls.length, 1);
  assertNoProviderSecrets(receipt);
});

test("page_map maps snapshot execute failures without leaking provider details", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
    }),
    createJsonResponse(200, {
      success: false,
      stdout: "session fc_raw_session",
      stderr: "cdp wss://cdp.firecrawl.test/raw Bearer fc_test_secret",
      exitCode: 1,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.page_map({ session_id: start.session_id });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "page_map");
  assert.equal(receipt.label, LABEL.ACTION_FAILED);
  assert.deepEqual(receipt.output, {
    stdout: "[page-map-output:33]",
    stderr: "cdp [redacted-provider-value] [redacted-bearer-token]",
    result: null,
    exit_code: 1,
    killed: false,
  });
  assertNoProviderSecrets(receipt);
});

test("run_command returns action_failed for Firecrawl execute error or nonzero exit", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: "before",
      stderr: "boom",
      error: "provider details must not leak",
      exitCode: 2,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["click", "@e1"],
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.ACTION_FAILED);
  assert.deepEqual(receipt.output, {
    stdout: "before",
    stderr: "boom",
    result: null,
    exit_code: 2,
    killed: false,
  });
  assert.doesNotMatch(JSON.stringify(receipt), /provider details must not leak/);
  assertNoProviderSecrets(receipt);
});

test("run_command treats Firecrawl success false as failure without changing current_url", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session", cdpUrl: "wss://cdp.firecrawl.test/raw" }),
    createJsonResponse(200, {
      success: false,
      stdout: "failed in fc_raw_session",
      stderr: "cdp was wss://cdp.firecrawl.test/raw",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["open", "https://example.com/after-failure"],
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.ACTION_FAILED);
  assert.equal(receipt.current_url, null);
  assert.deepEqual(receipt.output, {
    stdout: "[command-output:35]",
    stderr: "[command-error-output:33]",
    result: null,
    exit_code: 0,
    killed: false,
  });
  assertNoProviderSecrets(receipt);
});

test("run_command returns timeout for killed Firecrawl execute responses", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, {
      stdout: "",
      stderr: "timed out",
      exitCode: 137,
      killed: true,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["wait", "--load", "networkidle"],
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.TIMEOUT);
  assert.equal(receipt.output.killed, true);
  assertNoProviderSecrets(receipt);
});

test("run_command returns session_expired for unknown or stopped sessions without network calls", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createNoContentResponse(),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });
  await adapter.stop_session({ session_id: start.session_id });

  const stopped = await adapter.run_command({
    session_id: start.session_id,
    command: ["click", "@e1"],
  });
  const unknown = await adapter.run_command({
    session_id: "bsn_missing",
    command: ["click", "@e1"],
  });

  assert.equal(fetch.calls.length, 2);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.label, LABEL.SESSION_EXPIRED);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.label, LABEL.SESSION_EXPIRED);
  assertNoProviderSecrets(stopped);
  assertNoProviderSecrets(unknown);
});

test("provider expiration during command becomes terminal", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(404, { error: "expired" }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const expired = await adapter.run_command({
    session_id: start.session_id,
    command: ["snapshot"],
  });
  assert.equal(expired.label, LABEL.SESSION_EXPIRED);
  assert.equal(expired.provider, "firecrawl");

  const again = await adapter.run_command({
    session_id: start.session_id,
    command: ["snapshot"],
  });
  assert.equal(again.label, LABEL.SESSION_EXPIRED);
  assert.equal(fetch.calls.length, 2, "terminal command expiry must not call provider again");
});

test("provider expiration during page_map becomes terminal", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(404, { error: "expired" }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const expired = await adapter.page_map({ session_id: start.session_id });
  assert.equal(expired.label, LABEL.SESSION_EXPIRED);

  const again = await adapter.page_map({ session_id: start.session_id });
  assert.equal(again.label, LABEL.SESSION_EXPIRED);
  assert.equal(fetch.calls.length, 2, "terminal page-map expiry must not call provider again");
});

test("provider expiration during precondition observation remains terminal", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(404, { error: "expired" }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const expired = await adapter.run_command({
    session_id: start.session_id,
    command: ["click", "@e1"],
    postcondition: { kind: "page_changed" },
  });
  assert.equal(expired.label, LABEL.SESSION_EXPIRED);

  const again = await adapter.run_command({
    session_id: start.session_id,
    command: ["snapshot"],
  });
  assert.equal(again.label, LABEL.SESSION_EXPIRED);
  assert.equal(fetch.calls.length, 2, "terminal precondition expiry must not call provider again");
});

test("provider expiration during postcondition observation remains terminal", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(404, { error: "expired" }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const expired = await adapter.run_command({
    session_id: start.session_id,
    command: ["click", "@e1"],
    postcondition: { kind: "text_visible", text: "Saved" },
  });
  assert.equal(expired.label, LABEL.SESSION_EXPIRED);

  const again = await adapter.run_command({
    session_id: start.session_id,
    command: ["snapshot"],
  });
  assert.equal(again.label, LABEL.SESSION_EXPIRED);
  assert.equal(fetch.calls.length, 3, "terminal postcondition expiry must not call provider again");
});

test("strict expiration-trace rejection cannot undo terminal Firecrawl lifecycle", async (t) => {
  const cases = [
    {
      name: "run_command",
      successfulExecutesBeforeExpiration: 0,
      run(adapter, sessionId, context) {
        return adapter.run_command(
          { session_id: sessionId, command: ["get", "url"] },
          context,
        );
      },
    },
    {
      name: "page_map",
      successfulExecutesBeforeExpiration: 0,
      run(adapter, sessionId, context) {
        return adapter.page_map({ session_id: sessionId }, context);
      },
    },
    {
      name: "observe_action_state",
      successfulExecutesBeforeExpiration: 0,
      run(adapter, sessionId, context) {
        return adapter.observe_action_state({ session_id: sessionId }, context);
      },
    },
    {
      name: "postcondition observation",
      successfulExecutesBeforeExpiration: 1,
      run(adapter, sessionId, context) {
        return adapter.run_command({
          session_id: sessionId,
          command: ["get", "url"],
          postcondition: { kind: "text_visible", text: "Saved" },
        }, context);
      },
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      let executeCalls = 0;
      const client = {
        async createBrowserSession() {
          return { id: "fc_raw_session" };
        },
        async executeBrowserSession() {
          executeCalls += 1;
          if (executeCalls > entry.successfulExecutesBeforeExpiration) {
            throw new FirecrawlProviderError("synthetic expiration", { status: 404 });
          }
          return {
            success: true,
            stdout: "https://example.test/",
            stderr: "",
            exitCode: 0,
            killed: false,
          };
        },
        async deleteBrowserSession() {
          throw new Error("delete should not run");
        },
      };
      const adapter = createFirecrawlAdapter({ client });
      const start = await adapter.start_session({}, { idFactory: ids() });

      await assert.rejects(
        entry.run(
          adapter,
          start.session_id,
          strictRejectingTraceContext("provider.error"),
        ),
        /synthetic strict trace rejection/,
      );
      const callsAfterExpiration = executeCalls;

      const next = await adapter.page_map({ session_id: start.session_id });
      assert.equal(next.label, LABEL.SESSION_EXPIRED);
      assert.equal(
        executeCalls,
        callsAfterExpiration,
        "terminal lifecycle must gate the follow-up before provider work",
      );
    });
  }
});

test("run_command redacts provider fields from output", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session", cdpUrl: "wss://cdp.firecrawl.test/raw" }),
    createJsonResponse(200, {
      stdout: "session fc_raw_session via wss://cdp.firecrawl.test/raw plus fc-live-secret",
      stderr: "header Bearer fc_test_secret and fc-live-secret",
      result: {
        nested: ["Bearer fc_test_secret", "fc-live-secret", "safe"],
        providerResponse: {
          id: "fc_raw_session",
          cdpUrl: "wss://cdp.firecrawl.test/raw",
        },
        cdpUrl: "wss://cdp.firecrawl.test/raw",
      },
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["get", "text", "@e1"],
  });

  assert.equal(
    JSON.parse(fetch.calls[1].init.body).code,
    "agent-browser 'get' 'text' '@e1'",
  );
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.output, {
    stdout: "session [redacted-provider-value] via [redacted-provider-value] plus [redacted-firecrawl-key]",
    stderr: "header [redacted-bearer-token] and [redacted-firecrawl-key]",
    result: {
      nested: ["[redacted-bearer-token]", "[redacted-firecrawl-key]", "safe"],
    },
    exit_code: 0,
    killed: false,
  });
  assertNoProviderSecrets(receipt);
});

test("session-bound run_prompt returns unsupported without network calls", async () => {
  const fetch = createFetch([]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const prompt = await adapter.run_prompt({ session_id: "bsn_123", prompt: "Click buy" });

  assert.equal(fetch.calls.length, 0);
  assert.equal(prompt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.deepEqual(adapter.capabilities(), {
    schema_version: 1,
    provider: "firecrawl",
    session_prompt: false,
    sessionless_prompt: false,
    command: "raw_passthrough",
    page_map: true,
    start_options: {
      initial_url: false,
      profile_key: true,
      storage_state: false,
      viewport: false,
      live_view: true,
      network_policy: false,
    },
    residential_proxy: false,
    captcha_solving: false,
  });
  assertNoProviderSecrets(prompt);
});

test("direct Firecrawl operations preserve identity before the client boundary", async () => {
  const trace = createTraceStore();
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      liveViewUrl: "https://live.firecrawl.test/?token=direct-query-secret",
    }),
    createJsonResponse(200, { stdout: "ok", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, {
      stdout: JSON.stringify({
        success: true,
        data: { origin: "https://example.test/", refs: {}, snapshot: "" },
        error: null,
      }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
    createNoContentResponse(),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const callerContext = {
    provider: "steel",
    idFactory: ids(),
    trace_id: "trc_direct_identity",
    action_id: "act_direct_identity",
    artifact_store: trace.store,
  };
  const started = await adapter.start_session({}, callerContext);
  const prompt = await adapter.run_prompt({ session_id: started.session_id }, callerContext);
  const command = await adapter.run_command({
    session_id: started.session_id,
    command: ["get", "text", "body"],
  }, callerContext);
  const pageMap = await adapter.page_map({ session_id: started.session_id }, callerContext);
  const stopped = await adapter.stop_session({ session_id: started.session_id }, callerContext);
  const expired = await adapter.run_command({
    session_id: started.session_id,
    command: ["snapshot"],
  }, callerContext);

  for (const receipt of [started, prompt, command, pageMap, stopped, expired]) {
    assert.equal(receipt.provider, "firecrawl");
    assertNoProviderSecrets(receipt);
  }
  assert.equal(started.session.provider, "firecrawl");
  assert.deepEqual(started.session.capabilities, adapter.capabilities());
  assert.equal(
    JSON.stringify(started).includes("direct-query-secret"),
    false,
    "direct adapter receipts must redact live-view query secrets",
  );
  assert.equal(
    JSON.stringify(trace.writes).includes("direct-query-secret"),
    false,
    "managed traces must not contain live-view query secrets",
  );
  assert.ok(trace.writes.every(({ event }) => event.provider === "firecrawl"));

  const failed = await createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch: createFetch([createJsonResponse(500, { error: "provider exploded" })]),
  }).start_session({}, callerContext);
  assert.equal(failed.provider, "firecrawl");
  assert.equal(failed.label, LABEL.PROVIDER_FAILED);
  assertNoProviderSecrets(failed);
});

test("start_session maps Firecrawl failures to provider-neutral receipts", async (t) => {
  const cases = [
    [401, { error: "bad key" }, LABEL.AUTH_REQUIRED],
    [403, { error: "forbidden" }, LABEL.AUTH_REQUIRED],
    [402, { error: "credits" }, LABEL.PROVIDER_FAILED],
    [409, { error: "profile in use" }, LABEL.PROVIDER_FAILED],
    [404, { error: "not found" }, LABEL.SESSION_EXPIRED],
    [429, { error: "slow down" }, LABEL.RATE_LIMITED],
    [500, { error: "server exploded" }, LABEL.PROVIDER_FAILED],
  ];

  for (const [status, body, label] of cases) {
    await t.test(`HTTP ${status}`, async () => {
      const fetch = createFetch([createJsonResponse(status, body)]);
      const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

      const receipt = await adapter.start_session({});

      assert.equal(receipt.ok, false);
      assert.equal(receipt.label, label);
      assertNoProviderSecrets(receipt);
      assert.doesNotMatch(JSON.stringify(receipt), /server exploded|bad key|forbidden|credits|profile in use|slow down/);
    });
  }
});

test("start_session maps timeout and malformed success responses", async () => {
  const abort = new Error("The operation was aborted");
  abort.name = "AbortError";
  const timeoutFetch = createFetch([abort]);
  const malformedFetch = createFetch([createJsonResponse(200, { cdpUrl: "wss://missing-id" })]);
  const nonJsonFetch = createFetch([createBadJsonResponse(200)]);

  const timeoutReceipt = await createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch: timeoutFetch,
  }).start_session({});
  const malformedReceipt = await createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch: malformedFetch,
  }).start_session({});
  const nonJsonReceipt = await createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch: nonJsonFetch,
  }).start_session({});

  assert.equal(timeoutReceipt.label, LABEL.TIMEOUT);
  assert.equal(malformedReceipt.label, LABEL.PROVIDER_FAILED);
  assert.equal(nonJsonReceipt.label, LABEL.PROVIDER_FAILED);
  assertNoProviderSecrets(timeoutReceipt);
  assertNoProviderSecrets(malformedReceipt);
  assertNoProviderSecrets(nonJsonReceipt);
});

test("missing Firecrawl credentials return auth_required without a network call", async () => {
  const previous = process.env.FIRECRAWL_API_KEY;
  delete process.env.FIRECRAWL_API_KEY;
  const fetch = createFetch([]);

  try {
    const receipt = await createFirecrawlAdapter({ fetch }).start_session({});

    assert.equal(fetch.calls.length, 0);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.label, LABEL.AUTH_REQUIRED);
    assertNoProviderSecrets(receipt);
  } finally {
    if (previous === undefined) {
      delete process.env.FIRECRAWL_API_KEY;
    } else {
      process.env.FIRECRAWL_API_KEY = previous;
    }
  }
});

function assertNoProviderSecrets(receipt) {
  const serialized = JSON.stringify(receipt);
  assert.doesNotMatch(serialized, /fc_test_secret/);
  assert.doesNotMatch(serialized, /Bearer /);
  assert.doesNotMatch(serialized, /fc_raw_session/);
  assert.doesNotMatch(serialized, /cdp\.firecrawl/);
  assert.doesNotMatch(serialized, /cdpUrl/);
}
