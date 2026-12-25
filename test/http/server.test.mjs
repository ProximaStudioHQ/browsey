import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { writeEvidenceArtifact } from "../../src/core/evidence.mjs";
import { createReceipt } from "../../src/core/receipts.mjs";
import { getSessionLeaseRuntimeContext } from "../../src/core/provider-context.mjs";
import { createHttpServer, drainHttpServer } from "../../src/http/server.mjs";

const API_KEY = "test-secret-key";
const CAPTURE_ID = "bcp_0123456789abcdef";

// A fake BrowseyClient: same method surface as the real one, returning shaped
// receipts without a browser. It records each call's (input, context) so tests
// can assert the :id -> session_id mapping and the brain injection on /prompt.
function createFakeClient(overrides = {}) {
  const calls = [];
  const base = {
    capabilities() {
      return { provider: "fake", command: true, page_map: true, prompt_loop: true };
    },
    async start_session(input, ctx) {
      calls.push({ op: "start_session", input, ctx });
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_fake",
        current_url: input.url ?? null,
      };
    },
    async run_command(input, ctx) {
      calls.push({ op: "run_command", input, ctx });
      return {
        ok: true,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        command: input.command,
        label: "task_succeeded",
        current_url: "https://example.test/after",
      };
    },
    async screenshot(input, ctx) {
      calls.push({ op: "screenshot", input, ctx });
      return {
        ok: true,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        label: "task_succeeded",
        evidence: {
          screenshot: {
            evidence_id: "evd_httpfixture",
            kind: "screenshot",
            content_type: "image/jpeg",
          },
        },
      };
    },
    async run_action(input, ctx) {
      calls.push({ op: "run_action", input, ctx });
      return {
        ok: input.action?.type !== "click" || input.postcondition?.kind !== "none",
        operation: "run_action",
        provider: "fake",
        session_id: input.session_id,
        label: "task_succeeded",
        action: { schema_version: 1, type: input.action?.type ?? null },
      };
    },
    async page_map(input, ctx) {
      calls.push({ op: "page_map", input, ctx });
      return {
        ok: true,
        operation: "page_map",
        provider: "fake",
        session_id: input.session_id,
        page_map: { url: null, elements: [] },
      };
    },
    async run_prompt(input, ctx) {
      calls.push({ op: "run_prompt", input, ctx });
      return {
        ok: true,
        operation: "run_prompt",
        provider: "fake",
        session_id: input.session_id,
        status: "succeeded",
        label: "task_succeeded",
        summary: "did the thing",
        brain_seen: typeof ctx.brain === "function",
        steps: [],
      };
    },
    async run_batch(input, ctx) {
      calls.push({ op: "run_batch", input, ctx });
      return {
        ok: true,
        operation: "run_batch",
        provider: "fake",
        session_id: input.session_id,
        ledger_id: "bld_0123456789abcdef0123456789abcdef",
        label: "task_succeeded",
        summary: { total: 1, confirmed: 1, uncertain: 0 },
      };
    },
    async batch_status(input, ctx) {
      calls.push({ op: "batch_status", input, ctx });
      return {
        ok: true,
        operation: "batch_status",
        provider: "fake",
        label: "task_succeeded",
        ledger: {
          ledger_id: input.ledger_id,
          items: [],
        },
      };
    },
    async stop_session(input, ctx) {
      calls.push({ op: "stop_session", input, ctx });
      return { ok: true, operation: "stop_session", provider: "fake", session_id: input.session_id };
    },
  };
  return { ...base, ...overrides, calls };
}

// Bind on an ephemeral port (0) on loopback and hand back the running server.
async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

// Minimal loopback JSON client (avoids the experimental global fetch warning).
function request(server, { method = "GET", path = "/", headers = {}, body } = {}) {
  const { port } = server.address();
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const finalHeaders = { ...headers };
  if (payload !== undefined) {
    finalHeaders["content-type"] = finalHeaders["content-type"] ?? "application/json";
    finalHeaders["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: finalHeaders }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString("utf8");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, raw, text, json });
      });
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function openRequest(server, { method, path, headers = {}, body }) {
  const { port } = server.address();
  const payload = JSON.stringify(body ?? {});
  const req = http.request({
    host: "127.0.0.1",
    port,
    method,
    path,
    headers: {
      ...headers,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    },
  });
  req.on("error", () => {});
  req.end(payload);
  return req;
}

async function waitFor(check, message = "condition was not reached") {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

const auth = (token = API_KEY) => ({ authorization: `Bearer ${token}` });

// --- construction guards ----------------------------------------------------

test("createHttpServer refuses to construct without an apiKey", () => {
  assert.throws(
    () => createHttpServer({ client: createFakeClient(), log: () => {} }),
    /refuses to start without an apiKey/,
  );
});

test("createHttpServer allows a keyless server when insecure:true", () => {
  const server = createHttpServer({ client: createFakeClient(), insecure: true, log: () => {} });
  assert.equal(typeof server.listen, "function", "returns a node:http server");
});

test("createHttpServer requires a client", () => {
  assert.throws(() => createHttpServer({ apiKey: API_KEY, log: () => {} }), /requires a \{ client \}/);
});

// --- auth --------------------------------------------------------------------

test("401 when the bearer token is missing", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, { method: "GET", path: "/health" });
    assert.equal(res.status, 401);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error.code, "unauthorized");
  } finally {
    await closeServer(server);
  }
});

test("401 when the bearer token is wrong", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, { method: "GET", path: "/health", headers: auth("nope") });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.code, "unauthorized");
  } finally {
    await closeServer(server);
  }
});

test("insecure keyless server serves without a bearer token", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), insecure: true, log: () => {} }));
  try {
    const res = await request(server, { method: "GET", path: "/health" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
  } finally {
    await closeServer(server);
  }
});

// --- routes ------------------------------------------------------------------

test("GET /health returns ok + version", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, { method: "GET", path: "/health", headers: auth() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(typeof res.json.version, "string");
  } finally {
    await closeServer(server);
  }
});

test("GET /health additively identifies a configured managed-runtime provider", async () => {
  const server = await listen(createHttpServer({
    client: createFakeClient(),
    apiKey: API_KEY,
    runtimeProvider: "local",
    runtimeBuildIdentity: "sha256:test-build",
    runtimeConfigurationIdentity: "sha256:test-configuration",
    runtimeOwnerToken: "runtime-owner-test",
    log: () => {},
  }));
  try {
    const res = await request(server, { method: "GET", path: "/health", headers: auth() });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(typeof res.json.version, "string");
    assert.equal(res.json.provider, "local");
    assert.equal(res.json.build_identity, "sha256:test-build");
    assert.equal(res.json.configuration_identity, "sha256:test-configuration");
    assert.equal(res.json.owner_token, "runtime-owner-test");
    assert.equal(res.json.active_session_count, 0);
    assert.equal(res.json.active_operation_count, 0);

    await request(server, { method: "POST", path: "/sessions", headers: auth(), body: {} });
    const active = await request(server, { method: "GET", path: "/health", headers: auth() });
    assert.equal(active.json.active_session_count, 1);
    await request(server, { method: "DELETE", path: "/sessions/bsn_fake", headers: auth() });
  } finally {
    await closeServer(server);
  }
});

test("GET /capabilities returns the client's capabilities", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, { method: "GET", path: "/capabilities", headers: auth() });
    assert.equal(res.status, 200);
    assert.equal(res.json.prompt_loop, true);
    assert.equal(res.json.provider, "fake");
  } finally {
    await closeServer(server);
  }
});

test("start_session -> command -> stop happy path (path :id becomes session_id)", async () => {
  const client = createFakeClient();
  const server = await listen(createHttpServer({ client, apiKey: API_KEY, log: () => {} }));
  try {
    const started = await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: { url: "https://example.test" },
    });
    assert.equal(started.status, 200);
    assert.equal(started.json.session_id, "bsn_fake");

    const sid = started.json.session_id;
    const commanded = await request(server, {
      method: "POST",
      path: `/sessions/${sid}/command`,
      headers: auth(),
      body: { command: ["open", "https://example.test/next"] },
    });
    assert.equal(commanded.status, 200);
    assert.equal(commanded.json.operation, "run_command");
    assert.deepEqual(commanded.json.command, ["open", "https://example.test/next"]);

    const stopped = await request(server, { method: "DELETE", path: `/sessions/${sid}`, headers: auth() });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.operation, "stop_session");

    // The :id from the path was threaded onto every input as session_id.
    const cmdCall = client.calls.find((c) => c.op === "run_command");
    assert.equal(cmdCall.input.session_id, sid);
    const stopCall = client.calls.find((c) => c.op === "stop_session");
    assert.equal(stopCall.input.session_id, sid);
  } finally {
    await closeServer(server);
  }
});

test("POST /sessions applies a bounded per-session lease without passing it to the client input", async () => {
  const client = createFakeClient();
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    idleLeaseMs: 5_000,
    hardLeaseMs: 10_000,
    maxIdleLeaseMs: 20_000,
    maxHardLeaseMs: 30_000,
    reapIntervalMs: 0,
  }));
  try {
    const started = await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: {
        url: "https://example.test",
        lease: { idle_ms: 12_000, hard_ms: 25_000 },
      },
    });
    assert.equal(started.status, 200);
    assert.equal(started.json.ok, true);

    const call = client.calls.find(({ op }) => op === "start_session");
    assert.deepEqual(call.input, { url: "https://example.test" });
    assert.deepEqual(getSessionLeaseRuntimeContext(call.ctx), {
      idle_ms: 12_000,
      hard_ms: 25_000,
    });

    const status = await request(server, {
      method: "GET",
      path: "/sessions/bsn_fake",
      headers: auth(),
    });
    assert.equal(
      Date.parse(status.json.idle_expires_at) - Date.parse(status.json.created_at),
      12_000,
    );
    assert.equal(
      Date.parse(status.json.hard_expires_at) - Date.parse(status.json.created_at),
      25_000,
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /sessions rejects malformed or over-cap leases before browser creation", async () => {
  for (const lease of [
    null,
    { unknown: 5_000 },
    { idle_ms: 999 },
    { idle_ms: 20_001 },
    { hard_ms: 30_001 },
  ]) {
    const client = createFakeClient();
    const server = await listen(createHttpServer({
      client,
      apiKey: API_KEY,
      log: () => {},
      idleLeaseMs: 5_000,
      hardLeaseMs: 10_000,
      maxIdleLeaseMs: 20_000,
      maxHardLeaseMs: 30_000,
      reapIntervalMs: 0,
    }));
    try {
      const response = await request(server, {
        method: "POST",
        path: "/sessions",
        headers: auth(),
        body: { lease },
      });
      assert.equal(response.status, 400);
      assert.equal(response.json.error.code, "invalid_session_lease");
      assert.equal(client.calls.length, 0);
    } finally {
      await closeServer(server);
    }
  }
});

test("POST /sessions/:id/screenshot maps typed options to the SDK", async () => {
  const client = createFakeClient();
  const artifacts = {
    async readEvidenceArtifact() {
      return null;
    },
  };
  const server = await listen(createHttpServer({
    client,
    artifactStore: artifacts,
    apiKey: API_KEY,
    log: () => {},
  }));
  try {
    await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: {},
    });
    const response = await request(server, {
      method: "POST",
      path: "/sessions/bsn_fake/screenshot",
      headers: auth(),
      body: {
        detail: "low",
        format: "jpeg",
        quality: 55,
        annotate: true,
      },
    });

    assert.equal(response.status, 200);
    assert.equal(response.json.evidence.screenshot.ref, "evidence:evd_httpfixture");
    const call = client.calls.find(({ op }) => op === "screenshot");
    assert.deepEqual(call.input, {
      session_id: "bsn_fake",
      detail: "low",
      format: "jpeg",
      quality: 55,
      annotate: true,
    });
    assert.equal(call.ctx.artifact_store, artifacts);
  } finally {
    await closeServer(server);
  }
});

test("batch HTTP routes map path IDs to the SDK and preserve domain receipts", async () => {
  const client = createFakeClient();
  const artifacts = {
    async readEvidenceArtifact() {
      return null;
    },
  };
  const server = await listen(createHttpServer({
    client,
    artifactStore: artifacts,
    apiKey: API_KEY,
    log: () => {},
  }));
  const ledgerId = "bld_0123456789abcdef0123456789abcdef";
  try {
    await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: {},
    });
    const run = await request(server, {
      method: "POST",
      path: "/sessions/bsn_fake/batches",
      headers: auth(),
      body: {
        session_id: "bsn_body_is_ignored",
        plan: { schema_version: 1 },
        timeout_ms: 30_000,
      },
    });
    const status = await request(server, {
      method: "GET",
      path: `/batches/${ledgerId}`,
      headers: auth(),
    });

    assert.equal(run.status, 200);
    assert.equal(run.json.operation, "run_batch");
    assert.equal(status.status, 200);
    assert.equal(status.json.operation, "batch_status");
    const runCall = client.calls.find(({ op }) => op === "run_batch");
    assert.deepEqual(runCall.input, {
      session_id: "bsn_fake",
      plan: { schema_version: 1 },
      timeout_ms: 30_000,
    });
    assert.equal(runCall.ctx.artifact_store, artifacts);
    const statusCall = client.calls.find(({ op }) => op === "batch_status");
    assert.deepEqual(statusCall.input, { ledger_id: ledgerId });
    assert.equal(statusCall.ctx.artifact_store, artifacts);
  } finally {
    await closeServer(server);
  }
});

test("GET /evidence/:id serves only authenticated bounded image bytes", async () => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const oversizedImage = new Uint8Array(20 * 1024 * 1024 + 1);
  const artifacts = {
    async readEvidenceArtifact(id) {
      if (id === "evd_oversized") {
        return {
          evidence_id: id,
          content_type: "image/png",
          data: oversizedImage,
        };
      }
      if (id !== "evd_httpfixture") return null;
      return {
        evidence_id: id,
        content_type: "image/jpeg",
        data: image,
      };
    },
  };
  const server = await listen(createHttpServer({
    client: createFakeClient(),
    artifactStore: artifacts,
    apiKey: API_KEY,
    log: () => {},
  }));
  try {
    const unauthorized = await request(server, {
      path: "/evidence/evd_httpfixture",
    });
    assert.equal(unauthorized.status, 401);

    const response = await request(server, {
      path: "/evidence/evd_httpfixture",
      headers: auth(),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.raw, image);
    assert.equal(response.headers["content-type"], "image/jpeg");
    assert.equal(response.headers["content-length"], String(image.byteLength));
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");

    for (const id of ["evd_missing", "evd_oversized", "..%2Fsecret"]) {
      const missing = await request(server, {
        path: `/evidence/${id}`,
        headers: auth(),
      });
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error.code, "not_found");
      assert.equal(missing.json.error.message, "Evidence was not found.");
    }
  } finally {
    await closeServer(server);
  }
});

test("screenshot evidence written during an HTTP call is retrievable by its opaque ID", async () => {
  const records = new Map();
  const artifacts = {
    async writeEvidenceArtifact(artifact) {
      records.set(artifact.evidence_id, artifact);
      return { kind: "memory", evidence_id: artifact.evidence_id };
    },
    async readEvidenceArtifact(id) {
      const artifact = records.get(id);
      return artifact
        ? {
            evidence_id: id,
            content_type: artifact.content_type,
            data: artifact.data,
          }
        : null;
    },
  };
  const client = createFakeClient({
    async screenshot(input, ctx) {
      this.calls.push({ op: "screenshot", input, ctx });
      const evidence = await writeEvidenceArtifact(ctx, {
        evidence_id: "evd_roundtrip",
        kind: "screenshot",
        name: "screenshot",
        session_id: input.session_id,
        content_type: "image/png",
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      });
      return {
        ok: true,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        evidence: { screenshot: evidence },
      };
    },
  });
  const server = await listen(createHttpServer({
    client,
    artifactStore: artifacts,
    apiKey: API_KEY,
    log: () => {},
  }));
  try {
    await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: {},
    });
    const shot = await request(server, {
      method: "POST",
      path: "/sessions/bsn_fake/screenshot",
      headers: auth(),
      body: {},
    });
    assert.equal(shot.status, 200);
    assert.equal(shot.json.evidence.screenshot.ref, "evidence:evd_roundtrip");

    const image = await request(server, {
      path: "/evidence/evd_roundtrip",
      headers: auth(),
    });
    assert.equal(image.status, 200);
    assert.deepEqual(image.raw, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  } finally {
    await closeServer(server);
  }
});

test("the capture header reaches every browser client call as context only", async () => {
  const client = createFakeClient();
  const brain = async () => ({ action: "done", summary: "" });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    brain,
    log: () => {},
    reapIntervalMs: 0,
  }));
  const headers = {
    ...auth(),
    "x-browsey-capture-id": CAPTURE_ID,
  };
  try {
    await request(server, {
      method: "POST",
      path: "/sessions",
      headers,
      body: { url: "https://example.test" },
    });
    await request(server, {
      method: "POST",
      path: "/sessions/bsn_fake/command",
      headers,
      body: { command: ["get", "url"] },
    });
    await request(server, {
      method: "POST",
      path: "/sessions/bsn_fake/action",
      headers,
      body: { action: { type: "navigate", url: "https://example.test/next" } },
    });
    await request(server, {
      method: "POST",
      path: "/sessions/bsn_fake/page_map",
      headers,
      body: {},
    });
    await request(server, {
      method: "POST",
      path: "/sessions/bsn_fake/prompt",
      headers,
      body: { goal: "inspect the page" },
    });
    await request(server, {
      method: "DELETE",
      path: "/sessions/bsn_fake",
      headers,
    });

    const browserCalls = client.calls.filter(({ op }) => [
      "start_session",
      "run_command",
      "run_action",
      "page_map",
      "run_prompt",
      "stop_session",
    ].includes(op));
    assert.deepEqual(
      browserCalls.map(({ op }) => op),
      [
        "start_session",
        "run_command",
        "run_action",
        "page_map",
        "run_prompt",
        "stop_session",
      ],
    );
    for (const call of browserCalls) {
      assert.equal(call.ctx.capture_id, CAPTURE_ID, call.op);
      assert.equal(
        Object.hasOwn(call.input, "capture_id"),
        false,
        `${call.op} input must stay provider-neutral`,
      );
    }
  } finally {
    await closeServer(server);
  }
});

test("an invalid capture header is rejected before the request body is parsed", async () => {
  const client = createFakeClient();
  const server = await listen(createHttpServer({ client, apiKey: API_KEY, log: () => {} }));
  try {
    const response = await request(server, {
      method: "POST",
      path: "/sessions",
      headers: {
        ...auth(),
        "x-browsey-capture-id": "../escape",
        "content-type": "application/json",
      },
      body: "{ not valid json",
    });

    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, "invalid_capture_id");
    assert.equal(client.calls.length, 0);
  } finally {
    await closeServer(server);
  }
});

test("nested capture failures preserve HTTP session ownership and cleanup truth", async () => {
  const client = createFakeClient({
    async start_session(input, ctx) {
      this.calls.push({ op: "start_session", input, ctx });
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_capture_failed",
        capture: {
          ok: false,
          label: "capture_failed",
          capture_id: CAPTURE_ID,
          phase: "complete",
        },
      };
    },
    async stop_session(input, ctx) {
      this.calls.push({ op: "stop_session", input, ctx });
      return {
        ok: true,
        operation: "stop_session",
        provider: "fake",
        session_id: input.session_id,
        capture: {
          ok: false,
          label: "capture_failed",
          capture_id: CAPTURE_ID,
          phase: "complete",
        },
      };
    },
  });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));
  const headers = { ...auth(), "x-browsey-capture-id": CAPTURE_ID };
  try {
    const started = await request(server, {
      method: "POST",
      path: "/sessions",
      headers,
      body: {},
    });
    assert.equal(started.json.ok, true);
    assert.equal(started.json.capture.ok, false);

    const tracked = await request(server, {
      method: "GET",
      path: "/sessions/bsn_capture_failed",
      headers: auth(),
    });
    assert.equal(tracked.status, 200);
    assert.equal(tracked.json.lifecycle_state, "active");

    const stopped = await request(server, {
      method: "DELETE",
      path: "/sessions/bsn_capture_failed",
      headers,
    });
    assert.equal(stopped.json.ok, true);
    assert.equal(stopped.json.capture.ok, false);

    const gone = await request(server, {
      method: "GET",
      path: "/sessions/bsn_capture_failed",
      headers: auth(),
    });
    assert.equal(gone.status, 404);
  } finally {
    await closeServer(server);
  }
});

test("drainHttpServer stops only successfully started sessions and closes the listener", async () => {
  let next = 0;
  const client = createFakeClient({
    async start_session(input, ctx) {
      this.calls.push({ op: "start_session", input, ctx });
      next += 1;
      return next === 1
        ? { ok: false, operation: "start_session", provider: "fake", session_id: "bsn_failed" }
        : { ok: true, operation: "start_session", provider: "fake", session_id: "bsn_owned" };
    },
  });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));

  await request(server, { method: "POST", path: "/sessions", headers: auth(), body: {} });
  await request(server, { method: "POST", path: "/sessions", headers: auth(), body: {} });
  const result = await drainHttpServer(server, { timeout_ms: 200, reason: "test_shutdown" });

  assert.equal(result.ok, true);
  assert.equal(server.listening, false);
  const stops = client.calls.filter((call) => call.op === "stop_session");
  assert.deepEqual(stops.map((call) => call.input.session_id), ["bsn_owned"]);
  assert.equal(stops[0].input.reason, "test_shutdown");
});

test("client disconnect aborts its in-flight browser operation", async () => {
  let commandSignal;
  let commandSettled = false;
  const client = createFakeClient({
    async run_command(input, ctx) {
      this.calls.push({ op: "run_command", input, ctx });
      commandSignal = ctx.signal;
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
      commandSettled = true;
      return { ok: false, operation: "run_command", session_id: input.session_id };
    },
  });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));
  await request(server, { method: "POST", path: "/sessions", headers: auth(), body: {} });

  const req = openRequest(server, {
    method: "POST",
    path: "/sessions/bsn_fake/command",
    headers: auth(),
    body: { command: ["click", "@e1"] },
  });
  await waitFor(() => commandSignal);
  req.destroy();
  await waitFor(() => commandSettled);

  assert.equal(commandSignal.aborted, true);
  await drainHttpServer(server, { timeout_ms: 200 });
});

test("a start that succeeds after caller disconnect is routed before bounded cleanup", async () => {
  let startSignal;
  let releaseStart;
  const startGate = new Promise((resolve) => { releaseStart = resolve; });
  const routes = [];
  const released = [];
  const client = createFakeClient({
    async start_session(input, ctx) {
      this.calls.push({ op: "start_session", input, ctx });
      startSignal = ctx.signal;
      await startGate;
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_late_caller",
      };
    },
  });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
    onSessionOwned: async (receipt) => routes.push(receipt.session_id),
    onSessionReleased: async (sessionId) => released.push(sessionId),
  }));

  const req = openRequest(server, {
    method: "POST",
    path: "/sessions",
    headers: auth(),
    body: {},
  });
  await waitFor(() => startSignal);
  req.destroy();
  await waitFor(() => startSignal.aborted);
  releaseStart();
  await waitFor(() => client.calls.some((call) => call.op === "stop_session"));
  await waitFor(() => released.length === 1);

  assert.deepEqual(routes, ["bsn_late_caller"]);
  assert.equal(client.calls.find((call) => call.op === "stop_session").input.reason, "caller_disconnected");
  assert.deepEqual(released, ["bsn_late_caller"]);
  await drainHttpServer(server, { timeout_ms: 200 });
});

test("a managed start is registered before its external route becomes observable", async () => {
  let publishEntered = false;
  let releasePublish;
  const publishGate = new Promise((resolve) => { releasePublish = resolve; });
  const server = await listen(createHttpServer({
    client: createFakeClient(),
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
    onSessionOwned: async () => {
      publishEntered = true;
      await publishGate;
    },
  }));

  const starting = request(server, {
    method: "POST",
    path: "/sessions",
    headers: auth(),
    body: {},
  });
  await waitFor(() => publishEntered);
  const listed = await request(server, {
    method: "GET",
    path: "/sessions",
    headers: auth(),
  });

  assert.deepEqual(listed.json.sessions.map((session) => session.session_id), ["bsn_fake"]);
  releasePublish();
  const started = await starting;
  assert.equal(started.json.ok, true);
  await drainHttpServer(server, { timeout_ms: 200 });
});

test("failed daemon session-route persistence cleans up and reports the safe cause", async () => {
  const noSpace = new Error("private path must not escape");
  noSpace.code = "route_persistence_failed";
  noSpace.cause_code = "ENOSPC";
  noSpace.public_message = "The filesystem containing Browsey's private runtime state has no free space.";
  const client = createFakeClient();
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
    onSessionOwned: async () => { throw noSpace; },
  }));
  try {
    const response = await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: {},
    });

    assert.equal(response.status, 200);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.error.code, "route_persistence_failed");
    assert.deepEqual(response.json.error.cause, {
      code: "ENOSPC",
      message: "The filesystem containing Browsey's private runtime state has no free space.",
    });
    assert.equal(response.json.cleanup.ok, true);
    assert.doesNotMatch(response.text, /private path/);
  } finally {
    await drainHttpServer(server, { timeout_ms: 200 });
  }
});

test("drain aborts a pending start before closing the listener", async () => {
  let startSignal;
  let startSettled = false;
  const client = createFakeClient({
    async start_session(input, ctx) {
      this.calls.push({ op: "start_session", input, ctx });
      startSignal = ctx.signal;
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
      startSettled = true;
      return { ok: false, operation: "start_session", provider: "fake" };
    },
  });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));

  const pending = request(server, {
    method: "POST",
    path: "/sessions",
    headers: auth(),
    body: {},
  });
  await waitFor(() => startSignal);
  const result = await drainHttpServer(server, { timeout_ms: 200 });
  await pending;

  assert.equal(startSignal.aborted, true);
  assert.equal(startSettled, true);
  assert.equal(result.ok, true);
});

test("a start that succeeds after drain cancellation is adopted and stopped once", async () => {
  let startSignal;
  const client = createFakeClient({
    async start_session(input, ctx) {
      this.calls.push({ op: "start_session", input, ctx });
      startSignal = ctx.signal;
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_late",
      };
    },
  });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));

  const pending = request(server, {
    method: "POST",
    path: "/sessions",
    headers: auth(),
    body: {},
  });
  await waitFor(() => startSignal);
  const result = await drainHttpServer(server, { timeout_ms: 200 });
  await pending;

  const stops = client.calls.filter((call) => call.op === "stop_session");
  assert.equal(result.ok, true);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].input.session_id, "bsn_late");
  assert.equal(stops[0].input.reason, "server_draining");
});

test("a cancelled start never claims release when cleanup is unconfirmed", async () => {
  let startSignal;
  const client = createFakeClient({
    async start_session(input, ctx) {
      this.calls.push({ op: "start_session", input, ctx });
      startSignal = ctx.signal;
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve, { once: true }));
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_late_uncertain",
      };
    },
    async stop_session(input, ctx) {
      this.calls.push({ op: "stop_session", input, ctx });
      return {
        ok: false,
        operation: "stop_session",
        provider: "fake",
        session_id: input.session_id,
        label: "provider_failed",
      };
    },
  });
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));

  const pending = request(server, {
    method: "POST",
    path: "/sessions",
    headers: auth(),
    body: {},
  });
  await waitFor(() => startSignal);
  const draining = drainHttpServer(server, { timeout_ms: 200 });
  const response = await pending;
  const drainResult = await draining;

  assert.equal(drainResult.ok, false);
  assert.equal(response.json.label, "cleanup_failed");
  assert.equal(response.json.cleanup.ok, false);
  assert.match(response.json.error.message, /cleanup was not confirmed/);
  assert.match(response.json.error.message, /retained ownership/);
  assert.doesNotMatch(response.json.error.message, /was released/);
});

test("an explicit DELETE untracks the session so drain never stops it twice", async () => {
  const client = createFakeClient();
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));

  const started = await request(server, {
    method: "POST",
    path: "/sessions",
    headers: auth(),
    body: {},
  });
  await request(server, {
    method: "DELETE",
    path: `/sessions/${started.json.session_id}`,
    headers: auth(),
  });
  const result = await drainHttpServer(server, { timeout_ms: 200 });

  assert.equal(result.ok, true);
  assert.equal(client.calls.filter((call) => call.op === "stop_session").length, 1);
});

test("authenticated session status and list are registry reads, not page observations", async () => {
  const client = createFakeClient();
  const server = await listen(createHttpServer({
    client,
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));
  try {
    const started = await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: {},
    });
    const status = await request(server, {
      method: "GET",
      path: `/sessions/${started.json.session_id}`,
      headers: auth(),
    });
    const list = await request(server, {
      method: "GET",
      path: "/sessions",
      headers: auth(),
    });

    assert.equal(status.status, 200);
    assert.equal(status.json.session_id, started.json.session_id);
    assert.equal(status.json.provider, "fake");
    assert.equal(status.json.lifecycle_state, "active");
    assert.equal(typeof status.json.created_at, "string");
    assert.deepEqual(list.json, { ok: true, sessions: [status.json] });
    assert.equal(client.calls.filter((call) => call.op === "page_map").length, 0);
  } finally {
    await drainHttpServer(server, { timeout_ms: 200 });
  }
});

test("GET /sessions/:id returns a structured 404 for an unknown session", async () => {
  const server = await listen(createHttpServer({
    client: createFakeClient(),
    apiKey: API_KEY,
    log: () => {},
    reapIntervalMs: 0,
  }));
  try {
    const response = await request(server, {
      method: "GET",
      path: "/sessions/bsn_missing",
      headers: auth(),
    });
    assert.equal(response.status, 404);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.error.code, "session_not_found");
  } finally {
    await drainHttpServer(server, { timeout_ms: 200 });
  }
});

test("POST /sessions/:id/page_map returns the page_map receipt", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, { method: "POST", path: "/sessions/bsn_x/page_map", headers: auth(), body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.json.operation, "page_map");
    assert.equal(res.json.session_id, "bsn_x");
  } finally {
    await closeServer(server);
  }
});

test("POST /sessions/:id/action uses the path session and returns domain outcomes as HTTP 200", async () => {
  const client = createFakeClient();
  const server = await listen(createHttpServer({ client, apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, {
      method: "POST",
      path: "/sessions/bsn_path/action",
      headers: auth(),
      body: {
        session_id: "bsn_body",
        action: { type: "click", target: { role: "button", name: "Save" } },
        postcondition: { kind: "none" },
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.operation, "run_action");
    assert.equal(res.json.ok, false, "domain failure remains an HTTP success");
    const call = client.calls.find((entry) => entry.op === "run_action");
    assert.equal(call.input.session_id, "bsn_path");
  } finally {
    await closeServer(server);
  }
});

test("HTTP callers can say that a typed value is not a secret", async () => {
  const client = createFakeClient();
  const server = await listen(createHttpServer({ client, apiKey: API_KEY, log: () => {} }));
  const action = { type: "fill", target: { role: "textbox", name: "Search" }, value: "kiln", secret: false };
  try {
    await request(server, {
      method: "POST",
      path: "/sessions/bsn_path/command",
      headers: auth(),
      body: { command: ["fill", "#search", "kiln"], secret: false },
    });
    await request(server, {
      method: "POST",
      path: "/sessions/bsn_path/action",
      headers: auth(),
      body: { action },
    });

    assert.equal(client.calls.find((entry) => entry.op === "run_command").input.secret, false);
    assert.deepEqual(client.calls.find((entry) => entry.op === "run_action").input.action, action);
  } finally {
    await closeServer(server);
  }
});

test("the real action HTTP path returns a self-correcting postcondition kind diagnostic", async () => {
  const never = async () => {
    throw new Error("validation should fail before provider dispatch");
  };
  const adapter = {
    name: "fake",
    capabilities() {
      return {
        schema_version: 1,
        provider: "fake",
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
    start_session: never,
    run_prompt: never,
    run_command: never,
    page_map: never,
    stop_session: never,
  };
  const client = createBrowsey({ adapter });
  const server = await listen(createHttpServer({ client, apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, {
      method: "POST",
      path: "/sessions/bsn_path/action",
      headers: auth(),
      body: {
        action: { type: "navigate", url: "https://example.com" },
        postcondition: { type: "page_map" },
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.label, "validation_failed");
    assert.match(res.json.error.message, /postcondition\.kind/);
    assert.match(res.json.error.message, /none.*url_contains.*page_changed/);
    assert.match(res.json.retry_hint, /postcondition\.kind/);
  } finally {
    await closeServer(server);
  }
});

test("the real action HTTP path recursively omits typed values and provider internals", async () => {
  const secret = "http-private-fill-value";
  let observedValue = "";
  const adapter = {
    name: "fake",
    capabilities() {
      return {
        schema_version: 1,
        provider: "fake",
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
    async start_session() { return { ok: true }; },
    async run_prompt() { return { ok: false }; },
    async page_map() { return { ok: true, page_map: { elements: [] } }; },
    async stop_session() { return { ok: true }; },
    async observe_action_state() {
      return {
        ok: true,
        state: {
          url: "https://example.test/form",
          url_observed: true,
          text: "Email",
          text_observed: true,
          text_truncated: false,
          content: [],
          content_complete: true,
          elements: [{
            ref: "e1",
            role: "textbox",
            label: "Email",
            text: "Email",
            value: observedValue,
            visible: true,
            enabled: true,
            checked: null,
            observed: { visible: true, enabled: true, checked: false, value: true },
          }],
          enumeration_complete: true,
        },
      };
    },
    async run_command(input, context) {
      const [verb, field, third] = input.command;
      if (verb === "is") {
        return createReceipt({
          operation: "run_command",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
          output: { stdout: String(field !== "checked") },
        }, context);
      }
      if (verb === "fill") observedValue = third;
      const stdout = verb === "get" ? `${observedValue}\n` : secret;
      return createReceipt(
        {
          ok: true,
          operation: "run_command",
          session_id: input.session_id,
          provider: "fake",
          output: {
            stdout,
            providerResponse: { value: secret, cdpUrl: `wss://${secret}` },
          },
          raw_provider: { session: secret },
        },
        context,
      );
    },
  };
  const client = createBrowsey({ adapter });
  const server = await listen(createHttpServer({ client, apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, {
      method: "POST",
      path: "/sessions/path-session/action",
      headers: auth(),
      body: {
        session_id: "body-session",
        action: {
          type: "fill",
          target: { role: "textbox", name: "Email" },
          value: secret,
        },
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.session_id, "path-session");
    assert.equal(res.json.action.proof.passed, true);
    assert.doesNotMatch(
      JSON.stringify(res.json),
      /http-private-fill-value|providerResponse|raw_provider|cdpUrl/,
    );
  } finally {
    await closeServer(server);
  }
});

test("POST /sessions/:id/prompt passes the configured brain and returns the run_prompt receipt", async () => {
  const brain = async () => ({ action: "done", summary: "" });
  const client = createFakeClient();
  const server = await listen(createHttpServer({ client, apiKey: API_KEY, brain, log: () => {} }));
  try {
    const res = await request(server, {
      method: "POST",
      path: "/sessions/bsn_x/prompt",
      headers: auth(),
      body: { goal: "buy milk", max_steps: 5 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.operation, "run_prompt");
    assert.equal(res.json.brain_seen, true, "the server's brain reached the call context");

    const promptCall = client.calls.find((c) => c.op === "run_prompt");
    assert.equal(promptCall.input.session_id, "bsn_x");
    assert.equal(promptCall.input.goal, "buy milk");
    assert.equal(typeof promptCall.ctx.brain, "function");
  } finally {
    await closeServer(server);
  }
});

// --- errors ------------------------------------------------------------------

test("404 on an unknown route", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, { method: "GET", path: "/nope", headers: auth() });
    assert.equal(res.status, 404);
    assert.equal(res.json.error.code, "not_found");
  } finally {
    await closeServer(server);
  }
});

test("405 on a known path with the wrong method", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, { method: "PATCH", path: "/sessions", headers: auth() });
    assert.equal(res.status, 405);
    assert.equal(res.json.error.code, "method_not_allowed");
  } finally {
    await closeServer(server);
  }
});

test("400 on a malformed JSON body", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    const res = await request(server, {
      method: "POST",
      path: "/sessions",
      headers: { ...auth(), "content-type": "application/json" },
      body: "{ not valid json",
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "malformed_body");
  } finally {
    await closeServer(server);
  }
});

test("413 when the request body exceeds the size limit (body_too_large)", async () => {
  const server = await listen(createHttpServer({ client: createFakeClient(), apiKey: API_KEY, log: () => {} }));
  try {
    // A valid-JSON body larger than the 1 MiB cap: the oversized content-length is
    // rejected before the body is buffered, so the router never reaches start_session.
    const oversized = { pad: "x".repeat(1024 * 1024 + 1024) };
    const tooBig = await request(server, { method: "POST", path: "/sessions", headers: auth(), body: oversized });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.error.code, "body_too_large");

    // A normal small body on the same route still succeeds (the cap is a ceiling,
    // not a floor).
    const small = await request(server, {
      method: "POST",
      path: "/sessions",
      headers: auth(),
      body: { url: "https://example.test" },
    });
    assert.equal(small.status, 200);
    assert.equal(small.json.session_id, "bsn_fake");
  } finally {
    await closeServer(server);
  }
});
