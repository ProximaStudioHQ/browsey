import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runRuntimeCli } from "../../src/cli/runtime.mjs";

const CAPTURE_ID = "bcp_0123456789abcdef";

function harness(overrides = {}) {
  const output = [];
  const errors = [];
  const requests = [];
  const written = [];
  const removed = [];
  const deps = {
    stdout: (value) => output.push(value),
    stderr: (value) => errors.push(value),
    ensureRuntime: async (provider) => ({ provider, socket_path: `/run/${provider}.sock` }),
    requestRuntime: async (request) => {
      requests.push(request);
      if (request.method === "POST" && request.path === "/sessions") {
        return {
          ok: true,
          operation: "start_session",
          session_id: "bsn_test",
          provider: "local",
          current_url: request.body.url,
        };
      }
      if (request.method === "DELETE") {
        return { ok: true, operation: "stop_session", session_id: "bsn_test", status: "stopped" };
      }
      return { ok: true, operation: "page_map", session_id: "bsn_test", current_url: "https://example.com" };
    },
    writeSessionRoute: async (id, route) => written.push({ id, route }),
    readSessionRoute: async () => ({ provider: "local", socket_path: "/run/local.sock" }),
    listSessionRoutes: async () => [{ session_id: "bsn_test", provider: "local", runtime: "tracked" }],
    removeSessionRoute: async (id) => removed.push(id),
    readStdin: async () => "",
    ...overrides,
  };
  return {
    deps,
    requests,
    written,
    removed,
    out: () => output.join(""),
    err: () => errors.join(""),
  };
}

test("session start ensures a provider runtime, starts a session, and persists safe routing", async () => {
  const h = harness();
  const code = await runRuntimeCli(
    ["session", "start", "https://example.com", "--provider", "local", "--json"],
    h.deps,
  );

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0], {
    socket_path: "/run/local.sock",
    method: "POST",
    path: "/sessions",
    body: { url: "https://example.com" },
  });
  assert.deepEqual(h.written, [{
    id: "bsn_test",
    route: { provider: "local", socket_path: "/run/local.sock" },
  }]);
  assert.equal(JSON.parse(h.out()).session_id, "bsn_test");
});

test("recording warnings appear at session start and stay out of routed JSON commands", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "browsey-warnings-"));
  const previous = { ...process.env };
  process.env.BROWSEY_HOME = home;
  delete process.env.BROWSEY_ARTIFACT_ROOT;
  t.after(async () => {
    for (const name of ["BROWSEY_HOME", "BROWSEY_ARTIFACT_ROOT"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await rm(home, { recursive: true, force: true });
  });
  await writeFile(path.join(home, "recordings.json"), "{");
  const start = harness();
  assert.equal(await runRuntimeCli(["session", "start"], start.deps), 0);
  assert.match(start.err(), /recordings\.json/);
  const h = harness();
  assert.equal(await runRuntimeCli(["page", "bsn_test", "--json"], h.deps), 0);
  assert.equal(JSON.parse(h.out()).ok, true);
  assert.equal(h.err(), "");
  assert.equal(Object.hasOwn(JSON.parse(h.out()), "recording_warnings"), false);
});

test("session start forwards bounded lease flags as transport policy", async () => {
  const h = harness();
  const code = await runRuntimeCli([
    "session",
    "start",
    "https://example.com",
    "--idle-lease-ms",
    "900000",
    "--hard-lease-ms=3600000",
    "--json",
  ], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0].body, {
    url: "https://example.com",
    lease: {
      idle_ms: 900_000,
      hard_ms: 3_600_000,
    },
  });
});

test("session start accepts a closed stdin config for guarded capture", async () => {
  const h = harness({
    readStdin: async () => JSON.stringify({
      url: "https://golf.example/search",
      profile_key: "golf-profile",
      profile_writeback: false,
      network_policy: {
        mode: "protocol_read_only_v1",
        allowed_hosts: ["golf.example"],
        allow_private_networks: false,
      },
    }),
  });
  const code = await runRuntimeCli([
    "session",
    "start",
    "--input",
    "-",
    "--capture",
    CAPTURE_ID,
    "--json",
  ], h.deps);
  assert.equal(code, 0);
  assert.deepEqual(h.requests[0].body, {
    url: "https://golf.example/search",
    profile_key: "golf-profile",
    profile_writeback: false,
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["golf.example"],
      allow_private_networks: false,
    },
  });
});

test("session start input rejects unknown fields and duplicate URL sources", async () => {
  for (const argv of [
    ["session", "start", "--input", '{"shell":"no"}', "--json"],
    ["session", "start", "https://example.com", "--input", '{"url":"https://other.example"}', "--json"],
  ]) {
    const h = harness();
    assert.equal(await runRuntimeCli(argv, h.deps), 2);
    assert.equal(h.requests.length, 0);
  }
});

test("session start rejects malformed lease flags before starting a runtime", async () => {
  for (const argv of [
    ["session", "start", "--idle-lease-ms", "999", "--json"],
    ["session", "start", "--hard-lease-ms=1.5", "--json"],
    ["session", "start", "--idle-lease-ms", "--json"],
  ]) {
    const h = harness();
    assert.equal(await runRuntimeCli(argv, h.deps), 2);
    assert.equal(JSON.parse(h.out()).error.code, "usage_error");
    assert.equal(h.requests.length, 0);
  }
});

test("capturable runtime commands forward the capture ID only as an HTTP header", async () => {
  const cases = [
    {
      argv: ["session", "start", "https://example.com", "--capture", CAPTURE_ID, "--json"],
      path: "/sessions",
    },
    {
      argv: ["page", "bsn_test", "--capture", CAPTURE_ID, "--json"],
      path: "/sessions/bsn_test/page_map",
    },
    {
      argv: [
        "action",
        "bsn_test",
        "--capture",
        CAPTURE_ID,
        "--input",
        '{"action":{"type":"navigate","url":"https://example.com"}}',
        "--json",
      ],
      path: "/sessions/bsn_test/action",
    },
    {
      argv: ["command", "bsn_test", "--capture", CAPTURE_ID, "--json", "--", "get", "url"],
      path: "/sessions/bsn_test/command",
    },
    {
      argv: ["screenshot", "bsn_test", "--capture", CAPTURE_ID, "--json"],
      path: "/sessions/bsn_test/command",
    },
    {
      argv: ["session", "stop", "bsn_test", "--capture", CAPTURE_ID, "--json"],
      path: "/sessions/bsn_test",
    },
  ];

  for (const { argv, path } of cases) {
    const h = harness();
    const code = await runRuntimeCli(argv, h.deps);

    assert.equal(code, 0, argv.join(" "));
    assert.equal(h.requests[0].path, path, argv.join(" "));
    assert.deepEqual(h.requests[0].headers, {
      "x-browsey-capture-id": CAPTURE_ID,
    });
    assert.equal(
      Object.hasOwn(h.requests[0].body ?? {}, "capture_id"),
      false,
      "capture metadata never enters provider input",
    );
  }
});

test("page accepts typed progressive-disclosure input from stdin", async () => {
  const h = harness({
    readStdin: async () => JSON.stringify({
      detail: "structure",
      max_structure: 40,
    }),
  });
  const code = await runRuntimeCli([
    "page",
    "bsn_test",
    "--input",
    "-",
    "--json",
  ], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0], {
    socket_path: "/run/local.sock",
    method: "POST",
    path: "/sessions/bsn_test/page_map",
    body: { detail: "structure", max_structure: 40 },
  });
});

test("typed screenshot CLI options use the screenshot route while omitted options preserve legacy command", async () => {
  const legacy = harness();
  assert.equal(
    await runRuntimeCli(["screenshot", "bsn_test", "--json"], legacy.deps),
    0,
  );
  assert.deepEqual(legacy.requests[0], {
    socket_path: "/run/local.sock",
    method: "POST",
    path: "/sessions/bsn_test/command",
    body: { command: ["screenshot"] },
  });

  const typed = harness();
  assert.equal(
    await runRuntimeCli([
      "screenshot",
      "bsn_test",
      "--detail",
      "low",
      "--target=-main",
      "--format",
      "jpeg",
      "--quality=55",
      "--annotate",
      "--json",
    ], typed.deps),
    0,
  );
  assert.deepEqual(typed.requests[0], {
    socket_path: "/run/local.sock",
    method: "POST",
    path: "/sessions/bsn_test/screenshot",
    body: {
      detail: "low",
      target: "-main",
      format: "jpeg",
      quality: 55,
      annotate: true,
    },
  });
});

test("screenshot CLI rejects malformed closed options before contacting the runtime", async () => {
  for (const argv of [
    ["screenshot", "bsn_test", "--detail", "huge", "--json"],
    ["screenshot", "bsn_test", "--region", "1,2,0,4", "--json"],
    ["screenshot", "bsn_test", "--quality", "101", "--json"],
    ["screenshot", "bsn_test", "--quality", "80", "--json"],
    ["screenshot", "bsn_test", "--target", "main", "--full-page", "--json"],
  ]) {
    const h = harness();
    assert.equal(await runRuntimeCli(argv, h.deps), 2);
    assert.equal(JSON.parse(h.out()).error.code, "usage_error");
    assert.equal(h.requests.length, 0);
  }
});

test("batch run preserves an envelope carrying plan and timeout_ms", async () => {
  const h = harness();
  const input = {
    plan: {
      schema_version: 1,
      batch_id: "fixture-batch",
      run_key: "run-1",
    },
    timeout_ms: 30_000,
  };
  const code = await runRuntimeCli([
    "batch",
    "run",
    "bsn_test",
    "--input",
    JSON.stringify(input),
    "--json",
  ], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0], {
    socket_path: "/run/local.sock",
    method: "POST",
    path: "/sessions/bsn_test/batches",
    body: input,
  });
});

test("batch run reads the documented raw Batch Plan file and wraps it", async (t) => {
  const plan = {
    schema_version: 1,
    batch_id: "fixture-batch",
    run_key: "file-run",
  };
  const root = await mkdtemp(path.join(tmpdir(), "browsey-batch-cli-"));
  const planPath = path.join(root, "batch-plan.json");
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(planPath, JSON.stringify(plan), "utf8");
  const h = harness();

  assert.equal(await runRuntimeCli([
    "batch",
    "run",
    "bsn_test",
    "--input",
    planPath,
    "--json",
  ], h.deps), 0);
  assert.deepEqual(h.requests[0].body, { plan });
});

test("batch run reads a raw Batch Plan from stdin and wraps it", async () => {
  const plan = {
    schema_version: 1,
    batch_id: "fixture-batch",
    run_key: "stdin-run",
  };
  const h = harness({
    readStdin: async () => JSON.stringify(plan),
  });

  assert.equal(await runRuntimeCli([
    "batch",
    "run",
    "bsn_test",
    "--input",
    "-",
    "--json",
  ], h.deps), 0);
  assert.deepEqual(h.requests[0].body, { plan });
});

test("batch status uses the machine-local ledger runtime without a session route", async () => {
  const ledgerId = "bld_0123456789abcdef0123456789abcdef";
  const ensured = [];
  const h = harness({
    ensureRuntime: async (provider) => {
      ensured.push(provider);
      return { provider, socket_path: "/run/local.sock" };
    },
    readSessionRoute: async () => {
      assert.fail("batch status must not require a live session route");
    },
  });

  const code = await runRuntimeCli([
    "batch",
    "status",
    ledgerId,
    "--json",
  ], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(ensured, ["local"]);
  assert.deepEqual(h.requests[0], {
    socket_path: "/run/local.sock",
    method: "GET",
    path: `/batches/${ledgerId}`,
  });
});

test("batch CLI rejects missing, malformed, or non-object input before dispatch", async () => {
  for (const { argv, overrides } of [
    { argv: ["batch", "run", "bsn_test", "--json"] },
    { argv: ["batch", "run", "bsn_test", "--input", "{", "--json"] },
    { argv: ["batch", "run", "bsn_test", "--input", "[]", "--json"] },
    {
      argv: ["batch", "run", "bsn_test", "--input", "missing-plan.json", "--json"],
      overrides: {
        readFile: async () => {
          const error = new Error("missing");
          error.code = "ENOENT";
          throw error;
        },
      },
    },
    { argv: ["batch", "status", "not-a-ledger", "--json"] },
  ]) {
    const h = harness(overrides);
    assert.equal(await runRuntimeCli(argv, h.deps), 2, argv.join(" "));
    assert.equal(JSON.parse(h.out()).error.code, "usage_error");
    assert.equal(h.requests.length, 0);
  }
});

test("runtime CLI strips local and provider evidence references from public output", async () => {
  const h = harness({
    requestRuntime: async (request) => {
      h.requests.push(request);
      return {
        ok: true,
        operation: "run_command",
        session_id: "bsn_test",
        evidence: {
          screenshot: {
            kind: "screenshot",
            evidence_id: "evd_local",
            trace_id: "trc_local",
            content_type: "image/png",
            ref: { kind: "file", path: "/private/evidence.png" },
          },
          provider: {
            kind: "cdp",
            ref: "wss://cdp.provider.test/session",
          },
          safe: {
            kind: "screenshot",
            evidence_id: "evd_safe",
            trace_id: "trc_safe",
            content_type: "image/png",
            ref: "opaque://evd_safe",
          },
        },
      };
    },
  });

  const code = await runRuntimeCli(
    ["screenshot", "bsn_test", "--json"],
    h.deps,
  );

  assert.equal(code, 0);
  const result = JSON.parse(h.out());
  assert.equal(result.evidence.screenshot.ref, "evidence:evd_local");
  assert.equal(result.evidence.safe.ref, "opaque://evd_safe");
  assert.equal(Object.hasOwn(result.evidence, "provider"), false);
  assert.doesNotMatch(h.out(), /private|cdp\.provider/i);
});

test("an invalid capture ID is a usage failure before runtime dispatch", async () => {
  const h = harness();
  const code = await runRuntimeCli(
    ["page", "bsn_test", "--capture", "../escape", "--json"],
    h.deps,
  );

  assert.equal(code, 2);
  assert.equal(JSON.parse(h.out()).error.code, "usage_error");
  assert.match(JSON.parse(h.out()).error.message, /capture/i);
  assert.equal(h.requests.length, 0);
});

test("nested capture failures fail the command without losing session route ownership", async () => {
  const h = harness({
    requestRuntime: async (request) => {
      h.requests.push(request);
      if (request.method === "POST") {
        return {
          ok: true,
          operation: "start_session",
          session_id: "bsn_test",
          provider: "local",
          capture: {
            ok: false,
            label: "capture_failed",
            capture_id: CAPTURE_ID,
            phase: "complete",
          },
        };
      }
      return {
        ok: true,
        operation: "stop_session",
        session_id: "bsn_test",
        capture: {
          ok: false,
          label: "capture_failed",
          capture_id: CAPTURE_ID,
          phase: "complete",
        },
      };
    },
  });

  const startCode = await runRuntimeCli(
    ["session", "start", "--capture", CAPTURE_ID, "--json"],
    h.deps,
  );
  assert.equal(startCode, 1);
  assert.equal(JSON.parse(h.out()).ok, true, "the browser start truth is preserved");
  assert.deepEqual(h.written, [{
    id: "bsn_test",
    route: { provider: "local", socket_path: "/run/local.sock" },
  }]);

  const stopCode = await runRuntimeCli(
    ["session", "stop", "bsn_test", "--capture", CAPTURE_ID, "--json"],
    h.deps,
  );
  assert.equal(stopCode, 1);
  assert.deepEqual(h.removed, ["bsn_test"], "confirmed stop still releases the route");
});

test("session start persists routing for a retained failed-start cleanup handle", async () => {
  const h = harness({
    requestRuntime: async (request) => {
      h.requests.push(request);
      return {
        ok: false,
        operation: "start_session",
        session_id: "bsn_cleanup_owned",
        provider: "steel",
        label: "cleanup_failed",
        retry_hint: "Retry stop_session with this session ID to finish cleanup.",
        error: {
          label: "cleanup_failed",
          message: "Browser session startup failed and cleanup was not confirmed.",
        },
      };
    },
  });

  const code = await runRuntimeCli(
    ["session", "start", "--provider", "steel", "--json"],
    h.deps,
  );

  assert.equal(code, 1);
  assert.deepEqual(h.written, [{
    id: "bsn_cleanup_owned",
    route: { provider: "steel", socket_path: "/run/steel.sock" },
  }]);
  const result = JSON.parse(h.out());
  assert.equal(result.label, "cleanup_failed");
  assert.equal(result.session_id, "bsn_cleanup_owned");
});

test("session start tears down a created session when route persistence fails", async () => {
  const h = harness({
    writeSessionRoute: async () => { throw new Error("synthetic route write failure"); },
  });
  const code = await runRuntimeCli(
    ["session", "start", "https://example.com", "--json"],
    h.deps,
  );

  assert.equal(code, 1);
  assert.deepEqual(h.requests.map(({ method, path }) => ({ method, path })), [
    { method: "POST", path: "/sessions" },
    { method: "DELETE", path: "/sessions/bsn_test" },
  ]);
  const result = JSON.parse(h.out());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "route_persistence_failed");
  assert.equal(result.cleanup.ok, true);
  assert.equal(result.session_id, "bsn_test");
  assert.equal(h.err(), "");
});

test("low-disk route persistence failure reports the safe cause and confirmed cleanup", async () => {
  const noSpace = new Error("ENOSPC: no space left on device, open '/private/machine/path'");
  noSpace.code = "ENOSPC";
  const h = harness({
    writeSessionRoute: async () => { throw noSpace; },
  });

  const code = await runRuntimeCli(
    ["session", "start", "https://example.com", "--json"],
    h.deps,
  );

  assert.equal(code, 1);
  const result = JSON.parse(h.out());
  assert.equal(result.error.code, "route_persistence_failed");
  assert.deepEqual(result.error.cause, {
    code: "ENOSPC",
    message: "The filesystem containing Browsey's private runtime state has no free space.",
  });
  assert.equal(result.cleanup.ok, true);
  assert.doesNotMatch(h.out(), /private\/machine\/path/);
});

test("session start surfaces unconfirmed cleanup after route persistence fails", async () => {
  let stopAttempts = 0;
  const h = harness({
    writeSessionRoute: async () => { throw new Error("synthetic route write failure"); },
    requestRuntime: async (request) => {
      h.requests.push(request);
      if (request.method === "POST") {
        return { ok: true, session_id: "bsn_test", provider: "local" };
      }
      stopAttempts += 1;
      return {
        ok: false,
        label: "provider_failed",
        trace_id: `trc_stop_${stopAttempts}`,
        error: { code: "provider_failed", message: "Could not stop session." },
      };
    },
  });
  const code = await runRuntimeCli(["session", "start", "--json"], h.deps);

  assert.equal(code, 1);
  assert.equal(stopAttempts, 2);
  const result = JSON.parse(h.out());
  assert.equal(result.cleanup.ok, false);
  assert.equal(result.cleanup.label, "provider_failed");
  assert.equal(result.cleanup.trace_id, "trc_stop_2");
});

test("page resolves the session route and calls the page-map endpoint", async () => {
  const h = harness();
  const code = await runRuntimeCli(["page", "bsn_test", "--json"], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0], {
    socket_path: "/run/local.sock",
    method: "POST",
    path: "/sessions/bsn_test/page_map",
    body: {},
  });
});

test("session status reads lifecycle state without driving the page", async () => {
  const h = harness({
    requestRuntime: async (request) => {
      h.requests.push(request);
      return {
        session_id: "bsn_test",
        provider: "local",
        lifecycle_state: "active",
        created_at: "2026-07-22T00:00:00.000Z",
        last_activity_at: "2026-07-22T00:00:01.000Z",
        idle_expires_at: "2026-07-22T00:05:01.000Z",
        hard_expires_at: "2026-07-22T00:30:00.000Z",
      };
    },
  });
  const code = await runRuntimeCli(["session", "status", "bsn_test", "--json"], h.deps);

  assert.equal(code, 0);
  assert.equal(h.requests[0].method, "GET");
  assert.equal(h.requests[0].path, "/sessions/bsn_test");
  assert.equal(Object.hasOwn(h.requests[0], "body"), false);
});

test("action accepts an envelope from stdin without echoing it to diagnostics", async () => {
  const input = {
    action: {
      type: "fill",
      target: { role: "textbox", name: "Password" },
      value: "SYNTHETIC_SECRET",
    },
  };
  const h = harness({ readStdin: async () => JSON.stringify(input) });
  const code = await runRuntimeCli(
    ["action", "bsn_test", "--input", "-", "--json"],
    h.deps,
  );

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0].body, input);
  assert.doesNotMatch(h.out() + h.err(), /SYNTHETIC_SECRET/);
});

test("action JSON output preserves a self-correcting validation retry hint", async () => {
  const h = harness({
    requestRuntime: async () => ({
      ok: false,
      operation: "run_action",
      label: "validation_failed",
      retry_hint: "Set postcondition.kind to one of: none | url_changed | page_changed.",
      error: {
        label: "validation_failed",
        message: "postcondition.kind is required. Accepted values: none | url_changed | page_changed.",
      },
    }),
  });
  const code = await runRuntimeCli([
    "action",
    "bsn_test",
    "--input",
    '{"action":{"type":"navigate","url":"https://example.com"},"postcondition":{"type":"page_map"}}',
    "--json",
  ], h.deps);

  assert.equal(code, 1);
  const result = JSON.parse(h.out());
  assert.match(result.error.message, /postcondition\.kind/);
  assert.match(result.retry_hint, /postcondition\.kind/);
});

test("session start stdin carries auth inputs without echoing them", async () => {
  for (const secretInput of [
    { profile_key: "private-profile-reference" },
    { storage_state: "/private/auth-storage-state.json" },
  ]) {
    const secret = Object.values(secretInput)[0];
    const h = harness({
      readStdin: async () => JSON.stringify({
        url: "https://example.com/account",
        ...secretInput,
      }),
    });
    const code = await runRuntimeCli([
      "session",
      "start",
      "--input",
      "-",
      "--json",
    ], h.deps);

    assert.equal(code, 0);
    assert.deepEqual(h.requests[0].body, {
      url: "https://example.com/account",
      ...secretInput,
    });
    assert.doesNotMatch(h.out() + h.err(), new RegExp(secret.replaceAll("/", "\\/")));
  }
});

test("command preserves argv after the separator", async () => {
  const h = harness();
  const code = await runRuntimeCli(
    ["command", "bsn_test", "--json", "--", "scroll", "down", "500"],
    h.deps,
  );

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0].body, { command: ["scroll", "down", "500"] });
  assert.equal(h.requests[0].path, "/sessions/bsn_test/command");
});

test("session stop removes routing only after a confirmed terminal outcome", async () => {
  const h = harness();
  const code = await runRuntimeCli(["session", "stop", "bsn_test", "--json"], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(h.removed, ["bsn_test"]);
});

test("session stop emits one structured JSON failure when route cleanup fails", async () => {
  const h = harness({
    removeSessionRoute: async () => {
      throw new Error("synthetic unlink failure");
    },
  });
  const code = await runRuntimeCli(["session", "stop", "bsn_test", "--json"], h.deps);

  assert.equal(code, 1);
  const result = JSON.parse(h.out());
  assert.equal(result.ok, false);
  assert.equal(result.label, "task_failed");
  assert.equal(result.error.code, "route_cleanup_failed");
  assert.match(result.retry_hint, /session list/i);
  assert.equal(h.out().trim().split("\n{").length, 1, "exactly one JSON document");
});

test("session list returns only the bounded routing summaries", async () => {
  const h = harness();
  const code = await runRuntimeCli(["session", "list", "--json"], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(h.out()), {
    ok: true,
    sessions: [{ session_id: "bsn_test", provider: "local", runtime: "tracked" }],
  });
});

test("a missing route is a structured expired-session domain failure", async () => {
  const h = harness({ readSessionRoute: async () => null });
  const code = await runRuntimeCli(["page", "bsn_missing", "--json"], h.deps);

  assert.equal(code, 1);
  assert.match(JSON.parse(h.out()).error.message, /not tracked/i);
  assert.equal(JSON.parse(h.out()).label, "session_expired");
  assert.equal(JSON.parse(h.out()).error.code, "session_not_found");
  assert.equal(h.err(), "");
  assert.equal(h.requests.length, 0);
});

test("JSON mode returns structured transport failures on stdout", async () => {
  const h = harness({
    requestRuntime: async () => {
      const error = new Error("runtime socket unavailable");
      error.code = "ECONNREFUSED";
      throw error;
    },
  });
  const code = await runRuntimeCli(["page", "bsn_test", "--json"], h.deps);

  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(h.out()), {
    ok: false,
    label: "task_failed",
    trace_id: null,
    retry_hint: null,
    error: { code: "ECONNREFUSED", message: "runtime socket unavailable" },
  });
  assert.equal(h.err(), "");
});

test("runtime 404 reconciles a stale local route", async () => {
  const h = harness({
    requestRuntime: async () => {
      const error = new Error("Session is not tracked by this Browsey server.");
      error.code = "session_not_found";
      error.status_code = 404;
      throw error;
    },
  });
  const code = await runRuntimeCli(["session", "status", "bsn_test", "--json"], h.deps);

  assert.equal(code, 1);
  assert.deepEqual(h.removed, ["bsn_test"]);
  const result = JSON.parse(h.out());
  assert.equal(result.label, "session_expired");
  assert.equal(result.error.code, "session_not_found");
});

test("JSON mode returns structured argument failures on stdout", async () => {
  const h = harness();
  const code = await runRuntimeCli(["session", "wat", "--json"], h.deps);

  assert.equal(code, 2);
  assert.equal(JSON.parse(h.out()).label, "validation_failed");
  assert.equal(JSON.parse(h.out()).error.code, "usage_error");
  assert.equal(h.err(), "");
});

test("session list rejects stray positional arguments", async () => {
  const h = harness();
  const code = await runRuntimeCli(["session", "list", "garbage", "--json"], h.deps);

  assert.equal(code, 2);
  assert.equal(JSON.parse(h.out()).error.code, "usage_error");
  assert.equal(h.requests.length, 0);
});

test("command arguments after the separator do not trigger CLI help", async () => {
  const h = harness();
  const code = await runRuntimeCli(
    ["command", "bsn_test", "--json", "--", "get", "--help"],
    h.deps,
  );

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0].body, { command: ["get", "--help"] });
});

test("screenshot exports only locally indexed images, and never overwrites user files", async (t) => {
  const { persistEvidenceArtifact } = await import("../../src/core/artifacts.mjs");
  const { readFile } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "browsey-copy-"));
  const old = process.env.BROWSEY_ARTIFACT_ROOT;
  process.env.BROWSEY_ARTIFACT_ROOT = root;
  t.after(async () => {
    if (old == null) delete process.env.BROWSEY_ARTIFACT_ROOT;
    else process.env.BROWSEY_ARTIFACT_ROOT = old;
    await rm(root, { recursive: true, force: true });
  });
  const ref = { kind: "screenshot", evidence_id: "evd_local", trace_id: "trc_local", content_type: "image/png" };
  await persistEvidenceArtifact({}, { ...ref, data: Buffer.from("pixels") });
  const h = () => harness({ requestRuntime: async () => ({ ok: true, evidence: { screenshot: ref } }) });
  const output = path.join(root, "export.png");
  const args = ["screenshot", "bsn_test", "--out", output, "--json"];
  const first = h();
  assert.equal(await runRuntimeCli(args, first.deps), 0, first.out());
  assert.equal(JSON.parse(first.out()).evidence.screenshot.local_path, path.join(root, "evidence", "trc_local", "evd_local.screenshot.png"));
  assert.equal(await readFile(output, "utf8"), "pixels");
  await writeFile(output, "keep");
  assert.equal(await runRuntimeCli(args, h().deps), 1);
  assert.equal(await readFile(output, "utf8"), "keep");
  const secret = h();
  assert.equal(await runRuntimeCli(["screenshot", "bsn_test", "--out", path.join(root, "Bearer secret123.png"), "--json"], secret.deps), 0);
  assert.doesNotMatch(secret.out(), /secret123/);
  const { readLocalScreenshot } = await import("../../src/core/artifacts.mjs");
  assert.equal(await readLocalScreenshot({ ...ref, byte_length: 1 }), null);
  const checked = await readLocalScreenshot(ref);
  await persistEvidenceArtifact({}, { ...ref, trace_id: "trc_other", data: Buffer.from("impostor") });
  assert.equal(checked.data.toString(), "pixels");
  assert.equal(await readLocalScreenshot(ref), null);
  ref.trace_id = "trc_missing";
  assert.equal(await runRuntimeCli(["screenshot", "bsn_test", "--out", output + "2"], h().deps), 1);
});

test("command --not-secret says that the typed value may be shown", async () => {
  const h = harness();
  const code = await runRuntimeCli(
    ["command", "bsn_test", "--not-secret", "--json", "--", "fill", "#search", "kiln"],
    h.deps,
  );

  assert.equal(code, 0);
  assert.deepEqual(h.requests[0].body, { command: ["fill", "#search", "kiln"], secret: false });
});
