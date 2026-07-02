import assert from "node:assert/strict";
import test from "node:test";

import { createSteelAdapter } from "../../../src/providers/steel/index.mjs";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

// Fake Steel client: records create/release/connectUrl calls, never touches the
// network. The connect URL carries a stand-in secret so tests can prove it does
// NOT reach the recorded trace command.
function fakeClient({ id = "sess_test" } = {}) {
  const calls = { create: [], release: [], connect: [] };
  return {
    calls,
    connectUrl(sessionId) {
      calls.connect.push(sessionId ?? null);
      return sessionId
        ? `wss://connect.steel.dev/?apiKey=SECRET_KEY&sessionId=${sessionId}`
        : "wss://connect.steel.dev/?apiKey=SECRET_KEY";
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
// start_session (connect -> open -> observer inject) and stop_session (close).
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

function firstIndex(commands, needle) {
  return commands.findIndex((c) => c.includes(needle));
}

test("start_session connects to the CDP URL BEFORE the first open (bare, no proxy)", async () => {
  const client = fakeClient();
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const receipt = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });
  assert.equal(receipt.ok, true);
  assert.equal(adapter.name, "steel");

  // Commands are shell-quoted per argument: `agent-browser 'open' 'https://…'`.
  const connectAt = firstIndex(shell.commands, "agent-browser connect");
  const openAt = firstIndex(shell.commands, "'open'");
  assert.ok(connectAt >= 0, "connect command was issued");
  assert.ok(openAt >= 0, "open command was issued");
  assert.ok(connectAt < openAt, "connect precedes open");

  // Bare path: no explicit session created, connectUrl called with no sessionId.
  assert.equal(client.calls.create.length, 0);
  assert.deepEqual(client.calls.connect, [null]);
});

test("start_session provisions an explicit session when useProxy is set", async () => {
  const client = fakeClient({ id: "sess_proxy" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell, useProxy: true });

  await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  assert.equal(client.calls.create.length, 1);
  assert.equal(client.calls.create[0].useProxy, true);
  assert.deepEqual(client.calls.connect, ["sess_proxy"]);
});

test("the connect URL (with its secret) never appears in a recorded command string beyond the shell", async () => {
  // The shell legitimately receives the real URL (it must, to run). What must be
  // redacted is the TRACE. We assert the trace path indirectly: the adapter uses
  // a fixed placeholder as the trace command, so capture the trace via a context
  // sink and confirm the secret is absent.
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
  await adapter.start_session({ url: "https://example.com" }, context);

  // The shell DID receive the secret-bearing URL (execution correctness).
  assert.ok(shell.commands.some((c) => c.includes("SECRET_KEY")), "shell ran the real connect URL");
  // No trace event's serialized form leaks the secret.
  const serialized = JSON.stringify(traced);
  assert.equal(serialized.includes("SECRET_KEY"), false, "secret must not reach the trace");
});

test("stop_session releases an explicitly-provisioned session", async () => {
  const client = fakeClient({ id: "sess_rel" });
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell, useProxy: true });

  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });
  await adapter.stop_session({ session_id: start.session_id }, { idFactory: ids() });

  assert.deepEqual(client.calls.release, ["sess_rel"]);
});

test("stop_session does not call release for a bare (auto-managed) session", async () => {
  const client = fakeClient();
  const shell = fakeShell();
  const adapter = createSteelAdapter({ client, runShell: shell.runShell });

  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });
  await adapter.stop_session({ session_id: start.session_id }, { idFactory: ids() });

  assert.equal(client.calls.release.length, 0);
});

test("steel adapter mirrors the local capability shape plus proxy/captcha flags", () => {
  const adapter = createSteelAdapter({ client: fakeClient() });
  const caps = adapter.capabilities();
  // Same command layer as local -> same command/page_map/prompt shape.
  assert.equal(caps.command, "raw_passthrough");
  assert.equal(caps.page_map, true);
  assert.equal(caps.session_prompt, false);
  assert.equal(caps.sessionless_prompt, false);
  // Steel-specific provider flags.
  assert.equal(caps.residential_proxy, true);
  assert.equal(caps.captcha_solving, true);
});
