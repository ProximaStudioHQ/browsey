import assert from "node:assert/strict";
import test from "node:test";

import { createBrowsey } from "browsey";
import { LABEL, STATUS, createChallengeReceipt, createReceipt } from "browsey/core";

import { runPromptLoop } from "../../src/brain/loop.mjs";

// --- fakes -----------------------------------------------------------------

function pageReceipt(overrides = {}) {
  return {
    ok: true,
    operation: "page_map",
    provider: "local",
    current_url: "https://example.test/",
    page_map: {
      source: "agent-browser-snapshot",
      url: "https://example.test/",
      elements: [{ ref: "@e1", role: "button", name: "Sign in" }],
    },
    ...overrides,
  };
}

function commandReceipt(overrides = {}) {
  return {
    ok: true,
    operation: "run_command",
    provider: "local",
    status: STATUS.SUCCEEDED,
    label: LABEL.TASK_SUCCEEDED,
    current_url: "https://example.test/next",
    ...overrides,
  };
}

// A scripted client: page_map and run_command each return the next canned
// receipt (last one repeats). Records every call.
function fakeClient({ pages = [pageReceipt()], commands = [commandReceipt()] } = {}) {
  const calls = { page_map: [], run_command: [] };
  let p = 0;
  let c = 0;
  return {
    calls,
    async page_map(input, context) {
      calls.page_map.push({ input, context });
      const receipt = pages[Math.min(p, pages.length - 1)];
      p += 1;
      return typeof receipt === "function" ? receipt() : receipt;
    },
    async run_command(input, context) {
      calls.run_command.push({ input, context });
      const receipt = commands[Math.min(c, commands.length - 1)];
      c += 1;
      return typeof receipt === "function" ? receipt(input) : receipt;
    },
  };
}

// A scripted brain: returns the next canned decision (last one repeats),
// recording every state it was handed.
function scriptedBrain(decisions) {
  const states = [];
  let i = 0;
  const brain = async (state) => {
    states.push(state);
    const decision = decisions[Math.min(i, decisions.length - 1)];
    i += 1;
    return typeof decision === "function" ? decision(state) : decision;
  };
  brain.states = states;
  return brain;
}

const baseInput = { session_id: "bsn_1", goal: "Sign in", max_steps: 12, allowed_commands: null };

// --- runPromptLoop: terminal paths -----------------------------------------

test("runPromptLoop succeeds on a done decision", async () => {
  const client = fakeClient();
  const brain = scriptedBrain([{ action: "done", summary: "Signed in." }]);

  const receipt = await runPromptLoop({ client, input: baseInput, brain, trace: {} });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "run_prompt");
  assert.equal(receipt.session_id, "bsn_1");
  assert.equal(receipt.provider, "local");
  assert.equal(receipt.status, STATUS.SUCCEEDED);
  assert.equal(receipt.label, LABEL.TASK_SUCCEEDED);
  assert.equal(receipt.summary, "Signed in.");
  assert.equal(receipt.current_url, "https://example.test/");
  assert.deepEqual(receipt.steps, []);
  // done short-circuits before any command runs.
  assert.equal(client.calls.page_map.length, 1);
  assert.equal(client.calls.run_command.length, 0);
});

test("runPromptLoop runs a command, then completes; state carries redacted history", async () => {
  const client = fakeClient({
    // Second page_map reflects the post-command navigation.
    pages: [
      pageReceipt(),
      pageReceipt({
        current_url: "https://example.test/next",
        page_map: { source: "agent-browser-snapshot", url: "https://example.test/next", elements: [] },
      }),
    ],
    commands: [commandReceipt({ label: LABEL.TASK_SUCCEEDED, status: STATUS.SUCCEEDED })],
  });
  const brain = scriptedBrain([
    { action: "command", command: ["find", "text", "Sign in", "click"] },
    { action: "done", summary: "Done." },
  ]);

  const receipt = await runPromptLoop({ client, input: baseInput, brain, trace: {} });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.status, STATUS.SUCCEEDED);
  assert.deepEqual(receipt.steps, [
    {
      step: 1,
      command: ["find", "text", "Sign in", "click"],
      label: LABEL.TASK_SUCCEEDED,
      status: STATUS.SUCCEEDED,
      current_url: "https://example.test/next",
    },
  ]);
  assert.equal(receipt.current_url, "https://example.test/next");

  // run_command was called with only session_id + command.
  assert.equal(client.calls.run_command.length, 1);
  assert.deepEqual(client.calls.run_command[0].input, {
    session_id: "bsn_1",
    command: ["find", "text", "Sign in", "click"],
  });

  // Brain saw goal/step/max_steps and a redacted history WITHOUT a `step` key.
  assert.equal(brain.states[0].goal, "Sign in");
  assert.equal(brain.states[0].step, 1);
  assert.equal(brain.states[0].max_steps, 12);
  assert.deepEqual(brain.states[0].history, []);
  assert.equal(brain.states[0].page.source, "agent-browser-snapshot");
  assert.deepEqual(brain.states[1].history, [
    {
      command: ["find", "text", "Sign in", "click"],
      label: LABEL.TASK_SUCCEEDED,
      status: STATUS.SUCCEEDED,
      current_url: "https://example.test/next",
    },
  ]);
});

test("runPromptLoop fails on give_up with the reason surfaced", async () => {
  const client = fakeClient();
  const brain = scriptedBrain([{ action: "give_up", reason: "No sign-in form on the page." }]);

  const receipt = await runPromptLoop({ client, input: baseInput, brain, trace: {} });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, STATUS.FAILED);
  assert.equal(receipt.label, LABEL.TASK_FAILED);
  assert.equal(receipt.summary, "No sign-in form on the page.");
  assert.equal(receipt.error.label, LABEL.TASK_FAILED);
  assert.equal(receipt.error.message, "No sign-in form on the page.");
  assert.equal(client.calls.run_command.length, 0);
});

test("runPromptLoop preserves trusted brain truncation classification and retry guidance", async () => {
  const client = fakeClient();
  const brain = scriptedBrain([{
    action: "give_up",
    label: LABEL.BRAIN_REPLY_TRUNCATED,
    reason: "Brain reply was truncated at the configured completion-token limit.",
    retry_hint: "Increase maxTokens or narrow the goal, then run the prompt again.",
  }]);

  const receipt = await runPromptLoop({ client, input: baseInput, brain, trace: {} });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, STATUS.FAILED);
  assert.equal(receipt.label, LABEL.BRAIN_REPLY_TRUNCATED);
  assert.equal(receipt.error.label, LABEL.BRAIN_REPLY_TRUNCATED);
  assert.match(receipt.summary, /truncated/i);
  assert.match(receipt.retry_hint, /maxTokens|narrow/i);
  assert.equal(client.calls.run_command.length, 0);
});

test("runPromptLoop fails with prompt_step_budget_exhausted when max_steps is reached", async () => {
  const client = fakeClient({ pages: [pageReceipt()], commands: [commandReceipt()] });
  // Brain never finishes — always asks for another command.
  const brain = scriptedBrain([{ action: "command", command: ["click", "@e1"] }]);

  const receipt = await runPromptLoop({
    client,
    input: { ...baseInput, max_steps: 2 },
    brain,
    trace: {},
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, STATUS.FAILED);
  assert.equal(receipt.label, LABEL.PROMPT_STEP_BUDGET_EXHAUSTED);
  assert.equal(receipt.error.label, LABEL.PROMPT_STEP_BUDGET_EXHAUSTED);
  assert.match(receipt.error.message, /within 2 steps/);
  assert.equal(receipt.retry_hint !== null, true);
  assert.equal(receipt.steps.length, 2);
  assert.equal(client.calls.page_map.length, 2);
  assert.equal(client.calls.run_command.length, 2);
});

test("runPromptLoop short-circuits when a command returns a challenge", async () => {
  const challenge = createChallengeReceipt(
    "run_command",
    LABEL.CAPTCHA_REQUIRED,
    "Captcha or bot challenge detected",
    { session_id: "bsn_1", provider: "local", current_url: "https://example.test/next" },
    {},
  );
  const client = fakeClient({ pages: [pageReceipt()], commands: [challenge] });
  const brain = scriptedBrain([
    { action: "command", command: ["click", "@e1"] },
    { action: "done", summary: "should not be reached" },
  ]);

  const receipt = await runPromptLoop({ client, input: baseInput, brain, trace: {} });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, STATUS.BLOCKED);
  assert.equal(receipt.label, LABEL.CAPTCHA_REQUIRED);
  assert.equal(receipt.human_required, true);
  assert.deepEqual(receipt.challenge, {
    label: LABEL.CAPTCHA_REQUIRED,
    description: "Captcha or bot challenge detected",
  });
  // The command that triggered the challenge is recorded, then the loop yields.
  assert.equal(receipt.steps.length, 1);
  assert.equal(brain.states.length, 1);
  assert.equal(client.calls.run_command.length, 1);
});

test("runPromptLoop enforces allowed_commands and stops on a disallowed verb", async () => {
  const client = fakeClient();
  const brain = scriptedBrain([{ action: "command", command: ["fill", "@e1", "x"] }]);

  const receipt = await runPromptLoop({
    client,
    input: { ...baseInput, allowed_commands: ["open", "click"] },
    brain,
    trace: {},
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.COMMAND_REJECTED);
  assert.match(receipt.error.message, /not allowed by allowed_commands/);
  assert.equal(client.calls.run_command.length, 0);
});

test("runPromptLoop keeps secrets out of the surfaced steps", async () => {
  const leaky = commandReceipt({
    // Fields a provider receipt might carry but that must never reach `steps`.
    storage_state: "STORAGE-STATE-SECRET",
    output: { stdout: "ok", cdpUrl: "wss://cdp.secret.example/session" },
    evidence: { screenshot: { ref: "art://SECRET" } },
  });
  const client = fakeClient({ pages: [pageReceipt()], commands: [leaky] });
  const brain = scriptedBrain([
    { action: "command", command: ["click", "@e1"] },
    { action: "done", summary: "ok" },
  ]);

  const receipt = await runPromptLoop({ client, input: baseInput, brain, trace: {} });

  // steps entries expose only the redacted shape.
  assert.deepEqual(Object.keys(receipt.steps[0]).sort(), [
    "command",
    "current_url",
    "label",
    "status",
    "step",
  ]);
  assert.doesNotMatch(
    JSON.stringify(receipt),
    /STORAGE-STATE-SECRET|cdp\.secret|art:\/\/SECRET/,
  );
});

test("runPromptLoop summarizes value-bearing commands before brain history and public steps", async (t) => {
  const cases = [
    { command: ["fill", "#password", "SYNTHETIC_FILL_SECRET"], expected: ["fill", "#password", "[redacted]"] },
    { command: ["type", "@e1", "SYNTHETIC_TYPE_SECRET"], expected: ["type", "@e1", "[redacted]"] },
    { command: ["select", "@e2", "SYNTHETIC_SELECT_SECRET"], expected: ["select", "@e2", "[redacted]"] },
    { command: ["keyboard", "type", "SYNTHETIC_KEYBOARD_SECRET"], expected: ["keyboard", "type", "[redacted]"] },
    { command: ["keyboard", "inserttext", "SYNTHETIC_INSERT_SECRET"], expected: ["keyboard", "inserttext", "[redacted]"] },
    { command: ["find", "label", "Password", "fill", "SYNTHETIC_FIND_FILL_SECRET"], expected: ["find", "label", "Password", "fill", "[redacted]"] },
    { command: ["wait", "--text", "SYNTHETIC_WAIT_SECRET"], expected: ["wait", "--text", "[redacted]"] },
  ];

  for (const { command, expected } of cases) {
    await t.test(command.slice(0, 2).join(" "), async () => {
      const secret = command.at(-1);
      const client = fakeClient({ pages: [pageReceipt(), pageReceipt()] });
      const brain = scriptedBrain([
        { action: "command", command },
        { action: "done", summary: "done" },
      ]);

      const receipt = await runPromptLoop({ client, input: baseInput, brain, trace: {} });

      assert.deepEqual(
        client.calls.run_command[0].input.command,
        command,
        "provider dispatch still receives the executable command",
      );
      assert.deepEqual(brain.states[1].history[0].command, expected);
      assert.deepEqual(receipt.steps[0].command, expected);
      assert.doesNotMatch(JSON.stringify(brain.states), new RegExp(secret));
      assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
    });
  }
});

// --- through BrowseyClient: gate + boundary --------------------------------

function fakeAdapter(overrides = {}) {
  const calls = { page_map: [], run_command: [], run_prompt: [] };
  const adapter = {
    name: "local",
    calls,
    capabilities() {
      return {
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
      };
    },
    async start_session() {
      return { ok: true, operation: "start_session", provider: "local", session_id: "bsn_1" };
    },
    async stop_session(input) {
      return { ok: true, operation: "stop_session", provider: "local", session_id: input.session_id };
    },
    async run_prompt(input) {
      // Native seam — must NOT be reached by the brain loop.
      calls.run_prompt.push(input);
      return { ok: false, operation: "run_prompt", provider: "local" };
    },
    async page_map(input, context) {
      calls.page_map.push(input);
      return createReceipt(pageReceipt({ session_id: input.session_id }), context);
    },
    async run_command(input, context) {
      calls.run_command.push(input);
      return createReceipt(commandReceipt({
        session_id: input.session_id,
        // Raw provider fields the receipt boundary must strip.
        providerResponse: { id: "raw_1", cdpUrl: "wss://cdp.secret.example/x" },
        raw_provider: { id: "raw_1" },
      }), context);
    },
    ...overrides,
  };
  return adapter;
}

test("run_prompt returns brain_required when no brain is injected", async () => {
  const adapter = fakeAdapter();
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_prompt(
    { session_id: "bsn_1", goal: "Sign in" },
    { trace: false },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_prompt");
  assert.equal(receipt.label, LABEL.BRAIN_REQUIRED);
  assert.equal(receipt.provider, "local");
  // The native adapter.run_prompt seam is not wired.
  assert.deepEqual(adapter.calls.run_prompt, []);
});

test("run_prompt runs the loop through the client and strips raw provider fields", async () => {
  const adapter = fakeAdapter();
  const browsey = createBrowsey({ adapter });
  const brain = scriptedBrain([
    { action: "command", command: ["click", "@e1"] },
    { action: "done", summary: "Signed in." },
  ]);

  const receipt = await browsey.run_prompt(
    { session_id: "bsn_1", goal: "Sign in" },
    { brain, trace: false },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "run_prompt");
  assert.equal(receipt.provider, "local");
  assert.equal(receipt.summary, "Signed in.");
  assert.equal(receipt.steps.length, 1);
  assert.equal(receipt.steps[0].command[0], "click");

  // The loop reused the client's traced page_map + run_command (one page_map
  // per step: command step + done step); the native run_prompt seam stayed
  // untouched.
  assert.equal(adapter.calls.page_map.length, 2);
  assert.equal(adapter.calls.run_command.length, 1);
  assert.deepEqual(adapter.calls.run_prompt, []);

  // Boundary redaction removed the raw provider fields end to end.
  assert.doesNotMatch(JSON.stringify(receipt), /raw_1|cdp\.secret/);
});

test("run_prompt validates the goal before anything else", async () => {
  const adapter = fakeAdapter();
  const browsey = createBrowsey({ adapter });
  const brain = scriptedBrain([{ action: "done", summary: "x" }]);

  const receipt = await browsey.run_prompt({ session_id: "bsn_1" }, { brain, trace: false });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.deepEqual(adapter.calls.page_map, []);
  assert.deepEqual(adapter.calls.run_command, []);
});

test("capabilities() surfaces the derived prompt_loop flag for a full provider", () => {
  const browsey = createBrowsey({ adapter: fakeAdapter() });
  assert.equal(browsey.capabilities().prompt_loop, true);
});
