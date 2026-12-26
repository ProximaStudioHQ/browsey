import assert from "node:assert/strict";
import test from "node:test";

import {
  TRACE_EVENT,
  createTraceContext,
  recordTraceEvent,
  summarizeCommandForTrace,
} from "../../src/core/traces.mjs";
import {
  createProviderContext,
  createTypedValuesContext,
  getProviderContext,
} from "../../src/core/provider-context.mjs";

test("trace contexts preserve configured provider identity for outer events", async () => {
  const events = [];
  const context = createTraceContext(createProviderContext({
    trace_id: "trc_provider",
    artifact_store: {
      async appendTraceEvent(_traceId, event) {
        events.push(event);
      },
    },
  }, "steel"));

  assert.equal(getProviderContext(context), "steel");
  await recordTraceEvent(context, {
    type: TRACE_EVENT.SESSION_START,
    operation: "start_session",
  });
  assert.equal(events[0].provider, "steel");
});

test("rendered-text wait arguments never enter command traces", () => {
  const secret = "private rendered body text $()`'\nnext";
  assert.deepEqual(
    summarizeCommandForTrace(["wait", "--timeout", "0", "--text", secret]),
    ["wait", "--timeout", "0", "--text", "[redacted]"],
  );
  assert.deepEqual(
    summarizeCommandForTrace(["wait", `--text=${secret}`, "--timeout", "0"]),
    ["wait", "--text=[redacted]", "--timeout", "0"],
  );
  assert.deepEqual(
    summarizeCommandForTrace(["wait", "-t", secret]),
    ["wait", "-t", "[redacted]"],
  );
  assert.deepEqual(
    summarizeCommandForTrace(["wait", "--timeout", "0", "--fn", secret]),
    ["wait", "--timeout", "0", "--fn", "[redacted]"],
  );
  assert.deepEqual(
    summarizeCommandForTrace(["wait", "--url", `https://example.com/${secret}`]),
    ["wait", "--url", "[redacted]"],
  );
});

test("find fill text never enters a public-safe command summary", () => {
  const secret = "SYNTHETIC_FIND_FILL_SECRET";
  assert.deepEqual(
    summarizeCommandForTrace(["find", "label", "Password", "fill", secret]),
    ["find", "label", "Password", "fill", "[redacted]"],
  );
});

test("run_action traces scrub known values across free text and preserve protocol identity", async () => {
  const events = [];
  const secret = "tenant";
  const metadataSecret = "unstructured-metadata-secret";

  await recordTraceEvent(
    {
      trace_id: "trc_action",
      action_id: "act_action",
      now: () => "2026-07-18T00:00:00.000Z",
      artifact_store: {
        async appendTraceEvent(_traceId, event) {
          events.push(event);
        },
      },
    },
    {
      type: TRACE_EVENT.ACTION_START,
      operation: "run_action",
      input: {
        session_id: "bsn_1",
        action: {
          type: "fill",
          target: {
            role: "textbox",
            name: "[redacted-looking] Echo t%65nant",
          },
          value: secret,
        },
        postcondition: {
          kind: "text_visible",
          text: "[redacted-looking] tenant",
        },
        metadata: { note: metadataSecret, nested: { arbitrary: secret } },
        callback_url:
          "https://person:password@example.test/done?token=secret&safe=visible",
      },
    },
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].input.action.value, "[redacted]");
  assert.equal(events[0].input.action.target.name, "[redacted-action-value]");
  assert.equal(events[0].input.postcondition.text, "[redacted]");
  assert.equal(events[0].input.metadata, "[redacted]");
  assert.equal(events[0].input.session_id, "bsn_1");
  assert.equal(events[0].input.action.type, "fill");
  assert.equal(events[0].input.action.target.role, "textbox");
  assert.equal(events[0].input.postcondition.kind, "text_visible");
  assert.match(events[0].input.callback_url, /safe=visible/);
  assert.doesNotMatch(
    JSON.stringify(events),
    /tenant|t%65nant|unstructured-metadata-secret|person|password|token=secret/i,
  );
});

test("run_action traces redact invalid value-bearing subtrees before validation", async () => {
  const events = [];
  const secret = "INVALID-TYPED-VALUE-LEAK";

  await recordTraceEvent(
    {
      trace_id: "trc_invalid_action",
      artifact_store: {
        async appendTraceEvent(_traceId, event) {
          events.push(event);
        },
      },
    },
    {
      type: TRACE_EVENT.ACTION_END,
      operation: "run_action",
      input: {
        action: {
          type: "fill",
          target: { role: "textbox", name: `Echo ${secret}` },
          value: { raw: secret },
        },
        postcondition: {
          kind: "text_visible",
          value: { raw: secret },
          text: { raw: secret },
          nested: [{ text: { raw: secret } }],
        },
      },
    },
  );

  assert.equal(events[0].input.action.value, "[redacted]");
  assert.equal(events[0].input.action.target.name, "[redacted-action-value]");
  assert.equal(events[0].input.postcondition.value, "[redacted]");
  assert.equal(events[0].input.postcondition.text, "[redacted]");
  assert.equal(events[0].input.postcondition.nested[0].text, "[redacted]");
  assert.doesNotMatch(JSON.stringify(events), /INVALID-TYPED-VALUE-LEAK/);
});

test("typing one letter, or clearing a field, leaves the rest of the trace readable", async () => {
  const events = [];
  const context = {
    trace_id: "trc_short",
    artifact_store: { async appendTraceEvent(_traceId, event) { events.push(event); } },
  };
  for (const command of [["fill", "#email", "i"], ["fill", "#email", ""]]) {
    await recordTraceEvent(context, { type: TRACE_EVENT.COMMAND_START, operation: "run_command", input: { command } });
  }
  assert.deepEqual(events.map((event) => event.input.command.slice(0, 2)), [["fill", "#email"], ["fill", "#email"]]);
});

test("a trace doesn't write down a typed value that a later step or check names", async () => {
  const events = [];
  const typed = 'Zq"9 kiln';
  const context = createTypedValuesContext({
    trace_id: "trc_named",
    artifact_store: { async appendTraceEvent(_traceId, event) { events.push(event); } },
  }, () => [typed, "e"]);
  const checked = { kind: "text_visible", text: `Hello ${typed}` };
  for (const [operation, input] of [
    ["run_command", { command: ["click", "#go"], postcondition: checked }],
    ["run_command", { postcondition: checked, details: { text: `Hello ${typed}` } }],
    ["run_command", { command: ["find", "text", typed, "click"] }],
    ["run_command", { command: ["eval", `find(${JSON.stringify(typed)})`] }],
    ["run_command", { command: ["open", `https://a.test/${encodeURIComponent(typed)}`] }],
    ["run_action", { action: { type: "click", target: { role: "button", name: typed.toUpperCase() } } }],
    ["run_action", { action: { type: "click", target: { role: "button", label: typed } } }],
    ["page_map", { scope: { role: "region", name: typed } }],
  ]) {
    await recordTraceEvent(context, { type: TRACE_EVENT.COMMAND_START, operation, input });
  }

  assert.equal(events.length, 8);
  assert.doesNotMatch(JSON.stringify(events), /kiln/i);
  assert.deepEqual(events[0].input, {
    command: ["click", "#go"],
    postcondition: { kind: "text_visible", text: "[redacted-action-value]" },
  });

  events.length = 0;
  await recordTraceEvent({ trace_id: "trc_first", artifact_store: context.artifact_store }, {
    type: TRACE_EVENT.COMMAND_START,
    operation: "run_command",
    input: { command: ["fill", "#p", "first"], postcondition: { kind: "text_visible", text: "first" } },
  });
  assert.doesNotMatch(JSON.stringify(events), /"first"/);
});
