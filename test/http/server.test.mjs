import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createReceipt } from "../../src/core/receipts.mjs";
import { createHttpServer } from "../../src/http/server.mjs";

const API_KEY = "test-secret-key";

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
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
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
    const res = await request(server, { method: "GET", path: "/sessions", headers: auth() });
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
