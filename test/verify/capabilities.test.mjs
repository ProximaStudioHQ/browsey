import assert from "node:assert/strict";
import test from "node:test";
import { parseSuite } from "../../src/verify/suite.mjs";
import { runPlan } from "../../src/verify/runner.mjs";
import { bindTestObservation } from "../support/verify-observation.mjs";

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
  const { emptyWindow } = await import("../support/verify-observation.mjs");
  for (const override of [{ capture_window: "step" }, { dropped: 1 }, { reason: "disconnected" }, { entries: [{ state: "pending" }] },
    { entries: [{ state: "open" }] }]) {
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
  const { PAGE_INSTRUMENTATION } = await import("../../src/providers/page-instrumentation.mjs");
  const { emptyWindow } = await import("../support/verify-observation.mjs");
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
