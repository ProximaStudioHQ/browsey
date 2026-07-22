import assert from "node:assert/strict";
import test from "node:test";

import { createSteelClient, SteelClientError } from "../../../src/providers/steel/index.mjs";

// A fake fetch that records requests and returns a canned response. Mirrors how
// the Firecrawl client tests inject fetch.
function fakeFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return responder(url, init);
  };
  return { fetchImpl, calls };
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => body };
}

test("connectUrl embeds the apiKey and (optionally) the sessionId", () => {
  const client = createSteelClient({ apiKey: "sk_test_123", fetch: async () => jsonResponse({}) });

  const bare = new URL(client.connectUrl());
  assert.equal(bare.protocol, "wss:");
  assert.equal(bare.host, "connect.steel.dev");
  assert.equal(bare.searchParams.get("apiKey"), "sk_test_123");
  assert.equal(bare.searchParams.get("sessionId"), null);

  const scoped = new URL(client.connectUrl("sess_abc"));
  assert.equal(scoped.searchParams.get("apiKey"), "sk_test_123");
  assert.equal(scoped.searchParams.get("sessionId"), "sess_abc");
});

test("createSession POSTs to /v1/sessions with the api-key header and pruned body", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ id: "sess_xyz", status: "running" }));
  const client = createSteelClient({ apiKey: "sk_live_9", fetch: fetchImpl });

  const result = await client.createSession({ useProxy: true, solveCaptcha: undefined });

  assert.equal(result.id, "sess_xyz");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.steel.dev/v1/sessions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["steel-api-key"], "sk_live_9");
  // undefined options are pruned so we never send `solveCaptcha: null`.
  assert.deepEqual(JSON.parse(calls[0].init.body), { useProxy: true });
});

test("createSession accepts id, sessionId, or session_id in the response", async () => {
  for (const [field, value] of [["id", "a"], ["sessionId", "b"], ["session_id", "c"]]) {
    const { fetchImpl } = fakeFetch(() => jsonResponse({ [field]: value }));
    const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });
    assert.equal((await client.createSession()).id, value);
  }
});

test("createSession throws SteelClientError on a non-ok response", async () => {
  const { fetchImpl } = fakeFetch(() => jsonResponse({ error: "nope" }, { ok: false, status: 401 }));
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });
  await assert.rejects(() => client.createSession(), (err) => {
    assert.ok(err instanceof SteelClientError);
    assert.equal(err.status, 401);
    return true;
  });
});

test("createSession throws when the response has no session id", async () => {
  const { fetchImpl } = fakeFetch(() => jsonResponse({ status: "running" }));
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });
  await assert.rejects(() => client.createSession(), (error) => {
    assert.ok(error instanceof SteelClientError);
    assert.equal(error.cleanup_uncertain, true);
    return true;
  });
});

test("createSession marks an in-flight abort as cleanup-uncertain", async () => {
  const fetchImpl = async (_url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });
  const controller = new AbortController();
  const pending = client.createSession({}, { signal: controller.signal });
  controller.abort();

  await assert.rejects(() => pending, (error) => {
    assert.ok(error instanceof SteelClientError);
    assert.equal(error.cleanup_uncertain, true);
    return true;
  });
});

test("releaseSession POSTs to the release endpoint and returns ok", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ message: "released" }));
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });

  const ok = await client.releaseSession("sess_1");
  assert.equal(ok, true);
  assert.equal(calls[0].url, "https://api.steel.dev/v1/sessions/sess_1/release");
  assert.equal(calls[0].init.method, "POST");
});

test("releaseSession rejects non-success responses with a typed status", async () => {
  const { fetchImpl } = fakeFetch(() => jsonResponse({}, { ok: false, status: 503 }));
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });

  await assert.rejects(() => client.releaseSession("sess_1"), (error) => {
    assert.ok(error instanceof SteelClientError);
    assert.equal(error.status, 503);
    assert.match(error.message, /release-session failed/);
    return true;
  });
});

test("releaseSession forwards an external abort signal and makes no request when pre-aborted", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({}));
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => client.releaseSession("sess_1", { signal: controller.signal }),
    (error) => error instanceof SteelClientError && /aborted/.test(error.message),
  );
  assert.equal(calls.length, 0);
});

test("releaseSession external abort settles an in-flight request", async () => {
  let observedSignal = null;
  const fetchImpl = async (_url, init) => {
    observedSignal = init.signal;
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  };
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });
  const controller = new AbortController();
  const pending = client.releaseSession("sess_1", {
    signal: controller.signal,
    timeout_ms: 5000,
  });

  controller.abort();

  await assert.rejects(
    () => pending,
    (error) => error instanceof SteelClientError && /aborted/.test(error.message),
  );
  assert.equal(observedSignal.aborted, true);
});

test("createSession external abort settles an in-flight acquisition", async () => {
  let observedSignal = null;
  const fetchImpl = async (_url, init) => {
    observedSignal = init.signal;
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  };
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl });
  const controller = new AbortController();
  const pending = client.createSession({}, { signal: controller.signal });

  controller.abort();

  await assert.rejects(
    () => pending,
    (error) => error instanceof SteelClientError && /aborted/.test(error.message),
  );
  assert.equal(observedSignal.aborted, true);
});

test("Steel requests have a bounded network timeout", async () => {
  const fetchImpl = async (_url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  const client = createSteelClient({ apiKey: "k", fetch: fetchImpl, requestTimeoutMs: 10 });

  await assert.rejects(
    () => client.createSession(),
    (error) => error instanceof SteelClientError && /timed out after 10ms/.test(error.message),
  );
});

test("createSteelClient requires an apiKey", () => {
  assert.throws(() => createSteelClient({ fetch: async () => jsonResponse({}) }), /apiKey/);
});
