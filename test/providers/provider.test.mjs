import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import { createReceipt } from "../../src/core/receipts.mjs";
import { deriveCapabilities } from "../../src/core/sessions.mjs";
import {
  assertProviderAdapter,
  enforceProviderReceiptBoundary,
  snapshotProviderAdapter,
} from "../../src/providers/provider.mjs";

function nativeCapabilities(provider = "contract-fake") {
  return {
    schema_version: 1,
    provider,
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

function createContractAdapter(overrides = {}) {
  return {
    name: "contract-fake",
    capabilities() {
      return nativeCapabilities();
    },
    async start_session() {},
    async run_prompt() {},
    async run_command() {},
    async page_map() {},
    async stop_session() {},
    ...overrides,
  };
}

function expectation(operation, overrides = {}) {
  const native = nativeCapabilities();
  return {
    operation,
    provider: "contract-fake",
    session_id: "bsn_1",
    trace_id: "trc_1",
    action_id: "act_1",
    native_capabilities: native,
    final_capabilities: deriveCapabilities(native, { action_observer: false }),
    ...overrides,
  };
}

function receiptContext() {
  return { trace_id: "trc_1", action_id: "act_1" };
}

test("ProviderAdapter contract requires name and public operations", () => {
  const adapter = createContractAdapter();

  assert.equal(assertProviderAdapter(adapter), adapter);
  assert.throws(() => assertProviderAdapter(null), /requires a provider adapter/);
  assert.throws(
    () => assertProviderAdapter({ ...adapter, name: "" }),
    /missing name/,
  );
  assert.throws(
    () => assertProviderAdapter({ ...adapter, run_command: undefined }),
    /missing method: run_command/,
  );
});

test("construction snapshots identity, capabilities, and bound callables exactly once", async () => {
  let nameReads = 0;
  let capabilityCalls = 0;
  let commandReads = 0;
  let observerReads = 0;
  const adapter = createContractAdapter();
  Object.defineProperties(adapter, {
    name: {
      configurable: true,
      get() {
        nameReads += 1;
        return "contract-fake";
      },
    },
    capabilities: {
      configurable: true,
      value() {
        capabilityCalls += 1;
        return nativeCapabilities();
      },
    },
    run_command: {
      configurable: true,
      get() {
        commandReads += 1;
        return async function runCommand() {
          return this === adapter;
        };
      },
    },
    observe_action_state: {
      configurable: true,
      get() {
        observerReads += 1;
        return async function observe() {
          return this === adapter;
        };
      },
    },
  });

  const snapshot = snapshotProviderAdapter(adapter);
  Object.defineProperty(adapter, "name", { value: "mutated" });
  Object.defineProperty(adapter, "run_command", { value: async () => false });
  Object.defineProperty(adapter, "observe_action_state", { value: async () => false });

  assert.equal(snapshot.provider, "contract-fake");
  assert.equal(snapshot.native_capabilities.provider, "contract-fake");
  assert.equal(await snapshot.operations.run_command(), true);
  assert.equal(await snapshot.observe_action_state(), true);
  assert.deepEqual(
    { nameReads, capabilityCalls, commandReads, observerReads },
    { nameReads: 1, capabilityCalls: 1, commandReads: 1, observerReads: 1 },
  );
});

test("construction failures are uniformly sanitized", () => {
  const secret = "provider-secret-body";
  const cases = [
    null,
    createContractAdapter({ name: "" }),
    createContractAdapter({ run_command: null }),
    createContractAdapter({ capabilities: () => ({ provider: "contract-fake" }) }),
  ];
  const throwing = createContractAdapter();
  Object.defineProperty(throwing, "name", {
    get() {
      throw new Error(secret);
    },
  });
  cases.push(throwing);

  for (const adapter of cases) {
    assert.throws(
      () => snapshotProviderAdapter(adapter),
      (error) => {
        assert.equal(error.constructor, TypeError);
        assert.equal(error.message, "Browsey provider adapter configuration is invalid.");
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(String(error), /provider-secret-body/);
        return true;
      },
    );
  }
});

test("throwing capability and optional-observer getters fail construction safely", () => {
  const secret = "construction-provider-secret";
  let getterCalls = 0;
  const capabilityGetter = createContractAdapter();
  Object.defineProperty(capabilityGetter, "capabilities", {
    get() {
      getterCalls += 1;
      throw new Error(secret);
    },
  });
  const observerGetter = createContractAdapter();
  Object.defineProperty(observerGetter, "observe_action_state", {
    get() {
      getterCalls += 1;
      throw new Error(secret);
    },
  });

  for (const adapter of [capabilityGetter, observerGetter]) {
    assert.throws(
      () => snapshotProviderAdapter(adapter),
      (error) => {
        assert.equal(error.message, "Browsey provider adapter configuration is invalid.");
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(String(error), /construction-provider-secret/);
        return true;
      },
    );
  }
  assert.equal(getterCalls, 2);
});

test("ProviderAdapter receipt boundary rejects non-receipt values", () => {
  const receipt = enforceProviderReceiptBoundary(
    expectation("run_command"),
    null,
    receiptContext(),
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_command");
  assert.equal(receipt.provider, "contract-fake");
  assert.equal(receipt.session_id, "bsn_1");
  assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
});

test("ProviderAdapter receipt boundary strips and redacts nested provider data", () => {
  const receipt = createReceipt({
    operation: "page_map",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
    current_url: "https://person:password@example.test/path?token=secret&safe=visible",
    page_map: {
      source: "fake",
      elements: [
        {
          ref: "submit",
          label: "Submit",
          provider_response: {
            id: "raw-provider-id",
            cdpUrl: "wss://provider.example/raw",
          },
        },
      ],
      raw: {
        firecrawl_session: "raw-provider-id",
      },
    },
    output: {
      stdout: "ok Bearer provider-secret",
      sdk_response: {
        authorization: "Bearer provider-secret",
      },
    },
  }, receiptContext());

  const bounded = enforceProviderReceiptBoundary(
    expectation("page_map"),
    receipt,
    receiptContext(),
  );

  assert.equal(bounded.ok, true);
  assert.equal(bounded.page_map.raw, undefined);
  assert.equal(bounded.page_map.elements[0].provider_response, undefined);
  assert.equal(bounded.output.sdk_response, undefined);
  assert.match(bounded.current_url, /safe=visible/);
  assert.doesNotMatch(
    JSON.stringify(bounded),
    /raw-provider-id|provider\.example|provider-secret|person|password|token=secret/,
  );
});

test("ProviderAdapter boundary rejects correlation and outcome contradictions", () => {
  const base = createReceipt({
    operation: "run_command",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
  }, receiptContext());

  for (const invalid of [
    { ...base, operation: "page_map" },
    { ...base, provider: "other" },
    { ...base, session_id: "provider_raw" },
    { ...base, trace_id: "trc_wrong" },
    { ...base, action_id: "act_wrong" },
    { ...base, label: "made_up_provider_label" },
    { ...base, label: LABEL.PROVIDER_FAILED },
    { ...base, status: "failed" },
    { ...base, human_required: true },
    { ...base, error: { label: LABEL.PROVIDER_FAILED, message: "bad" } },
  ]) {
    const bounded = enforceProviderReceiptBoundary(
      expectation("run_command"),
      invalid,
      receiptContext(),
    );
    assert.equal(bounded.ok, false);
    assert.equal(bounded.label, LABEL.PROVIDER_FAILED);
  }
});

test("blocked receipts require challenge vocabulary, not merely a matching core label", () => {
  const invalid = createReceipt({
    operation: "run_command",
    ok: false,
    session_id: "bsn_1",
    provider: "contract-fake",
    status: "blocked",
    label: LABEL.PROVIDER_FAILED,
    challenge: { label: LABEL.PROVIDER_FAILED, description: "blocked" },
    human_required: true,
    error: null,
  }, receiptContext());

  const bounded = enforceProviderReceiptBoundary(
    expectation("run_command"),
    invalid,
    receiptContext(),
  );
  assert.equal(bounded.ok, false);
  assert.equal(bounded.label, LABEL.PROVIDER_FAILED);
  assert.equal(bounded.status, "failed");

  const mismatched = createReceipt({
    operation: "run_command",
    ok: false,
    session_id: "bsn_1",
    provider: "contract-fake",
    status: "blocked",
    label: LABEL.CAPTCHA_REQUIRED,
    challenge: { label: LABEL.MFA_REQUIRED, description: "blocked" },
    human_required: true,
    error: null,
  }, receiptContext());
  assert.equal(
    enforceProviderReceiptBoundary(
      expectation("run_command"),
      mismatched,
      receiptContext(),
    ).label,
    LABEL.PROVIDER_FAILED,
  );
});

test("start boundary requires the client-minted ID and exact native capabilities", () => {
  const native = nativeCapabilities();
  const final = deriveCapabilities(native, { action_observer: false });
  const base = createReceipt({
    operation: "start_session",
    ok: true,
    session_id: "bsn_expected",
    provider: "contract-fake",
    session: {
      session_id: "bsn_expected",
      provider: "contract-fake",
      status: "running",
      current_url: null,
      live_view_url: null,
      capabilities: native,
    },
  }, receiptContext());
  const expected = expectation("start_session", {
    session_id: "bsn_expected",
    native_capabilities: native,
    final_capabilities: final,
  });

  const bounded = enforceProviderReceiptBoundary(expected, base, receiptContext());
  assert.equal(bounded.ok, true);
  assert.equal(bounded.session.capabilities, final);

  for (const invalid of [
    {
      ...base,
      session_id: "provider_raw",
      session: { ...base.session, session_id: "provider_raw" },
    },
    {
      ...base,
      session: { ...base.session, capabilities: { ...native, page_map: false } },
    },
  ]) {
    const rejected = enforceProviderReceiptBoundary(expected, invalid, receiptContext());
    assert.equal(rejected.ok, false);
    assert.equal(rejected.label, LABEL.PROVIDER_FAILED);
  }
});

test("hostile receipt graphs fail closed without evaluating getters", () => {
  let getterCalls = 0;
  const hostile = createReceipt({
    operation: "run_command",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
  }, receiptContext());
  Object.defineProperty(hostile, "output", {
    enumerable: true,
    get() {
      getterCalls += 1;
      throw new Error("provider-secret");
    },
  });

  const bounded = enforceProviderReceiptBoundary(
    expectation("run_command"),
    hostile,
    receiptContext(),
  );
  assert.equal(bounded.ok, false);
  assert.equal(bounded.label, LABEL.PROVIDER_FAILED);
  assert.equal(getterCalls, 0);
  assert.doesNotMatch(JSON.stringify(bounded), /provider-secret/);

  const cyclic = createReceipt({
    operation: "run_command",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
    output: {},
  }, receiptContext());
  cyclic.output.self = cyclic.output;
  const cycleResult = enforceProviderReceiptBoundary(
    expectation("run_command"),
    cyclic,
    receiptContext(),
  );
  assert.equal(cycleResult.ok, false);
  assert.equal(cycleResult.label, LABEL.PROVIDER_FAILED);
});

test("public receipt graphs enforce depth, node, and JSON-like limits", () => {
  const base = () => createReceipt({
    operation: "run_command",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
  }, receiptContext());

  let deep = { leaf: true };
  for (let index = 0; index < 40; index += 1) deep = { next: deep };

  const nodeHeavy = Array.from({ length: 1001 }, () => ({
    a: 1, b: 2, c: 3, d: 4, e: 5,
    f: 6, g: 7, h: 8, i: 9, j: 10,
  }));

  const invalidGraphs = [
    { ...base(), output: deep },
    { ...base(), output: nodeHeavy },
    { ...base(), output: { invalid: undefined } },
    { ...base(), output: { invalid: 1n } },
    { ...base(), output: { invalid: Number.NaN } },
    { ...base(), output: { invalid: new Date() } },
    { ...base(), output: { invalid() {} } },
  ];

  for (const graph of invalidGraphs) {
    const result = enforceProviderReceiptBoundary(
      expectation("run_command"),
      graph,
      receiptContext(),
    );
    assert.equal(result.ok, false);
    assert.equal(result.label, LABEL.PROVIDER_FAILED);
  }
});

test("public redaction strips provider endpoints and cannot inject prototypes", () => {
  const output = {
    provider_handle: "raw-handle",
    provider_session_id: "raw-session-id",
    connection_endpoint: "wss://provider.example/connect",
    cdp_endpoint: "wss://provider.example/cdp",
    websocket_url: "wss://provider.example/ws",
    safe: "kept",
  };
  Object.defineProperty(output, "__proto__", {
    enumerable: true,
    value: { polluted: true },
  });
  Object.defineProperty(output, "prototype", {
    enumerable: true,
    value: { injected: true },
  });

  const receipt = createReceipt({
    operation: "run_command",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
    output,
  }, receiptContext());
  const bounded = enforceProviderReceiptBoundary(
    expectation("run_command"),
    receipt,
    receiptContext(),
  );

  assert.equal(bounded.ok, true);
  assert.equal(Object.getPrototypeOf(bounded), Object.prototype);
  assert.equal(Object.getPrototypeOf(bounded.output), Object.prototype);
  assert.deepEqual(bounded.output, { safe: "kept" });
  assert.equal({}.polluted, undefined);
  assert.doesNotMatch(JSON.stringify(bounded), /raw-handle|raw-session-id|provider\.example/);
});

test("public redaction strips alternate runtime handles and endpoints only", () => {
  const receipt = createReceipt({
    operation: "run_command",
    ok: true,
    session_id: "bsn_1",
    provider: "contract-fake",
    output: {
      runtime_handle: "runtime-secret",
      session_handle: "session-secret",
      browser_endpoint: "wss://browser-secret.example",
      devtools_endpoint: "wss://devtools-secret.example",
      runtime_ms: 42,
      session_label: "primary",
      browser_title: "Example",
      endpoint_status: "connected",
      handled: true,
    },
  }, receiptContext());

  const bounded = enforceProviderReceiptBoundary(
    expectation("run_command"),
    receipt,
    receiptContext(),
  );

  assert.equal(bounded.ok, true);
  assert.deepEqual(bounded.output, {
    runtime_ms: 42,
    session_label: "primary",
    browser_title: "Example",
    endpoint_status: "connected",
    handled: true,
  });
  assert.doesNotMatch(
    JSON.stringify(bounded),
    /runtime-secret|session-secret|browser-secret|devtools-secret/,
  );
});
