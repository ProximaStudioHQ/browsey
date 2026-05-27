import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../../src/core/labels.mjs";
import { STATUS } from "../../../src/core/statuses.mjs";
import { createFirecrawlAdapter } from "../../../src/providers/firecrawl/adapter.mjs";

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

test("run_command records provider execution traces without command secrets", async () => {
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
      command: "fill",
      target: "Password",
      value: "super-secret",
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
      command: "fill",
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
  assertNoProviderSecrets(trace.writes);
  assert.doesNotMatch(JSON.stringify(trace.writes), /super-secret|Password/);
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

test("run_command posts allowlisted agent-browser commands to Firecrawl execute", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
    createJsonResponse(200, {
      stdout: "opened",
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
      command: "navigate",
      url: "https://example.com/path?x='; echo nope",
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
    code: "agent-browser open 'https://example.com/path?x=%27;%20echo%20nope'",
    language: "bash",
    timeout: 120,
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "run_command");
  assert.equal(receipt.current_url, "https://example.com/path?x=%27;%20echo%20nope");
  assert.deepEqual(receipt.output, {
    stdout: "opened",
    stderr: "",
    result: { ok: true },
    exit_code: 0,
    killed: false,
  });
  assertNoProviderSecrets(receipt);
});

test("run_command evaluates URL postconditions without extra observation calls", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const passed = await adapter.run_command({
    session_id: start.session_id,
    command: "navigate",
    url: "https://example.com/account",
    postcondition: { kind: "url_contains", text: "/account" },
  });
  const failed = await adapter.run_command({
    session_id: start.session_id,
    command: "navigate",
    url: "https://example.com/account",
    postcondition: { kind: "url_contains", text: "/checkout" },
  });

  assert.equal(fetch.calls.length, 3);
  assert.equal(passed.ok, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.label, LABEL.POSTCONDITION_FAILED);
  assertNoProviderSecrets(failed);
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
      command: "click",
      target: "Save",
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
    command: "click",
    target: "Save",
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
      command: "fill",
      target: "Password",
      value: "super-secret",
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
  assert.doesNotMatch(JSON.stringify(trace.writes), /super-secret/);
  assert.doesNotMatch(JSON.stringify(receipt), /super-secret/);
});

test("run_command shell-quotes target and value arguments", async () => {
  const fetch = createFetch([
    createJsonResponse(200, { id: "fc_raw_session" }),
    createJsonResponse(200, { stdout: "", stderr: "", exitCode: 0, killed: false }),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });
  const start = await adapter.start_session({}, { idFactory: ids() });

  await adapter.run_command({
    session_id: start.session_id,
    command: "fill",
    target: "Email's input",
    value: "a'b@example.com; rm -rf /",
    timeout_ms: 999999,
  });

  assert.deepEqual(JSON.parse(fetch.calls[1].init.body), {
    code: "agent-browser fill 'Email'\"'\"'s input' 'a'\"'\"'b@example.com; rm -rf /'",
    language: "bash",
    timeout: 300,
  });
});

test("run_command maps the narrowed supported command slice and writes screenshot evidence", async () => {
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
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, { exitCode: 0, killed: false }),
    createJsonResponse(200, {
      stdout: screenshotBytes.toString("base64"),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  await adapter.run_command({ session_id: start.session_id, command: "observe" });
  await adapter.run_command({ session_id: start.session_id, command: "click", target: "Buy" });
  await adapter.run_command({ session_id: start.session_id, command: "type", target: "Search", value: "boots" });
  await adapter.run_command({ session_id: start.session_id, command: "press", value: "Enter" });
  await adapter.run_command({ session_id: start.session_id, command: "press", target: "Search", value: "Enter" });
  await adapter.run_command({ session_id: start.session_id, command: "wait", timeout_ms: 1 });
  await adapter.run_command({ session_id: start.session_id, command: "inspect" });
  await adapter.run_command({ session_id: start.session_id, command: "scroll", value: "down 500" });
  const screenshot = await adapter.run_command(
    { session_id: start.session_id, command: "screenshot" },
    {
      artifact_store: artifactStore,
      trace_id: "trc_screenshot",
      action_id: "act_screenshot",
      idFactory: ids(),
    },
  );

  const commands = fetch.calls.slice(1).map((call) => JSON.parse(call.init.body).code);
  assert.deepEqual(commands.slice(0, 8), [
    "agent-browser snapshot",
    "agent-browser click 'Buy'",
    "agent-browser type 'Search' 'boots'",
    "agent-browser press 'Enter'",
    "agent-browser press 'Search' 'Enter'",
    "agent-browser wait '1000'",
    "agent-browser --json snapshot -i --urls -d 5",
    "agent-browser scroll down 500",
  ]);
  assert.match(commands[8], /agent-browser screenshot "\$tmp"/);
  assert.equal(JSON.parse(fetch.calls[6].init.body).timeout, 1);
  assert.equal(screenshot.ok, true);
  assert.equal(screenshot.evidence.screenshot.kind, "screenshot");
  assert.equal(screenshot.evidence.screenshot.content_type, "image/png");
  assert.equal(screenshot.evidence.screenshot.byte_length, screenshotBytes.byteLength);
  assert.equal(screenshot.output.stdout, `[screenshot-bytes:${screenshotBytes.byteLength}]`);
  assert.equal(evidenceWrites.length, 1);
  assert.equal(evidenceWrites[0].kind, "screenshot");
  assert.equal(evidenceWrites[0].content_type, "image/png");
  assert.equal(Buffer.from(evidenceWrites[0].data).toString("utf8"), "fake-png");
  assert.equal(fetch.calls.length, 10);
  assertNoProviderSecrets(screenshot);
});

test("run_command rejects unsafe scroll values before provider execute", async () => {
  const fetch = createFetch([createJsonResponse(200, { id: "fc_raw_session" })]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_command({
    session_id: start.session_id,
    command: "scroll",
    value: "down; rm -rf /",
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.COMMAND_REJECTED);
  assert.equal(fetch.calls.length, 1);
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
    code: "agent-browser --json snapshot -i --urls -d 5",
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
    command: "page_map",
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
    stdout: "session [redacted-provider-value]",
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
    command: "click",
    target: "Buy",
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
    command: "navigate",
    url: "https://example.com/after-failure",
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.ACTION_FAILED);
  assert.equal(receipt.current_url, null);
  assert.deepEqual(receipt.output, {
    stdout: "failed in [redacted-provider-value]",
    stderr: "cdp was [redacted-provider-value]",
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
    command: "wait",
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
    command: "observe",
  });
  const unknown = await adapter.run_command({
    session_id: "bsn_missing",
    command: "observe",
  });

  assert.equal(fetch.calls.length, 2);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.label, LABEL.SESSION_EXPIRED);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.label, LABEL.SESSION_EXPIRED);
  assertNoProviderSecrets(stopped);
  assertNoProviderSecrets(unknown);
});

test("run_command can wait for a specific value and redacts provider fields from output", async () => {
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
    command: "wait",
    value: "button[aria-label='Save']",
  });

  assert.equal(
    JSON.parse(fetch.calls[1].init.body).code,
    "agent-browser wait 'button[aria-label='\"'\"'Save'\"'\"']'",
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
    session_prompt: false,
    sessionless_prompt: "scrape_interact_optional",
    command: "partial",
    supported_commands: [
      "navigate",
      "observe",
      "click",
      "fill",
      "type",
      "press",
      "scroll",
      "wait",
      "inspect",
      "page_map",
      "screenshot",
    ],
    unsupported_commands: [],
    page_map: true,
  });
  assertNoProviderSecrets(prompt);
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
