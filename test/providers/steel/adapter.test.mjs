import assert from "node:assert/strict";
import test from "node:test";

import { PAGE_INSTRUMENTATION } from "../../../src/providers/page-instrumentation.mjs";
import { LABEL } from "../../../src/core/labels.mjs";
import {
  createOperationRuntimeContext,
  createStopRuntimeContext,
} from "../../../src/core/provider-context.mjs";
import { createSteelAdapter, SteelClientError } from "../../../src/providers/steel/index.mjs";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

// Fake Steel client: records create/release/connectUrl calls, never touches the
// network. connectUrl returns a URL carrying a stand-in secret so tests can prove
// the API key reaches the shell (for execution) but NOT the trace.
function fakeClient({ id = "sess_test", release = [] } = {}) {
  const calls = { create: [], release: [], connect: [] };
  return {
    calls,
    connectUrl(sessionId) {
      calls.connect.push(sessionId ?? null);
      return `wss://connect.steel.dev/?apiKey=SECRET_KEY&sessionId=${sessionId}`;
    },
    async createSession(body, options) {
      calls.create.push({ body, options });
      return { id };
    },
    async releaseSession(sessionId, options) {
      calls.release.push({ sessionId, options });
      const outcome = release.shift();
      if (outcome instanceof Error) throw outcome;
      if (typeof outcome === "function") return outcome({ sessionId, options });
      return true;
    },
  };
}

// Fake shell that records every command string and answers success. Enough for
// start_session (open + observer inject) and stop_session (close).
function fakeShell() {
  const commands = [];
  const runShell = async (code) => {
    commands.push(code);
    if (code.includes("--json snapshot")) {
      return { stdout: JSON.stringify({ data: { origin: "https://example.com/", refs: {}, snapshot: "" } }), stderr: "", exit_code: 0, killed: false };
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  return { commands, runShell };
}

function failingOpenShell() {
  const shell = fakeShell();
  const runShell = async (code) => {
    shell.commands.push(code);
    if (code.includes("'open'")) {
      return { stdout: "", stderr: "navigation failed", exit_code: 1, killed: false };
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  return { commands: shell.commands, runShell };
}

test("start_session provisions a Steel session and binds every command to its CDP URL", async () => {
  const client = fakeClient({ id: "sess_a" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const receipt = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.provider, "steel");
  assert.equal(receipt.session.provider, "steel");
  assert.equal(adapter.name, "steel");

  // A session is always created on start; connectUrl scoped to it.
  assert.equal(client.calls.create.length, 1);
  assert.deepEqual(client.calls.connect, ["sess_a"]);

  // Every agent-browser command carries one structural --cdp binding.
  const agentCmds = shell.commands.filter((c) => c.includes("agent-browser"));
  assert.ok(agentCmds.length > 0, "issued agent-browser commands");
  for (const c of agentCmds) {
    assert.ok(
      c.includes("command agent-browser --cdp 'wss://connect.steel.dev/"),
      `command carries the Steel CDP binding: ${c.slice(0, 100)}`,
    );
    assert.equal(c.split("SECRET_KEY").length - 1, 1);
  }
  assert.ok(shell.commands.some((c) => c.includes("'open'")), "open command present");
});

test("Steel binds batch execution without rewriting submitted input", async () => {
  const client = fakeClient({ id: "sess_input" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });
  const started = await adapter.start_session(
    { url: "https://example.com" },
    { idFactory: ids() },
  );
  shell.commands.length = 0;

  const value = "-agent-browser marker";
  const receipt = await adapter.run_command({
    session_id: started.session_id,
    command: ["fill", "#target", value],
  });

  assert.equal(receipt.ok, true);
  const executable = shell.commands.find((code) => code.includes("batch --bail --json"));
  assert.ok(executable);
  const payload = executable.match(
    / '([A-Za-z0-9+/=]+)' \| agent_browser_remote batch/,
  )?.[1];
  assert.ok(payload, executable);
  const decoded = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  assert.deepEqual(decoded, [["fill", "#target", value]]);
  assert.doesNotMatch(JSON.stringify(decoded), /SECRET_KEY/);
});

test("Steel never decorates ordinary fill selectors or values containing agent-browser text", async () => {
  const shell = fakeShell();
  const adapter = createSteelAdapter({
    client: fakeClient({ id: "sess_ordinary_input" }),
    runShell: shell.runShell,
  });
  const started = await adapter.start_session(
    { url: "https://example.com" },
    { idFactory: ids() },
  );
  shell.commands.length = 0;
  const selector = "#agent-browser selector";
  const value = "ordinary agent-browser value";

  const receipt = await adapter.run_command({
    session_id: started.session_id,
    command: ["fill", selector, value],
  });

  assert.equal(receipt.ok, true);
  const executable = shell.commands.find((code) => code.includes("'fill'"));
  assert.ok(executable);
  assert.equal(executable.split("SECRET_KEY").length - 1, 1);
  assert.ok(executable.includes(`'${selector}'`));
  assert.ok(executable.includes(`'${value}'`));
});

test("Steel never decorates open arguments containing agent-browser text", async () => {
  const shell = fakeShell();
  const adapter = createSteelAdapter({
    client: fakeClient({ id: "sess_open_input" }),
    runShell: shell.runShell,
  });
  const url = "https://example.com/agent-browser path";

  const started = await adapter.start_session({ url }, { idFactory: ids() });

  assert.equal(started.ok, true);
  const executable = shell.commands.find((code) => code.includes("'open'"));
  assert.ok(executable);
  assert.equal(executable.split("SECRET_KEY").length - 1, 1);
  assert.ok(executable.includes(`'${url}'`));
});

test("useProxy is forwarded to createSession", async () => {
  const client = fakeClient({ id: "sess_proxy" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell, useProxy: true });

  await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  assert.equal(client.calls.create.length, 1);
  assert.equal(client.calls.create[0].body.useProxy, true);
});

test("Steel forwards start cancellation and releases post-acquisition abort exactly once", async () => {
  const controller = new AbortController();
  const client = fakeClient({ id: "sess_cancelled" });
  const originalCreate = client.createSession.bind(client);
  client.createSession = async (body, options) => {
    const created = await originalCreate(body, options);
    controller.abort();
    return created;
  };
  const adapter = createSteelAdapter({ client, runShell: fakeShell().runShell });
  const context = createOperationRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
  });

  const receipt = await adapter.start_session({}, context);

  assert.equal(receipt.ok, false);
  assert.equal(client.calls.create[0].options.signal, controller.signal);
  assert.deepEqual(client.calls.release.map((call) => call.sessionId), ["sess_cancelled"]);
  assert.equal(client.calls.release[0].options.signal, undefined);
});

test("Steel retains failed-start ownership when release fails and retries without secret leakage", async () => {
  const controller = new AbortController();
  const releaseError = new Error("PRIVATE_RELEASE_TOKEN");
  const client = fakeClient({ id: "sess_cleanup_owned", release: [releaseError, true] });
  const originalCreate = client.createSession.bind(client);
  client.createSession = async (body, options) => {
    const created = await originalCreate(body, options);
    controller.abort();
    return created;
  };
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });
  const context = createOperationRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
  });

  const started = await adapter.start_session({}, context);

  assert.equal(started.ok, false);
  assert.equal(started.label, LABEL.CLEANUP_FAILED);
  assert.match(started.retry_hint, /stop_session/);
  const serialized = JSON.stringify(started);
  assert.equal(serialized.includes("PRIVATE_RELEASE_TOKEN"), false);
  assert.equal(serialized.includes("SECRET_KEY"), false);

  const stopped = await adapter.stop_session({ session_id: started.session_id });
  assert.equal(stopped.ok, true);
  assert.deepEqual(
    client.calls.release.map((call) => call.sessionId),
    ["sess_cleanup_owned", "sess_cleanup_owned"],
  );
  assert.equal(shell.commands.length, 0, "retry resumes at release without inventing a browser close");
});

test("Steel reports unknown post-create outcomes as cleanup-owned instead of confirmed", async () => {
  const fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ status: "running-without-an-id" }),
  });
  const adapter = createSteelAdapter({
    apiKey: "PRIVATE_STEEL_KEY",
    fetch,
    runShell: fakeShell().runShell,
  });

  const started = await adapter.start_session({}, { idFactory: ids() });

  assert.equal(started.ok, false);
  assert.equal(started.label, LABEL.CLEANUP_FAILED);
  assert.match(started.retry_hint, /stop_session/);
  assert.doesNotMatch(JSON.stringify(started), /PRIVATE_STEEL_KEY|running-without-an-id/);

  const stopped = await adapter.stop_session({ session_id: started.session_id });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.label, LABEL.PROVIDER_FAILED);
  assert.doesNotMatch(JSON.stringify(stopped), /PRIVATE_STEEL_KEY|running-without-an-id/);
});

test("the CDP URL's API key reaches the shell (for execution) but NOT the trace", async () => {
  const client = fakeClient();
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const traced = [];
  const context = {
    idFactory: ids(),
    trace_id: "trc_steel",
    action_id: "act_steel",
    // Function artifact store: normalizeArtifactStore wraps it and calls it with
    // { type: "trace", trace_id, event } for every recorded trace event.
    artifact_store: (record) => traced.push(record),
  };
  const started = await adapter.start_session({ url: "https://example.com" }, context);
  const commandReceipt = await adapter.run_command(
    {
      session_id: started.session_id,
      command: ["fill", "@e1", "PRIVATE_FIELD_VALUE"],
    },
    context,
  );

  // Execution: the real API-key-bearing URL is in the shell commands.
  assert.ok(shell.commands.some((c) => c.includes("SECRET_KEY")), "shell ran the real CDP URL");
  // Trace: the secret is replaced by the placeholder — it must never be recorded.
  const serialized = JSON.stringify(traced);
  assert.equal(serialized.includes("SECRET_KEY"), false, "secret must not reach the trace");
  assert.equal(
    serialized.includes("PRIVATE_FIELD_VALUE"),
    false,
    "typed values must not reach the remote-provider trace",
  );
  assert.ok(serialized.includes("[steel-cdp-url]"), "trace shows the redaction placeholder");
  assert.equal(commandReceipt.provider, "steel");
  for (const record of traced.filter((item) => item.type === "trace")) {
    assert.equal(record.event.provider, "steel");
  }
  const evidenceRecords = traced.filter((item) => item.type === "evidence");
  assert.ok(evidenceRecords.length > 0, "command captured evidence");
  for (const record of evidenceRecords) {
    assert.equal(record.artifact.metadata.provider, "steel");
  }
});

test("stop_session releases the provisioned session", async () => {
  const client = fakeClient({ id: "sess_rel" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });
  await adapter.stop_session({ session_id: start.session_id }, { idFactory: ids() });

  assert.deepEqual(client.calls.release.map((call) => call.sessionId), ["sess_rel"]);
});

test("failed Steel startup releases the provisioned remote session", async () => {
  const client = fakeClient({ id: "sess_failed" });
  const shell = failingOpenShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const receipt = await adapter.start_session(
    { url: "https://example.com" },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.deepEqual(client.calls.release.map((call) => call.sessionId), ["sess_failed"]);
  assert.equal(receipt.provider, "steel");
  assert.doesNotMatch(receipt.error.message, /Local/);
});

test("Steel viewport rejection closes the browser and releases its lease once", async () => {
  const client = fakeClient({ id: "sess_viewport_failed" });
  const commands = [];
  const runShell = async (code) => {
    commands.push(code);
    if (code.includes("'set' 'viewport'")) {
      return { stdout: "", stderr: "viewport rejected", exit_code: 1, killed: false };
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  const adapter = createSteelAdapter({ client, runShell });

  const receipt = await adapter.start_session(
    { url: "https://example.com", viewport: { width: 390, height: 844 } },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.provider, "steel");
  assert.equal(commands.filter((code) => code.includes("'close'")).length, 1);
  assert.deepEqual(client.calls.release.map((call) => call.sessionId), [
    "sess_viewport_failed",
  ]);

  const stopped = await adapter.stop_session({ session_id: receipt.session_id });
  assert.equal(stopped.ok, true);
  assert.equal(commands.filter((code) => code.includes("'close'")).length, 1);
  assert.equal(client.calls.release.length, 1);
});

test("steel capabilities are exact and configured flags reflect active booleans", () => {
  const inactive = createSteelAdapter({ client: fakeClient() }).capabilities();
  assert.deepEqual(inactive, {
    schema_version: 1,
    provider: "steel",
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

  const active = createSteelAdapter({
    client: fakeClient(),
    useProxy: true,
    solveCaptcha: true,
  }).capabilities();
  assert.equal(active.residential_proxy, true);
  assert.equal(active.captcha_solving, true);
  assert.equal(Object.isFrozen(active), true);
  assert.equal(Object.isFrozen(active.start_options), true);
});

test("direct prompt, command, page-map, stop, and failure receipts stay Steel-bound", async () => {
  const client = fakeClient();
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });
  const context = { idFactory: ids() };
  const started = await adapter.start_session({ url: "https://example.com" }, context);

  const prompt = await adapter.run_prompt({ session_id: started.session_id, prompt: "x" }, context);
  const missing = await adapter.run_command({ session_id: "missing", command: ["click", "@e1"] }, context);
  const mapped = await adapter.page_map({ session_id: started.session_id }, context);
  const stopped = await adapter.stop_session(
    { session_id: started.session_id, timeout_ms: 5000 },
    context,
  );

  assert.equal(prompt.provider, "steel");
  assert.equal(missing.provider, "steel");
  assert.equal(mapped.provider, "steel");
  assert.equal(stopped.provider, "steel");
});

test("Steel native run_prompt stays unsupported after stop and for unknown sessions", async () => {
  const client = fakeClient();
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });
  const started = await adapter.start_session({}, { idFactory: ids() });
  await adapter.stop_session({ session_id: started.session_id }, { idFactory: ids() });
  const callsAfterStop = shell.commands.length;

  const stopped = await adapter.run_prompt(
    { session_id: started.session_id, prompt: "x" },
    { idFactory: ids() },
  );
  const unknown = await adapter.run_prompt(
    { session_id: "bsn_unknown", prompt: "x" },
    { idFactory: ids() },
  );

  assert.equal(stopped.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(stopped.provider, "steel");
  assert.equal(unknown.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(unknown.provider, "steel");
  assert.equal(shell.commands.length, callsAfterStop);
});

test("Steel release failure is honest and retry resumes at release without re-closing", async () => {
  const unavailable = new SteelClientError("temporary", { status: 503 });
  const client = fakeClient({ id: "sess_retry", release: [unavailable, null] });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });
  const started = await adapter.start_session({}, { idFactory: ids() });

  const first = await adapter.stop_session({ session_id: started.session_id }, { idFactory: ids() });
  assert.equal(first.ok, false);
  assert.equal(first.label, LABEL.PROVIDER_FAILED);
  assert.equal(first.provider, "steel");

  const beforeExpired = shell.commands.length;
  const expired = await adapter.run_command(
    { session_id: started.session_id, command: ["click", "@e1"] },
    { idFactory: ids() },
  );
  assert.equal(expired.label, LABEL.SESSION_EXPIRED);
  assert.equal(shell.commands.length, beforeExpired);

  const second = await adapter.stop_session({ session_id: started.session_id }, { idFactory: ids() });
  assert.equal(second.ok, true);
  assert.equal(client.calls.release.length, 2);
  assert.equal(shell.commands.filter((code) => code.includes("'close'")).length, 1);
});

test("Steel treats a release 404 as confirmed absence", async () => {
  const missing = new SteelClientError("gone", { status: 404 });
  const client = fakeClient({ release: [missing] });
  const adapter = createSteelAdapter({ client, runShell: fakeShell().runShell });
  const started = await adapter.start_session({}, { idFactory: ids() });

  const stopped = await adapter.stop_session({ session_id: started.session_id }, { idFactory: ids() });

  assert.equal(stopped.ok, true);
  assert.equal(stopped.provider, "steel");
});

test("Steel release receives the owned stop signal and remaining timeout", async () => {
  const client = fakeClient();
  const adapter = createSteelAdapter({ client, runShell: fakeShell().runShell });
  const started = await adapter.start_session({}, { idFactory: ids() });
  const controller = new AbortController();
  const context = createStopRuntimeContext({ idFactory: ids() }, {
    signal: controller.signal,
    deadline_at: Date.now() + 5000,
  });

  const stopped = await adapter.stop_session(
    { session_id: started.session_id, timeout_ms: 5000 },
    context,
  );

  assert.equal(stopped.ok, true);
  assert.equal(client.calls.release.length, 1);
  assert.equal(client.calls.release[0].options.signal, controller.signal);
  assert.ok(client.calls.release[0].options.timeout_ms > 0);
  assert.ok(client.calls.release[0].options.timeout_ms <= 5000);
});

test("Steel retains successful release when abort wins before post-release bookkeeping", async () => {
  const controller = new AbortController();
  const client = fakeClient({
    id: "sess_abort_success",
    release: [() => {
      controller.abort();
      return true;
    }],
  });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });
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
  assert.equal(client.calls.release.length, 1, "confirmed release is not repeated");
  assert.equal(shell.commands.filter((code) => code.includes("'close'")).length, 1);
});

test("verification attaches to the acquired Steel endpoint before target navigation and releases it", async () => {
  const provider = fakeClient();
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client: provider, runShell: shell.runShell });
  const context = { trace: false, [PAGE_INSTRUMENTATION]: { connect(endpoint) {
    assert.ok(endpoint.startsWith("wss://connect.steel.dev/"));
    assert.ok(shell.commands.some(code => code.includes("about:blank")));
    assert.ok(shell.commands.every(code => !code.includes("https://example.test/app")));
    shell.commands.push("observer-attached");
  } } };
  const started = await adapter.start_session({ url: "https://example.test/app" }, context);
  assert.equal(started.ok, true);
  assert.ok(shell.commands.findIndex(code => code.includes("https://example.test/app")) > shell.commands.indexOf("observer-attached"));
  assert.ok(!JSON.stringify(started).includes("SECRET_KEY"));
  const stopped = await adapter.stop_session({ session_id: started.session_id }, context);
  assert.equal(stopped.ok, true);
  assert.equal(provider.calls.release.length, 1);
});

test("failed verification attachment releases Steel without navigating or disclosing its endpoint", async () => {
  const provider = fakeClient();
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client: provider, runShell: shell.runShell });
  const context = { trace: false, [PAGE_INSTRUMENTATION]: {
    connect(endpoint) { throw new Error("CDP failed: " + endpoint); },
  } };
  const started = await adapter.start_session({ url: "https://example.test/app" }, context);
  assert.equal(started.ok, false);
  assert.equal(shell.commands.some(code => code.includes("https://example.test/app")), false);
  assert.equal(provider.calls.release.length, 1);
  assert.ok(!JSON.stringify(started).includes("SECRET_KEY"));
});
