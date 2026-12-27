import assert from "node:assert/strict";
import test from "node:test";
import { parseSuite } from "../../src/verify/suite.mjs";
import { runPlan } from "../../src/verify/runner.mjs";
import { PAGE_INSTRUMENTATION } from "../../src/providers/page-instrumentation.mjs";
import { bindTestObservation, emptyWindow } from "../support/verify-observation.mjs";

function client({ instrumented = false } = {}) {
  let dispatched = 0;
  return {
    get dispatched() { return dispatched; },
    start_session: async (_, context) => {
      if (instrumented) bindTestObservation(context);
      return { ok: true, session_id: "fixture" };
    },
    run_command: async ({ command }) => {
      if (command[0] !== "screenshot") dispatched++;
      return { ok: true, evidence: {} };
    },
    page_map: async () => ({ ok: true, page_map: { url: "https://app.test", content_complete: true, elements: [] } }),
    stop_session: async () => ({ ok: true }),
  };
}
const plan = expect => parseSuite({ target: "https://app.test", steps: [{ command: ["snapshot", "-i"] }], expect });

test("a provider with no native observation cannot certify a run or dispatch its steps", async () => {
  const browser = client();
  const result = await runPlan(plan(), { client: browser });
  assert.equal(result.ok, false);
  assert.equal(result.coverage.network.reason, "provider_unsupported");
  assert.equal(result.steps[0].skip_reason, "observation_unavailable");
  assert.equal(result.capabilities.continuous_observation, false);
  assert.equal(result.cleanup.ok, true);
  assert.equal(browser.dispatched, 0);
});

test("unsupported page inspection names the capability and fails a monitored suite", async () => {
  const result = await runPlan(plan({ focused: { selector: "#save" } }), { client: client({ instrumented: true }) });
  assert.equal(result.coverage.complete, true);
  assert.equal(result.runChecks[0].details.capability, "page_inspection");
  assert.equal(result.ok, false);
});

test("project predicates require explicit registration and a synchronous boolean proof", async () => {
  for (const predicate of [null, () => true, () => false, () => "yes", () => { throw new Error("private message"); }, async () => true]) {
    const result = await runPlan(plan({ project_check: { name: "state" } }), {
      client: client({ instrumented: true }), projectChecks: predicate && { state: predicate },
    });
    assert.equal(result.ok, predicate?.toString() === "() => true");
    assert.ok(!JSON.stringify(result).includes("private message"));
  }
});

test("waiting for a delayed result samples again without redispatching a command", async () => {
  const browser = client({ instrumented: true });
  let reads = 0;
  browser.page_map = async () => ({ ok: true, page_map: { url: "https://app.test", text: ++reads > 1 ? "Approved" : "Pending", elements: [] } });
  const result = await runPlan(parseSuite({ target: "https://app.test", steps: [
    { command: ["press", "Enter"], expect: { text_visible: "Approved" }, within_ms: 500 },
  ] }), { client: browser });
  assert.equal(result.ok, true);
  assert.equal(browser.dispatched, 1);
  assert.equal(reads, 2);
});

test("failure artifact references survive a short form value that occurs in local paths", async () => {
  const browser = client({ instrumented: true });
  const result = await runPlan(parseSuite({ target: "https://app.test", steps: [
    { fill: ["#name", "a"], expect: { text_visible: "Approved" } },
  ] }), { client: browser, context: { artifact_store: { writeEvidenceArtifact: artifact =>
    ({ kind: "file", path: "/data/artifact.json", evidence_id: artifact.evidence_id }) } } });
  assert.equal(result.steps[0].failure.details.ref.path, "/data/artifact.json");
  assert.equal(result.steps[0].failure.phase, "assertion");
});

test("coverage rejects a provider attesting the wrong window or claiming clean after dropping events", async () => {
  const { createVerificationObservation } = await import("../../src/verify/observation.mjs");
  for (const override of [{ capture_window: "step" }, { dropped: 1 }, { reason: "disconnected" }, { entries: [{ state: "pending" }] }]) {
    const observation = createVerificationObservation(plan(), []);
    const report = emptyWindow();
    Object.assign(report.network, override);
    observation.bind({ snapshot: () => report });
    assert.equal((await observation.snapshot()).network.watched, false, JSON.stringify(override));
  }
});

test("failure detail hides echoed form values even in labels and keeps harness metadata intact", async () => {
  const browser = client({ instrumented: true });
  const value = "Echo-canary-15";
  const elements = [{ label: value, role: "button" }];
  browser.page_map = async () => ({ ok: true, page_map: { text: "x".repeat(395) + value, elements } });
  let stored;
  const result = await runPlan(parseSuite({ target: "https://app.test", steps: [
    { fill: ["#name", value], expect: { visible: "Missing" } },
  ] }), { client: browser, context: { artifact_store: { writeEvidenceArtifact: artifact => { stored = JSON.stringify(artifact.data); } } } });
  assert.equal(result.ok, false);
  assert.ok(!stored.includes("Echo-"));
  assert.ok(!JSON.stringify(result).includes(value));
});

test("an observation-only step checks the initial page without a synthetic browser command", async () => {
  const browser = client({ instrumented: true });
  const result = await runPlan(parseSuite({ target: "https://app.test", steps: [
    { expect: { url_contains: "app.test" } },
  ] }), { client: browser });
  assert.equal(result.ok, true);
  assert.equal(result.steps[0].kind, "observation");
  assert.equal(result.steps[0].receipt, null);
  assert.equal(browser.dispatched, 0);
});

test("an unproved typed receipt cannot pass even if the provider said ok", async () => {
  const browser = client({ instrumented: true });
  browser.run_action = async () => ({ ok: true, action: { execution: { state: "completed" } } });
  const steps = [{ action: { type: "click", target: { role: "button", name: "Approve" } },
    postcondition: { kind: "text_visible", text: "Submitted" } }];
  const result = await runPlan(parseSuite({ target: "https://app.test", steps }), { client: browser });
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].failure.phase, "proof");
  assert.equal(result.steps[0].failure.outcome, "completed");
});

test("an uncertain mutation cannot pass by claiming a successful proof", async () => {
  const browser = client({ instrumented: true });
  browser.run_action = async () => ({ ok: true, action: { execution: { state: "uncertain" }, proof: { passed: true } } });
  const result = await runPlan(parseSuite({ target: "https://app.test", steps: [
    { action: { type: "click", target: { role: "button", name: "Approve" } },
      postcondition: { kind: "text_visible", text: "Submitted" } },
  ] }), { client: browser });
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].failure.outcome, "uncertain");
});

test("an invalid mark cannot reuse the session's earlier requests as step evidence", async () => {
  const browser = client();
  browser.start_session = async (_, context) => {
    context[PAGE_INSTRUMENTATION].bind({ snapshot: emptyWindow, mark: () => 0 });
    return { ok: true, session_id: "fixture" };
  };
  const result = await runPlan(plan(), { client: browser });
  assert.equal(result.ok, false);
  assert.equal(result.coverage.network.reason, "step_boundary_unavailable");
  assert.equal(browser.dispatched, 0);
});

test("a request can outlast a step that claims nothing about requests, but not the run", async () => {
  const slow = { method: "GET", url: "https://app.test/slow", status: null };
  const pending = { watched: false, reason: "pending_requests", running: [slow] };
  const waits = [];
  // `step` and `end` override the network window of the only step and of the whole run.
  async function run({ step = pending, end = {}, console = {}, expect = { text_visible: "Loading" }, text = () => "Loading", within_ms,
    command = ["press", "Enter"] }) {
    const browser = client();
    browser.start_session = async (_, context) => {
      let started = false;
      context[PAGE_INSTRUMENTATION].bind({ mark: () => 1, snapshot(since, drainMs) {
        const report = emptyWindow();
        waits.push(drainMs);
        if (since) {
          Object.assign(report.network, step);
          Object.assign(report.console, console);
        } else if (started) Object.assign(report.network, end);
        started = true;
        return report;
      } });
      return { ok: true, session_id: "fixture" };
    };
    browser.page_map = async () => ({ ok: true, page_map: { url: "https://app.test", text: text(), content_complete: true, elements: [] } });
    return runPlan(parseSuite({ target: "https://app.test", steps: [{ command, expect, ...(within_ms && { within_ms }) }] }),
      { client: browser, projectChecks: { fine: () => true } });
  }

  const passed = await run({});
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.steps[0].coverage.network, { complete: false, window: "full", events: 0, reason: "pending_requests", running: [slow] });

  const unfinished = await run({ end: pending });
  assert.equal(unfinished.steps[0].ok, true);
  assert.equal(unfinished.ok, false, "a request that never finishes fails the run");
  assert.deepEqual(unfinished.coverage.network.running, [slow]);

  waits.length = 0;
  const short = await run({ step: { ...pending, capture_window: "step" },
    expect: { request: { path: "/slow", status: 200 } }, within_ms: 100 });
  assert.equal(short.ok, false);
  assert.match(short.steps[0].assertions[0].message, /within_ms/);
  assert.ok(waits.some(ms => ms > 0 && ms <= 100), "a short step budget overrides the network default");
  waits.length = 0;

  for (const claim of ["no_failed_requests", { request: { path: "/slow", count: 0 } }, { project_check: { name: "fine" } }]) {
    const [step] = (await run({ expect: [{ text_visible: "Loading" }, claim], within_ms: 900 })).steps;
    assert.deepEqual([step.ok, step.failure.phase], [false, "observation"], JSON.stringify(claim));
    assert.ok(waits.some(wait => wait > 500), "a claim waits for its requests");
    waits.length = 0;
  }
  for (const gap of [{ step: { ...pending, reason: "event_limit" } }, { step: { ...pending, dropped: 1 } },
    { step: { ...pending, capture_window: "partial" } }, { step: { ...pending, running: [] } },
    { step: { ...pending, running: "GET /slow" } }, { step: { ...pending, running: [null] } },
    { console: { watched: false, reason: "event_limit" } }]) {
    assert.equal((await run(gap)).steps[0].ok, false, JSON.stringify(gap));
  }

  const named = { ...pending, running: [{ ...slow, url: "https://app.test/canary-15" }] };
  const typed = await run({ command: ["fill", "#name", "canary-15"], step: named, end: named });
  assert.equal(typed.steps[0].ok, true);
  assert.equal(typed.coverage.network.running.length, 1);
  assert.ok(!JSON.stringify(typed).includes("canary-15"));

  // A provider that calls its window complete while it lists a running request.
  const contradiction = { watched: true, running: [slow] };
  assert.equal((await run({ step: contradiction, expect: "no_failed_requests" })).steps[0].ok, false);
  assert.equal((await run({ end: contradiction })).ok, false);
  const stray = await run({ step: {}, console: { running: named.running } });
  assert.ok(!JSON.stringify(stray).includes("canary-15"));

  let reads = 0;
  const later = await run({ within_ms: 5000, text: () => ++reads > 1 ? "Loading" : "Idle" });
  assert.equal(later.ok, true, "the page is checked again while the request runs");
  assert.ok(waits.every(wait => wait === undefined || wait <= 500));
});

test("a request during a page-map read invalidates that read without losing earlier evidence", async () => {
  const browser = client();
  const requests = [{ method: "POST", url: "https://app.test/save", status: 200 }];
  const marks = [];
  let reads = 0;
  browser.start_session = async (_, context) => {
    context[PAGE_INSTRUMENTATION].bind({
      mark: () => 17,
      snapshot(since) {
        const report = emptyWindow();
        if (since) marks.push(since);
        report.network.entries = requests.slice();
        return report;
      },
    });
    return { ok: true, session_id: "fixture" };
  };
  browser.page_map = async () => {
    const text = ++reads === 1 ? "Saved" : "Rejected";
    if (reads === 1) requests.push({ method: "GET", url: "https://app.test/refresh", status: 200 });
    return { ok: true, page_map: { text, elements: [] } };
  };
  const result = await runPlan(parseSuite({ target: "https://app.test", steps: [{
    command: ["press", "Enter"], expect: [
      { text_visible: "Saved" }, { request: { path: "/save", count: 1 } }, { project_check: { name: "fresh" } },
    ],
  }] }), { client: browser, projectChecks: { fresh: facts => facts.page.text === "Rejected" && facts.network.length === 2 } });
  assert.deepEqual(result.steps[0].assertions.map(check => check.ok), [false, true, true]);
  assert.equal(result.steps[0].observation_receipt.page_map.text, "Rejected");
  assert.ok(marks.length >= 2 && marks.every(mark => mark === 17));
  assert.equal(result.ok, false);
  assert.equal(browser.dispatched, 1);
});

test("an expired read budget or a lost event cannot certify a changing page", async () => {
  for (const gap of ["network_changed_during_read", "event_limit"]) {
    const browser = client();
    let reads = 0;
    browser.start_session = async (_, context) => {
      context[PAGE_INSTRUMENTATION].bind({
        mark: () => 1,
        snapshot(since) {
          const report = emptyWindow();
          if (since && reads) {
            report.network.entries.push({ method: "GET", url: "https://app.test/refresh", status: 200 });
            if (gap === "event_limit") report.network.dropped = 1;
          }
          return report;
        },
      });
      return { ok: true, session_id: "fixture" };
    };
    browser.page_map = async () => {
      reads++;
      if (gap === "network_changed_during_read") await new Promise(resolve => setTimeout(resolve, 20));
      return { ok: true, page_map: { text: "Saved", elements: [] } };
    };
    const result = await runPlan(parseSuite({ target: "https://app.test", steps: [{
      command: ["press", "Enter"], within_ms: gap === "event_limit" ? 500 : 5,
      expect: [{ text_visible: "Saved" }, "no_failed_requests"],
    }] }), { client: browser });
    assert.equal(result.ok, false);
    assert.equal(result.steps[0].coverage.network.reason, gap);
    assert.equal(result.coverage.network.complete, false);
    assert.equal(browser.dispatched, 1);
    assert.equal(reads, 1);
    assert.equal(result.cleanup.ok, true);
  }
});
