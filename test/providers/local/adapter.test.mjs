import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../../src/core/labels.mjs";
import { STATUS } from "../../../src/core/statuses.mjs";
import { createLocalAdapter } from "../../../src/providers/local/index.mjs";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

// A fake shell that records every command string and answers based on the verb
// embedded in it. Mirrors how the Firecrawl test injects a fake fetch.
//
// It models the two observation channels like the real binary:
//   - native console/errors: `--json console` / `--json errors` answer from
//     `options.consoleMessages` / `options.pageErrors`.
//   - injected network observer: an `eval -b` injection stores the MARKER nonce
//     embedded in the base64 source (unless `options.swallowInjection`), and
//     the readback echoes it back like a live page global would.
function createShell(overrides = {}, options = {}) {
  const calls = [];
  let observerMarker = null;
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
    if (code.includes("--json console")) {
      return respond(
        JSON.stringify({ success: true, data: { messages: options.consoleMessages ?? [] }, error: null }),
      );
    }
    if (code.includes("--json errors")) {
      return respond(
        JSON.stringify({ success: true, data: { errors: options.pageErrors ?? [] }, error: null }),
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
    return respond("");
  };
  shell.calls = calls;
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

test("capabilities is a sync plain object with raw_passthrough command", () => {
  const adapter = createLocalAdapter({ runShell: createShell() });
  const caps = adapter.capabilities();
  assert.equal(adapter.name, "local");
  assert.equal(caps.command, "raw_passthrough");
  assert.equal(caps.page_map, true);
  assert.equal(Object.getPrototypeOf(caps), Object.prototype);
});

test("start_session mints a session, sets a unique AGENT_BROWSER_SESSION_NAME, and labels receipts local", async () => {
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

  // Every command string carries the per-session env name.
  const second = createShell();
  const adapter2 = createLocalAdapter({ runShell: second });
  await adapter2.start_session({ url: "https://example.com" }, { idFactory: ids() });
  const envName = codesOf(second)
    .map((c) => c.match(/AGENT_BROWSER_SESSION_NAME='([^']+)'/)?.[1])
    .find(Boolean);
  assert.ok(envName, "command strings carry AGENT_BROWSER_SESSION_NAME");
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

test("start_session honors input.viewport via a viewport command", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });

  await adapter.start_session(
    { url: "https://example.com", viewport: { width: 1280, height: 720 } },
    { idFactory: ids() },
  );

  const viewportCall = codesOf(shell).find((c) => c.includes("'viewport'") && c.includes("1280"));
  assert.ok(viewportCall, "issued a viewport command with the requested size");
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

test("run_command deny-filter rejects code-execution verbs without touching the shell", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const before = shell.calls.length;
  const receipt = await adapter.run_command(
    { session_id: start.session_id, command: ["eval", "alert(1)"] },
    { idFactory: ids() },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.COMMAND_REJECTED);
  assert.equal(receipt.provider, "local");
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
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(screenshotBase64));
  assert.ok(evidence.writes.some((w) => w.kind === "screenshot"));
});

test("run_command evaluates a url_contains postcondition", async () => {
  const shell = createShell();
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

test("run_prompt returns unsupported_capability labeled local", async () => {
  const adapter = createLocalAdapter({ runShell: createShell() });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const receipt = await adapter.run_prompt(
    { session_id: start.session_id, prompt: "do a thing" },
    { idFactory: ids() },
  );
  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(receipt.provider, "local");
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

test("run_command clears the native console and resets the observer at the step boundary", async () => {
  const shell = createShell();
  const adapter = createLocalAdapter({ runShell: shell });
  const start = await adapter.start_session({ url: "https://example.com" }, { idFactory: ids() });

  const before = shell.calls.length;
  await adapter.run_command(
    { session_id: start.session_id, command: ["find", "text", "Go", "click"] },
    { idFactory: ids() },
  );

  const afterCommand = codesOf(shell).slice(before);
  const clearIdx = afterCommand.findIndex((c) => c.includes("console --clear"));
  const commandIdx = afterCommand.findIndex((c) => c.includes("'find' 'text' 'Go' 'click'"));
  const resetIdx = afterCommand.findIndex((c) => c.includes("eval") && c.includes("resetAt"));
  // Readback is the eval that serializes the global but is NOT the reset.
  const readbackIdx = afterCommand.findIndex(
    (c) => c.includes("eval") && c.includes("JSON.stringify") && !c.includes("resetAt"),
  );
  const consoleReadIdx = afterCommand.findIndex((c) => c.includes("--json console"));
  assert.ok(clearIdx >= 0, "issued a native console clear before the action");
  assert.ok(resetIdx >= 0, "issued an observer reset before the action");
  assert.ok(commandIdx >= 0, "ran the action command");
  assert.ok(readbackIdx >= 0, "issued an observer readback after the action");
  assert.ok(consoleReadIdx >= 0, "issued a native console read after the action");
  assert.ok(clearIdx < commandIdx, "console clear precedes the command");
  assert.ok(resetIdx < commandIdx, "observer reset precedes the command");
  assert.ok(commandIdx < consoleReadIdx, "console read follows the command");
  assert.ok(resetIdx < readbackIdx, "reset precedes the readback within the same action");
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

test("run_command page errors use a session cursor: a second step does not re-report them", async () => {
  // The native errors buffer accumulates for the whole session and has no
  // working clear, so the adapter diffs it with a cursor.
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
