import http from "node:http";
import process from "node:process";

import { redactEvidenceString } from "../core/evidence.mjs";
import {
  ensureRuntime,
  removeSessionRoute,
  requestRuntime,
  writeSessionRoute,
} from "./runtime-transport.mjs";
import { browseyVersion } from "./version.mjs";
import { isMainModule } from "./is-main-module.mjs";

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
const SELF_TEST_CLEANUP_TIMEOUT_MS = 15_000;

export async function runSelfTestCli(argv = [], deps = {}) {
  const stdout = deps.stdout ?? ((value) => process.stdout.write(value));
  const stderr = deps.stderr ?? ((value) => process.stderr.write(value));
  const json = argv.includes("--json");
  if (argv.includes("-h") || argv.includes("--help")) {
    stdout("Usage: browsey self-test [--json]\n");
    return EXIT.OK;
  }
  const unknown = argv.find((arg) => arg !== "--json");
  if (unknown) {
    stderr(`Unknown argument: ${unknown}\n`);
    return EXIT.USAGE;
  }

  const result = await runSelfTest(deps);
  if (json) stdout(`${JSON.stringify(result, null, 2)}\n`);
  else stdout(formatResult(result));
  return result.ok ? EXIT.OK : EXIT.FAILED;
}

// Setup consumes the same proof and cleanup result as a standalone self-test.
export async function runSelfTest(deps = {}) {
  const operations = {
    createFixture: deps.createFixture ?? createFixture,
    ensureRuntime: deps.ensureRuntime ?? ensureRuntime,
    requestRuntime: deps.requestRuntime ?? requestRuntime,
    writeSessionRoute: deps.writeSessionRoute ?? writeSessionRoute,
    removeSessionRoute: deps.removeSessionRoute ?? removeSessionRoute,
    version: deps.version ?? browseyVersion,
    signalTarget: deps.signalTarget ?? process,
  };

  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Browsey self-test was interrupted."));
  operations.signalTarget.on("SIGINT", interrupt);
  operations.signalTarget.on("SIGTERM", interrupt);

  let fixture = null;
  let sessionId = null;
  let route = null;
  let failure = null;
  let cleanup = null;
  let fixtureCleanup = { ok: true, label: "not_started" };
  const phases = [];

  try {
    fixture = await operations.createFixture();
    route = await operations.ensureRuntime("local");
    const started = await operations.requestRuntime({
      socket_path: route.socket_path,
      method: "POST",
      path: "/sessions",
      body: { url: fixture.url },
    }, { signal: controller.signal });
    sessionId = typeof started?.session_id === "string" ? started.session_id : null;
    if (sessionId) await operations.writeSessionRoute(sessionId, route);
    requireSuccess(started, "start_session");
    phases.push(phase("start_session", started));

    const mapped = await call(route, sessionId, "page_map", {}, operations, controller.signal);
    requireSuccess(mapped, "page_map");
    phases.push(phase("page_map", mapped));

    const filled = await call(route, sessionId, "action", {
      action: {
        type: "fill",
        target: { role: "textbox", name: "Email" },
        value: "self-test@example.com",
      },
    }, operations, controller.signal);
    requireSuccess(filled, "fill");
    phases.push(phase("fill", filled));

    const clicked = await call(route, sessionId, "action", {
      action: {
        type: "click",
        target: { role: "button", name: "Save" },
      },
      postcondition: { kind: "text_visible", text: "Saved" },
    }, operations, controller.signal);
    requireSuccess(clicked, "click_with_proof");
    phases.push(phase("click_with_proof", clicked));

    const screenshot = await call(route, sessionId, "command", {
      command: ["screenshot"],
    }, operations, controller.signal);
    requireSuccess(screenshot, "screenshot");
    if (!screenshot.evidence?.screenshot?.evidence_id && !screenshot.evidence?.screenshot?.ref) {
      throw new Error("screenshot returned no evidence reference.");
    }
    phases.push(phase("screenshot", screenshot));
  } catch (error) {
    failure = {
      label: error?.label ?? "self_test_failed",
      message: redactEvidenceString(error?.message ?? String(error)),
      trace_id: error?.trace_id ?? null,
    };
  } finally {
    if (sessionId && route) {
      try {
        const stopped = await operations.requestRuntime({
          socket_path: route.socket_path,
          method: "DELETE",
          path: `/sessions/${sessionId}`,
        }, { timeout_ms: SELF_TEST_CLEANUP_TIMEOUT_MS });
        cleanup = cleanupSummary(stopped);
        if (stopped?.ok === true || stopped?.label === "session_expired") {
          await operations.removeSessionRoute(sessionId);
        }
      } catch (error) {
        cleanup = {
          ok: false,
          label: "cleanup_failed",
          trace_id: null,
          retry_hint: "Run browsey session stop with the session ID if it remains tracked.",
          message: redactEvidenceString(error?.message ?? String(error)),
        };
      }
    }
    if (fixture) {
      try {
        await withTimeout(fixture.close(), 2_000, "Fixture cleanup timed out.");
        fixtureCleanup = { ok: true, label: "task_succeeded" };
      } catch (error) {
        fixtureCleanup = {
          ok: false,
          label: "fixture_cleanup_failed",
          message: redactEvidenceString(error?.message ?? String(error)),
        };
      }
    }
    operations.signalTarget.removeListener("SIGINT", interrupt);
    operations.signalTarget.removeListener("SIGTERM", interrupt);
  }

  const ok = failure === null && cleanup?.ok === true && fixtureCleanup.ok === true;
  return {
    ok,
    version: operations.version(),
    session_id: sessionId,
    phases,
    cleanup: cleanup ?? { ok: sessionId === null, label: sessionId === null ? "not_started" : "cleanup_failed" },
    fixture_cleanup: fixtureCleanup,
    error: failure ?? (cleanup?.ok === false
      ? { label: cleanup.label, message: cleanup.message ?? "Session cleanup was not confirmed." }
      : fixtureCleanup.ok === false
        ? { label: fixtureCleanup.label, message: fixtureCleanup.message }
        : null),
  };
}

async function call(route, sessionId, operation, body, operations, signal) {
  return operations.requestRuntime({
    socket_path: route.socket_path,
    method: "POST",
    path: `/sessions/${sessionId}/${operation}`,
    body,
  }, { signal });
}

function requireSuccess(receipt, name) {
  if (receipt?.ok === true) return;
  /** @type {Error & { label?: string, trace_id?: string }} */
  const error = new Error(receipt?.error?.message ?? `${name} failed.`);
  error.label = receipt?.label ?? "self_test_failed";
  error.trace_id = receipt?.trace_id ?? null;
  throw error;
}

function phase(name, receipt) {
  return {
    name,
    ok: receipt?.ok === true,
    label: receipt?.label ?? null,
    trace_id: receipt?.trace_id ?? null,
  };
}

function cleanupSummary(receipt) {
  const confirmed = receipt?.ok === true || receipt?.label === "session_expired";
  return {
    ok: confirmed,
    label: receipt?.label ?? (confirmed ? "task_succeeded" : "cleanup_failed"),
    trace_id: receipt?.trace_id ?? null,
    retry_hint: receipt?.retry_hint ?? null,
    ...(confirmed ? {} : { message: receipt?.error?.message ?? "Session cleanup was not confirmed." }),
  };
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function formatResult(result) {
  const lines = [`Browsey ${result.version} self-test: ${result.ok ? "PASS" : "FAIL"}`];
  for (const item of result.phases) lines.push(`  ${item.ok ? "PASS" : "FAIL"} ${item.name}`);
  lines.push(`  ${result.cleanup.ok ? "PASS" : "FAIL"} cleanup`);
  if (result.error) lines.push(`  ${result.error.label}: ${result.error.message}`);
  return `${lines.join("\n")}\n`;
}

function createFixture() {
  const initialHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Browsey self-test</title></head>
  <body>
    <main>
      <h1>Browsey self-test</h1>
      <form action="/saved" method="get">
        <label>Email <input name="email" type="email"></label>
        <button type="submit">Save</button>
      </form>
    </main>
  </body>
</html>`;
  const savedHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Browsey self-test saved</title></head>
  <body><main><h1>Saved</h1><p>Browsey completed the fixture workflow.</p></main></body>
</html>`;
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(request.url?.startsWith("/saved") ? savedHtml : initialHtml);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runSelfTestCli(process.argv.slice(2));
}
