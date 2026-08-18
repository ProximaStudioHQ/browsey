import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { runSelfTestCli } from "../../src/cli/self-test.mjs";

function harness(overrides = {}) {
  const output = [];
  const requests = [];
  const removed = [];
  let fixtureClosed = 0;
  const deps = {
    stdout: (value) => output.push(value),
    stderr: () => {},
    version: () => "0.2.0",
    createFixture: async () => ({
      url: "http://127.0.0.1:43210",
      close: async () => { fixtureClosed += 1; },
    }),
    ensureRuntime: async () => ({ provider: "local", socket_path: "/run/local.sock" }),
    writeSessionRoute: async () => {},
    removeSessionRoute: async (sessionId) => { removed.push(sessionId); },
    requestRuntime: async (request) => {
      requests.push(request);
      if (request.method === "POST" && request.path === "/sessions") {
        return { ok: true, session_id: "bsn_selftest", current_url: request.body.url };
      }
      if (request.path.endsWith("/page_map")) {
        return { ok: true, page_map: { elements: [{ role: "textbox", label: "Email" }] } };
      }
      if (request.path.endsWith("/action")) {
        return { ok: true, label: "task_succeeded", trace_id: "trc_action" };
      }
      if (request.path.endsWith("/command")) {
        return { ok: true, evidence: { screenshot: { evidence_id: "evd_test" } } };
      }
      if (request.method === "DELETE") {
        return { ok: true, label: "task_succeeded", trace_id: "trc_stop" };
      }
      return { ok: true };
    },
    ...overrides,
  };
  return {
    deps,
    requests,
    removed,
    out: () => output.join(""),
    fixtureClosed: () => fixtureClosed,
  };
}

test("self-test exercises session, page, typed actions, evidence, and confirmed cleanup", async () => {
  const h = harness();
  const code = await runSelfTestCli(["--json"], h.deps);
  const result = JSON.parse(h.out());

  assert.equal(code, 0);
  assert.equal(result.ok, true);
  assert.deepEqual(result.phases.map((phase) => phase.name), [
    "start_session",
    "page_map",
    "fill",
    "click_with_proof",
    "screenshot",
  ]);
  assert.equal(result.cleanup.ok, true);
  assert.equal(h.fixtureClosed(), 1);
  assert.ok(h.requests.some((request) => request.method === "DELETE"));
  assert.doesNotMatch(h.out(), /self-test@example\.com/);
});

test("self-test fails when cleanup is not confirmed even after successful work", async () => {
  const h = harness({
    requestRuntime: async (request) => {
      h.requests.push(request);
      if (request.method === "POST" && request.path === "/sessions") {
        return { ok: true, session_id: "bsn_selftest", current_url: request.body.url };
      }
      if (request.method === "DELETE") {
        return {
          ok: false,
          label: "provider_failed",
          trace_id: "trc_cleanup",
          retry_hint: "Retry stop_session.",
          error: { message: "cleanup was not confirmed" },
        };
      }
      if (request.path.endsWith("/command")) {
        return { ok: true, evidence: { screenshot: { evidence_id: "evd_test" } } };
      }
      return { ok: true, page_map: { elements: [] } };
    },
  });
  const code = await runSelfTestCli(["--json"], h.deps);
  const result = JSON.parse(h.out());

  assert.equal(code, 1);
  assert.equal(result.ok, false);
  assert.equal(result.cleanup.label, "provider_failed");
  assert.equal(result.cleanup.trace_id, "trc_cleanup");
  assert.equal(h.fixtureClosed(), 1);
});

test("self-test stops a failed start that retains cleanup ownership", async () => {
  const h = harness({
    requestRuntime: async (request) => {
      h.requests.push(request);
      if (request.method === "POST" && request.path === "/sessions") {
        return {
          ok: false,
          operation: "start_session",
          session_id: "bsn_cleanup_owned",
          label: "cleanup_failed",
          error: { message: "startup failed and cleanup is pending" },
        };
      }
      if (request.method === "DELETE") {
        return { ok: true, label: "task_succeeded", trace_id: "trc_cleanup" };
      }
      throw new Error("unexpected request");
    },
  });

  const code = await runSelfTestCli(["--json"], h.deps);
  const result = JSON.parse(h.out());

  assert.equal(code, 1, "the failed start remains the primary self-test outcome");
  assert.equal(result.error.label, "cleanup_failed");
  assert.equal(result.cleanup.ok, true);
  assert.ok(h.requests.some((request) => (
    request.method === "DELETE" && request.path === "/sessions/bsn_cleanup_owned"
  )));
});

test("self-test accepts session_expired as confirmed idempotent cleanup", async () => {
  const h = harness({
    requestRuntime: async (request) => {
      h.requests.push(request);
      if (request.method === "POST" && request.path === "/sessions") {
        return { ok: true, session_id: "bsn_selftest", current_url: request.body.url };
      }
      if (request.method === "DELETE") {
        return { ok: false, label: "session_expired", trace_id: "trc_expired" };
      }
      if (request.path.endsWith("/command")) {
        return { ok: true, evidence: { screenshot: { evidence_id: "evd_test" } } };
      }
      return { ok: true, page_map: { elements: [] } };
    },
  });
  const code = await runSelfTestCli(["--json"], h.deps);
  const result = JSON.parse(h.out());

  assert.equal(code, 0);
  assert.equal(result.ok, true);
  assert.equal(result.cleanup.ok, true);
  assert.equal(result.cleanup.label, "session_expired");
});

test("self-test returns a structured failure when fixture cleanup throws", async () => {
  const h = harness({
    createFixture: async () => ({
      url: "http://127.0.0.1:43210",
      close: async () => { throw new Error("synthetic fixture cleanup failure"); },
    }),
  });
  const code = await runSelfTestCli(["--json"], h.deps);
  const result = JSON.parse(h.out());

  assert.equal(code, 1);
  assert.equal(result.ok, false);
  assert.equal(result.fixture_cleanup.ok, false);
  assert.equal(result.error.label, "fixture_cleanup_failed");
  assert.match(result.error.message, /fixture cleanup failure/);
});

test("SIGTERM aborts self-test work but still performs a fresh bounded session cleanup", async () => {
  const signals = new EventEmitter();
  let signalSeen;
  let pageStarted;
  const pageEntered = new Promise((resolve) => { pageStarted = resolve; });
  const requests = [];
  const h = harness({
    signalTarget: signals,
    requestRuntime: async (request, options = {}) => {
      requests.push(request);
      if (request.method === "POST" && request.path === "/sessions") {
        return {
          ok: true,
          operation: "start_session",
          session_id: "bsn_interrupted",
          provider: "local",
        };
      }
      if (request.method === "DELETE") {
        assert.equal(options.signal, undefined, "cleanup owns a fresh signal budget");
        assert.equal(options.timeout_ms, 15_000, "cleanup has a bounded transport budget");
        return {
          ok: true,
          operation: "stop_session",
          session_id: "bsn_interrupted",
        };
      }
      signalSeen = options.signal;
      pageStarted();
      await new Promise((_, reject) => options.signal.addEventListener("abort", () => {
        const error = new Error("interrupted");
        error.code = "ABORT_ERR";
        reject(error);
      }, { once: true }));
    },
  });

  const running = runSelfTestCli(["--json"], h.deps);
  await pageEntered;
  signals.emit("SIGTERM");
  const code = await running;

  assert.equal(code, 1);
  assert.equal(signalSeen.aborted, true);
  assert.equal(requests.at(-1).method, "DELETE");
  assert.deepEqual(h.removed, ["bsn_interrupted"]);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.equal(signals.listenerCount("SIGINT"), 0);
});
