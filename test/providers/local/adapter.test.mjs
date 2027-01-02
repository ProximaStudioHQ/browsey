import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import sharp from "sharp";

import { LABEL } from "../../../src/core/labels.mjs";
import {
  createOperationRuntimeContext,
  createSessionLeaseRuntimeContext,
  createStartRuntimeContext,
  createStopRuntimeContext,
  createTypedValuesContext,
} from "../../../src/core/provider-context.mjs";
import { STATUS } from "../../../src/core/statuses.mjs";
import { createLocalAdapter } from "../../../src/providers/local/index.mjs";
import { createInternalActionContext } from "../../../src/actions/internal-context.mjs";
import { PROTOCOL_GUARD_CONTROL } from "../../../src/providers/local/protocol-guard.mjs";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

// A fake shell that records every command string and answers based on the verb
// embedded in it. Mirrors how the Firecrawl test injects a fake fetch.
//
// It models the two observation channels like the real binary:
//   - native console/errors: `--json console` / `--json errors` answer from the
//     MUTABLE `shell.consoleBuffer` / `shell.errorsBuffer` (seeded from
//     `options.consoleMessages` / `options.pageErrors`), which accumulate for
//     the whole session like the real buffers — tests mutate them between steps
//     to simulate new output, ring rotation, or a daemon restart.
//   - injected network observer: an `eval -b` injection stores the MARKER nonce
//     embedded in the base64 source (unless `options.swallowInjection`), and
//     the readback echoes it back like a live page global would.
//     `options.wipeMarkerOnCommand` simulates a full-page navigation triggered
//     by a matching step command (the page global is destroyed).
function createShell(overrides = {}, options = {}) {
  const calls = [];
  let observerMarker = null;
  const consoleBuffer = [...(options.consoleMessages ?? [])];
  const errorsBuffer = [...(options.pageErrors ?? [])];
  const respond = (stdout) => ({ stdout, stderr: "", exit_code: 0, killed: false });
  const shell = async (code, shellOptions = {}) => {
    calls.push({ code, options: shellOptions });

    for (const [match, response] of Object.entries(overrides)) {
      if (code.includes(match)) {
        return { ...respond(""), ...response };
      }
    }

    if (code.includes("--json snapshot")) {
      return respond(
        JSON.stringify({ data: { origin: "https://example.com/", refs: {}, snapshot: "" } }),
      );
    }
    if (code.includes("base64") && !code.includes("eval")) {
      return respond(Buffer.from("fake-png").toString("base64"));
    }
    if (code.includes("console --clear")) {
      // Faithful to the real binary: a clear DESTROYS unread entries. The
      // adapter must never issue it; this branch exists so any regression back
      // to clear-based deltas visibly loses buffered entries in tests.
      consoleBuffer.length = 0;
      return respond("✓ Console log cleared");
    }
    if (code.includes("--json console")) {
      return respond(
        JSON.stringify({ success: true, data: { messages: [...consoleBuffer] }, error: null }),
      );
    }
    if (code.includes("--json errors")) {
      return respond(
        JSON.stringify({ success: true, data: { errors: [...errorsBuffer] }, error: null }),
      );
    }
    if (code.includes("eval") && code.includes(" -b ")) {
      if (!options.swallowInjection) {
        const b64 = code.match(/ -b '([^']+)'/)?.[1];
        const source = b64 ? Buffer.from(b64, "base64").toString("utf8") : "";
        observerMarker = source.match(/const MARKER = "([^"]+)";/)?.[1] ?? null;
      }
      return respond("");
    }
    if (code.includes("__BROWSEY_BROWSER_OBSERVER__") && code.includes("JSON.stringify")) {
      return respond(
        JSON.stringify({ marker: observerMarker, network: options.network ?? [] }),
      );
    }
    if (options.wipeMarkerOnCommand && code.includes(options.wipeMarkerOnCommand)) {
      observerMarker = null;
      return respond("");
    }
    return respond("");
  };
  shell.calls = calls;
  shell.consoleBuffer = consoleBuffer;
  shell.errorsBuffer = errorsBuffer;
  return shell;
}

function evidenceStore() {
  const writes = [];
  return {
    writes,
    store: {
      async writeEvidenceArtifact(artifact) {
        writes.push(artifact);
        return { kind: "memory", evidence_id: artifact.evidence_id };
      },
      async writeTraceEvent() {},
    },
  };
}

function codesOf(shell) {
  return shell.calls.map((call) => call.code);
}

test("ordinary local provider work forwards the operation abort signal to runShell", async () => {
  let receivedSignal;
  let signalReceived;
  const received = new Promise((resolve) => { signalReceived = resolve; });
  const runShell = async (_code, options) => {
    receivedSignal = options.signal;
    signalReceived();
    if (options.signal.aborted) {
      return { stdout: "", stderr: "aborted", exit_code: 1, killed: true };
    }
    await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
    return { stdout: "", stderr: "aborted", exit_code: 1, killed: true };
  };
  const adapter = createLocalAdapter({ runShell });
  const started = await adapter.start_session({}, { idFactory: ids() });
  const controller = new AbortController();
  const context = createOperationRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
  });

  const pending = adapter.page_map({ session_id: started.session_id }, context);
  await received;
  controller.abort();
  const receipt = await pending;

  assert.equal(receivedSignal, controller.signal);
  assert.equal(receipt.ok, false);
});

test("an aborted start releases an acquired runtime exactly once", async () => {
  const controller = new AbortController();
  let releaseCalls = 0;
  const adapter = createLocalAdapter({
    lifecycle: {
      async onAcquire({ signal }) {
        assert.equal(signal, controller.signal);
        controller.abort();
      },
      async onRelease() {
        releaseCalls += 1;
      },
    },
    runShell: createShell(),
  });
  const context = createOperationRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
  });

  const receipt = await adapter.start_session({}, context);

  assert.equal(receipt.ok, false);
  assert.equal(releaseCalls, 1);
});

test("capabilities is the exact immutable Local v1 native descriptor", () => {
  const adapter = createLocalAdapter({ runShell: createShell() });
  const caps = adapter.capabilities();
  assert.equal(adapter.name, "local");
  assert.deepEqual(caps, {
    schema_version: 1,
    provider: "local",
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
  });
  assert.equal(Object.getPrototypeOf(caps), Object.prototype);
  assert.equal(Object.isFrozen(caps), true);
  assert.equal(Object.isFrozen(caps.start_options), true);
  assert.throws(() => {
    adapter.name = "steel";
  }, TypeError);
});

test("start_session honors the client-owned runtime session id", async () => {
  const adapter = createLocalAdapter({ runShell: createShell() });
  const context = createStartRuntimeContext({ idFactory: ids() }, {
    session_id: "bsn_client_owned",
  });

  const receipt = await adapter.start_session({}, context);

  assert.equal(receipt.session_id, "bsn_client_owned");
  assert.equal(receipt.session.session_id, "bsn_client_owned");
});

test("start_session mints a session, sets a unique AGENT_BROWSER_SESSION, and labels receipts local", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });

  const receipt = await adapter.start_session(
    {},
    { idFactory: ids(), trace_id: "trc_1", action_id: "act_1" },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.provider, "local");
  assert.match(receipt.session_id, /^bsn_/);
  assert.equal(receipt.session.provider, "local");
  assert.equal(receipt.session.capabilities.command, "raw_passthrough");

  // Every command string selects the per-session isolated Agent Browser daemon.
  const second = createShell();
  const adapter2 = createLocalAdapter({ runShell: second });
  await adapter2.start_session({ url: "https://example.com" }, { idFactory: ids() });
  const envName = codesOf(second)
    .map((c) => c.match(/AGENT_BROWSER_SESSION='([^']+)'/)?.[1])
    .find(Boolean);
  assert.ok(envName, "command strings carry AGENT_BROWSER_SESSION");
  assert.ok(
    codesOf(second).every((code) => !code.includes("AGENT_BROWSER_SESSION_NAME=")),
    "persisted-profile naming is never confused with runtime isolation",
  );
});

test("start_session honors input.url via open and updates current_url", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });

  const receipt = await adapter.start_session(
    { url: "https://example.com/start" },
    { idFactory: ids() },
  );

  const openCall = codesOf(shell).find((c) => c.includes("'open' 'https://example.com/start'"));
  assert.ok(openCall, "issued agent-browser open with the url");
  assert.equal(receipt.session.current_url, "https://example.com/start");
});

test("strict protocol sessions arm before target navigation and attest through cleanup", async () => {
  const shell = createShell({
    "get cdp-url": {
      stdout: JSON.stringify({ success: true, data: { url: "ws://fixture" } }),
    },
  });
  const browser = new EventEmitter();
  const browserContext = new EventEmitter();
  const page = new EventEmitter();
  page.url = () => "about:blank";
  page.isClosed = () => false;
  page.close = async () => {};
  browserContext.pages = () => [page];
  browserContext.serviceWorkers = () => [];
  browserContext.newCDPSession = async () => ({ on: () => {}, send: async () => {} });
  browserContext.route = async (_pattern, handler) => { browserContext.http = handler; };
  browserContext.routeWebSocket = async (_pattern, handler) => { browserContext.websocket = handler; };
  browser.contexts = () => [browserContext];
  browser.close = async () => {};
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveHost: async () => [{ address: "127.0.0.1" }],
    connectOverCDP: async () => browser,
  });

  const started = await adapter.start_session({
    url: "http://fixture.localhost/search",
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["fixture.localhost"],
      allow_private_networks: true,
    },
  }, { idFactory: ids() });

  assert.equal(started.ok, true);
  const codes = codesOf(shell);
  const blankOpen = codes.find((code) => code.includes("'open' 'about:blank'"));
  assert.ok(blankOpen);
  assert.equal(blankOpen.includes("AGENT_BROWSER_ALLOWED_DOMAINS"), false);
  assert.ok(
    codes.findIndex((code) => code.includes("get cdp-url")) <
      codes.findIndex((code) => code.includes("'open' 'http://fixture.localhost/search'")),
  );
  const marked = await adapter[PROTOCOL_GUARD_CONTROL]({
    session_id: started.session_id,
    operation: "mark_dispatch",
  });
  assert.equal(marked.dispatch_observed, true);

  const stopped = await adapter.stop_session({ session_id: started.session_id });
  assert.equal(stopped.ok, true);
  assert.deepEqual(stopped.output.protocol_read_only, {
    mode: "protocol_read_only_v1",
    complete: true,
    active: false,
    violated: false,
    violation_kind: null,
    dispatch_observed: true,
    allowed_requests: 0,
    blocked_requests: 0,
  });
});

test("session network policy preflights addresses and reaches every Agent Browser command", async () => {
  const shell = createShell();
  const resolved = [];
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveHost: async (host) => {
      resolved.push(host);
      return [{ address: "8.8.8.8", family: 4 }];
    },
  });

  const receipt = await adapter.start_session({
    url: "https://golf.example/start",
    network_policy: {
      allowed_hosts: ["golf.example"],
      allow_private_networks: false,
    },
  }, { idFactory: ids() });

  assert.equal(receipt.ok, true);
  assert.deepEqual(resolved, ["golf.example"]);
  assert.ok(shell.calls.length > 0);
  assert.ok(codesOf(shell).every((code) => (
    code.includes("AGENT_BROWSER_ALLOWED_DOMAINS='golf.example'")
  )));
});

test("session network policy rejects private DNS before browser acquisition", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveHost: async () => [{ address: "169.254.169.254", family: 4 }],
  });

  const receipt = await adapter.start_session({
    network_policy: {
      allowed_hosts: ["metadata.example"],
      allow_private_networks: false,
    },
  }, { idFactory: ids() });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
  assert.match(receipt.error.message, /allow_private_networks/i);
  assert.match(receipt.retry_hint, /allow_private_networks/i);
  assert.equal(receipt.session_id, null);
  assert.equal(shell.calls.length, 0);
});

test("local commands inherit the resolved Playwright browser environment", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveBrowserEnvironment: async () => ({
      env: { AGENT_BROWSER_EXECUTABLE_PATH: "/cache/chromium" },
      source: "playwright",
      executable_path: "/cache/chromium",
      error: null,
    }),
  });

  await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const open = shell.calls.find((call) => call.code.includes("'open'"));
  assert.equal(open.options.env.AGENT_BROWSER_EXECUTABLE_PATH, "/cache/chromium");
});

test("an invalid explicit browser fails before shelling and retains no cleanup obligation", async () => {
  const shell = createShell();
  let resolutions = 0;
  const invalidPath = "/private/invalid-browser-path";
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveBrowserEnvironment: async () => {
      resolutions += 1;
      return {
        env: { AGENT_BROWSER_EXECUTABLE_PATH: invalidPath },
        source: "environment",
        executable_path: invalidPath,
        executable: false,
        error: `AGENT_BROWSER_EXECUTABLE_PATH is not executable: ${invalidPath}`,
      };
    },
  });

  const receipt = await adapter.start_session(
    { url: "https://example.com" },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
  assert.notEqual(receipt.label, LABEL.CLEANUP_FAILED);
  assert.equal(receipt.session_id, null, "preflight failure transfers no cleanup handle");
  assert.equal(shell.calls.length, 0, "resolver errors never reach the shell transport");
  assert.equal(resolutions, 1);
  assert.doesNotMatch(JSON.stringify(receipt), /invalid-browser-path/);

  const after = await adapter.run_command(
    { session_id: receipt.session_id, command: ["snapshot"] },
    { idFactory: ids() },
  );
  assert.equal(after.label, LABEL.SESSION_EXPIRED, "preflight failure never retains a session");
  const stopped = await adapter.stop_session({ session_id: receipt.session_id });
  assert.equal(stopped.ok, true, "there is no deferred cleanup obligation");
});

test("a confirmed failed start clears cached local discovery for the next attempt", async () => {
  const shell = createShell({ "'open'": { exit_code: 1, stderr: "navigation failed" } });
  let resolutions = 0;
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveBrowserEnvironment: async () => {
      resolutions += 1;
      return {
        env: { AGENT_BROWSER_EXECUTABLE_PATH: `/discovered/browser-${resolutions}` },
        source: "shared",
        executable_path: `/discovered/browser-${resolutions}`,
        executable: true,
        error: null,
      };
    },
  });

  const failed = await adapter.start_session(
    { url: "https://example.com" },
    { idFactory: ids() },
  );
  assert.equal(failed.label, LABEL.NAVIGATION_FAILED);
  assert.notEqual(failed.label, LABEL.CLEANUP_FAILED);

  const retried = await adapter.start_session({}, { idFactory: ids() });
  assert.equal(retried.ok, true);
  assert.equal(resolutions, 2, "the retry re-runs filesystem/browser discovery");
});

test("local commands prepend the package-local agent-browser bin before PATH fallback", async () => {
  const shell = createShell();
  const fallbackPath = "/fallback/bin";
  const adapter = createLocalAdapter({
    runShell: shell,
    env: { PATH: fallbackPath },
    resolveBrowserEnvironment: async () => ({
      env: { PATH: fallbackPath },
      source: "agent-browser",
      executable_path: null,
      executable: null,
      error: null,
    }),
  });

  await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const require = createRequire(import.meta.url);
  const packageBin = join(dirname(dirname(require.resolve("agent-browser/package.json"))), ".bin");
  const open = shell.calls.find((call) => call.code.includes("'open'"));
  assert.equal(open.options.env.PATH, `${packageBin}${delimiter}${fallbackPath}`);
  assert.equal(
    open.options.env.AGENT_BROWSER_IDLE_TIMEOUT_MS,
    String(5 * 60_000),
    "local Agent Browser daemon has the Browsey idle-lease crash backstop",
  );
});

test("local commands preserve an explicit Agent Browser idle timeout", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveBrowserEnvironment: async () => ({
      env: {
        PATH: "/fallback/bin",
        AGENT_BROWSER_IDLE_TIMEOUT_MS: "1250",
      },
      source: "agent-browser",
      executable_path: null,
      executable: null,
      error: null,
    }),
  });

  await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  assert.equal(
    shell.calls.find((call) => call.code.includes("'open'"))
      .options.env.AGENT_BROWSER_IDLE_TIMEOUT_MS,
    "1250",
  );
});

test("managed session leases keep Agent Browser's idle backstop beyond Browsey's lease", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const context = createSessionLeaseRuntimeContext(
    { idFactory: ids() },
    { idle_ms: 30 * 60_000, hard_ms: 2 * 60 * 60_000 },
  );

  await adapter.start_session({ url: "https://example.com" }, context);

  const open = shell.calls.find((call) => call.code.includes("'open'"));
  assert.match(
    open.code,
    /AGENT_BROWSER_IDLE_TIMEOUT_MS='1860000'/,
  );
});

test("start_session honors input.viewport via a viewport command", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });

  await adapter.start_session(
    { url: "https://example.com", viewport: { width: 1280, height: 720 } },
    { idFactory: ids() },
  );

  const viewportCall = codesOf(shell).find((code) => (
    code.includes("agent-browser 'set' 'viewport' '1280' '720'")
  ));
  assert.ok(viewportCall, "issued the supported Agent Browser viewport command");
});

test("start_session fails and cleans up when requested viewport cannot be applied", async () => {
  const shell = createShell({
    "'set' 'viewport'": { exit_code: 1, stderr: "viewport rejected" },
  });
  const adapter = createLocalAdapter({ runShell: shell });

  const receipt = await adapter.start_session(
    { url: "https://example.com", viewport: { width: 390, height: 844 } },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
  assert.ok(codesOf(shell).some((code) => code.includes("'close'")));
  assert.equal((await adapter.stop_session({ session_id: receipt.session_id })).ok, true);
});

test("start_session injects the observer after navigation via base64 eval", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });

  await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const injectCall = codesOf(shell).find((c) => c.includes("eval") && c.includes(" -b "));
  assert.ok(injectCall, "observer injected via `agent-browser eval -b <base64>`");
  const b64 = injectCall.match(/ -b '([^']+)'/)?.[1];
  assert.ok(b64, "base64 payload present");
  assert.match(Buffer.from(b64, "base64").toString("utf8"), /__BROWSEY_BROWSER_OBSERVER__/);
});

test("start_session closes and forgets a session when initial navigation fails", async () => {
  const shell = createShell({ "'open'": { exit_code: 1, stderr: "navigation failed" } });
  const adapter = createLocalAdapter({ runShell: shell });

  const receipt = await adapter.start_session(
    { url: "https://example.com" },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.NAVIGATION_FAILED);
  assert.ok(codesOf(shell).some((code) => code.includes("'close'")), "failed runtime closed");

  const after = await adapter.run_command(
    { session_id: receipt.session_id, command: ["snapshot"] },
    { idFactory: ids() },
  );
  assert.equal(after.label, LABEL.SESSION_EXPIRED, "failed session was removed");
});

test("failed-start close failure remains owned and retryable without leaking diagnostics", async () => {
  const calls = [];
  let closeCalls = 0;
  const shell = async (code) => {
    calls.push(code);
    if (code.includes("'open'")) {
      return { stdout: "", stderr: "navigation failed", exit_code: 1, killed: false };
    }
    if (code.includes("'close'") && ++closeCalls === 1) {
      return {
        stdout: "",
        stderr: "cleanup secret PRIVATE_CLOSE_TOKEN",
        exit_code: 1,
        killed: false,
      };
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const adapter = createLocalAdapter({ runShell: shell });

  const started = await adapter.start_session(
    { url: "https://example.com" },
    { idFactory: ids() },
  );

  assert.equal(started.ok, false);
  assert.equal(started.label, LABEL.CLEANUP_FAILED);
  assert.match(started.retry_hint, /stop_session/);
  assert.equal(JSON.stringify(started).includes("PRIVATE_CLOSE_TOKEN"), false);

  const gated = await adapter.run_command({
    session_id: started.session_id,
    command: ["snapshot"],
  });
  assert.equal(gated.label, LABEL.SESSION_EXPIRED, "unfinished startup is cleanup-only");

  const stopped = await adapter.stop_session({ session_id: started.session_id });
  assert.equal(stopped.ok, true);
  assert.equal(closeCalls, 2, "stop retries the unconfirmed close stage");
  assert.equal(calls.filter((code) => code.includes("'open'")).length, 1);
});

test("run_command builds the agent-browser command string and runs it through the shell", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Save", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.provider, "local");
  const commandCall = codesOf(shell).find((c) =>
    c.includes("agent-browser 'find' 'text' 'Save' 'click'"),
  );
  assert.ok(commandCall, "built the quoted agent-browser command string");
});

test("public value-bearing command receipts never echo submitted values", async () => {
  const secret = "ARBITRARY-PASSWORD-9xQ";
  const shell = createShell({
    "'fill'": {
      stdout: `provider echoed ${secret}`,
      stderr: `provider rejected ${secret}`,
      exit_code: 0,
      killed: false,
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["fill", "@e1", secret] },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.output, {
    stdout: `[command-output:${`provider echoed ${secret}`.length}]`,
    stderr: `[command-error-output:${`provider rejected ${secret}`.length}]`,
    exit_code: 0,
    killed: false,
    result: null,
  });
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
});

test("page console echoes of submitted values are scrubbed from receipts and artifacts", async () => {
  const secret = "BROWSEY_BARE_VALUE_CANARY_9f71";
  const shell = createShell({}, {
    consoleMessages: [{ type: "log", text: secret }],
  });
  const evidence = evidenceStore();
  const adapter = createLocalAdapter({ runShell: shell });
  const context = { idFactory: ids(), artifact_store: evidence.store };
  const start = await adapter.start_session({}, context);

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["fill", "#secret", secret] },
    context,
  );

  assert.equal(receipt.ok, true);
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(evidence.writes), new RegExp(secret));
  assert.match(JSON.stringify(receipt.evidence.console), /redacted-command-value/);
});

test("a failed value command keeps its echo redaction pending for the next evidence read", async () => {
  const secret = "BROWSEY_FAILED_VALUE_CANARY_6a14";
  const shell = createShell({
    "'fill'": { stderr: "failed", exit_code: 1 },
  }, {
    consoleMessages: [{ type: "log", text: `attempted ${secret}` }],
  });
  const evidence = evidenceStore();
  const adapter = createLocalAdapter({ runShell: shell });
  const context = { idFactory: ids(), artifact_store: evidence.store };
  const start = await adapter.start_session({}, context);

  const failed = await adapter.run_command(
    { session_id: start.session_id, command: ["fill", "#secret", secret] },
    context,
  );
  const next = await adapter.run_command(
    { session_id: start.session_id, command: ["click", "#continue"] },
    context,
  );

  assert.equal(failed.ok, false);
  assert.equal(next.ok, true);
  assert.doesNotMatch(JSON.stringify(next), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(evidence.writes), new RegExp(secret));
  assert.match(JSON.stringify(next.evidence.console), /redacted-command-value/);
});

test("a value typed earlier in the session stays out of every later log", async () => {
  const secret = "BROWSEY_LATER_LOG_CANARY_5c02";
  const network = [];
  const shell = createShell({}, { network });
  const evidence = evidenceStore();
  const adapter = createLocalAdapter({ runShell: shell });
  const base = { idFactory: ids(), artifact_store: evidence.store };
  const { session_id } = await adapter.start_session({}, base);
  const context = createTypedValuesContext(base, () => [secret]);

  for (const step of [1, 2, 3]) {
    shell.consoleBuffer.push({ type: "log", text: `step ${step} sends ${JSON.stringify({ secret })}` });
    network.splice(0, network.length, { url: `https://a.test/login?p=${secret}`, status: 200 });
    const receipt = await adapter.run_command({ session_id, command: ["click", "#go"] }, context);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.evidence.console.entries.length, 1);
    assert.doesNotMatch(JSON.stringify([receipt, evidence.writes]), new RegExp(secret));
  }
});

test("the log of a command that presses keys holds no beginning of what it typed", async () => {
  for (const command of [
    ["type", "#p", "Quillon-7731"],
    ["keyboard", "type", "Quillon-7731"],
  ]) {
    const shell = createShell({}, {
      consoleMessages: ["Q", "Qui", "Quillon-773"].map((text) => ({ type: "log", text: `now ${text}` })),
    });
    const evidence = evidenceStore();
    const adapter = createLocalAdapter({ runShell: shell });
    const context = { idFactory: ids(), artifact_store: evidence.store };
    const { session_id } = await adapter.start_session({}, context);

    const typing = await adapter.run_command({ session_id, command }, context);
    assert.equal(typing.ok, true, JSON.stringify(typing));
    assert.doesNotMatch(JSON.stringify([typing, evidence.writes]), /Qui/);

    shell.consoleBuffer.push({ type: "log", text: "Quite something else" });
    const later = await adapter.run_command({ session_id, command: ["click", "#go"] }, context);
    assert.equal(later.evidence.console.entries[0].text, "Quite something else");
  }
});

test("run_command open updates current_url and re-injects the observer", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const before = shell.calls.length;
  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["open", "https://example.com/next"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.current_url, "https://example.com/next");
  const afterOpen = codesOf(shell).slice(before);
  assert.ok(
    afterOpen.some((c) => c.includes("eval") && c.includes(" -b ")),
    "observer re-injected after navigation",
  );
});

test("run_command rejects secret and administrative verbs without touching the shell or receipt", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const before = shell.calls.length;
  const secret = "SYNTHETIC_SECRET_7a3d";
  for (const command of [
    ["cookies", "set", "foo", secret],
    ["storage", "local", "set", "foo", secret],
    ["session", "list"],
    ["connect", `wss://browser.invalid/?token=${secret}`],
    ["close"],
    ["eval", secret],
    ["upload", "@e1", `/tmp/${secret}`],
    ["dashboard", "start"],
    ["open", "https://example.com", "--session", secret],
    ["wait", "--fn", secret],
  ]) {
    const receipt = await adapter.run_command(
      { session_id: start.session_id, command },
      { idFactory: ids() },
    );

    assert.equal(receipt.ok, false, command.join(" "));
    assert.equal(receipt.label, LABEL.COMMAND_REJECTED, command.join(" "));
    assert.equal(receipt.provider, "local", command.join(" "));
    assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret), command.join(" "));
  }
  assert.equal(shell.calls.length, before, "no shell call issued for a denied verb");
});

test("run_command screenshot writes evidence without leaking base64", async () => {
  const screenshotBytes = Buffer.from("local-png-payload");
  const screenshotBase64 = screenshotBytes.toString("base64");
  // Tie the asserted bytes to the fake shell's screenshot output explicitly.
  const shell = createShell({ base64: { stdout: screenshotBase64 } });
  const evidence = evidenceStore();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, {
    idFactory: ids(),
    artifact_store: evidence.store,
  });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["screenshot"] },
    { idFactory: ids(), artifact_store: evidence.store, trace_id: "trc_s", action_id: "act_s" },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.evidence.screenshot.content_type, "image/png");
  assert.equal(receipt.evidence.screenshot.byte_length, screenshotBytes.byteLength);
  assert.equal(receipt.output.stdout, `[screenshot-bytes:${screenshotBytes.byteLength}]`);
  const screenshotCall = codesOf(shell).find((code) => code.includes("mktemp -d") && code.includes("browsey-screenshot-"));
  assert.match(screenshotCall, /^export AGENT_BROWSER_SESSION='abx_[^']+';/);
  assert.match(screenshotCall, /; agent-browser screenshot /);
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(screenshotBase64));
  assert.ok(evidence.writes.some((w) => w.kind === "screenshot"));
});

test("typed screenshot transforms stored bytes and reports bounded image metadata", async () => {
  const source = await sharp({
    create: {
      width: 1_200,
      height: 800,
      channels: 3,
      background: { r: 10, g: 20, b: 30 },
    },
  }).png().toBuffer();
  const shell = createShell({ base64: { stdout: source.toString("base64") } });
  const evidence = evidenceStore();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, {
    idFactory: ids(),
    artifact_store: evidence.store,
  });

  const screenshot = {
    detail: "low",
    target: "-main",
    region: null,
    full_page: false,
    format: "jpeg",
    quality: 55,
    annotate: true,
  };
  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["screenshot"], screenshot },
    { idFactory: ids(), artifact_store: evidence.store },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.evidence.screenshot.content_type, "image/jpeg");
  assert.equal(receipt.evidence.screenshot.format, "jpeg");
  assert.equal(receipt.evidence.screenshot.detail, "low");
  assert.equal(receipt.evidence.screenshot.annotated, true);
  assert.ok(
    receipt.evidence.screenshot.width * receipt.evidence.screenshot.height <= 500_000,
  );
  const written = evidence.writes.find((artifact) => artifact.kind === "screenshot");
  assert.equal((await sharp(written.data).metadata()).format, "jpeg");
  const code = codesOf(shell).find((value) => value.includes("browsey-screenshot"));
  assert.match(code, /screenshot --annotate 'css=-main' "\$tmp"/);
});

test("run_command evaluates a url_contains postcondition", async () => {
  let observedUrl = "https://example.com/dashboard";
  const shell = createShell({
    "--json snapshot": {
      get stdout() {
        return JSON.stringify({ data: { origin: observedUrl, refs: {}, snapshot: "" } });
      },
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com/login" }, { idFactory: ids() });

  const pass = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["open", "https://example.com/dashboard"],
      postcondition: { kind: "url_contains", text: "/dashboard" },
    },
    { idFactory: ids() },
  );
  assert.equal(pass.ok, true);
  assert.equal(pass.current_url, "https://example.com/dashboard");

  observedUrl = "https://example.com/settings";
  const fail = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["open", "https://example.com/settings"],
      postcondition: { kind: "url_contains", text: "/dashboard" },
    },
    { idFactory: ids() },
  );
  assert.equal(fail.ok, false);
  assert.equal(fail.label, LABEL.POSTCONDITION_FAILED);
});

test("run_command refreshes a stale cached URL before evaluating an SPA URL proof", async () => {
  const liveUrl = "https://example.com/issues/ISS-000029";
  const shell = createShell({
    "--json snapshot": {
      stdout: JSON.stringify({
        data: { origin: liveUrl, refs: {}, snapshot: '- heading "Issue dossier"' },
      }),
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session(
    { url: "https://example.com/issues" },
    { idFactory: ids() },
  );

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["wait", "7000"],
      postcondition: { kind: "url_contains", text: "/issues/ISS-000029" },
    },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.current_url, liveUrl);
  assert.ok(codesOf(shell).some((code) => code.includes("--json snapshot")));
});

test("url_changed compares two fresh observations instead of stale session metadata", async () => {
  let snapshots = 0;
  const shell = createShell({
    "--json snapshot": {
      get stdout() {
        snapshots += 1;
        return JSON.stringify({
          data: { origin: "https://example.com/live", refs: {}, snapshot: "" },
        });
      },
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: ["wait", "0"],
    postcondition: { kind: "url_changed" },
  }, { idFactory: ids() });

  assert.equal(snapshots, 2);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
});

test("run_command writes console evidence from native reads and network evidence from the observer readback", async () => {
  const shell = createShell({}, {
    consoleMessages: [{ type: "error", text: "boom", args: [] }],
    network: [{ kind: "fetch", method: "GET", url: "/x", status: 500 }],
  });
  const evidence = evidenceStore();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, {
    idFactory: ids(),
    artifact_store: evidence.store,
  });

  await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids(), artifact_store: evidence.store, trace_id: "trc_o", action_id: "act_o" },
  );

  const consoleWrite = evidence.writes.find((w) => w.kind === "console_log");
  const networkWrite = evidence.writes.find((w) => w.kind === "network_log");
  assert.ok(consoleWrite, "wrote console_log evidence");
  assert.ok(networkWrite, "wrote network_log evidence");
  assert.equal(consoleWrite.metadata.source, "agent-browser-console", "console is native, not observer");
  assert.equal(networkWrite.metadata.source, "__BROWSEY_BROWSER_OBSERVER__", "network stays on the observer");
});

test("run_command surfaces an inline console/network summary on the receipt for assertions", async () => {
  const shell = createShell({}, {
    consoleMessages: [
      { type: "log", text: "hello", args: [] },
      { type: "error", text: "boom Bearer abc.def.ghi", args: [] },
    ],
    network: [
      { kind: "fetch", method: "GET", url: "/ok", status: 200 },
      { kind: "fetch", method: "GET", url: "/x?token=fc-secret123", status: 500 },
    ],
  });
  const evidence = evidenceStore();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, {
    idFactory: ids(),
    artifact_store: evidence.store,
  });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids(), artifact_store: evidence.store, trace_id: "trc_i", action_id: "act_i" },
  );

  // Inline summary present alongside the canonical artifact refs.
  assert.ok(receipt.evidence.console, "inline console summary present");
  assert.ok(receipt.evidence.network, "inline network summary present");
  assert.equal(receipt.evidence.console.issues.length, 1, "one console issue surfaced");
  assert.equal(receipt.evidence.network.failing.length, 1, "one failing request surfaced");
  assert.equal(receipt.evidence.network.failing[0].status, 500);

  // Both channels attested watched for a clean capture round-trip.
  assert.equal(receipt.evidence.console.watched, true);
  assert.equal(receipt.evidence.network.watched, true);

  // Inline summary is redacted (it bypasses writeEvidenceArtifact).
  const serialized = JSON.stringify(receipt.evidence);
  assert.doesNotMatch(serialized, /Bearer abc\.def\.ghi/, "bearer token redacted inline");
  assert.doesNotMatch(serialized, /fc-secret123/, "firecrawl key redacted inline");
});

test("run_command inline summary redacts secrets that the old subset redactor leaked", async () => {
  // Every entry below carries a secret that Bearer/fc-only redaction missed.
  const shell = createShell({}, {
    consoleMessages: [
      // a logged auth object (stringified to text by the console)
      { type: "log", text: 'auth state {"token":"eyJabc.def.ghi","user":"me"}', args: [] },
      // a logged cookie value pair
      { type: "warning", text: "document.cookie value=topsecretcookie123", args: [] },
    ],
    network: [
      // query-string token carrier (a JWT)
      { kind: "fetch", method: "GET", url: "https://api/x?token=eyJabc.def.ghi", status: 500 },
      // api_key in the query string
      { kind: "xhr", method: "POST", url: "https://api/y?api_key=AKIA-super-secret", status: 401 },
      // basic-auth credentials in the URL
      { kind: "fetch", method: "GET", url: "https://user:hunter2@host/z", status: 403 },
    ],
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  const serialized = JSON.stringify(receipt.evidence.console) +
    JSON.stringify(receipt.evidence.network);

  // No secret substring may survive in the inline copy.
  for (const secret of [
    "eyJabc.def.ghi",
    "topsecretcookie123",
    "AKIA-super-secret",
    "hunter2",
  ]) {
    assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `secret leaked: ${secret}`);
  }

  // The reduced URL keeps the path so assertions can still match a route.
  assert.ok(
    receipt.evidence.network.failing.some((e) => e.url === "https://api/x"),
    "query string stripped, path preserved",
  );
});

test("run_command inline summary caps entries and flags truncation", async () => {
  const many = Array.from({ length: 200 }, (_, i) => ({
    kind: "fetch",
    method: "GET",
    url: `/r${i}`,
    status: 200,
  }));
  const shell = createShell({}, { network: many });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.ok(receipt.evidence.network.entries.length <= 60, "network entries are capped");
  assert.equal(receipt.evidence.network.truncated, true, "truncation flagged");
  assert.equal(receipt.evidence.network.total, 200, "total count preserved");
});

test("page_map returns a provider-neutral element map labeled local", async () => {
  const shell = createShell({
    "--json snapshot": {
      stdout: JSON.stringify({
        data: {
          origin: "https://example.com/",
          snapshot: '- button "Save" [ref=e1]',
          refs: { e1: { role: "button", name: "Save", visible: true } },
        },
      }),
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.page_map(
    { session_id: start.session_id },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.provider, "local");
  assert.equal(receipt.page_map.source, "agent-browser-snapshot");
  assert.equal(receipt.page_map.elements[0].label, "Save");
});

test("observe_action_state returns complete private state from the full snapshot", async () => {
  const shell = createShell({
    "--json snapshot": {
      stdout: JSON.stringify({
        data: {
          origin: "https://example.com/action",
          snapshot: [
            '- button "Hidden action" [ref=e1]',
            '- textbox "Search" [ref=e2]',
          ].join("\n"),
          refs: {
            e1: { role: "button", name: "Hidden action", hidden: true, enabled: false },
            e2: { role: "textbox", name: "Search", value: "" },
          },
        },
      }),
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const observation = await adapter.observe_action_state(
    { session_id: start.session_id, timeout_ms: 5000 },
    { idFactory: ids() },
  );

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

  const snapshotCall = codesOf(shell).find((code) => code.includes("--json snapshot"));
  assert.match(snapshotCall, /agent-browser --json snapshot --urls(?:\s|$)/);
  assert.doesNotMatch(snapshotCall, /(?:^|\s)-d(?:\s|$)/);
});

test("observe_action_state returns a state-only failure for an expired local session", async () => {
  const adapter = createLocalAdapter({ runShell: createShell() });
  const observation = await adapter.observe_action_state({ session_id: "bsn_missing" });

  assert.deepEqual(observation, {
    ok: false,
    label: LABEL.SESSION_EXPIRED,
    message: "Browser session is unknown, stopped, or expired.",
  });
});

test("run_command via page_map verb delegates to page_map", async () => {
  const shell = createShell({
    "--json snapshot": {
      stdout: JSON.stringify({
        data: { origin: "https://example.com/", snapshot: "", refs: {} },
      }),
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["page_map"] },
    { idFactory: ids() },
  );
  assert.equal(receipt.operation, "page_map");
  assert.equal(receipt.provider, "local");
});

test("run_prompt is always native-unsupported for active, stopped, and unknown sessions", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const active = await adapter.run_prompt(
    { session_id: start.session_id, prompt: "do a thing" },
    { idFactory: ids() },
  );
  await adapter.stop_session({ session_id: start.session_id }, { idFactory: ids() });
  const callsAfterStop = shell.calls.length;
  const stopped = await adapter.run_prompt(
    { session_id: start.session_id, prompt: "do a thing" },
    { idFactory: ids() },
  );
  const unknown = await adapter.run_prompt(
    { session_id: "bsn_unknown", prompt: "do a thing" },
    { idFactory: ids() },
  );

  for (const receipt of [active, stopped, unknown]) {
    assert.equal(receipt.ok, false);
    assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
    assert.equal(receipt.provider, "local");
  }
  assert.equal(shell.calls.length, callsAfterStop, "native prompt never touches transport");
});

test("run_command on an unknown session returns session_expired labeled local", async () => {
  const adapter = createLocalAdapter({ runShell: createShell() });
  const receipt = await adapter.run_command(
    { session_id: "bsn_nope", command: ["click", "@e1"] },
    { idFactory: ids() },
  );
  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.SESSION_EXPIRED);
  assert.equal(receipt.provider, "local");
});

test("stop_session closes the daemon and is idempotent", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const stop = await adapter.stop_session({ session_id: start.session_id }, { idFactory: ids() });
  assert.equal(stop.ok, true);
  assert.equal(stop.status, STATUS.STOPPED);
  assert.ok(codesOf(shell).some((c) => c.includes("'close'") || c.includes(" close")));

  const again = await adapter.stop_session({ session_id: start.session_id }, { idFactory: ids() });
  assert.equal(again.ok, true);
  assert.equal(again.status, STATUS.STOPPED);
});

test("stop_session for an unknown session is a no-op success", async () => {
  const adapter = createLocalAdapter({ runShell: createShell() });
  const receipt = await adapter.stop_session({ session_id: "bsn_unknown" }, { idFactory: ids() });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.status, STATUS.STOPPED);
  assert.equal(receipt.provider, "local");
});

test("stop_session reports failed cleanup, expires actions, and retries only unfinished stages", async () => {
  let closeCalls = 0;
  const shell = createShell();
  const runShell = async (code, options) => {
    if (code.includes("'close'")) {
      closeCalls += 1;
      if (closeCalls === 1) {
        return { stdout: "", stderr: "close failed", exit_code: 1, killed: false };
      }
    }
    return shell(code, options);
  };
  const adapter = createLocalAdapter({ runShell });
  const started = await adapter.start_session({}, { idFactory: ids() });

  const failed = await adapter.stop_session(
    { session_id: started.session_id },
    { idFactory: ids() },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.label, LABEL.PROVIDER_FAILED);
  assert.equal(failed.provider, "local");

  const callsBeforeExpiredAction = shell.calls.length;
  const expired = await adapter.run_command(
    { session_id: started.session_id, command: ["click", "@e1"] },
    { idFactory: ids() },
  );
  assert.equal(expired.label, LABEL.SESSION_EXPIRED);
  const unsupportedPrompt = await adapter.run_prompt(
    { session_id: started.session_id, prompt: "continue" },
    { idFactory: ids() },
  );
  assert.equal(unsupportedPrompt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(shell.calls.length, callsBeforeExpiredAction, "expired action makes no shell call");

  const retried = await adapter.stop_session(
    { session_id: started.session_id },
    { idFactory: ids() },
  );
  assert.equal(retried.ok, true);
  assert.equal(retried.status, STATUS.STOPPED);
  assert.equal(closeCalls, 2);
});

test("a pre-aborted stop performs no shell call and remains retryable", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const started = await adapter.start_session({}, { idFactory: ids() });
  const controller = new AbortController();
  controller.abort();
  const stopContext = createStopRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
    deadline_at: Date.now() + 1000,
  });

  const before = shell.calls.length;
  const failed = await adapter.stop_session({ session_id: started.session_id }, stopContext);

  assert.equal(failed.ok, false);
  assert.equal(failed.label, LABEL.PROVIDER_FAILED);
  assert.equal(shell.calls.length, before);

  const retried = await adapter.stop_session(
    { session_id: started.session_id },
    { idFactory: ids() },
  );
  assert.equal(retried.ok, true);
});

test("successful close is retained when abort wins immediately after transport settles", async () => {
  const controller = new AbortController();
  let closeCalls = 0;
  const runShell = async (code) => {
    if (code.includes("'close'")) {
      closeCalls += 1;
      controller.abort();
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const adapter = createLocalAdapter({ runShell });
  const started = await adapter.start_session({}, { idFactory: ids() });
  const context = createStopRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
    deadline_at: 1000,
  });

  const interrupted = await adapter.stop_session(
    { session_id: started.session_id, timeout_ms: 5000 },
    context,
  );
  const retried = await adapter.stop_session(
    { session_id: started.session_id },
    { idFactory: ids() },
  );

  assert.equal(interrupted.ok, false);
  assert.equal(retried.ok, true);
  assert.equal(closeCalls, 1, "confirmed close is not repeated");
});

test("strict managed-trace failure after close is ancillary and never repeats close", async () => {
  let closeCalls = 0;
  const runShell = async (code) => {
    if (code.includes("'close'")) closeCalls += 1;
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const adapter = createLocalAdapter({ runShell });
  const started = await adapter.start_session({}, { idFactory: ids(), trace: false });
  const strictContext = {
    idFactory: ids(),
    trace_id: "trc_strict_close",
    trace: { strict: true },
    artifact_store: {
      async writeTraceEvent(_traceId, event) {
        if (event.type === "provider.call" && event.input?.command?.[0] === "close") {
          throw new Error("managed trace unavailable");
        }
      },
    },
  };

  const first = await adapter.stop_session({ session_id: started.session_id }, strictContext);
  const second = await adapter.stop_session(
    { session_id: started.session_id },
    { idFactory: ids() },
  );

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(closeCalls, 1);
});

test("strict capture diagnostics are ancillary and cannot prevent teardown", async () => {
  let closeCalls = 0;
  const secret = "capture exception secret bytes";
  const runShell = async (code) => {
    if (code.includes("cookies get")) throw new Error(secret);
    if (code.includes("'close'")) closeCalls += 1;
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const adapter = createLocalAdapter({ runShell });
  const profileStore = {
    async readProfile() { return null; },
    async writeTraceEvent() { throw new Error("strict trace unavailable"); },
  };
  const started = await adapter.start_session(
    { profile_key: "acct" },
    { idFactory: ids(), artifact_store: profileStore, trace: false },
  );

  const stopped = await adapter.stop_session(
    { session_id: started.session_id },
    {
      idFactory: ids(),
      artifact_store: profileStore,
      trace_id: "trc_strict_capture",
      trace: { strict: true },
    },
  );

  assert.equal(stopped.ok, true);
  assert.equal(closeCalls, 1);
});

test("profile state is captured to memory, cleanup is confirmed, then persistence runs", async () => {
  const order = [];
  const runShell = async (code) => {
    if (code.includes("cookies get")) {
      order.push("capture-cookies");
      return {
        stdout: JSON.stringify({ success: true, data: { cookies: [{ name: "sid", value: "abc" }] } }),
        stderr: "",
        exit_code: 0,
        killed: false,
      };
    }
    if (code.includes("storage local get")) {
      order.push("capture-storage");
      return {
        stdout: JSON.stringify({ success: true, data: { data: { theme: "dark" } } }),
        stderr: "",
        exit_code: 0,
        killed: false,
      };
    }
    if (code.includes("'close'")) order.push("close");
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const writes = [];
  const artifact_store = {
    async readProfile() { return null; },
    async writeProfile(key, state) {
      order.push("write-profile");
      writes.push({ key, state });
    },
    async writeTraceEvent() {},
  };
  const adapter = createLocalAdapter({ runShell });
  const context = { idFactory: ids(), artifact_store };
  const started = await adapter.start_session({ profile_key: "acct" }, context);

  const stopped = await adapter.stop_session({ session_id: started.session_id }, context);

  assert.equal(stopped.ok, true);
  assert.deepEqual(order, ["capture-cookies", "capture-storage", "close", "write-profile"]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].key, "acct");
  assert.equal(writes[0].state.cookies[0].value, "abc");
});

test("profile_writeback false can seed a profile without capturing or overwriting it", async () => {
  const commands = [];
  const runShell = async (code) => {
    commands.push(code);
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  let writes = 0;
  const artifact_store = {
    async readProfile() { return null; },
    async writeProfile() { writes += 1; },
    async writeTraceEvent() {},
  };
  const adapter = createLocalAdapter({ runShell });
  const context = { idFactory: ids(), artifact_store };
  const started = await adapter.start_session({
    url: "https://example.com",
    profile_key: "acct",
    profile_writeback: false,
  }, context);

  const stopped = await adapter.stop_session({ session_id: started.session_id }, context);

  assert.equal(stopped.ok, true);
  assert.equal(commands.some((code) => code.includes("cookies get")), false);
  assert.equal(commands.some((code) => code.includes("storage local get")), false);
  assert.equal(writes, 0);
});

test("ordinary profile capture failure still tears down and never clobbers a profile", async () => {
  const order = [];
  const runShell = async (code) => {
    if (code.includes("cookies get")) {
      order.push("capture-failed");
      return { stdout: "bad-json", stderr: "", exit_code: 0, killed: false };
    }
    if (code.includes("storage local get")) {
      return { stdout: JSON.stringify({ success: true, data: { data: {} } }), stderr: "", exit_code: 0, killed: false };
    }
    if (code.includes("'close'")) order.push("close");
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  let writes = 0;
  const artifact_store = {
    async readProfile() { return null; },
    async writeProfile() { writes += 1; },
    async writeTraceEvent() {},
  };
  const context = { idFactory: ids(), artifact_store };
  const adapter = createLocalAdapter({ runShell });
  const started = await adapter.start_session({ profile_key: "acct" }, context);

  const stopped = await adapter.stop_session({ session_id: started.session_id }, context);

  assert.equal(stopped.ok, true);
  assert.deepEqual(order, ["capture-failed", "close"]);
  assert.equal(writes, 0);
});

test("profile persistence rejection cannot undo confirmed cleanup and is not retried", async () => {
  let closeCalls = 0;
  let writes = 0;
  const runShell = async (code) => {
    if (code.includes("cookies get")) {
      return {
        stdout: JSON.stringify({ success: true, data: { cookies: [{ name: "sid", value: "abc" }] } }),
        stderr: "",
        exit_code: 0,
        killed: false,
      };
    }
    if (code.includes("storage local get")) {
      return { stdout: JSON.stringify({ success: true, data: { data: {} } }), stderr: "", exit_code: 0, killed: false };
    }
    if (code.includes("'close'")) closeCalls += 1;
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const artifact_store = {
    async readProfile() { return null; },
    async writeProfile() {
      writes += 1;
      throw new Error("disk unavailable");
    },
    async writeTraceEvent() {},
  };
  const context = { idFactory: ids(), artifact_store };
  const adapter = createLocalAdapter({ runShell });
  const started = await adapter.start_session({ profile_key: "acct" }, context);

  const first = await adapter.stop_session({ session_id: started.session_id }, context);
  const second = await adapter.stop_session({ session_id: started.session_id }, context);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(closeCalls, 1);
  assert.equal(writes, 1);
});

test("an interrupted profile capture runs no later stage and retry skips capture", async () => {
  const controller = new AbortController();
  const commands = [];
  const runShell = async (code) => {
    commands.push(code);
    if (code.includes("cookies get")) controller.abort();
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const artifact_store = {
    async readProfile() { return null; },
    async writeTraceEvent() {},
  };
  const adapter = createLocalAdapter({ runShell });
  const base = { idFactory: ids(), artifact_store };
  const started = await adapter.start_session({ profile_key: "acct" }, base);
  const stopContext = createStopRuntimeContext(base, {
    signal: controller.signal,
    deadline_at: Date.now() + 5000,
  });

  const first = await adapter.stop_session({ session_id: started.session_id }, stopContext);

  assert.equal(first.ok, false);
  assert.equal(commands.filter((code) => code.includes("cookies get")).length, 1);
  assert.equal(commands.some((code) => code.includes("storage local get")), false);
  assert.equal(commands.some((code) => code.includes("'close'")), false);

  const second = await adapter.stop_session({ session_id: started.session_id }, base);
  assert.equal(second.ok, true);
  assert.equal(commands.filter((code) => code.includes("cookies get")).length, 1);
  assert.equal(commands.filter((code) => code.includes("'close'")).length, 1);
});

// --- snapshot-observation postconditions (text_visible / page_changed) ----

function snapshotResponse(snapshot, refs = {}, origin = "https://example.com/") {
  return {
    stdout: JSON.stringify({ data: { origin, snapshot, refs } }),
    stderr: "",
    exit_code: 0,
    killed: false,
  };
}

// A fake shell that returns a queue of distinct snapshot payloads for each
// `--json snapshot` call (before-state, then after-state), so the before/after
// observation machinery is actually exercised.
function createSnapshotSequenceShell(snapshotQueue, options = {}) {
  const calls = [];
  let snapshotIndex = 0;
  const observerStdout =
    options.observerStdout ?? JSON.stringify({ console: [], network: [] });
  const shell = async (code) => {
    calls.push(code);
    if (code.includes("__BROWSEY_BROWSER_OBSERVER__")) {
      return { stdout: observerStdout, stderr: "", exit_code: 0, killed: false };
    }
    if (code.includes("--json snapshot")) {
      if (options.snapshotFails) {
        return { stdout: "", stderr: "boom", exit_code: 1, killed: false };
      }
      const next = snapshotQueue[Math.min(snapshotIndex, snapshotQueue.length - 1)];
      snapshotIndex += 1;
      return next;
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  shell.calls = calls;
  shell.snapshotCount = () => snapshotIndex;
  return shell;
}

test("run_command text_visible passes against the after-action snapshot", async () => {
  const shell = createSnapshotSequenceShell([
    snapshotResponse('- text "Loading"'),
  ]);
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["find", "text", "Go", "click"],
      postcondition: { kind: "text_visible", text: "Loading" },
    },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.provider, "local");
  // text_visible requires an observation snapshot after the command.
  assert.ok(shell.calls.some((c) => c.includes("--json snapshot")));
});

test("run_command text_visible fails and yields a postcondition_failed receipt", async () => {
  const shell = createSnapshotSequenceShell([
    snapshotResponse('- text "Something else"'),
  ]);
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["find", "text", "Go", "click"],
      postcondition: { kind: "text_visible", text: "Loading" },
    },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(receipt.provider, "local");
});

test("run_command page_changed captures a before snapshot and compares to after", async () => {
  // Distinct before/after snapshots -> page changed -> passes.
  const shell = createSnapshotSequenceShell([
    snapshotResponse('- button "Before" [ref=e1]', { e1: { role: "button", name: "Before", visible: true } }),
    snapshotResponse('- button "After" [ref=e2]', { e2: { role: "button", name: "After", visible: true } }),
  ]);
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["click", "@e1"],
      postcondition: { kind: "page_changed" },
    },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, true);
  // page_changed needs a before-snapshot AND an after-snapshot: two observations.
  assert.equal(shell.snapshotCount(), 2, "captured a before and an after snapshot");
});

test("run_command page_changed fails when before and after snapshots match", async () => {
  const same = () => snapshotResponse('- button "Same" [ref=e1]', { e1: { role: "button", name: "Same", visible: true } });
  const shell = createSnapshotSequenceShell([same(), same()]);
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["click", "@e1"],
      postcondition: { kind: "page_changed" },
    },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
});

test("run_command yields an observation-failed receipt when the after snapshot errors", async () => {
  const shell = createSnapshotSequenceShell([], { snapshotFails: true });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command(
    {
      session_id: start.session_id,
      command: ["find", "text", "Go", "click"],
      postcondition: { kind: "text_visible", text: "Loading" },
    },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.ACTION_FAILED);
  assert.equal(receipt.provider, "local");
  // The observation-failed receipt nests the command output + observation.
  assert.ok(receipt.output && Object.hasOwn(receipt.output, "observation"));
});

// --- per-action observer reset (finding 4) --------------------------------

test("run_command resets the observer at the step boundary and never clears the native buffers", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const before = shell.calls.length;
  await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  const afterCommand = codesOf(shell).slice(before);
  const commandIdx = afterCommand.findIndex((c) => c.includes("'find' 'text' 'Go' 'click'"));
  const resetIdx = afterCommand.findIndex((c) => c.includes("eval") && c.includes("resetAt"));
  // Readback is the eval that serializes the global but is NOT the reset.
  const readbackIdx = afterCommand.findIndex(
    (c) => c.includes("eval") && c.includes("JSON.stringify") && !c.includes("resetAt"),
  );
  const consoleReadIdx = afterCommand.findIndex((c) => c.includes("--json console"));
  assert.ok(resetIdx >= 0, "issued an observer reset before the action");
  assert.ok(commandIdx >= 0, "ran the action command");
  assert.ok(readbackIdx >= 0, "issued an observer readback after the action");
  assert.ok(consoleReadIdx >= 0, "issued a native console read after the action");
  assert.ok(resetIdx < commandIdx, "observer reset precedes the command");
  assert.ok(commandIdx < consoleReadIdx, "console read follows the command");
  assert.ok(resetIdx < readbackIdx, "reset precedes the readback within the same action");
  // Destructive-read guard: the native console/errors buffers are diffed, never
  // cleared — a clear would wipe entries logged since the previous read
  // (session-start load logs, between-step stragglers) before anything saw them.
  assert.ok(
    !codesOf(shell).some((c) => c.includes("console --clear") || c.includes("errors --clear")),
    "no native clear is ever issued",
  );
});

test("run_command attributes session-start load-time console errors to the first step", async () => {
  // The target page logged during start_session's open, BEFORE any step ran.
  // Nothing may destroy that unread; step 1's delta starts from an empty tail
  // and therefore includes it.
  const shell = createShell({}, {
    consoleMessages: [{ type: "error", text: "load-time boom", args: [] }],
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.evidence.console.watched, true);
  assert.ok(
    receipt.evidence.console.issues.some((e) => /load-time boom/.test(e.text)),
    "load-time console.error reaches the first step's evidence",
  );
});

// --- watcher attestation ----------------------------------------------------

test("run_command console evidence maps native types and merges page errors as issues", async () => {
  const shell = createShell({}, {
    consoleMessages: [
      { type: "log", text: "hello", args: [] },
      { type: "warning", text: "deprecated api", args: [] },
    ],
    pageErrors: [{ text: "Error: uncaught boom", line: 0, column: 4, url: null }],
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.evidence.console.watched, true);
  const levels = receipt.evidence.console.entries.map((e) => e.level);
  assert.ok(levels.includes("warn"), "native 'warning' maps to 'warn'");
  assert.ok(
    receipt.evidence.console.issues.some((e) => e.level === "error" && /uncaught boom/.test(e.text)),
    "page error surfaces as a console issue",
  );
});

test("run_command page errors are a per-step delta: a second step does not re-report them", async () => {
  // The native errors buffer accumulates for the whole session and has no
  // working clear, so the adapter diffs it with a ring-aware tail delta.
  const shell = createShell({}, {
    pageErrors: [{ text: "Error: uncaught boom", line: 0, column: 4, url: null }],
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const first = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  const second = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(first.evidence.console.issues.length, 1, "first step reports the page error");
  assert.equal(second.evidence.console.issues.length, 0, "second step does not re-report it");
  assert.equal(second.evidence.console.watched, true, "second step is still watched");
});

test("run_command ring delta survives a saturated drop-oldest rotation (tail found at a lower index)", async () => {
  // A saturated ring keeps a CONSTANT length while rotating — length-cursor
  // arithmetic returns an empty delta forever. The tail entry's identity must
  // be located at its shifted position and fresh entries reported after it.
  const e = (n) => ({ text: `Error: e${n}`, line: n, column: 0, url: null });
  const shell = createShell({}, { pageErrors: [e(1), e(2), e(3)] });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  ); // tail = e3 @ index 2

  // Saturated rotation: e1 dropped, e4 appended — length stays 3, e3 shifts down.
  shell.errorsBuffer.splice(0, shell.errorsBuffer.length, e(2), e(3), e(4));
  const second = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(second.evidence.console.watched, true, "tail located despite rotation");
  assert.equal(second.evidence.console.issues.length, 1, "exactly the fresh entry is reported");
  assert.match(second.evidence.console.issues[0].text, /e4/);
});

test("run_command ring delta degrades honestly when the tail rotated out (never watched:true with a lost span)", async () => {
  const e = (n) => ({ text: `Error: e${n}`, line: n, column: 0, url: null });
  const shell = createShell({}, { pageErrors: [e(1)] });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  ); // tail = e1

  // e1 rotated out entirely: the span between reads is incomplete.
  shell.errorsBuffer.splice(0, shell.errorsBuffer.length, e(2), e(3));
  const second = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  assert.equal(second.evidence.console.watched, false, "lost tail -> watched:false");
  // Surviving buffer contents are provably newer than the lost tail: reported
  // as best-effort facts, but they can never produce a pass (watched:false).
  assert.equal(second.evidence.console.issues.length, 2);

  // Re-baselined: the next stable read is watched again.
  const third = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  assert.equal(third.evidence.console.watched, true, "re-baselined after honest degradation");
  assert.equal(third.evidence.console.issues.length, 0);
});

test("run_command ring delta treats a daemon restart (buffer emptied) as unwatched, then recovers", async () => {
  const shell = createShell({}, {
    pageErrors: [{ text: "Error: before-restart", line: 0, column: 0, url: null }],
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  shell.errorsBuffer.length = 0; // daemon restarted with a fresh buffer
  const second = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  assert.equal(second.evidence.console.watched, false, "restart -> watched:false");

  shell.errorsBuffer.push({ text: "Error: after-restart", line: 0, column: 0, url: null });
  const third = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  assert.equal(third.evidence.console.watched, true);
  assert.ok(third.evidence.console.issues.some((e) => /after-restart/.test(e.text)));
});

test("run_command console messages use the same ring delta (saturation cannot yield watched-clean)", async () => {
  const m = (n) => ({ type: "error", text: `boom ${n}`, args: [] });
  const shell = createShell({}, { consoleMessages: [m(1), m(2)] });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  ); // tail = m2

  // In-step rotation drops the tail: the console span is unknowable.
  shell.consoleBuffer.splice(0, shell.consoleBuffer.length, m(3), m(4));
  const second = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  assert.equal(second.evidence.console.watched, false, "rotated console buffer -> watched:false");
});

test("run_command console watched:false when the native console read fails", async () => {
  const shell = createShell({ "--json console": { exit_code: 1, stderr: "daemon gone" } });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, true, "capture failure does not fail the command itself");
  assert.equal(receipt.evidence.console.watched, false);
});

test("run_command console watched:false for every malformed native payload shape (no throw, no fabricated entries)", async () => {
  // Negative space of the --json parser: each shape must degrade to
  // watched:false without throwing and without inventing entries.
  const badPayloads = [
    { name: "malformed JSON", stdout: "not json {" },
    { name: "success:false", stdout: JSON.stringify({ success: false, data: null, error: "boom" }) },
    { name: "plain-mode output", stdout: "[error] boom\n[log] hello" },
    { name: "missing data key", stdout: JSON.stringify({ success: true }) },
    { name: "wrong list type", stdout: JSON.stringify({ success: true, data: { messages: "nope" } }) },
    { name: "empty stdout", stdout: "" },
  ];

  for (const payload of badPayloads) {
    const shell = createShell({ "--json console": { stdout: payload.stdout } });
    const adapter = createLocalAdapter({ runShell: shell });
    const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

    const receipt = await adapter.run_command(
      { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
      { idFactory: ids() },
    );

    assert.equal(receipt.ok, true, `${payload.name}: capture failure does not fail the command`);
    assert.equal(receipt.evidence.console.watched, false, `${payload.name}: watched:false`);
    assert.deepEqual(receipt.evidence.console.entries, [], `${payload.name}: no fabricated entries`);
  }
});

test("run_command console watched:false when the errors read fails (page errors unknowable)", async () => {
  const shell = createShell({ "--json errors": { exit_code: 1 } });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.evidence.console.watched, false);
});

test("run_command re-injects after every non-screenshot step: a click-navigation blinds only its own step", async () => {
  // The click swaps the document (fake wipes the page global). The click step
  // itself must be unwatched — but the observer is re-primed afterwards, so the
  // NEXT step is watched again instead of the whole rest of the suite going dark.
  const shell = createShell({}, { wipeMarkerOnCommand: "'click' '@nav'" });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const navStep = await adapter.run_command(
    { session_id: start.session_id, command: ["click", "@nav"] },
    { idFactory: ids() },
  );
  assert.equal(navStep.evidence.network.watched, false, "the navigating step is honestly unwatched");

  const nextStep = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  assert.equal(nextStep.evidence.network.watched, true, "the following step is watched again");
});

test("run_command network evidence discloses its capture window (post-load on open, full otherwise)", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const openStep = await adapter.run_command(
    { session_id: start.session_id, command: ["open", "https://example.com/next"] },
    { idFactory: ids() },
  );
  assert.equal(
    openStep.evidence.network.capture_window,
    "post-load",
    "open steps: observer attaches after navigation — load-time requests unobserved",
  );

  const actionStep = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );
  assert.equal(
    actionStep.evidence.network.capture_window,
    "full",
    "non-open steps: observer primed before the command",
  );
});

test("run_command network watched:true only when the readback echoes the injected marker", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.evidence.network.watched, true, "marker round-tripped -> watched");
});

test("run_command network watched:false when injection is swallowed (readback lacks the marker)", async () => {
  // The stub accepts the eval injection without error but never installs the
  // marker — exactly the "we attempted injection" trap attestation must catch.
  const shell = createShell({}, { swallowInjection: true });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.evidence.network.watched, false);
});

test("run_command network watched:false when the readback itself fails", async () => {
  const shell = createShell({ "JSON.stringify": { exit_code: 1 } });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.evidence.network.watched, false);
  assert.deepEqual(receipt.evidence.network.entries, [], "no entries claimed without a readback");
});

// --- structural trace redaction (finding 2) -------------------------------

function traceCapturingStore() {
  const events = [];
  return {
    events,
    store: {
      async writeEvidenceArtifact(artifact) {
        return { kind: "memory", evidence_id: artifact.evidence_id };
      },
      async writeTraceEvent(traceId, event) {
        events.push(event);
      },
    },
  };
}

test("the base64 observer source never appears in the recorded trace", async () => {
  const trace = traceCapturingStore();
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const context = { idFactory: ids(), artifact_store: trace.store, trace_id: "trc_obs" };

  await adapter.start_session({ url: "https://app.local" }, context);
  await adapter.run_command(
    { session_id: "ignored", command: ["open", "https://app.local/next"] },
    { ...context, idFactory: ids() },
  ).catch(() => {});

  const serialized = JSON.stringify(trace.events);
  assert.ok(serialized.length > 0, "traces were recorded");
  // Every recorded eval-inject command is structurally redacted to the fixed
  // placeholder — no `eval -b <payload>` bytes (which now embed a per-injection
  // marker nonce) ever reach the trace.
  assert.ok(serialized.includes("[observer-source]"), "observer command recorded as a placeholder");
  assert.doesNotMatch(
    serialized,
    /eval -b '(?!\[observer-source\])/,
    "no eval -b payload other than the placeholder appears in the trace",
  );
});

test("provider-call traces redact lowered fill values before persistence", async () => {
  const trace = traceCapturingStore();
  const adapter = createLocalAdapter({ runShell: createShell() });
  const context = { idFactory: ids(), artifact_store: trace.store, trace_id: "trc_fill" };
  const started = await adapter.start_session({}, context);

  await adapter.run_command(
    { session_id: started.session_id, command: ["fill", "@e3", "do-not-trace"] },
    context,
  );

  const serialized = JSON.stringify(trace.events);
  assert.doesNotMatch(serialized, /do-not-trace/);
  assert.match(serialized, /\[redacted\]/);
});

test("internal action dispatch suppresses raw evidence and scrubs known values", async () => {
  const shell = createShell({
    "'fill'": { stdout: "page echoed private-action-value" },
  }, {
    consoleMessages: [{ type: "error", text: "private-action-value" }],
  });
  const evidence = [];
  const traces = [];
  const adapter = createLocalAdapter({ runShell: shell });
  const baseContext = {
    idFactory: ids(),
    trace_id: "trc_internal",
    artifact_store: {
      async writeEvidenceArtifact(artifact) {
        evidence.push(artifact);
        return { kind: "memory", evidence_id: artifact.evidence_id };
      },
      async writeTraceEvent(traceId, event) {
        traces.push(event);
      },
    },
  };
  const started = await adapter.start_session({}, baseContext);
  const context = createInternalActionContext(baseContext, {
    mode: "dispatch",
    sensitive_values: ["private-action-value"],
  });

  const receipt = await adapter.run_command(
    { session_id: started.session_id, command: ["fill", "@e3", "private-action-value"] },
    context,
  );

  assert.equal(receipt.ok, true);
  assert.equal(evidence.length, 0);
  assert.doesNotMatch(JSON.stringify(receipt), /private-action-value/);
  assert.doesNotMatch(JSON.stringify(traces), /private-action-value/);
  assert.equal(codesOf(shell).some((code) => code.includes("--json console")), false);
  assert.equal(codesOf(shell).some((code) => code.includes("--json errors")), false);
});

test("internal action observation keeps proof values in memory but not traces or raw evidence", async () => {
  const traces = [];
  const secret = "private-proof-value";
  const shell = createShell({
    "agent-browser 'get' 'value' '@e1'": { stdout: secret },
  });
  const adapter = createLocalAdapter({
    runShell: shell,
    resolveBrowserEnvironment: async () => ({ env: {} }),
  });
  const context = {
    trace_id: "trc_internal_observation",
    action_id: "act_internal_observation",
    idFactory: ids(),
    artifact_store: {
      async appendTraceEvent(_traceId, event) {
        traces.push(event);
      },
    },
  };
  const started = await adapter.start_session({}, { ...context, trace: false });
  const receipt = await adapter.run_command(
    {
      session_id: started.session_id,
      command: ["get", "value", "@e1"],
      postcondition: { kind: "none" },
      timeout_ms: 5000,
      metadata: {},
    },
    createInternalActionContext(context, {
      mode: "observation",
      sensitive_values: [secret],
    }),
  );

  assert.equal(receipt.output.stdout, secret, "the private proof engine can compare the value");
  assert.deepEqual(receipt.evidence, {}, "raw console/network evidence stays suppressed");
  assert.doesNotMatch(JSON.stringify(traces), new RegExp(secret));
});

test("failed internal action stdout and stderr never persist in provider-call traces", async (t) => {
  for (const scenario of [
    {
      name: "dispatch stdout",
      mode: "dispatch",
      command: ["click", "@e1"],
      match: "agent-browser 'click' '@e1'",
      output: { stdout: "hostile page stdout must stay private", exit_code: 1 },
      secret: "hostile page stdout must stay private",
    },
    {
      name: "observation stderr",
      mode: "observation",
      command: ["get", "value", "@e1"],
      match: "agent-browser 'get' 'value' '@e1'",
      output: { stderr: "hostile provider stderr must stay private", exit_code: 1 },
      secret: "hostile provider stderr must stay private",
    },
  ]) {
    await t.test(scenario.name, async () => {
      const trace = traceCapturingStore();
      const shell = createShell({ [scenario.match]: scenario.output });
      const adapter = createLocalAdapter({ runShell: shell });
      const baseContext = {
        idFactory: ids(),
        artifact_store: trace.store,
        trace_id: `trc_internal_${scenario.mode}`,
      };
      const started = await adapter.start_session({}, { ...baseContext, trace: false });

      await adapter.run_command(
        {
          session_id: started.session_id,
          command: scenario.command,
          postcondition: { kind: "none" },
          timeout_ms: 5000,
          metadata: {},
        },
        createInternalActionContext(baseContext, { mode: scenario.mode }),
      );

      const failedCall = trace.events.find(
        (event) => event.type === "provider.call" && event.input?.exit_code === 1,
      );
      assert.ok(failedCall, "the failed provider call is traced");
      assert.equal(failedCall.input.stdout_length, scenario.output.stdout?.length ?? 0);
      assert.equal(failedCall.input.stderr_length, scenario.output.stderr?.length ?? 0);
      assert.equal(Object.hasOwn(failedCall.input, "stderr"), false);
      assert.doesNotMatch(JSON.stringify(trace.events), new RegExp(scenario.secret));
    });
  }
});

test("thrown internal observation errors persist only fixed safe trace facts", async () => {
  const trace = traceCapturingStore();
  const secret = "hostile thrown provider page error must stay private";
  const shell = async (code) => {
    if (code.includes("--json snapshot")) throw new Error(secret);
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const adapter = createLocalAdapter({ runShell: shell });
  const baseContext = {
    idFactory: ids(),
    artifact_store: trace.store,
    trace_id: "trc_internal_thrown_observation",
  };
  const started = await adapter.start_session({}, { ...baseContext, trace: false });

  const receipt = await adapter.observe_action_state(
    { session_id: started.session_id, timeout_ms: 5000 },
    createInternalActionContext(baseContext, { mode: "observation" }),
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.OBSERVATION_FAILED);
  const errorEvent = trace.events.find((event) => event.type === "provider.error");
  assert.ok(errorEvent, "the thrown provider error is traced");
  assert.deepEqual(errorEvent.input.error, {
    label: LABEL.PROVIDER_FAILED,
    message_present: true,
    message_length: secret.length,
  });
  assert.doesNotMatch(JSON.stringify(trace.events), new RegExp(secret));
});

test("ordinary provider exceptions persist only fixed safe trace facts", async () => {
  const trace = traceCapturingStore();
  const secret = "ordinary thrown provider secret bytes";
  const shell = async (code) => {
    if (code.includes("'click'")) throw new Error(secret);
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const adapter = createLocalAdapter({ runShell: shell });
  const context = {
    idFactory: ids(),
    artifact_store: trace.store,
    trace_id: "trc_ordinary_thrown",
  };
  const started = await adapter.start_session({}, { ...context, trace: false });

  const receipt = await adapter.run_command(
    { session_id: started.session_id, command: ["click", "@e1"] },
    context,
  );

  assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
  const errorEvent = trace.events.find((event) => event.type === "provider.error");
  assert.deepEqual(errorEvent.input.error, {
    label: LABEL.PROVIDER_FAILED,
    message_present: true,
    message_length: secret.length,
  });
  assert.doesNotMatch(JSON.stringify(trace.events), new RegExp(secret));
});

test("failed provider-call traces keep only safe lengths and never diagnostic bodies", async () => {
  const trace = traceCapturingStore();
  const opaqueSentinel = "opaque-provider-diagnostic::snowman-☃::not-a-known-secret-shape";
  const shell = createShell({
    "'open'": {
      exit_code: 1,
      stderr: opaqueSentinel,
    },
  });
  const adapter = createLocalAdapter({ runShell: shell });
  const context = { idFactory: ids(), artifact_store: trace.store, trace_id: "trc_failed" };

  await adapter.start_session({ url: "https://app.local" }, context);

  const failedCall = trace.events.find(
    (event) => event.type === "provider.call" && event.input?.exit_code === 1,
  );
  assert.equal(failedCall.ok, false);
  assert.equal(failedCall.label, LABEL.ACTION_FAILED);
  assert.equal(failedCall.input.stdout_length, 0);
  assert.equal(failedCall.input.stderr_length, opaqueSentinel.length);
  assert.equal(Object.hasOwn(failedCall.input, "stderr"), false);
  assert.equal(Object.hasOwn(failedCall.input, "stdout"), false);
  assert.doesNotMatch(JSON.stringify(trace.events), new RegExp(opaqueSentinel));
});

const CLOUDFLARE_SNAPSHOT = {
  "--json snapshot": {
    stdout: JSON.stringify({
      data: {
        origin: "https://downdetector.com/",
        snapshot: [
          '- iframe "Widget containing a Cloudflare security challenge" [ref=e1]',
          '- StaticText "Verifying..."',
          '- link "Cloudflare, opens in a new tab" [ref=e2]',
        ].join("\n"),
        refs: {
          e1: { role: "iframe", name: "Widget containing a Cloudflare security challenge" },
          e2: { role: "link", name: "Cloudflare, opens in a new tab" },
        },
      },
    }),
  },
};

test("page_map reports a Cloudflare interstitial as a blocked captcha_required receipt", async () => {
  const adapter = createLocalAdapter({ runShell: createShell(CLOUDFLARE_SNAPSHOT) });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.page_map({ session_id: start.session_id }, { idFactory: ids() });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, STATUS.BLOCKED);
  assert.equal(receipt.label, LABEL.CAPTCHA_REQUIRED);
  assert.equal(receipt.challenge.label, LABEL.CAPTCHA_REQUIRED);
  assert.equal(receipt.human_required, true);
  assert.equal(receipt.current_url, "https://downdetector.com/");
});

test("observe_action_state reports a Cloudflare interstitial as a challenge", async () => {
  const adapter = createLocalAdapter({ runShell: createShell(CLOUDFLARE_SNAPSHOT) });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const observation = await adapter.observe_action_state(
    { session_id: start.session_id },
    { idFactory: ids() },
  );

  assert.deepEqual(Object.keys(observation).sort(), ["label", "message", "ok"]);
  assert.equal(observation.ok, false);
  assert.equal(observation.label, LABEL.CAPTCHA_REQUIRED);
});

test("an unavailable screenshot store is an evidence failure, with no private path in the receipt", async () => {
  const shell = createShell({ base64: { stdout: Buffer.from("image").toString("base64") } });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });
  const artifact_store = { ...evidenceStore().store, writeEvidenceArtifact() { throw new Error("/private/path"); } };
  const receipt = await adapter.run_command({ session_id: start.session_id, command: ["screenshot"] },
    { idFactory: ids(), artifact_store });
  assert.equal(receipt.label, "observation_failed");
  assert.match(receipt.error.message, /store the screenshot/);
  assert.doesNotMatch(JSON.stringify(receipt), /private\/path/);
});

test("targeted mouse down rejects a missing center and untrusted nonnumeric results before dispatch", async () => {
  const { positionForPress } = await import("../../../src/providers/local/pointer.mjs");
  for (const result of [null, ["1", 2], [10, -1], [12000, 5], [1, 2, 3]]) {
    let calls = 0;
    const ok = await positionForPress("#pay", async () => {
      calls++;
      return { exit_code: 0, stdout: JSON.stringify({ success: true, data: { result } }) };
    });
    assert.equal(ok, false);
    assert.equal(calls, 1);
  }
});

test("a renderer failure advises checking the outcome and stopping an unresponsive session", async () => {
  const shell = createShell({ "agent-browser 'get' 'title'": { stderr: "CDP error Internal error", exit_code: 1 } });
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });
  const result = await adapter.run_command({
    session_id: start.session_id, command: ["get", "title"],
  }, { idFactory: ids() });
  assert.equal(result.ok, false);
  assert.match(result.retry_hint, /unresponsive/);
});

test("rolling storage omits only empty, watched logs and keeps incomplete observations and failed proofs", async () => {
  for (const mode of ["empty", "lost", "events", "proof"]) {
    const lost = mode === "lost";
    const shell = createShell(lost ? { "--json console": { exit_code: 1 } } : {}, {
      swallowInjection: lost,
      consoleMessages: mode === "events" ? [{ type: "log", text: "hello" }] : [],
      network: mode === "events" ? [{ method: "GET", url: "/status", status: 200 }] : [],
    });
    const adapter = createLocalAdapter({ runShell: shell });
    const evidence = evidenceStore();
    const context = { idFactory: ids(), artifact_store: { ...evidence.store, rolling: true } };
    const start = await adapter.start_session({ url: "https://example.test" }, context);
    const receipt = await adapter.run_command({
      session_id: start.session_id, command: ["click", "#save"],
      ...(mode === "proof" && { postcondition: { kind: "url_changed" } }),
    }, context);
    assert.equal(receipt.ok, mode !== "proof");
    assert.deepEqual(evidence.writes.map(w => w.kind), mode === "empty" ? [] : ["console_log", "network_log"]);
    if (mode === "proof") continue;
    for (const key of ["network", "console"]) {
      assert.equal(receipt.evidence[key].watched, !lost);
      assert.equal(Object.hasOwn(receipt.evidence, key + "_log"), mode !== "empty");
    }
  }
});
