import assert from "node:assert/strict";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createFirecrawlAdapter } from "../../src/providers/firecrawl/adapter.mjs";
import { FirecrawlProviderError } from "../../src/providers/firecrawl/errors.mjs";
import { createLocalAdapter } from "../../src/providers/local/adapter.mjs";
import { createSteelAdapter } from "../../src/providers/steel/adapter.mjs";
import { registerProviderConformance } from "./conformance-kit.mjs";

const SNAPSHOT = JSON.stringify({
  data: {
    origin: "https://example.com/",
    refs: {},
    snapshot: "",
  },
});

const NATIVE = Object.freeze({
  local: nativeCapabilities("local", {
    initial_url: true,
    profile_key: true,
    storage_state: true,
    viewport: true,
    live_view: false,
    network_policy: true,
  }),
  steel: nativeCapabilities("steel", {
    initial_url: true,
    profile_key: true,
    storage_state: true,
    viewport: true,
    live_view: false,
    network_policy: true,
  }),
  firecrawl: nativeCapabilities("firecrawl", {
    initial_url: false,
    profile_key: true,
    storage_state: false,
    viewport: false,
    live_view: true,
    network_policy: false,
  }),
});

const factories = [
  {
    provider: "local",
    batch_click_strategies: ["direct", "paced_pointer"],
    native_capabilities: NATIVE.local,
    valid_start_input: { live_view: false, timeout_ms: 5_000 },
    supported_start_inputs: supportedLocalStartInputs(),
    unsupported_start_input: { live_view: true, timeout_ms: 5_000 },
    secret_sentinels: ["LOCAL_RAW_SECRET", "wss://local.invalid/raw"],
    command_input: defaultCommandInput,
    page_map_input: defaultPageMapInput,
    createHarness: () => createLocalHarness(),
  },
  {
    provider: "steel",
    batch_click_strategies: ["direct", "paced_pointer"],
    native_capabilities: NATIVE.steel,
    valid_start_input: { live_view: false, timeout_ms: 5_000 },
    supported_start_inputs: supportedLocalStartInputs(),
    unsupported_start_input: { live_view: true, timeout_ms: 5_000 },
    secret_sentinels: ["steel_raw_session", "STEEL_API_SECRET"],
    command_input: defaultCommandInput,
    page_map_input: defaultPageMapInput,
    createHarness: () => createSteelHarness(),
  },
  {
    provider: "firecrawl",
    batch_click_strategies: [],
    native_capabilities: NATIVE.firecrawl,
    valid_start_input: { live_view: true, timeout_ms: 5_000 },
    supported_start_inputs: [
      { live_view: true, timeout_ms: 5_000 },
      { profile_key: "conformance-profile", live_view: true, timeout_ms: 5_000 },
    ],
    unsupported_start_input: {
      url: "https://unsupported.example/",
      live_view: true,
      timeout_ms: 5_000,
    },
    secret_sentinels: [
      "fc_raw_session",
      "fc_conformance_secret",
      "wss://cdp.firecrawl.invalid/raw",
    ],
    command_input: defaultCommandInput,
    page_map_input: defaultPageMapInput,
    createHarness: () => createFirecrawlHarness(),
  },
];

for (const factory of factories) registerProviderConformance(factory);

const firecrawlFactory = factories.find((factory) => factory.provider === "firecrawl");

for (const operation of ["run_command", "page_map", "observe_action_state", "postcondition"]) {
  test(`provider conformance: firecrawl ${operation} expiration is terminal`, async () => {
    const harness = firecrawlFactory.createHarness();
    const started = await harness.client.start_session(
      firecrawlFactory.valid_start_input,
      harness.context(),
    );
    harness.injectExpiration(operation === "postcondition" ? 1 : 0);

    let receipt;
    if (operation === "run_command") {
      receipt = await harness.client.run_command(
        firecrawlFactory.command_input(started.session_id),
        harness.context(),
      );
    } else if (operation === "page_map") {
      receipt = await harness.client.page_map(
        firecrawlFactory.page_map_input(started.session_id),
        harness.context(),
      );
    } else if (operation === "observe_action_state") {
      receipt = await harness.adapter.observe_action_state(
        { session_id: started.session_id, timeout_ms: 5_000 },
        harness.context(),
      );
    } else {
      receipt = await harness.client.run_command(
        {
          session_id: started.session_id,
          command: ["get", "url"],
          postcondition: { kind: "text_visible", text: "never" },
          timeout_ms: 5_000,
        },
        harness.context(),
      );
    }

    assert.equal(receipt.ok, false);
    assert.equal(receipt.label, "session_expired");
    const calls = harness.operationCalls("provider");
    const next = await harness.client.page_map(
      firecrawlFactory.page_map_input(started.session_id),
      harness.context(),
    );
    assert.equal(next.label, "session_expired");
    assert.equal(harness.operationCalls("provider"), calls);
  });
}

function createLocalHarness() {
  const state = createHarnessState("local");
  const shell = createShellTransport(state);
  const adapter = createLocalAdapter({ runShell: shell });
  return finishHarness(state, adapter);
}

function createSteelHarness() {
  const state = createHarnessState("steel");
  const shell = createShellTransport(state);
  const client = {
    async createSession() {
      state.providerCalls += 1;
      return { id: "steel_raw_session" };
    },
    connectUrl(sessionId) {
      return `wss://connect.steel.invalid/?apiKey=STEEL_API_SECRET&sessionId=${sessionId}`;
    },
    async releaseSession(_sessionId, options = {}) {
      state.providerCalls += 1;
      state.cleanupCalls += 1;
      await waitForDeferred(state, "cleanup", options.signal);
      if (options.signal?.aborted) {
        state.cleanupAborted = true;
        if (state.cleanupConfirmsOnAbort) return true;
        throw new Error("release aborted");
      }
      if (state.cleanupFailures > 0) {
        state.cleanupFailures -= 1;
        throw new Error("synthetic release failure");
      }
      return true;
    },
  };
  const adapter = createSteelAdapter({ client, runShell: shell });
  return finishHarness(state, adapter);
}

function createFirecrawlHarness() {
  const state = createHarnessState("firecrawl");
  const client = {
    async createBrowserSession() {
      state.providerCalls += 1;
      return {
        id: "fc_raw_session",
        cdpUrl: "wss://cdp.firecrawl.invalid/raw?token=fc_conformance_secret",
        liveViewUrl: "https://live.firecrawl.invalid/?token=fc_conformance_secret",
        interactiveLiveViewUrl: null,
        expiresAt: "2099-01-01T00:00:00Z",
      };
    },
    async executeBrowserSession(_sessionId, input = {}) {
      state.providerCalls += 1;
      if (state.expireAfterExecutes !== null) {
        if (state.expireAfterExecutes === 0) {
          state.expireAfterExecutes = null;
          throw new FirecrawlProviderError("synthetic expired session", { status: 404 });
        }
        state.expireAfterExecutes -= 1;
      }
      if (!String(input.code).includes("--json snapshot")) {
        await waitForDeferred(state, "command", input.signal);
      }
      if (state.providerFailures > 0) {
        state.providerFailures -= 1;
        throw new Error("synthetic provider failure");
      }
      if (String(input.code).includes("--json snapshot")) {
        return {
          success: true,
          stdout: SNAPSHOT,
          stderr: "",
          exitCode: 0,
          result: null,
        };
      }
      return {
        success: true,
        stdout: "https://example.com/",
        stderr: "",
        exitCode: 0,
        result: null,
      };
    },
    async deleteBrowserSession(_sessionId, input = {}) {
      state.providerCalls += 1;
      state.cleanupCalls += 1;
      await waitForDeferred(state, "cleanup", input.signal);
      if (input.signal?.aborted) {
        state.cleanupAborted = true;
        if (state.cleanupConfirmsOnAbort) return {};
        throw new Error("delete aborted");
      }
      if (state.cleanupFailures > 0) {
        state.cleanupFailures -= 1;
        throw new Error("synthetic delete failure");
      }
      return {};
    },
  };
  const adapter = createFirecrawlAdapter({ client });
  return finishHarness(state, adapter);
}

function finishHarness(state, adapter) {
  const client = createBrowsey({
    adapter,
    actionClock: state.scheduler.now,
    setTimeout: state.scheduler.setTimeout,
    clearTimeout: state.scheduler.clearTimeout,
  });
  let contextNumber = 0;
  return {
    adapter,
    client,
    artifacts: state.artifacts,
    context() {
      contextNumber += 1;
      let idNumber = 0;
      return {
        idFactory: () => `${state.provider}-${contextNumber}-${++idNumber}`,
        artifact_store: {
          async writeTraceEvent(traceId, event) {
            state.artifacts.push({ type: "trace", trace_id: traceId, event });
            return { kind: "memory" };
          },
          async writeEvidenceArtifact(artifact) {
            state.artifacts.push({ type: "evidence", artifact });
            return { kind: "memory" };
          },
          async readProfile() {
            return null;
          },
          async writeProfile(profileKey, profile) {
            state.artifacts.push({ type: "profile", profile_key: profileKey, profile });
            return { kind: "memory" };
          },
        },
      };
    },
    injectCleanupFailure() {
      state.cleanupFailures += 1;
    },
    injectProviderFailure() {
      state.providerFailures += 1;
    },
    confirmCleanupOnAbort() {
      state.cleanupConfirmsOnAbort = true;
    },
    injectExpiration(successfulExecutesBeforeFailure = 0) {
      state.expireAfterExecutes = successfulExecutesBeforeFailure;
    },
    deferOperation(kind) {
      const deferred = createDeferred();
      state.deferred.set(kind, deferred);
      return {
        entered: deferred.entered,
        resolve(value) {
          deferred.resolve(value);
        },
        reject(error) {
          deferred.reject(error);
        },
      };
    },
    awaitCall(kind) {
      return state.deferred.get(kind)?.entered ?? Promise.resolve();
    },
    operationCalls(kind) {
      return kind === "cleanup" ? state.cleanupCalls : state.providerCalls;
    },
    cleanupWasAborted() {
      return state.cleanupAborted;
    },
    cleanupHasSettled() {
      return state.cleanupSettled;
    },
    activeOperationCount() {
      return state.activeOperations;
    },
    advance(ms) {
      state.scheduler.advance(ms);
    },
  };
}

function createHarnessState(provider) {
  return {
    provider,
    providerCalls: 0,
    cleanupCalls: 0,
    cleanupFailures: 0,
    cleanupConfirmsOnAbort: false,
    providerFailures: 0,
    expireAfterExecutes: null,
    cleanupAborted: false,
    cleanupSettled: true,
    activeOperations: 0,
    artifacts: [],
    observerMarker: null,
    deferred: new Map(),
    scheduler: createManualScheduler(),
  };
}

function createShellTransport(state) {
  return async function runShell(code, options = {}) {
    state.providerCalls += 1;
    state.activeOperations += 1;
    try {
      if (options.signal?.aborted) {
        state.cleanupAborted = true;
        return output("", { exit_code: -1, killed: true });
      }
      if (code.includes("'close'")) {
        state.cleanupCalls += 1;
        if (state.provider !== "steel") {
          await waitForDeferred(state, "cleanup", options.signal);
        }
        if (options.signal?.aborted) {
          state.cleanupAborted = true;
          if (state.cleanupConfirmsOnAbort) return output("");
          return output("", { exit_code: -1, killed: true });
        }
        if (state.cleanupFailures > 0) {
          state.cleanupFailures -= 1;
          return output("", { stderr: "synthetic close failure", exit_code: 1 });
        }
      }
      if (state.providerFailures > 0 && code.includes("'get' 'url'")) {
        state.providerFailures -= 1;
        throw new Error("synthetic provider failure");
      }
      if (code.includes("'get' 'url'")) {
        await waitForDeferred(state, "command", options.signal);
      }
      if (code.includes("--json snapshot")) return output(SNAPSHOT);
      if (code.includes("--json console")) {
        return output(JSON.stringify({ success: true, data: { messages: [] } }));
      }
      if (code.includes("--json errors")) {
        return output(JSON.stringify({ success: true, data: { errors: [] } }));
      }
      if (code.includes("eval") && code.includes(" -b ")) {
        const encoded = code.match(/ -b '([^']+)'/)?.[1];
        const source = encoded ? Buffer.from(encoded, "base64").toString("utf8") : "";
        state.observerMarker = source.match(/const MARKER = "([^"]+)";/)?.[1] ?? null;
        return output("");
      }
      if (code.includes("__BROWSEY_BROWSER_OBSERVER__") && code.includes("JSON.stringify")) {
        return output(JSON.stringify({ marker: state.observerMarker, network: [] }));
      }
      if (code.includes("'get' 'url'")) return output("https://example.com/\n");
      return output("");
    } finally {
      state.activeOperations -= 1;
    }
  };
}

function supportedLocalStartInputs() {
  return [
    { url: "https://example.com/", live_view: false, timeout_ms: 5_000 },
    { profile_key: "conformance-profile", live_view: false, timeout_ms: 5_000 },
    {
      storage_state: "/definitely-missing/browsey-conformance-storage.json",
      live_view: false,
      timeout_ms: 5_000,
    },
    {
      viewport: { width: 1_024, height: 768 },
      live_view: false,
      timeout_ms: 5_000,
    },
  ];
}

function output(stdout, overrides = {}) {
  return {
    stdout,
    stderr: "",
    exit_code: 0,
    killed: false,
    ...overrides,
  };
}

function defaultCommandInput(sessionId) {
  return {
    session_id: sessionId,
    command: ["get", "url"],
    timeout_ms: 5_000,
  };
}

function defaultPageMapInput(sessionId) {
  return {
    session_id: sessionId,
    scope: "viewport",
    include_bounds: true,
    include_selectors: true,
    max_elements: 20,
    timeout_ms: 5_000,
  };
}

function nativeCapabilities(provider, startOptions) {
  return Object.freeze({
    schema_version: 1,
    provider,
    session_prompt: false,
    sessionless_prompt: false,
    command: "raw_passthrough",
    page_map: true,
    start_options: Object.freeze({ ...startOptions }),
    residential_proxy: false,
    captcha_solving: false,
  });
}

async function waitForDeferred(state, kind, signal) {
  const deferred = state.deferred.get(kind);
  if (!deferred) return;
  if (kind === "cleanup") state.cleanupSettled = false;
  try {
    await deferred.wait(signal, () => {
      if (kind === "cleanup") state.cleanupAborted = true;
    });
  } finally {
    if (kind === "cleanup") state.cleanupSettled = true;
    if (state.deferred.get(kind) === deferred) state.deferred.delete(kind);
  }
}

function createDeferred() {
  let enter;
  let settle;
  let fail;
  const entered = new Promise((resolve) => {
    enter = resolve;
  });
  const pending = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return {
    entered,
    resolve: settle,
    reject: fail,
    async wait(signal, onAbort) {
      enter();
      if (signal?.aborted) {
        onAbort();
        return;
      }
      let abort;
      const aborted = new Promise((resolve) => {
        abort = () => {
          onAbort();
          resolve();
        };
        signal?.addEventListener("abort", abort, { once: true });
      });
      try {
        await (signal ? Promise.race([pending, aborted]) : pending);
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
  };
}

function createManualScheduler() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) {
      const id = ++nextId;
      timers.set(id, { at: now + Math.max(0, Number(delay) || 0), callback });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.callback();
      }
    },
  };
}
