import assert from "node:assert/strict";
import test from "node:test";

import { createSteelAdapter } from "../../../src/providers/steel/index.mjs";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

// Fake Steel client: records create/release/connectUrl calls, never touches the
// network. connectUrl returns a URL carrying a stand-in secret so tests can prove
// the API key reaches the shell (for execution) but NOT the trace.
function fakeClient({ id = "sess_test" } = {}) {
  const calls = { create: [], release: [], connect: [] };
  return {
    calls,
    connectUrl(sessionId) {
      calls.connect.push(sessionId ?? null);
      return `wss://connect.steel.dev/?apiKey=SECRET_KEY&sessionId=${sessionId}`;
    },
    async createSession(body) {
      calls.create.push(body);
      return { id };
    },
    async releaseSession(sessionId) {
      calls.release.push(sessionId);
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

test("start_session provisions a Steel session and injects --cdp into every command", async () => {
  const client = fakeClient({ id: "sess_a" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const receipt = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });
  assert.equal(receipt.ok, true);
  assert.equal(adapter.name, "steel");

  // A session is always created on start; connectUrl scoped to it.
  assert.equal(client.calls.create.length, 1);
  assert.deepEqual(client.calls.connect, ["sess_a"]);

  // Every agent-browser command carries --cdp with the session's CDP URL.
  const agentCmds = shell.commands.filter((c) => c.includes("agent-browser"));
  assert.ok(agentCmds.length > 0, "issued agent-browser commands");
  for (const c of agentCmds) {
    assert.ok(c.includes("--cdp"), `command carries --cdp: ${c.slice(0, 60)}`);
  }
  assert.ok(shell.commands.some((c) => c.includes("'open'")), "open command present");
});

test("useProxy is forwarded to createSession", async () => {
  const client = fakeClient({ id: "sess_proxy" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell, useProxy: true });

  await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  assert.equal(client.calls.create.length, 1);
  assert.equal(client.calls.create[0].useProxy, true);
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
  await adapter.run_command(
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
});

test("stop_session releases the provisioned session", async () => {
  const client = fakeClient({ id: "sess_rel" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });
  await adapter.stop_session({ session_id: start.session_id }, { idFactory: ids() });

  assert.deepEqual(client.calls.release, ["sess_rel"]);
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
  assert.deepEqual(client.calls.release, ["sess_failed"]);
});

test("steel adapter mirrors the local capability shape plus proxy/captcha flags", () => {
  const adapter = createSteelAdapter({ client: fakeClient() });
  const caps = adapter.capabilities();
  assert.equal(caps.command, "raw_passthrough");
  assert.equal(caps.page_map, true);
  assert.equal(caps.session_prompt, false);
  assert.equal(caps.sessionless_prompt, false);
  assert.equal(caps.residential_proxy, true);
  assert.equal(caps.captcha_solving, true);
});
