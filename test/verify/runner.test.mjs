import { bindTestObservation, emptyWindow } from "../support/verify-observation.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import { SESSION_TYPED_VALUES, getStartRuntimeContext } from "../../src/core/provider-context.mjs";
import { createReceipt } from "../../src/core/receipts.mjs";
import { PAGE_INSTRUMENTATION } from "../../src/providers/page-instrumentation.mjs";
import { briefResult } from "../../src/verify/brief.mjs";
import { runAdhoc } from "../../src/verify/adhoc.mjs";
import { runPlan } from "../../src/verify/runner.mjs";
import { parseSuite } from "../../src/verify/suite.mjs";

// A fake BrowseyClient implementing the contract the driver uses. Returns canned
// receipts + an inline console/network summary, recording every call in order.
// Mirrors the fake-adapter style in test/browsey.test.mjs.
function createFakeClient(options = {}) {
  const calls = [];
  const pageMaps = options.pageMaps ?? {};
  const reports = options.reports ?? {};
  const failCommands = options.failCommands ?? new Set();
  let stepIndex = -1;
  let currentUrl = null;

  return {
    calls,
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input, context) {
      bindTestObservation(context, () => reports[stepIndex] ?? emptyWindow());
      calls.push(["start_session", input]);
      currentUrl = input.url ?? null;
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_fake",
        current_url: currentUrl,
        session: { session_id: "bsn_fake", provider: "fake", current_url: currentUrl },
      };
    },
    async run_command(input) {
      calls.push(["run_command", input.command, ...(Object.hasOwn(input, "secret") ? [input.secret] : [])]);
      const verb = input.command[0];
      // A diagnostic screenshot (issued by the runner on step failure) is not a
      // plan step: it does not consume a step index or a canned report.
      if (verb === "screenshot") {
        if (options.screenshotThrows) throw new Error("screenshot boom");
        return {
          ok: true,
          operation: "run_command",
          provider: "fake",
          session_id: input.session_id,
          current_url: currentUrl,
          label: LABEL.TASK_SUCCEEDED,
          evidence: {
            screenshot: { evidence_id: "bev_shot", kind: "screenshot", ref: "/evidence/shot.png" },
          },
        };
      }
      if (verb === "scrollintoview") {
        const failed = options.failPreparation === true;
        return {
          ok: !failed,
          operation: "run_command",
          provider: "fake",
          session_id: input.session_id,
          current_url: currentUrl,
          label: failed ? LABEL.ACTION_FAILED : LABEL.TASK_SUCCEEDED,
          evidence: {},
        };
      }
      stepIndex += 1;
      if (verb === "open") currentUrl = input.command[1];
      const failed = failCommands.has(stepIndex);
      return {
        ok: !failed,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        current_url: currentUrl,
        label: failed ? options.failLabel ?? LABEL.ACTION_FAILED : LABEL.TASK_SUCCEEDED,
        evidence: reports[stepIndex] ?? {
          console: { entries: [], issues: [], watched: true },
          network: { entries: [], failing: [], watched: true },
        },
      };
    },
    async run_action(input) {
      calls.push(["run_action", input]);
      stepIndex += 1;
      const failed = failCommands.has(stepIndex);
      return {
        ok: !failed,
        operation: "run_action",
        provider: "fake",
        session_id: input.session_id,
        current_url: currentUrl,
        label: failed ? options.failLabel ?? LABEL.POSTCONDITION_FAILED : LABEL.TASK_SUCCEEDED,
        evidence: reports[stepIndex] ?? {},
        action: {
          schema_version: 1,
          type: input.action.type,
          execution: { state: "completed" },
          proof: { passed: !failed, items: [] },
        },
      };
    },
    async page_map(input) {
      calls.push(["page_map", input.session_id]);
      return {
        ok: true,
        operation: "page_map",
        provider: "fake",
        session_id: input.session_id,
        current_url: currentUrl,
        page_map: pageMaps[stepIndex] ?? { url: currentUrl, elements: [] },
      };
    },
    async stop_session(input) {
      calls.push(["stop_session", input.session_id]);
      return { ok: true, operation: "stop_session", provider: "fake", session_id: input.session_id };
    },
  };
}

function callKinds(client) {
  return client.calls.map((c) => c[0]);
}

const COMMAND_SECRET_CASES = Object.freeze([
  { canary: "BROWSEY_FILL_CANARY", command: ["fill", "@password", "BROWSEY_FILL_CANARY"] },
  { canary: "BROWSEY_TYPE_CANARY", command: ["type", "@email", "BROWSEY_TYPE_CANARY"] },
  { canary: "BROWSEY_SELECT_CANARY", command: ["select", "@account", "BROWSEY_SELECT_CANARY"] },
  {
    canary: "BROWSEY_KEYBOARD_CANARY",
    command: ["keyboard", "inserttext", "BROWSEY_KEYBOARD_CANARY"],
  },
  {
    canary: "BROWSEY_FIND_FILL_CANARY",
    command: ["find", "label", "Password", "fill", "BROWSEY_FIND_FILL_CANARY"],
  },
  {
    canary: "BROWSEY_URL_PASSWORD_CANARY",
    command: [
      "open",
      "https://user:BROWSEY_URL_PASSWORD_CANARY@example.test/private?token=BROWSEY_URL_TOKEN_CANARY",
    ],
  },
  {
    canary: "BROWSEY_URL_TOKEN_CANARY",
    command: [
      "open",
      "https://user:BROWSEY_URL_PASSWORD_CANARY@example.test/private?token=BROWSEY_URL_TOKEN_CANARY",
    ],
  },
]);

// --- ordering & lifecycle --------------------------------------------------

test("runPlan starts a session, runs steps in order, then stops the session", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "ordered",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/a" },
      { run: ["click", "@e1"] },
      { run: ["click", "@e2"] },
    ],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.equal(result.suite, "ordered");
  assert.deepEqual(callKinds(client), [
    "start_session",
    "run_command",
    "run_command",
    "run_command",
    "run_command",
    "run_command",
    "stop_session",
  ]);
  // commands ran in declared order
  assert.deepEqual(
    client.calls.filter((c) => c[0] === "run_command").map((c) => c[1]),
    [
      ["open", "http://localhost:3000/a"],
      ["scrollintoview", "@e1"],
      ["click", "@e1"],
      ["scrollintoview", "@e2"],
      ["click", "@e2"],
    ],
  );
  // start_session received the target url
  assert.equal(client.calls[0][1].url, "http://localhost:3000");
});

test("runPlan passes the session (profile_key) into start_session", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "sess",
    target: "http://localhost:3000",
    session: { profile_key: "dev-user" },
    steps: [{ open: "http://localhost:3000" }],
  });

  await runPlan(plan, { client });
  assert.equal(client.calls[0][1].profile_key, "dev-user");
});

test("runPlan forwards suite viewport independently of optional auth", async () => {
  for (const session of [undefined, { storage_state: "./auth.json" }]) {
    const client = createFakeClient();
    const plan = parseSuite({
      suite: "responsive",
      target: "http://localhost:3000",
      viewport: { width: 390, height: 844 },
      ...(session ? { session } : {}),
      steps: [{ snapshot: "-i" }],
    });

    await runPlan(plan, { client });
    assert.deepEqual(client.calls[0][1].viewport, { width: 390, height: 844 });
  }
});

test("runPlan routes a typed verification action through the proved action rail", async () => {
  const client = createFakeClient();
  const action = {
    type: "click",
    target: { role: "button", name: "Save" },
  };
  const postcondition = { kind: "text_visible", text: "Saved" };
  const plan = parseSuite({
    suite: "typed-action",
    target: "http://localhost:3000",
    steps: [{ action, postcondition }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.deepEqual(callKinds(client), ["start_session", "run_action", "stop_session"]);
  assert.deepEqual(client.calls[1][1], {
    session_id: "bsn_fake",
    action: { ...action, target: { ...action.target, exact: true } },
    postcondition,
  });
  assert.equal(result.steps[0].kind, "action");
  assert.equal(result.steps[0].receipt.action.proof.passed, true);
});

test("typed actions fail console checks closed when their watcher evidence is unavailable", async () => {
  const client = createFakeClient({ reports: { 0: {} } });
  const plan = parseSuite({
    suite: "typed-action-console-truth",
    target: "http://localhost:3000",
    expect: "no_console_errors",
    steps: [{
      action: { type: "click", target: { role: "button", name: "Save" } },
      postcondition: { kind: "text_visible", text: "Saved" },
    }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, false);
  assert.equal(result.runChecks[0].details.watcher_inactive, true);
  assert.equal(result.steps[0].coverage.console.complete, false);
});

test("runPlan reads a fresh page map for URL assertions after SPA navigation", async () => {
  const client = createFakeClient();
  client.run_command = async (input) => {
    client.calls.push(["run_command", input.command]);
    return {
      ok: true,
      operation: "run_command",
      provider: "fake",
      session_id: input.session_id,
      current_url: "https://example.test/issues",
      label: LABEL.TASK_SUCCEEDED,
      evidence: {},
    };
  };
  client.page_map = async (input) => {
    client.calls.push(["page_map", input.session_id]);
    return {
      ok: true,
      operation: "page_map",
      provider: "fake",
      session_id: input.session_id,
      current_url: "https://example.test/issues/ISS-29",
      page_map: {
        url: "https://example.test/issues/ISS-29",
        text: "Issue dossier",
        elements: [],
      },
    };
  };
  const plan = parseSuite({
    suite: "spa-url",
    target: "https://example.test/issues",
    steps: [{ run: ["wait", "7000"], expect: { url_contains: "/ISS-29" } }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.ok(callKinds(client).includes("page_map"));
  assert.equal(result.steps[0].assertions[0].ok, true);
});

test("runPlan positions a selector click before dispatch", async () => {
  const client = createFakeClient({
    pageMaps: {
      0: {
        url: "http://localhost:3000",
        text: "Citation document 2 viewer",
        elements: [],
      },
    },
  });
  const plan = parseSuite({
    suite: "nested-scroll",
    target: "http://localhost:3000",
    steps: [{
      click: "button[aria-label^='Open citation 1:']",
      expect: { text_visible: "Citation document 2 viewer" },
    }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.deepEqual(
    client.calls.filter(([kind]) => kind === "run_command").map(([, command]) => command),
    [
      ["scrollintoview", "button[aria-label^='Open citation 1:']"],
      ["click", "button[aria-label^='Open citation 1:']"],
    ],
  );
});

test("runPlan leaves coordinate clicks on the explicit low-level rail", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "coordinate-click",
    target: "http://localhost:3000",
    steps: [{ run: ["click", "120", "240"] }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.deepEqual(issuedCommands(client), [["click", "120", "240"]]);
});

test("runPlan stops after one failed prerequisite and marks later steps skipped", async () => {
  const client = createFakeClient({ failCommands: new Set([0]) });
  const plan = parseSuite({
    suite: "fail-fast",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/missing" },
      { click: "#dependent", expect: { visible: "Overlay" } },
      { snapshot: "-i" },
    ],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, false);
  assert.equal(client.calls.filter(([kind]) => kind === "run_command").length, 2,
    "only the failed command and its diagnostic screenshot execute");
  assert.equal(result.steps[0].ok, false);
  assert.equal(result.steps[1].skipped, true);
  assert.equal(result.steps[2].skipped, true);
  assert.equal(result.summary.failed_steps, 1);
  assert.equal(result.summary.skipped_steps, 2);
});

test("runPlan does not dispatch a selector click when positioning fails", async () => {
  const client = createFakeClient({ failPreparation: true });
  const plan = parseSuite({
    suite: "position-failed",
    target: "http://localhost:3000",
    steps: [{ click: "#submit", expect: { text_visible: "Submitted" } }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, false);
  assert.deepEqual(
    issuedCommands(client).filter((command) => command[0] !== "screenshot"),
    [["scrollintoview", "#submit"]],
  );
});

test("runPlan always stops the session even when a step fails", async () => {
  const client = createFakeClient({ failCommands: new Set([1]) });
  const plan = parseSuite({
    suite: "fail-stop",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }, { run: ["click", "@gone"] }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.ok(callKinds(client).includes("stop_session"), "stop_session still called on failure");
  assert.equal(callKinds(client).at(-1), "stop_session", "stop_session is last");
});

test("runPlan stops the session even if a step throws", async () => {
  const client = createFakeClient();
  const original = client.run_command;
  let calledOnce = false;
  client.run_command = async (input) => {
    if (!calledOnce) {
      calledOnce = true;
      return original(input);
    }
    throw new Error("boom");
  };
  const plan = parseSuite({
    suite: "throw-stop",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }, { run: ["click", "@x"] }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.ok(callKinds(client).includes("stop_session"), "stop_session called after a throw");
});

test("runPlan executes raw argv but recursively excludes value-bearing argv from its public result", async () => {
  const client = createFakeClient();
  const executed = [];
  client.run_command = async (input) => {
    client.calls.push(["run_command", input.command]);
    executed.push([...input.command]);
    return {
      ok: true,
      operation: "run_command",
      provider: "fake",
      session_id: input.session_id,
      current_url: "https://example.test/after",
      label: LABEL.TASK_SUCCEEDED,
      evidence: {
        console: { entries: [], issues: [], watched: true },
        network: { entries: [], failing: [], watched: true },
      },
    };
  };
  const commands = COMMAND_SECRET_CASES.map(({ command }) => command);
  const plan = parseSuite({
    suite: "public-command-summaries",
    target: "https://example.test/",
    steps: commands.map((command) => ({ run: command })),
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.deepEqual(executed, commands, "the provider still receives the exact raw argv");
  const publicResult = JSON.stringify(result);
  for (const { canary } of COMMAND_SECRET_CASES) {
    assert.ok(!publicResult.includes(canary), `${canary} absent recursively from run result`);
  }
  assert.deepEqual(result.steps[0].command, ["fill", "@password", "[redacted]"]);
  assert.deepEqual(result.steps[3].command, ["keyboard", "inserttext", "[redacted]"]);
  assert.deepEqual(
    result.steps[4].command,
    ["find", "label", "Password", "fill", "[redacted]"],
  );
});

test("runPlan preserves an empty replacement value in a bounded suite fill", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "clear-search",
    target: "https://example.test/",
    steps: [{ fill: ["fill", "@search", ""] }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.deepEqual(
    client.calls.find(([kind]) => kind === "run_command")?.[1],
    ["fill", "@search", ""],
  );
  assert.deepEqual(result.steps[0].command, ["fill", "@search", "[redacted]"]);
});

for (const blocked of ["provider", "observer"]) {
  test(`runPlan fails without waiting forever for the ${blocked}`, { timeout: 2000 }, async t => {
    const client = createFakeClient();
    const timers = [];
    // Only accelerate the teardown timers. The test timeout guards a missing deadline.
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
      timers.push(ms);
      return schedule(fn, 0, ...args);
    });
    let stops = 0;
    let closes = 0;
    const stuck = new Promise(() => {});
    client.start_session = async (_input, context) => {
      context[PAGE_INSTRUMENTATION].bind({
        mark: () => 1, snapshot: emptyWindow,
        dispose() {
          closes++;
          if (blocked === "observer") return stuck;
        },
      });
      return { ok: true, session_id: "bsn_fake" };
    };
    client.stop_session = async () => {
      stops++;
      return blocked === "provider" ? stuck : { ok: true };
    };
    const target = "http://localhost:3000";
    const result = await runAdhoc({ target, steps: [{ open: target }] }, { client });
    assert.equal(result.steps[0].ok, true);
    assert.equal(result.ok, false);
    assert.equal(result.cleanup.ok, false);
    assert.equal(result.summary.cleanup_failed, true);
    assert.match(result.cleanup.error, /timed out/);
    assert.equal(result.cleanup.label, blocked === "provider" ? LABEL.TIMEOUT : LABEL.CLEANUP_FAILED);
    assert.equal(stops, 1, "never overlap a pending stop with a retry");
    assert.equal(closes, 1, "always attempt observer disposal");
    assert.deepEqual(timers, [31_000, 5_000]);
  });
}

test("diagnostic page-map loss is visible without masking the failed command", async () => {
  const client = createFakeClient({ failCommands: new Set([0]) });
  client.page_map = async () => { throw new Error("private transport details"); };
  const target = "http://localhost:3000";
  const result = await runAdhoc({ target, steps: [{ open: target }] }, { client });
  assert.equal(result.steps[0].receipt.label, LABEL.ACTION_FAILED);
  assert.equal(result.steps[0].failure.page_map_unavailable, true);
  assert.equal(briefResult(result).steps[0].page_map_unavailable, true);
  assert.doesNotMatch(JSON.stringify(result), /private transport details/);
  assert.equal(result.cleanup.ok, true);
});

test("runPlan retries one unconfirmed cleanup and remains green when the retry confirms it", async () => {
  const client = createFakeClient();
  let stopAttempts = 0;
  client.stop_session = async (input) => {
    client.calls.push(["stop_session", input.session_id]);
    stopAttempts += 1;
    if (stopAttempts === 1) {
      return {
        ok: false,
        operation: "stop_session",
        provider: "fake",
        session_id: input.session_id,
        label: LABEL.PROVIDER_FAILED,
        trace_id: "trc_cleanup_first",
        retry_hint: "Retry stop_session to finish cleanup.",
        error: { label: LABEL.PROVIDER_FAILED, message: "Cleanup was not confirmed." },
      };
    }
    return {
      ok: true,
      operation: "stop_session",
      provider: "fake",
      session_id: input.session_id,
      label: LABEL.TASK_SUCCEEDED,
      trace_id: "trc_cleanup_retry",
    };
  };
  const plan = parseSuite({
    suite: "cleanup-recovered",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, true);
  assert.equal(result.cleanup.ok, true);
  assert.equal(result.cleanup.attempts, 2);
  assert.equal(result.cleanup.trace_id, "trc_cleanup_retry");
  assert.equal(callKinds(client).filter((kind) => kind === "stop_session").length, 2);
});

test("runPlan fails a green run when cleanup stays unconfirmed after one retry", async () => {
  const client = createFakeClient();
  let stopAttempts = 0;
  client.stop_session = async (input) => {
    client.calls.push(["stop_session", input.session_id]);
    stopAttempts += 1;
    return {
      ok: false,
      operation: "stop_session",
      provider: "fake",
      session_id: input.session_id,
      label: LABEL.PROVIDER_FAILED,
      trace_id: `trc_cleanup_${stopAttempts}`,
      retry_hint: "Reconnect, then retry stop_session.",
      error: {
        label: LABEL.PROVIDER_FAILED,
        message: "Cleanup failed with password=do-not-print-this.",
      },
    };
  };
  const plan = parseSuite({
    suite: "cleanup-failed",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, false);
  assert.equal(result.summary.cleanup_failed, true);
  assert.deepEqual(result.cleanup, {
    ok: false,
    attempted: true,
    attempts: 2,
    label: LABEL.PROVIDER_FAILED,
    trace_id: "trc_cleanup_2",
    retry_hint: "Reconnect, then retry stop_session.",
    error: "Cleanup failed with password=[redacted]",
  });
  assert.equal(callKinds(client).filter((kind) => kind === "stop_session").length, 2);
});

test("runPlan keeps the original driver failure primary when cleanup also fails", async () => {
  const client = createFakeClient();
  client.run_command = async (input) => {
    client.calls.push(["run_command", input.command]);
    throw new Error("primary browser failure");
  };
  client.stop_session = async (input) => {
    client.calls.push(["stop_session", input.session_id]);
    throw new Error("transport dumped password=cleanup-secret");
  };
  const plan = parseSuite({
    suite: "work-and-cleanup-failed",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });

  assert.equal(result.ok, false);
  assert.equal(result.summary.driver_error, "primary browser failure");
  assert.equal(result.cleanup.ok, false);
  assert.equal(result.cleanup.attempts, 2);
  assert.equal(result.cleanup.label, LABEL.PROVIDER_FAILED);
  assert.doesNotMatch(JSON.stringify(result.cleanup), /cleanup-secret/);
});

test("runPlan returns ok:false and skips steps when start_session fails", async () => {
  const client = createFakeClient();
  client.start_session = async (input) => {
    client.calls.push(["start_session", input]);
    return {
      ok: false,
      operation: "start_session",
      provider: "fake",
      session_id: null,
      label: LABEL.NAVIGATION_FAILED,
      output: { stderr: "Chrome not found", exit_code: 1, killed: false },
    };
  };
  const plan = parseSuite({
    suite: "start-fail",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.equal(result.summary.start_failed, true);
  assert.equal(result.start_failure.label, LABEL.NAVIGATION_FAILED);
  assert.equal(result.start_failure.output.stderr, "Chrome not found");
  assert.ok(!callKinds(client).includes("run_command"), "no steps run after a failed start");
  // stop_session still runs exactly once (idempotent cleanup, no double-call).
  assert.equal(callKinds(client).filter((k) => k === "stop_session").length, 1);
});

// --- per-step assertions ---------------------------------------------------

test("runPlan evaluates a per-step url_contains assertion against the receipt", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "url",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/dashboard", expect: { url_contains: "/dashboard" } },
    ],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, true);
  assert.equal(result.steps[0].assertions[0].kind, "url_contains");
  assert.equal(result.steps[0].assertions[0].ok, true);
});

test("runPlan fails the run when a per-step assertion fails (ok aggregation)", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "url-fail",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/settings", expect: { url_contains: "/dashboard" } },
    ],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false, "one failing assertion -> overall ok:false");
  assert.equal(result.steps[0].assertions[0].ok, false);
  assert.equal(result.steps[0].assertions[0].label, LABEL.POSTCONDITION_FAILED);
});

test("runPlan fetches a page_map for element-level assertions and evaluates them", async () => {
  const client = createFakeClient({
    pageMaps: { 0: { url: "http://localhost:3000", elements: [{ ref: "e1", label: "New Project", visible: true }] } },
  });
  const plan = parseSuite({
    suite: "visible",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000", expect: { visible: { target: "New Project" } } }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, true);
  assert.ok(callKinds(client).includes("page_map"), "page_map fetched for the element assertion");
  assert.equal(result.steps[0].assertions[0].kind, "visible");
  assert.equal(result.steps[0].assertions[0].ok, true);
});

test("runPlan fetches a fresh page_map for URL-only assertions", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "no-pm",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000/x", expect: { url_contains: "/x" } }],
  });

  await runPlan(plan, { client });
  assert.ok(callKinds(client).includes("page_map"), "live URL comes from a fresh page map");
});

// --- auto-screenshot on step failure -----------------------------------------

function issuedCommands(client) {
  return client.calls.filter((c) => c[0] === "run_command").map((c) => c[1]);
}

test("runPlan takes a diagnostic screenshot when a step fails and attaches it", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "shot-on-fail",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/settings", expect: { url_contains: "/dashboard" } },
    ],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.deepEqual(issuedCommands(client).at(-1), ["screenshot"], "screenshot issued after the failed step");
  assert.equal(result.steps[0].failure_screenshot.ref, "/evidence/shot.png");
  assert.ok(
    result.evidence_refs.some((r) => r.kind === "screenshot" && r.ref === "/evidence/shot.png"),
    "screenshot ref collected into evidence_refs",
  );
});

test("runPlan does NOT screenshot when every step passes", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "no-shot",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/dashboard", expect: { url_contains: "/dashboard" } },
    ],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, true);
  assert.ok(
    !issuedCommands(client).some((argv) => argv[0] === "screenshot"),
    "no diagnostic screenshot on a passing step",
  );
  assert.equal(result.steps[0].failure_screenshot, null);
});

test("runPlan screenshot failure does not mask the step result", async () => {
  const client = createFakeClient({ screenshotThrows: true });
  const plan = parseSuite({
    suite: "shot-throws",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/settings", expect: { url_contains: "/dashboard" } },
    ],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].ok, false, "step failure preserved");
  assert.equal(result.steps[0].failure_screenshot, null);
  assert.equal(result.summary.driver_error, null, "screenshot throw not surfaced as a driver error");
  assert.equal(callKinds(client).at(-1), "stop_session", "session still stopped");
});

test("runPlan screenshots a receipt-only step failure (ok:false receipt, no assertions)", async () => {
  const client = createFakeClient({ failCommands: new Set([0]) });
  const plan = parseSuite({
    suite: "receipt-fail-shot",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.deepEqual(issuedCommands(client).at(-1), ["screenshot"], "screenshot issued for the receipt failure");
  assert.equal(result.steps[0].failure_screenshot.ref, "/evidence/shot.png");
});

test("runPlan skips the screenshot when the step failed because the session is gone", async () => {
  const client = createFakeClient({
    failCommands: new Set([0]),
    failLabel: LABEL.SESSION_EXPIRED,
  });
  const plan = parseSuite({
    suite: "shot-session-gone",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.ok(
    !issuedCommands(client).some((argv) => argv[0] === "screenshot"),
    "no screenshot attempted against a dead session",
  );
});

// --- console/network checks ------------------------------------------------

test("runPlan evaluates a per-step no_console_errors over the receipt's inline report", async () => {
  const client = createFakeClient({
    reports: {
      0: {
        console: { entries: [{ level: "error", text: "boom" }], issues: [{ level: "error", text: "boom" }], watched: true },
        network: { entries: [], failing: [], watched: true },
      },
    },
  });
  const plan = parseSuite({
    suite: "console",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000", expect: "no_console_errors" }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].assertions[0].kind, "no_console_errors");
  assert.equal(result.steps[0].assertions[0].ok, false);
  assert.ok(result.steps[0].assertions[0].details.entries.length >= 1, "offending entries carried");
});

test("runPlan evaluates suite-level runChecks over the whole run", async () => {
  const client = createFakeClient({
    reports: {
      0: { console: { entries: [], issues: [], watched: true }, network: { entries: [], failing: [], watched: true } },
      1: {
        console: { entries: [], issues: [], watched: true },
        network: { entries: [{ url: "/api/x", status: 500 }], failing: [{ url: "/api/x", status: 500 }], watched: true },
      },
    },
  });
  const plan = parseSuite({
    suite: "run-checks",
    target: "http://localhost:3000",
    expect: ["no_failed_requests"],
    steps: [{ open: "http://localhost:3000" }, { run: ["click", "@e1"] }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false, "a run-level failed request fails the run");
  assert.equal(result.runChecks[0].kind, "no_failed_requests");
  assert.equal(result.runChecks[0].ok, false);
  // aggregated failing entries from across the run
  assert.ok(result.runChecks[0].details.entries.some((e) => e.url === "/api/x"));
});

test("runPlan suite-level runChecks honor the ignore allowlist", async () => {
  const client = createFakeClient({
    reports: {
      0: {
        console: { entries: [], issues: [], watched: true },
        network: { entries: [{ url: "/analytics", status: 500 }], failing: [{ url: "/analytics", status: 500 }], watched: true },
      },
    },
  });
  const plan = parseSuite({
    suite: "ignore",
    target: "http://localhost:3000",
    expect: [{ no_failed_requests: { ignore: "/analytics" } }],
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, true, "ignored failing request does not fail the run");
});

// --- watcher attestation (vacuous-green is dead) -----------------------------

test("runPlan suite-level no_console_errors fails when any step's console was unwatched", async () => {
  const client = createFakeClient({
    reports: {
      1: {
        console: { entries: [], issues: [], watched: false },
        network: { entries: [], failing: [], watched: true },
      },
    },
  });
  const plan = parseSuite({
    suite: "unwatched-step",
    target: "http://localhost:3000",
    expect: ["no_console_errors"],
    steps: [{ open: "http://localhost:3000" }, { run: ["click", "@e1"] }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false, "an unwatched step can NEVER produce a passing console check");
  assert.equal(result.runChecks[0].kind, "no_console_errors");
  assert.equal(result.runChecks[0].ok, false);
  assert.equal(result.runChecks[0].details.watcher_inactive, true);
  assert.equal(result.steps[1].coverage.console.complete, false);
});

test("runPlan suite-level checks hard-fail when no step carried an active watcher", async () => {
  // Every step's receipt carries NO console/network evidence blocks at all.
  const client = createFakeClient({ reports: { 0: {} } });
  const plan = parseSuite({
    suite: "never-watched",
    target: "http://localhost:3000",
    expect: ["no_console_errors", "no_failed_requests"],
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  for (const check of result.runChecks) {
    assert.equal(check.ok, false);
    assert.equal(check.details.watcher_inactive, true);
    assert.equal(result.coverage.complete, false);
  }
});

test("runPlan: a step with no evidence blocks does not poison aggregation when others are watched", async () => {
  // Step 2 is a screenshot step: its receipt has no console/network evidence.
  // Absent evidence is NOT unwatched — it must not fail a suite whose real
  // steps were all watched and clean.
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "screenshot-step",
    target: "http://localhost:3000",
    expect: ["no_console_errors", "no_failed_requests"],
    steps: [{ open: "http://localhost:3000" }, { run: ["screenshot"] }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, true, "screenshot step (no evidence) does not poison the run checks");
  for (const check of result.runChecks) {
    assert.equal(check.ok, true);
  }
});

test("runPlan: a provider reporting only post-load observation cannot produce a clean run", async () => {
  const client = createFakeClient({
    reports: {
      0: {
        console: { entries: [], issues: [], watched: true },
        network: { entries: [], failing: [], watched: true, capture_window: "post-load" },
      },
      1: {
        console: { entries: [], issues: [], watched: true },
        network: { entries: [], failing: [], watched: true, capture_window: "full" },
      },
    },
  });
  const plan = parseSuite({
    suite: "windows",
    target: "http://localhost:3000",
    expect: ["no_failed_requests"],
    steps: [{ open: "http://localhost:3000" }, { run: ["click", "@e1"] }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.equal(result.coverage.network.complete, false);
});

test("runPlan per-step no_console_errors fails with watcher_inactive when the step is unwatched", async () => {
  const client = createFakeClient({
    reports: {
      0: {
        console: { entries: [], issues: [], watched: false },
        network: { entries: [], failing: [], watched: true },
      },
    },
  });
  const plan = parseSuite({
    suite: "per-step-unwatched",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000", expect: "no_console_errors" }],
  });

  const result = await runPlan(plan, { client });
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].assertions[0].ok, false);
  assert.equal(result.steps[0].assertions[0].details.watcher_inactive, true);
  assert.match(result.steps[0].assertions[0].message, /console watcher was not active/);
});

test("runPlan result has the documented structured shape", async () => {
  const client = createFakeClient();
  const plan = parseSuite({
    suite: "shape",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { client });
  for (const key of ["suite", "ok", "steps", "runChecks", "evidence_refs", "start_failure", "cleanup", "summary"]) {
    assert.ok(Object.hasOwn(result, key), `result has ${key}`);
  }
  const step = result.steps[0];
  for (const key of ["command", "receipt", "assertions"]) {
    assert.ok(Object.hasOwn(step, key), `step has ${key}`);
  }
  assert.equal(typeof result.summary, "object");
  assert.equal(result.summary.steps, 1);
});

// --- ad-hoc shares the engine ----------------------------------------------

test("runAdhoc drives the same engine from an in-memory spec", async () => {
  const client = createFakeClient();
  const result = await runAdhoc(
    {
      target: "http://localhost:3000",
      steps: [
        { open: "http://localhost:3000/dashboard", expect: { url_contains: "/dashboard" } },
      ],
    },
    { client },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(callKinds(client), ["start_session", "run_command", "page_map", "stop_session"]);
  assert.equal(result.steps[0].assertions[0].ok, true);
});

test("runAdhoc supports suite-level expect and a session", async () => {
  const client = createFakeClient();
  await runAdhoc(
    {
      target: "http://localhost:3000",
      session: { profile_key: "dev" },
      expect: ["no_console_errors"],
      steps: [{ open: "http://localhost:3000" }],
    },
    { client },
  );
  assert.equal(client.calls[0][1].profile_key, "dev");
});

// --- storage_state survives the REAL validation pipeline -------------------

// A fake ADAPTER (not client) records the post-validation input. Passing it as
// `{ adapter }` makes runPlan build a REAL BrowseyClient around it, so the real
// validateStartSessionInput whitelist runs — proving storage_state is not
// stripped on the default client path.
function createRecordingAdapter() {
  const received = [];
  const adapter = {
    received,
    name: "local",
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
    async start_session(input, context) {
      bindTestObservation(context);
      received.push(input);
      const sessionId = getStartRuntimeContext(context)?.session_id;
      return createReceipt({
        operation: "start_session",
        ok: true,
        provider: "local",
        session_id: sessionId,
        session: {
          session_id: sessionId,
          provider: "local",
          status: "running",
          current_url: input.url,
          live_view_url: null,
          capabilities: adapter.capabilities(),
        },
      }, context);
    },
    async run_prompt(input) {
      return { ok: true, operation: "run_prompt", provider: "local", session_id: input.session_id };
    },
    async run_command(input, context) {
      return createReceipt({
        ok: true,
        operation: "run_command",
        provider: "local",
        session_id: input.session_id,
        evidence: {},
      }, context);
    },
    async page_map(input) {
      return { ok: true, operation: "page_map", provider: "local", session_id: input.session_id, page_map: { elements: [] } };
    },
    async stop_session(input, context) {
      return createReceipt({
        ok: true,
        operation: "stop_session",
        provider: "local",
        session_id: input.session_id,
        status: "stopped",
      }, context);
    },
  };
  return adapter;
}

test("runPlan passes storage_state through the real validation pipeline to start_session", async () => {
  const adapter = createRecordingAdapter();
  const plan = parseSuite({
    suite: "ss",
    target: "http://localhost:3000",
    session: { storage_state: "./fixtures/auth.storage.json" },
    steps: [{ open: "http://localhost:3000" }],
  });

  const result = await runPlan(plan, { adapter });

  assert.equal(result.ok, true);
  assert.equal(adapter.received.length, 1);
  assert.equal(
    adapter.received[0].storage_state,
    "./fixtures/auth.storage.json",
    "validation whitelisted storage_state instead of stripping it",
  );
});

test("runPlan passes on that a command step's value is not a secret", async () => {
  const client = createFakeClient();
  const result = await runPlan(parseSuite({
    suite: "search",
    target: "http://localhost:3000",
    steps: [
      { command: ["fill", "#password", "hunter2"] },
      { command: ["fill", "#search", "kiln"], secret: false },
    ],
  }), { client });

  assert.equal(result.ok, true);
  assert.deepEqual(client.calls.filter(([, command]) => command?.[0] === "fill"), [
    ["run_command", ["fill", "#password", "hunter2"]],
    ["run_command", ["fill", "#search", "kiln"], false],
  ]);
});

test("the report doesn't repeat a typed value that a later step or check names", async () => {
  const suite = (secret) => parseSuite({
    suite: "sign in",
    target: "http://localhost:3000",
    steps: [
      { command: ["fill", "#password", "hunter2"], ...secret },
      { command: ["find", "text", "hunter2", "click"], expect: { text_visible: "Hello hunter2" } },
      { command: ["find", "text", "hunter2", "click"] },
    ],
  });
  const result = await runPlan(suite({}), { client: createFakeClient() });
  assert.equal(result.ok, false);
  assert.equal(result.steps[1].assertions[0].kind, "text_visible");
  assert.equal(result.steps[2].skipped, true);
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);

  const marked = await runPlan(suite({ secret: false }), { client: createFakeClient() });
  assert.match(JSON.stringify(marked.steps[1]), /Hello hunter2/);
});

test("the report hides a value marked as ordinary when the browser found it private", async () => {
  const client = createFakeClient();
  client[SESSION_TYPED_VALUES] = () => () => new Set(["hunter2"]);
  const result = await runPlan(parseSuite({
    suite: "sign in",
    target: "http://localhost:3000",
    steps: [
      { command: ["fill", "#password", "hunter2"], secret: false },
      { command: ["find", "text", "hunter2", "click"] },
    ],
    expect: [{ no_console_errors: { ignore: "hunter2" } }],
  }), { client });
  assert.equal(result.steps.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
});

test("the report hides a typed value in the address of a later navigate action", async () => {
  const result = await runPlan(parseSuite({
    suite: "sign in",
    target: "http://localhost:3000",
    steps: [
      { command: ["fill", "#password", "hunter2"] },
      { action: { type: "navigate", url: "http://localhost:3000/u/hunter2" } },
      { action: { type: "navigate", url: "http://hunter2.example.com/" } },
      { command: ["fill", "#search", "http"] },
      { action: { type: "navigate", url: "http://localhost:3000/orders" } },
    ],
    expect: ["no_console_errors"],
  }), { client: createFakeClient() });
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
  assert.deepEqual(result.steps.filter(step => step.action).map(step => step.action.url), [
    "http://localhost:3000/[redacted-command-value]",
    "http://[redacted-command-value]",
    "http://localhost:3000/orders",
  ]);
});

test("the report hides a private value when the step that typed it throws", async () => {
  const client = createFakeClient();
  client[SESSION_TYPED_VALUES] = () => () => new Set(["hunter2"]);
  client.run_command = async () => { throw new Error("lost the page after typing hunter2"); };
  const result = await runPlan(parseSuite({
    suite: "sign in",
    target: "http://localhost:3000",
    steps: [{ command: ["fill", "#password", "hunter2"], secret: false }],
    expect: ["no_console_errors"],
  }), { client });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result), /redacted-command-value/);
  assert.doesNotMatch(JSON.stringify(result), /hunter2/);
});
