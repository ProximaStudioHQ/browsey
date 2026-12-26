import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createBrowsey } from "browsey";
import { getInternalActionContext, scrubInternalActionValue } from "../src/actions/internal-context.mjs";
import {
  getOperationRuntimeContext,
  getStartRuntimeContext,
  getStopRuntimeContext,
  getTypedValues,
  SESSION_TYPED_VALUES,
} from "../src/core/provider-context.mjs";
import {
  LABEL,
  createChallengeReceipt,
  createReceipt,
  traceFilePath,
} from "browsey/core";

function fakeNativeCapabilities(overrides = {}) {
  return {
    schema_version: 1,
    provider: "fake",
    session_prompt: false,
    sessionless_prompt: false,
    command: false,
    page_map: false,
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

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(check, message = "condition was not reached") {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

function actionObservation(url) {
  return {
    url,
    url_observed: true,
    text: "",
    text_observed: true,
    text_truncated: false,
    content: [],
    content_complete: true,
    elements: [],
    enumeration_complete: true,
  };
}

function createActionAdapter({ onOpen } = {}) {
  const adapter = createReceiptAdapter();
  let currentUrl = "https://example.test/start";
  adapter.capabilities = () => fakeNativeCapabilities({
    command: "raw_passthrough",
    page_map: true,
  });
  adapter.observe_action_state = async (input, context) => {
    adapter.calls.push(["observe_action_state", input, context]);
    return { ok: true, state: actionObservation(currentUrl) };
  };
  adapter.run_command = async (input, context) => {
    adapter.calls.push(["run_command", input, context]);
    if (input.command[0] === "open") {
      await onOpen?.(input);
      currentUrl = input.command[1];
    }
    return createReceipt(
      {
        operation: "run_command",
        ok: true,
        session_id: input.session_id,
        provider: "fake",
        current_url: currentUrl,
        output: { stdout: "true" },
      },
      context,
    );
  };
  return adapter;
}

test("screenshot is a typed SDK wrapper over the proved screenshot command", async () => {
  const adapter = createReceiptAdapter();
  adapter.capabilities = () => fakeNativeCapabilities({
    command: "raw_passthrough",
  });
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.screenshot({
    session_id: "bsn_1",
    detail: "low",
    format: "jpeg",
    quality: 60,
    annotate: true,
  }, { trace: false });

  assert.equal(receipt.ok, true);
  assert.deepEqual(adapter.calls.find(([operation]) => operation === "run_command"), [
    "run_command",
    {
      session_id: "bsn_1",
      command: ["screenshot"],
      postcondition: { kind: "none" },
      screenshot: {
        detail: "low",
        target: null,
        region: null,
        full_page: false,
        format: "jpeg",
        quality: 60,
        annotate: true,
      },
      timeout_ms: 30000,
      metadata: {},
    },
  ]);
});

test("SDK screenshot receipts expose opaque evidence refs instead of artifact paths", async () => {
  const adapter = createReceiptAdapter();
  adapter.capabilities = () => fakeNativeCapabilities({
    command: "raw_passthrough",
  });
  adapter.run_command = async (input, context) => createReceipt(
    {
      operation: "run_command",
      ok: true,
      session_id: input.session_id,
      provider: "fake",
      evidence: {
        screenshot: {
          evidence_id: "evd_sdkscreenshot",
          kind: "screenshot",
          content_type: "image/png",
          byte_length: 123,
          ref: { kind: "file", path: "/private/screenshot.png" },
        },
      },
    },
    context,
  );
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.screenshot(
    { session_id: "bsn_1" },
    { trace: false },
  );

  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.evidence.screenshot, {
    evidence_id: "evd_sdkscreenshot",
    kind: "screenshot",
    content_type: "image/png",
    byte_length: 123,
    ref: "evidence:evd_sdkscreenshot",
  });
  assert.doesNotMatch(JSON.stringify(receipt), /private|screenshot\.png/);
});

function navigateAction(sessionId = "bsn_1", url = "https://example.test/done") {
  return {
    session_id: sessionId,
    action: { type: "navigate", url },
    timeout_ms: 5000,
  };
}

function createFakeAdapter() {
  return createReceiptAdapter();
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

function createFetch(responses = []) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return responses.shift() ?? createJsonResponse(200, {});
  };
  fetch.calls = calls;
  return fetch;
}

function createReceiptAdapter() {
  const calls = [];
  const adapter = {
    name: "fake",
    calls,
    capabilities() {
      return fakeNativeCapabilities();
    },
    async start_session(input, context) {
      calls.push(["start_session", input]);
      const sessionId = getStartRuntimeContext(context)?.session_id;
      return createReceipt(
        {
          operation: "start_session",
          ok: true,
          session_id: sessionId,
          provider: "fake",
          session: {
            session_id: sessionId,
            provider: "fake",
            status: "running",
            current_url: null,
            live_view_url: null,
            capabilities: adapter.capabilities(),
          },
        },
        context,
      );
    },
    async run_prompt(input, context) {
      calls.push(["run_prompt", input]);
      return createReceipt(
        {
          operation: "run_prompt",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
        },
        context,
      );
    },
    async run_command(input, context) {
      calls.push(["run_command", input]);
      return createReceipt(
        {
          operation: "run_command",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
        },
        context,
      );
    },
    async page_map(input, context) {
      calls.push(["page_map", input]);
      return createReceipt(
        {
          operation: "page_map",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
          page_map: { source: "fake", elements: [] },
        },
        context,
      );
    },
    async stop_session(input, context) {
      calls.push(["stop_session", input]);
      return createReceipt(
        {
          operation: "stop_session",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
          status: "stopped",
        },
        context,
      );
    },
  };
  return adapter;
}

async function tempArtifactRoot() {
  return mkdtemp(path.join(tmpdir(), "browsey-test-"));
}

async function readTraceEvents(root, traceId) {
  const content = await readFile(traceFilePath({ artifact_root: root }, traceId), "utf8");
  return content.trim().split("\n").map((line) => JSON.parse(line));
}

test("public operation signals become provider-neutral internal context", async () => {
  const adapter = createReceiptAdapter();
  const contexts = [];
  for (const operation of ["start_session", "run_command", "page_map"]) {
    const original = adapter[operation].bind(adapter);
    adapter[operation] = async (input, context) => {
      contexts.push({ operation, context });
      return original(input, context);
    };
  }
  const browsey = createBrowsey({ adapter });
  const controller = new AbortController();
  const context = { signal: controller.signal, trace: false, idFactory: ids() };

  const started = await browsey.start_session({}, context);
  await browsey.run_command({
    session_id: started.session_id,
    command: ["click", "@e1"],
  }, context);
  await browsey.page_map({ session_id: started.session_id }, context);

  for (const entry of contexts) {
    assert.equal(getOperationRuntimeContext(entry.context)?.signal, controller.signal);
    assert.equal(Object.hasOwn(entry.context, "signal"), false);
  }
});

test("stop owns its cleanup signal instead of inheriting caller cancellation", async () => {
  const adapter = createReceiptAdapter();
  let stopContext;
  const originalStop = adapter.stop_session.bind(adapter);
  adapter.stop_session = async (input, context) => {
    stopContext = context;
    return originalStop(input, context);
  };
  const browsey = createBrowsey({ adapter });
  const caller = new AbortController();
  caller.abort();

  const receipt = await browsey.stop_session(
    { session_id: "bsn_owned", timeout_ms: 100 },
    { signal: caller.signal, trace: false },
  );

  assert.equal(receipt.ok, true);
  assert.notEqual(getStopRuntimeContext(stopContext).signal, caller.signal);
  assert.equal(getStopRuntimeContext(stopContext).signal.aborted, false);
});

test("createBrowsey exposes a stable provider-backed operation surface", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const context = { artifact_root: await tempArtifactRoot() };

  // capabilities() surfaces the derived prompt_loop flag; the fake adapter has
  // neither command nor page_map, so it is false.
  assert.deepEqual(browsey.capabilities(), {
    ...fakeNativeCapabilities(),
    prompt_loop: false,
    action_transaction: {
      schema_version: 1,
      source: "derived",
      actions: [],
      effects: {
        navigation: "not_watchable",
        popup: "not_watchable",
        download: "not_watchable",
        dialog: "not_watchable",
      },
    },
    batch_execution: {
      schema_version: 1,
      source: "derived",
      supported: false,
      actions: [],
      click_strategies: [],
      durable_ledger: false,
      max_items: 0,
    },
    protocol_read_only: {
      schema_version: 1,
      source: "derived",
      supported: false,
      policy_mode: null,
      methods: [],
      profile_writeback: false,
    },
  });

  await browsey.start_session(
    { live_view: false, metadata: { task: "smoke" } },
    context,
  );
  await browsey.run_command({
    session_id: "bsn_1",
    command: ["click", "@e1"],
  }, context);
  await browsey.stop_session({ session_id: "bsn_1" }, context);

  // run_prompt no longer passes through to adapter.run_prompt (it is the
  // Browsey-owned brain loop / brain_required gate), so it does not appear here.
  const stopTimeout = adapter.calls[2][1].timeout_ms;
  assert.ok(stopTimeout > 0 && stopTimeout <= 30000);
  assert.deepEqual(adapter.calls, [
    [
      "start_session",
      {
        provider: "fake",
        url: null,
        profile_key: null,
        storage_state: null,
        viewport: null,
        live_view: false,
        network_policy: null,
        timeout_ms: 60000,
        metadata: { task: "smoke" },
      },
    ],
    [
      "run_command",
      {
        session_id: "bsn_1",
        command: ["click", "@e1"],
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
        timeout_ms: stopTimeout,
      },
    ],
  ]);
});

test("derived action capabilities are honest and match successful session receipts", async () => {
  const adapter = createReceiptAdapter();
  adapter.capabilities = () => fakeNativeCapabilities({
    command: "raw_passthrough",
    page_map: true,
  });
  adapter.observe_action_state = async () => ({ ok: true, state: {} });
  adapter.start_session = async (input, context) => createReceipt(
    {
      operation: "start_session",
      ok: true,
      session_id: getStartRuntimeContext(context)?.session_id,
      provider: "fake",
      session: {
        session_id: getStartRuntimeContext(context)?.session_id,
        provider: "fake",
        capabilities: adapter.capabilities(),
      },
    },
    context,
  );
  const browsey = createBrowsey({ adapter, batchHelpers: true });

  const capabilities = browsey.capabilities();
  const started = await browsey.start_session({ provider: "fake" }, { trace: false });

  assert.deepEqual(started.session.capabilities, capabilities);
  assert.deepEqual(capabilities.action_transaction.actions, [
    "navigate",
    "click",
    "fill",
    "select",
    "check",
    "uncheck",
  ]);
  assert.equal(capabilities.action_transaction.effects.navigation, "not_watchable");
  assert.deepEqual(capabilities.batch_execution, {
    schema_version: 1,
    source: "derived",
    supported: true,
    actions: ["click"],
    click_strategies: ["direct", "paced_pointer"],
    durable_ledger: true,
    max_items: 100,
  });
  assert.equal(capabilities.protocol_read_only.supported, false);
});

test("run_action owns one redacted outer action and trace identity", async () => {
  const adapter = createActionAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = await tempArtifactRoot();
  const sensitiveUrl =
    "https://user:password@example.test/done?token=action-query-secret";

  const receipt = await browsey.run_action(
    navigateAction("bsn_1", sensitiveUrl),
    { artifact_root: artifactRoot, idFactory: ids() },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "run_action");
  assert.equal(receipt.action_id, "act_fixed1");
  assert.equal(receipt.trace_id, "trc_fixed2");
  assert.equal(receipt.action.type, "navigate");

  const observationCall = adapter.calls.find(([operation]) =>
    operation === "observe_action_state");
  const dispatchCall = adapter.calls.find(([operation, input]) =>
    operation === "run_command" && input.command[0] === "open");
  assert.equal(getInternalActionContext(observationCall[2]).mode, "observation");
  assert.equal(getInternalActionContext(dispatchCall[2]).mode, "dispatch");
  assert.equal(observationCall[2].action_id, receipt.action_id);
  assert.equal(dispatchCall[2].trace_id, receipt.trace_id);

  const events = await readTraceEvents(artifactRoot, receipt.trace_id);
  assert.equal(events[0].type, "action.start");
  assert.equal(events.at(-1).type, "action.end");
  assert.ok(events.some((event) => event.type === "action.phase"));
  assert.ok(events.every((event) => event.action_id === receipt.action_id));
  assert.ok(events.every((event) => event.trace_id === receipt.trace_id));
  assert.doesNotMatch(
    JSON.stringify({ receipt, events }),
    /user:password|action-query-secret/,
  );
});

test("an active action excludes later same-session command, maps, aliases, and stop", async () => {
  const entered = deferred();
  const release = deferred();
  const adapter = createActionAdapter({
    async onOpen() {
      entered.resolve();
      await release.promise;
    },
  });
  const browsey = createBrowsey({ adapter });

  const action = browsey.run_action(navigateAction(), { trace: false });
  await entered.promise;

  const command = browsey.run_command(
    { session_id: "bsn_1", command: ["snapshot"] },
    { trace: false },
  );
  const pageMap = browsey.page_map({ session_id: "bsn_1" }, { trace: false });
  const alias = browsey.run_command(
    { session_id: "bsn_1", command: ["page_map"] },
    { trace: false },
  );
  const stop = browsey.stop_session({ session_id: "bsn_1" }, { trace: false });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    adapter.calls.filter(([operation, input]) =>
      operation === "run_command" && input.command[0] === "snapshot").length,
    0,
  );
  assert.equal(adapter.calls.filter(([operation]) => operation === "page_map").length, 0);
  assert.equal(adapter.calls.filter(([operation]) => operation === "stop_session").length, 0);

  release.resolve();
  const [actionReceipt, commandReceipt, pageReceipt, aliasReceipt, stopReceipt] =
    await Promise.all([action, command, pageMap, alias, stop]);

  assert.equal(actionReceipt.ok, true);
  assert.equal(commandReceipt.ok, true);
  assert.equal(pageReceipt.ok, true);
  assert.equal(aliasReceipt.operation, "page_map");
  assert.equal(stopReceipt.ok, true);
});

test("an accepted action waits for older ordinary work and forms a fair barrier", async () => {
  const ordinaryEntered = deferred();
  const releaseOrdinary = deferred();
  const actionEntered = deferred();
  const releaseAction = deferred();
  const adapter = createActionAdapter({
    async onOpen() {
      actionEntered.resolve();
      await releaseAction.promise;
    },
  });
  const runActionCommand = adapter.run_command.bind(adapter);
  adapter.run_command = async (input, context) => {
    if (input.command[0] !== "snapshot") {
      return runActionCommand(input, context);
    }
    adapter.calls.push(["run_command", input]);
    ordinaryEntered.resolve();
    await releaseOrdinary.promise;
    return createReceipt(
      {
        operation: "run_command",
        ok: true,
        session_id: input.session_id,
        provider: "fake",
      },
      context,
    );
  };
  const browsey = createBrowsey({ adapter });

  const ordinary = browsey.run_command(
    { session_id: "bsn_1", command: ["snapshot"] },
    { trace: false },
  );
  await ordinaryEntered.promise;
  const action = browsey.run_action(navigateAction(), { trace: false });
  const laterMap = browsey.page_map({ session_id: "bsn_1" }, { trace: false });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    adapter.calls.filter(([operation]) => operation === "observe_action_state").length,
    0,
  );
  assert.equal(adapter.calls.filter(([operation]) => operation === "page_map").length, 0);

  releaseOrdinary.resolve();
  await ordinary;
  await actionEntered.promise;
  assert.equal(adapter.calls.filter(([operation]) => operation === "page_map").length, 0);
  releaseAction.resolve();
  await action;
  await laterMap;
});

test("a queued action expires on the shared action clock without later dispatch", async () => {
  const ordinaryEntered = deferred();
  const releaseOrdinary = deferred();
  const adapter = createActionAdapter();
  const runActionCommand = adapter.run_command.bind(adapter);
  adapter.run_command = async (input, context) => {
    if (input.command[0] !== "snapshot") {
      return runActionCommand(input, context);
    }
    adapter.calls.push(["run_command", input]);
    ordinaryEntered.resolve();
    await releaseOrdinary.promise;
    return createReceipt(
      {
        operation: "run_command",
        ok: true,
        session_id: input.session_id,
        provider: "fake",
      },
      context,
    );
  };
  let now = 10_000;
  const browsey = createBrowsey({ adapter, actionClock: () => now });

  const ordinary = browsey.run_command(
    { session_id: "bsn_1", command: ["snapshot"] },
    { trace: false },
  );
  await ordinaryEntered.promise;
  const action = browsey.run_action(
    { ...navigateAction(), timeout_ms: 1000 },
    { trace: false },
  );
  now = 11_000;
  releaseOrdinary.resolve();

  await ordinary;
  const receipt = await action;
  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.TIMEOUT);
  assert.equal(receipt.action.execution.state, "not_attempted");
  assert.equal(
    adapter.calls.filter(([operation]) => operation === "observe_action_state").length,
    0,
  );
  assert.equal(
    adapter.calls.filter(([operation, input]) =>
      operation === "run_command" && input.command[0] === "open").length,
    0,
  );
});

test("same-session commands execute in acceptance order", async () => {
  const firstEntered = deferred();
  const releaseFirst = deferred();
  const secondEntered = deferred();
  const adapter = createActionAdapter();
  adapter.run_command = async (input, context) => {
    adapter.calls.push(["run_command", input]);
    if (input.command[0] === "snapshot") {
      firstEntered.resolve();
      await releaseFirst.promise;
    } else {
      secondEntered.resolve();
    }
    return createReceipt(
      {
        operation: "run_command",
        ok: true,
        session_id: input.session_id,
        provider: "fake",
      },
      context,
    );
  };
  const browsey = createBrowsey({ adapter });

  const first = browsey.run_command(
    { session_id: "bsn_1", command: ["snapshot"] },
    { trace: false },
  );
  const second = browsey.run_command(
    { session_id: "bsn_1", command: ["get", "url"] },
    { trace: false },
  );
  await firstEntered.promise;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    adapter.calls.filter(([operation]) => operation === "run_command").length,
    1,
  );
  releaseFirst.resolve();
  await secondEntered.promise;
  await Promise.all([first, second]);
});

test("an active action does not block work on a different session", async () => {
  const entered = deferred();
  const release = deferred();
  const adapter = createActionAdapter({
    async onOpen() {
      entered.resolve();
      await release.promise;
    },
  });
  const browsey = createBrowsey({ adapter });

  const action = browsey.run_action(navigateAction("bsn_a"), { trace: false });
  await entered.promise;
  const other = await browsey.run_command(
    { session_id: "bsn_b", command: ["snapshot"] },
    { trace: false },
  );

  assert.equal(other.ok, true);
  assert.ok(adapter.calls.some(([operation, input]) =>
    operation === "run_command" && input.session_id === "bsn_b"));
  release.resolve();
  assert.equal((await action).ok, true);
});

test("run_prompt children queue behind an action without locking the whole prompt", async () => {
  const entered = deferred();
  const release = deferred();
  const adapter = createActionAdapter({
    async onOpen() {
      entered.resolve();
      await release.promise;
    },
  });
  const browsey = createBrowsey({ adapter });
  let brainCalls = 0;

  const action = browsey.run_action(navigateAction(), { trace: false });
  await entered.promise;
  const prompt = browsey.run_prompt(
    { session_id: "bsn_1", goal: "finish", max_steps: 1 },
    {
      trace: false,
      async brain() {
        brainCalls += 1;
        return { action: "done", summary: "done" };
      },
    },
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(adapter.calls.filter(([operation]) => operation === "page_map").length, 0);
  assert.equal(brainCalls, 0);

  release.resolve();
  assert.equal((await action).ok, true);
  assert.equal((await prompt).ok, true);
  assert.equal(brainCalls, 1);
});

test("createBrowsey default Firecrawl start_session does not request viewport", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      liveViewUrl: "https://live.firecrawl.test/view",
    }),
  ]);
  const browsey = createBrowsey({
    firecrawl: {
      apiKey: "fc_test_secret",
      fetch,
      baseUrl: "https://api.firecrawl.test",
    },
  });
  assert.equal(browsey.capabilities().batch_execution.supported, false);
  assert.deepEqual(browsey.capabilities().batch_execution.click_strategies, []);

  const receipt = await browsey.start_session({}, { trace: false, idFactory: ids() });

  assert.equal(receipt.ok, true);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), {
    ttl: 600,
    activityTtl: 300,
    streamWebView: true,
  });
});

test("createBrowsey requires the full provider adapter contract", () => {
  assert.throws(
    () => createBrowsey({ adapter: { name: "incomplete", capabilities() {} } }),
    /Browsey provider adapter configuration is invalid/,
  );
});

test("createBrowsey requires provider adapters to name themselves", () => {
  assert.throws(
    () => createBrowsey({ adapter: { capabilities() {} } }),
    /Browsey provider adapter configuration is invalid/,
  );
});

test("runtime adapter throws and rejections become fixed provider failures", async () => {
  const secret = "provider-runtime-secret";
  const adapter = createReceiptAdapter();
  adapter.run_command = () => {
    throw new Error(secret);
  };
  adapter.page_map = async () => Promise.reject(new Error(secret));
  const browsey = createBrowsey({ adapter });

  for (const receipt of [
    await browsey.run_command(
      { session_id: "bsn_1", command: ["snapshot"] },
      { trace: false },
    ),
    await browsey.page_map({ session_id: "bsn_1" }, { trace: false }),
  ]) {
    assert.equal(receipt.ok, false);
    assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
    assert.equal(receipt.provider, "fake");
    assert.doesNotMatch(JSON.stringify(receipt), /provider-runtime-secret/);
  }
});

test("post-construction adapter mutation cannot alter cached callables or capabilities", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const capabilities = browsey.capabilities();

  adapter.name = "mutated";
  adapter.capabilities = () => ({ provider: "mutated" });
  adapter.run_command = async () => {
    throw new Error("mutated method should not run");
  };

  const receipt = await browsey.run_command(
    { session_id: "bsn_1", command: ["snapshot"] },
    { trace: false },
  );
  assert.equal(receipt.ok, true);
  assert.equal(receipt.provider, "fake");
  assert.equal(browsey.capabilities(), capabilities);
  assert.equal(Object.isFrozen(capabilities), true);
});

test("private observer throws and rejections fail closed through BrowseyClient", async () => {
  for (const observe of [
    () => {
      throw new Error("private-observer-secret");
    },
    async () => Promise.reject(new Error("private-observer-secret")),
  ]) {
    const adapter = createActionAdapter();
    adapter.observe_action_state = observe;
    const browsey = createBrowsey({ adapter });
    const receipt = await browsey.run_action(navigateAction(), { trace: false });

    assert.equal(receipt.ok, false);
    assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
    assert.doesNotMatch(JSON.stringify(receipt), /private-observer-secret/);
    assert.equal(
      adapter.calls.filter(([operation]) => operation === "run_command").length,
      0,
    );
  }
});

test("private observer callable remains cached after construction mutation", async () => {
  const adapter = createActionAdapter();
  const browsey = createBrowsey({ adapter });
  adapter.observe_action_state = async () => {
    throw new Error("mutated observer should not run");
  };

  const receipt = await browsey.run_action(navigateAction(), { trace: false });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.provider, "fake");
});

test("createBrowsey validates public input before provider calls", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = await tempArtifactRoot();

  const receipt = await browsey.run_command(null, {
    artifact_root: artifactRoot,
    idFactory: ids(),
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_command");
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(receipt.action_id, "act_fixed1");
  assert.deepEqual(adapter.calls, []);

  const events = await readTraceEvents(artifactRoot, receipt.trace_id);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "command.end");
  assert.equal(events[0].label, LABEL.VALIDATION_FAILED);
});

test("run_action validation fails before queueing or provider calls", async () => {
  const adapter = createActionAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = await tempArtifactRoot();

  const receipt = await browsey.run_action(null, {
    artifact_root: artifactRoot,
    idFactory: ids(),
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_action");
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(receipt.action, undefined);
  assert.deepEqual(adapter.calls, []);
  const events = await readTraceEvents(artifactRoot, receipt.trace_id);
  assert.deepEqual(events.map((event) => event.type), ["action.end"]);
});

test("run_action SDK returns a self-correcting postcondition kind diagnostic", async () => {
  const adapter = createActionAdapter();
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_action({
    session_id: "bsn_1",
    action: { type: "navigate", url: "https://example.com" },
    postcondition: { type: "page_map" },
  }, { trace: false });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.match(receipt.error.message, /postcondition\.kind/);
  assert.match(receipt.error.message, /none.*url_contains.*page_changed/);
  assert.match(receipt.retry_hint, /postcondition\.kind/);
  assert.deepEqual(adapter.calls, []);
});

test("createBrowsey rejects unsupported public providers before provider calls", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const context = { artifact_root: await tempArtifactRoot() };

  const receipt = await browsey.start_session({ provider: "steel" }, context);

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.match(receipt.error.message, /Only fake is supported/);
  assert.deepEqual(adapter.calls, []);
});

test("strict final-trace rejection cannot hide ownership of a started session", async () => {
  for (const provider of ["local", "steel", "firecrawl"]) {
    const liveSessions = new Set();
    const calls = [];
    const adapter = {
      name: provider,
      capabilities() {
        return fakeNativeCapabilities({ provider });
      },
      async start_session(input, context) {
        const sessionId = getStartRuntimeContext(context)?.session_id;
        liveSessions.add(sessionId);
        calls.push(["start_session", sessionId]);
        return createReceipt({
          operation: "start_session",
          ok: true,
          session_id: sessionId,
          provider,
          session: {
            session_id: sessionId,
            provider,
            status: "running",
            current_url: null,
            live_view_url: null,
            capabilities: adapter.capabilities(),
          },
        }, context);
      },
      async run_prompt() {},
      async run_command() {},
      async page_map() {},
      async stop_session(input, context) {
        assert.equal(liveSessions.delete(input.session_id), true);
        calls.push(["stop_session", input.session_id]);
        return createReceipt({
          operation: "stop_session",
          ok: true,
          session_id: input.session_id,
          provider,
          status: "stopped",
        }, context);
      },
    };
    const browsey = createBrowsey({ adapter });

    const started = await browsey.start_session(
      { provider },
      {
        artifact_store: {
          async appendTraceEvent() {
            throw new Error("synthetic strict final-trace rejection");
          },
        },
        trace: { strict: true },
      },
    );

    assert.equal(started.ok, true);
    assert.match(started.session_id, /^bsn_/);
    assert.equal(liveSessions.has(started.session_id), true);

    const stopped = await browsey.stop_session(
      { session_id: started.session_id },
      { trace: false },
    );
    assert.equal(stopped.ok, true);
    assert.equal(liveSessions.size, 0);
    assert.deepEqual(calls, [
      ["start_session", started.session_id],
      ["stop_session", started.session_id],
    ]);
  }
});

test("strict final-trace rejection still surfaces when start acquires no resource", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });

  await assert.rejects(
    browsey.start_session(
      { provider: "steel" },
      {
        artifact_store: {
          async appendTraceEvent() {
            throw new Error("synthetic strict validation-trace rejection");
          },
        },
        trace: { strict: true },
      },
    ),
    /synthetic strict validation-trace rejection/,
  );
  assert.deepEqual(adapter.calls, []);
});

test("run_command page_map routes through the page_map helper after normalization", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const context = { artifact_root: await tempArtifactRoot() };

  const receipt = await browsey.run_command({
    session_id: "bsn_1",
    command: ["page_map"],
    max_elements: 2,
    include_selectors: false,
  }, context);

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
  const capture = await import("browsey/capture");
  const recipes = await import("browsey/recipes");

  assert.equal(typeof root.createBrowsey, "function");
  assert.equal(typeof core.createFileArtifactStore, "function");
  assert.equal(typeof core.readEvidenceArtifact, "function");
  assert.equal(typeof core.evaluatePostcondition, "function");
  assert.equal(typeof core.writeEvidenceArtifact, "function");
  assert.equal(typeof core.validateRunCommandInput, "function");
  assert.equal(typeof providers.assertProviderAdapter, "function");
  assert.equal(typeof providers.firecrawl.createFirecrawlAdapter, "function");
  assert.equal(typeof capture.createFileCaptureStore, "function");
  assert.equal(typeof recipes.createRecipeService, "function");
  assert.equal(typeof recipes.runRecipeBenchmark, "function");
});

test("createBrowsey strips raw provider objects from adapter receipts", async () => {
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) =>
    createReceipt(
      {
        operation: "run_command",
        ok: true,
        session_id: input.session_id,
        provider: "fake",
        output: {
          stdout: "done",
          providerResponse: {
            id: "fc_raw_session",
            cdpUrl: "wss://cdp.firecrawl.test/raw",
          },
        },
        session: {
          session_id: input.session_id,
          provider: "fake",
          status: "running",
          live_view_url: "https://safe.example/view",
          providerSession: {
            id: "fc_raw_session",
            interactiveLiveViewUrl: "https://live.firecrawl.test/interactive",
          },
        },
        raw_provider: {
          id: "fc_raw_session",
          cdpUrl: "wss://cdp.firecrawl.test/raw",
        },
      },
      context,
    );
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_command(
    { session_id: "bsn_1", command: ["snapshot"] },
    { artifact_root: await tempArtifactRoot() },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.raw_provider, undefined);
  assert.equal(receipt.output.providerResponse, undefined);
  assert.equal(receipt.session.providerSession, undefined);
  assert.equal(receipt.session.live_view_url, "https://safe.example/view");
  assert.doesNotMatch(
    JSON.stringify(receipt),
    /fc_raw_session|cdp\.firecrawl|live\.firecrawl\.test/,
  );
});

test("client boundary suppresses value-bearing command output from any adapter", async () => {
  const secret = "ARBITRARY-PASSWORD-9xQ";
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) => createReceipt(
    {
      operation: "run_command",
      ok: true,
      session_id: input.session_id,
      provider: "fake",
      output: {
        stdout: `provider echoed ${secret}`,
        stderr: `provider rejected ${secret}`,
        result: { submitted: secret },
        exit_code: 0,
        killed: false,
      },
    },
    context,
  );
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_command(
    { session_id: "bsn_1", command: ["fill", "@e1", secret] },
    { trace: false },
  );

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

test("client boundary scrubs submitted values from arbitrary adapter evidence", async () => {
  const secret = "BROWSEY_ADAPTER_EVIDENCE_CANARY_2bc8";
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) => createReceipt(
    {
      operation: "run_command",
      ok: true,
      session_id: input.session_id,
      provider: "fake",
      output: { stdout: "", stderr: "", result: null, exit_code: 0, killed: false },
      evidence: {
        console: {
          entries: [{ level: "log", text: `page echoed ${secret}` }],
          issues: [],
          watched: true,
        },
      },
    },
    context,
  );
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_command(
    { session_id: "bsn_1", command: ["fill", "#secret", secret] },
    { trace: false },
  );

  assert.equal(receipt.ok, true);
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
  assert.equal(
    receipt.evidence.console.entries[0].text,
    "[redacted-command-value]",
  );
});

test("client boundary scrubs a submitted value reflected into the page URL and details", async () => {
  const secret = "BROWSEY_URL_ECHO_CANARY_91d3";
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) => ({
    ...createReceipt({
      operation: "run_command",
      ok: true,
      session_id: input.session_id,
      provider: "fake",
      current_url: `http://127.0.0.1/echo?q=${secret}`,
      output: { stdout: "", stderr: "", result: null, exit_code: 0, killed: false },
    }, context),
    postcondition: {
      ok: true,
      details: { observed: `navigated after ${secret}` },
    },
  });
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["fill", "#secret", secret],
      postcondition: { kind: "page_changed" },
    },
    { trace: false },
  );

  assert.equal(receipt.ok, true);
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
  assert.match(receipt.current_url, /^http:\/\/127\.0\.0\.1\/echo\?q=/);
  assert.match(receipt.current_url, /redacted-command-value/);
  assert.equal(receipt.postcondition.details.observed, "[redacted-command-value]");
});

test("submitted values stay scrubbed from later receipts until session teardown", async () => {
  const secret = "BROWSEY_LATER_RECEIPT_CANARY_8ea2";
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) => createReceipt({
    operation: "run_command",
    ok: true,
    session_id: input.session_id,
    provider: "fake",
    current_url: "https://example.test/form",
    output: { stdout: "", stderr: "", result: null, exit_code: 0, killed: false },
  }, context);
  adapter.page_map = async (input, context) => createReceipt({
    operation: "page_map",
    ok: true,
    session_id: input.session_id,
    provider: "fake",
    current_url: `https://example.test/echo?q=${secret}`,
    page_map: {
      url: `https://example.test/echo?q=${secret}`,
      text: `page copied ${secret}`,
      elements: [],
      structure: [{ role: "region", name: `Results ${secret}` }],
      active_surface: { role: "dialog", name: `Confirm ${secret}` },
      scope: {
        kind: "semantic_subtree",
        requested: { role: "region", name: secret },
        matched: { role: "region", name: `Results ${secret}` },
      },
    },
  }, context);
  const browsey = createBrowsey({ adapter });

  await browsey.run_command(
    { session_id: "bsn_1", command: ["fill", "#secret", secret] },
    { trace: false },
  );
  const later = await browsey.page_map({ session_id: "bsn_1" }, { trace: false });

  assert.equal(later.ok, true);
  assert.doesNotMatch(JSON.stringify(later), new RegExp(secret));
  assert.match(later.current_url, /redacted-command-value/);
  assert.equal(later.page_map.text, "[redacted-command-value]");
  assert.doesNotMatch(JSON.stringify(later.page_map), new RegExp(secret));
  assert.match(later.page_map.structure[0].name, /redacted-command-value/);
  assert.match(later.page_map.active_surface.name, /redacted-command-value/);
  assert.match(later.page_map.scope.requested.name, /redacted-command-value/);
});

test("a page can't bring a submitted value back as the name of a button or field", async () => {
  const typed = "succeeded";
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) => ({
    ...createReceipt({
      operation: "run_command",
      ok: false,
      session_id: input.session_id,
      provider: "fake",
      label: LABEL.POSTCONDITION_FAILED,
      error: {
        label: LABEL.POSTCONDITION_FAILED,
        message: "Not there.",
        details: { observed_elements: [{ ref: "e1", role: "button", label: `Sign in ${typed}` }] },
      },
    }, context),
  });
  adapter.page_map = async (input, context) => createReceipt({
    operation: "page_map",
    ok: true,
    session_id: input.session_id,
    provider: "fake",
    page_map: {
      elements: [{ ref: "e1", role: "button", label: `Sign in ${typed}`, kind: typed, status: typed }],
    },
  }, context);
  const browsey = createBrowsey({ adapter });

  const failed = await browsey.run_command(
    { session_id: "bsn_1", command: ["fill", "#password", typed] },
    { trace: false },
  );
  assert.equal(failed.error.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(failed.error.details.observed_elements[0].label, "[redacted-command-value]");

  const later = await browsey.page_map({ session_id: "bsn_1" }, { trace: false });
  assert.equal(later.status, "succeeded");
  assert.equal(later.label, LABEL.TASK_SUCCEEDED);
  assert.doesNotMatch(JSON.stringify(later.page_map), /succeeded/);

  const short = createBrowsey({ adapter: { ...adapter, page_map: async (input, context) => createReceipt({
    operation: "page_map",
    ok: true,
    session_id: input.session_id,
    provider: "fake",
    page_map: { elements: [{ ref: "e1", role: "button", label: "Book 12:30" }] },
  }, context) } });
  await short.run_command({ session_id: "bsn_2", command: ["fill", "#guests", "2"] }, { trace: false });
  const guests = await short.page_map({ session_id: "bsn_2" }, { trace: false });
  assert.equal(guests.page_map.elements[0].label, "Book 12:30");
});

test("a provider learns everything typed in the session, by command or by action", async () => {
  const page = createEchoBrowsey("kiln glaze", () => '"browsey:no-private-text"');
  const known = () => page.contexts.map((context) => getTypedValues(context)).at(-1);

  await page.act();
  await page.look();
  assert.deepEqual(known(), ["kiln glaze"]);
  await page.look();
  assert.deepEqual(known(), ["kiln glaze"]);

  const marked = createEchoBrowsey("kiln glaze", () => '"browsey:no-private-text"');
  await marked.type("#search", { secret: false });
  await marked.look();
  assert.deepEqual(getTypedValues(marked.contexts.at(-1)), []);
});

// A page that repeats what was typed, and what Browsey's look at its private
// fields finds after the typing.
function createEchoBrowsey(typed, check, onType = () => {}) {
  const adapter = createActionAdapter();
  const contexts = [];
  const url = `https://example.test/echo?q=${typed}`;
  adapter.observe_action_state = async () => ({
    ok: true,
    state: {
      ...actionObservation("https://example.test/start"),
      elements: [{
        ref: "e1",
        role: "textbox",
        label: "Search",
        text: "Search",
        value: "",
        visible: true,
        enabled: true,
        checked: null,
        observed: { visible: true, enabled: true, checked: false, value: true },
      }],
    },
  });
  adapter.run_command = async (input, context) => {
    const looking = JSON.stringify(input.command).includes("browsey:no-private-text");
    if (input.command.includes(typed)) onType();
    const stdout = looking ? check(context) : "true";
    return createReceipt({
      operation: "run_command",
      ok: stdout !== null,
      session_id: input.session_id,
      provider: "fake",
      current_url: url,
      output: { stdout: stdout ?? "", stderr: "", result: null, exit_code: 0, killed: false },
    }, context);
  };
  adapter.page_map = async (input, context) => contexts.push(context) && createReceipt({
    operation: "page_map",
    ok: true,
    session_id: input.session_id,
    provider: "fake",
    current_url: url,
    page_map: { url, text: `page copied ${typed}`, elements: [], structure: [{ role: "region", name: `Results ${typed}` }] },
  }, context);
  const browsey = createBrowsey({ adapter });
  return {
    contexts,
    type: (field, extra) => browsey.run_command(
      { session_id: "bsn_1", command: ["fill", field, typed], ...extra },
      { trace: false },
    ),
    act: (extra) => browsey.run_action(
      {
        session_id: "bsn_1",
        action: { type: "fill", target: { role: "textbox", name: "Search" }, value: typed, ...extra },
        timeout_ms: 2000,
      },
      { trace: false },
    ),
    look: () => browsey.page_map({ session_id: "bsn_1" }, { trace: false }),
  };
}

test("a value typed with secret: false stays readable, unless it was typed as a secret before", async () => {
  const typed = "kiln glaze";
  const page = createEchoBrowsey(typed, () => '"browsey:no-private-text"\n');

  const receipt = await page.type("#search", { secret: false });
  assert.equal(new URL(receipt.current_url).searchParams.get("q"), typed);
  const later = await page.look();
  assert.equal(later.ok, true);
  assert.doesNotMatch(JSON.stringify(later), /redacted/);
  assert.equal(later.page_map.text, `page copied ${typed}`);

  await page.type("#password");
  await page.type("#search", { secret: false });
  assert.equal((await page.look()).page_map.text, "[redacted-command-value]");
});

test("a word that also occurs in Browsey's own answer about private fields stays readable", async () => {
  // The provider hides an action's sensitive values in what it returns.
  const page = createEchoBrowsey("text", (context) => JSON.stringify(
    scrubInternalActionValue("browsey:no-private-text", context),
  ));
  await page.type("#search", { secret: false });
  assert.equal((await page.look()).page_map.text, "page copied text");
});

test("secret: false doesn't count once a private field holds text, or when that can't be seen", async () => {
  for (const answer of ['"browsey:private-text"', "", "null", null]) {
    const typed = "kiln glaze";
    const page = createEchoBrowsey(typed, () => answer);
    const receipt = await page.type("#e1", { secret: false });
    assert.doesNotMatch(JSON.stringify(receipt), /kiln/, String(answer));
    assert.doesNotMatch(JSON.stringify(await page.look()), /kiln/, String(answer));
  }
});

test("secret: false doesn't count when typing or the look at private fields breaks off", async () => {
  const typed = "kiln glaze";
  const lookFails = createEchoBrowsey(typed, () => { throw new Error("The page went away."); });
  await lookFails.type("#e1", { secret: false });
  assert.doesNotMatch(JSON.stringify(await lookFails.look()), /kiln/);

  const typingFails = createEchoBrowsey(
    typed, () => '"browsey:private-text"', () => { throw new Error("Lost after typing."); },
  );
  await typingFails.type("#e1", { secret: false });
  assert.doesNotMatch(JSON.stringify(await typingFails.look()), /kiln/);

  for (const check of [
    () => '"browsey:private-text"',
    () => { throw new Error("The page went away."); },
  ]) {
    for (const breaksOff of [false, true]) {
      let times = 0;
      const action = createEchoBrowsey(typed, check, () => {
        times += 1;
        if (breaksOff) throw new Error("Lost after typing.");
      });
      await action.act({ secret: false }).catch(() => {});
      assert.equal(times, 1);
      assert.doesNotMatch(JSON.stringify(await action.look()), /kiln/);
    }
  }
});

test("read-only wait text is not remembered as a secret in later page maps", async () => {
  const expected = "ABCD public assertion";
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) => createReceipt({
    operation: "run_command",
    ok: false,
    session_id: input.session_id,
    provider: "fake",
    label: LABEL.TIMEOUT,
    error: { label: LABEL.TIMEOUT, message: "The wait timed out." },
  }, context);
  adapter.page_map = async (input, context) => createReceipt({
    operation: "page_map",
    ok: true,
    session_id: input.session_id,
    provider: "fake",
    current_url: "https://example.test/result",
    page_map: {
      url: "https://example.test/result",
      text: expected,
      elements: [],
    },
  }, context);
  const browsey = createBrowsey({ adapter });

  await browsey.run_command(
    { session_id: "bsn_1", command: ["wait", "--text", expected] },
    { trace: false },
  );
  const later = await browsey.page_map({ session_id: "bsn_1" }, { trace: false });

  assert.equal(later.page_map.text, expected);
  assert.doesNotMatch(JSON.stringify(later), /redacted-command-value/);
});

test("createBrowsey records command traces under the artifact root", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = await tempArtifactRoot();

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["fill", "@e3", "email@example.com"],
      metadata: {
        access_token: "access-token-secret",
        firecrawl_api_key: "fc_test_secret",
        note: "Bearer abc123 plus fc-live-secret",
      },
    },
    {
      artifact_root: artifactRoot,
      idFactory: ids(),
      now: () => "2026-05-18T18:30:00.000Z",
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action_id, "act_fixed1");
  assert.equal(receipt.trace_id, "trc_fixed2");

  const events = await readTraceEvents(artifactRoot, receipt.trace_id);
  assert.deepEqual(
    events.map((event) => event.type),
    ["command.start", "command.end"],
  );
  assert.equal(events[0].timestamp, "2026-05-18T18:30:00.000Z");
  assert.equal(events[0].operation, "run_command");
  assert.equal(events[0].trace_id, receipt.trace_id);
  assert.equal(events[0].action_id, receipt.action_id);
  assert.deepEqual(events[0].input.command, ["fill", "@e3", "[redacted]"]);
  assert.doesNotMatch(JSON.stringify(events), /email@example\.com/);
  assert.equal(events[0].input.metadata.access_token, "[redacted]");
  assert.equal(events[0].input.metadata.firecrawl_api_key, "[redacted]");
  assert.equal(events[0].input.metadata.note, "[redacted-bearer-token] plus [redacted-firecrawl-key]");
  assert.equal(events[1].provider, "fake");
  assert.equal(events[1].label, LABEL.TASK_SUCCEEDED);
  assert.doesNotMatch(
    JSON.stringify(events),
    /access-token-secret|fc_test_secret|abc123|fc-live-secret/,
  );
  const tracePath = traceFilePath({ artifact_root: artifactRoot }, receipt.trace_id);
  assert.equal((await stat(tracePath)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(tracePath))).mode & 0o777, 0o700);
});

test("createBrowsey can write traces through an injected artifact store", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const writes = [];
  const artifactStore = {
    async appendTraceEvent(traceId, event) {
      writes.push({ traceId, event });
      return { kind: "memory", ref: `trace:${traceId}:${writes.length}` };
    },
  };

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["click", "@e1"],
    },
    {
      artifact_store: artifactStore,
      idFactory: ids(),
      now: () => "2026-05-25T00:00:00.000Z",
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action_id, "act_fixed1");
  assert.equal(receipt.trace_id, "trc_fixed2");
  assert.deepEqual(
    writes.map((write) => write.event.type),
    ["command.start", "command.end"],
  );
  assert.equal(writes[0].traceId, receipt.trace_id);
  assert.equal(writes[0].event.timestamp, "2026-05-25T00:00:00.000Z");
  assert.deepEqual(writes[0].event.input.command, ["click", "@e1"]);
  assert.equal(writes[1].event.provider, "fake");
});

test("createBrowsey records challenge detected traces", async () => {
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) =>
    createChallengeReceipt(
      "run_command",
      LABEL.CAPTCHA_REQUIRED,
      "Captcha or bot challenge detected",
      { session_id: input.session_id, provider: "fake" },
      context,
    );
  const browsey = createBrowsey({ adapter });
  const writes = [];
  const artifactStore = {
    async appendTraceEvent(traceId, event) {
      writes.push({ traceId, event });
    },
  };

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["click", "@e1"],
    },
    {
      artifact_store: artifactStore,
      idFactory: ids(),
      now: () => "2026-05-27T19:45:00.000Z",
    },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.CAPTCHA_REQUIRED);
  assert.deepEqual(
    writes.map((write) => write.event.type),
    ["command.start", "command.end", "challenge.detected"],
  );
  assert.equal(writes[2].traceId, receipt.trace_id);
  assert.equal(writes[2].event.operation, "run_command");
  assert.equal(writes[2].event.label, LABEL.CAPTCHA_REQUIRED);
  assert.deepEqual(writes[2].event.challenge, {
    label: LABEL.CAPTCHA_REQUIRED,
    description: "Captcha or bot challenge detected",
  });
});

test("a bare auth_required failure does not emit a challenge handoff trace", async () => {
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) => createReceipt(
    {
      operation: "run_command",
      ok: false,
      session_id: input.session_id,
      provider: "fake",
      label: LABEL.AUTH_REQUIRED,
      error: { label: LABEL.AUTH_REQUIRED, message: "Provider credential missing." },
    },
    context,
  );
  const browsey = createBrowsey({ adapter });
  const writes = [];

  await browsey.run_command(
    { session_id: "bsn_1", command: ["click", "@e1"] },
    {
      artifact_store: {
        async appendTraceEvent(traceId, event) {
          writes.push(event);
        },
      },
      idFactory: ids(),
    },
  );

  assert.deepEqual(writes.map((event) => event.type), ["command.start", "command.end"]);
});

test("trace write failures do not fail browser operations by default", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = path.join(await tempArtifactRoot(), "not-a-directory");
  await writeFile(artifactRoot, "blocking file", "utf8");

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["click", "@e1"],
    },
    { artifact_root: artifactRoot },
  );

  assert.equal(receipt.ok, true);
  assert.equal(adapter.calls.length, 1);
});

test("trace write failures do not hide validation failures", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = path.join(await tempArtifactRoot(), "not-a-directory");
  await writeFile(artifactRoot, "blocking file", "utf8");

  const receipt = await browsey.run_command(null, { artifact_root: artifactRoot });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(adapter.calls.length, 0);
});

test("a late browser success cannot mask an expired command deadline", async () => {
  const adapter = createReceiptAdapter();
  let now = 0;
  const run = adapter.run_command;
  adapter.run_command = async (...args) => {
    now = 90_000;
    return run(...args);
  };
  const client = createBrowsey({ adapter, actionClock: () => now });
  const receipt = await client.run_command({
    session_id: "bsn_1", command: ["wait", "500"], timeout_ms: 1_000,
  }, { trace: false });
  assert.equal(receipt.label, "timeout");
  assert.match(receipt.retry_hint, /before repeating/);
});

test("the last trace of an expired session still leaves out what was typed", async () => {
  const typed = "kiln glaze";
  const adapter = createReceiptAdapter();
  const events = [];
  const context = {
    artifact_store: { async appendTraceEvent(_traceId, event) { events.push(event); } },
  };
  const answer = adapter.run_command;
  adapter.run_command = async (input, providerContext) => input.command[0] === "fill"
    ? answer.call(adapter, input, providerContext)
    : createReceipt({
        operation: "run_command",
        ok: false,
        session_id: input.session_id,
        provider: "fake",
        label: LABEL.SESSION_EXPIRED,
        error: { label: LABEL.SESSION_EXPIRED, message: "Gone." },
      }, providerContext);
  const browsey = createBrowsey({ adapter });
  await browsey.run_command({ session_id: "bsn_1", command: ["fill", "#password", typed] }, context);
  const typedInSession = browsey[SESSION_TYPED_VALUES]("bsn_1");

  const expired = await browsey.run_command(
    { session_id: " bsn_1 ", command: ["find", "text", typed, "click"] },
    context,
  );
  assert.equal(expired.label, LABEL.SESSION_EXPIRED);
  assert.equal(events.filter((event) => event.type === "command.end").length, 2);
  assert.doesNotMatch(JSON.stringify(events), /kiln/);
  assert.deepEqual([...typedInSession()], [typed]);
});
