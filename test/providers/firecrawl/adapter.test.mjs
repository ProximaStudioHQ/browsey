import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../../src/core/labels.mjs";
import { STATUS } from "../../../src/core/statuses.mjs";
import { createFirecrawlAdapter } from "../../../src/providers/firecrawl/adapter.mjs";

const API_KEY = "fc_test_secret";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

function createJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    async json() {
      return body;
    },
  };
}

function createBadJsonResponse(status) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      throw new Error("not json");
    },
  };
}

function createNoContentResponse() {
  return {
    ok: true,
    status: 204,
    async json() {
      throw new Error("no content");
    },
  };
}

function createFetch(responses = []) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? createJsonResponse(200, {});
  };
  fetch.calls = calls;
  return fetch;
}

test("start_session posts to Firecrawl Browser Sandbox with explicit lifecycle fields", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      liveViewUrl: "https://live.firecrawl.test/view",
      interactiveLiveViewUrl: "https://live.firecrawl.test/interactive",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });

  const receipt = await adapter.start_session(
    {
      live_view: true,
      profile_key: "buyer-account",
      metadata: { ignored_by_provider: true },
    },
    { idFactory: ids() },
  );

  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, "https://api.firecrawl.test/v2/browser");
  assert.equal(fetch.calls[0].init.method, "POST");
  assert.deepEqual(fetch.calls[0].init.headers, {
    authorization: "Bearer fc_test_secret",
    "content-type": "application/json",
  });
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), {
    ttl: 600,
    activityTtl: 300,
    streamWebView: true,
    profile: {
      name: "buyer-account",
      saveChanges: true,
    },
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "start_session");
  assert.equal(receipt.session_id, "bsn_fixed1");
  assert.deepEqual(receipt.session, {
    session_id: "bsn_fixed1",
    provider: "firecrawl",
    status: "running",
    current_url: null,
    live_view_url: "https://live.firecrawl.test/interactive",
    capabilities: adapter.capabilities(),
  });
  assertNoProviderSecrets(receipt);
});

test("start_session rejects initial navigation and viewport until command support lands", async () => {
  const fetch = createFetch([]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const initialUrl = await adapter.start_session({ url: "https://example.com/" });
  const viewport = await adapter.start_session({
    viewport: { width: 1440, height: 1024 },
  });

  assert.equal(fetch.calls.length, 0);
  assert.equal(initialUrl.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(viewport.label, LABEL.UNSUPPORTED_CAPABILITY);
  assertNoProviderSecrets(initialUrl);
  assertNoProviderSecrets(viewport);
});

test("start_session can disable live view and profile saveChanges from input", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  await adapter.start_session({
    live_view: false,
    profile_key: "readonly-profile",
    profile_save_changes: false,
  });

  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), {
    ttl: 600,
    activityTtl: 300,
    streamWebView: false,
    profile: {
      name: "readonly-profile",
      saveChanges: false,
    },
  });
});

test("start_session maps non-json HTTP errors by status without leaking bodies", async () => {
  const fetch = createFetch([createBadJsonResponse(401)]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const receipt = await adapter.start_session({});

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.AUTH_REQUIRED);
  assertNoProviderSecrets(receipt);
});

test("stop_session deletes the raw Firecrawl session and returns a provider-neutral stopped receipt", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
    createNoContentResponse(),
  ]);
  const adapter = createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch,
    baseUrl: "https://api.firecrawl.test",
  });
  const start = await adapter.start_session({}, { idFactory: ids() });

  const stopped = await adapter.stop_session(
    { session_id: start.session_id },
    { idFactory: ids() },
  );

  assert.equal(fetch.calls[1].url, "https://api.firecrawl.test/v2/browser/fc_raw_session");
  assert.equal(fetch.calls[1].init.method, "DELETE");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status, STATUS.STOPPED);
  assert.equal(stopped.label, LABEL.TASK_SUCCEEDED);
  assert.equal(stopped.session_id, "bsn_fixed1");
  assertNoProviderSecrets(stopped);
});

test("stop_session is deterministic for already stopped or unknown Browsey sessions", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
      expiresAt: "2026-05-18T12:30:00Z",
    }),
    createJsonResponse(200, { success: true }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });

  await adapter.stop_session({ session_id: start.session_id });
  const alreadyStopped = await adapter.stop_session({ session_id: start.session_id });
  const unknown = await adapter.stop_session({ session_id: "bsn_missing" });

  assert.equal(fetch.calls.length, 2);
  assert.equal(alreadyStopped.ok, true);
  assert.equal(alreadyStopped.status, STATUS.STOPPED);
  assert.equal(alreadyStopped.session_id, start.session_id);
  assert.equal(unknown.ok, true);
  assert.equal(unknown.status, STATUS.STOPPED);
  assert.equal(unknown.session_id, "bsn_missing");
  assertNoProviderSecrets(alreadyStopped);
  assertNoProviderSecrets(unknown);
});

test("session-bound run_prompt and command stubs return unsupported without network calls", async () => {
  const fetch = createFetch([]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

  const prompt = await adapter.run_prompt({ session_id: "bsn_123", prompt: "Click buy" });
  const command = await adapter.run_command({ session_id: "bsn_123", command: "inspect" });
  const pageMap = await adapter.page_map({ session_id: "bsn_123" });

  assert.equal(fetch.calls.length, 0);
  assert.equal(prompt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(command.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(pageMap.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.deepEqual(adapter.capabilities(), {
    session_prompt: false,
    sessionless_prompt: "scrape_interact_optional",
    command: false,
    page_map: false,
  });
  assertNoProviderSecrets(prompt);
  assertNoProviderSecrets(command);
  assertNoProviderSecrets(pageMap);
});

test("start_session maps Firecrawl failures to provider-neutral receipts", async (t) => {
  const cases = [
    [401, { error: "bad key" }, LABEL.AUTH_REQUIRED],
    [403, { error: "forbidden" }, LABEL.AUTH_REQUIRED],
    [402, { error: "credits" }, LABEL.PROVIDER_FAILED],
    [409, { error: "profile in use" }, LABEL.PROVIDER_FAILED],
    [404, { error: "not found" }, LABEL.SESSION_EXPIRED],
    [429, { error: "slow down" }, LABEL.RATE_LIMITED],
    [500, { error: "server exploded" }, LABEL.PROVIDER_FAILED],
  ];

  for (const [status, body, label] of cases) {
    await t.test(`HTTP ${status}`, async () => {
      const fetch = createFetch([createJsonResponse(status, body)]);
      const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });

      const receipt = await adapter.start_session({});

      assert.equal(receipt.ok, false);
      assert.equal(receipt.label, label);
      assertNoProviderSecrets(receipt);
      assert.doesNotMatch(JSON.stringify(receipt), /server exploded|bad key|forbidden|credits|profile in use|slow down/);
    });
  }
});

test("start_session maps timeout and malformed success responses", async () => {
  const abort = new Error("The operation was aborted");
  abort.name = "AbortError";
  const timeoutFetch = createFetch([abort]);
  const malformedFetch = createFetch([createJsonResponse(200, { cdpUrl: "wss://missing-id" })]);
  const nonJsonFetch = createFetch([createBadJsonResponse(200)]);

  const timeoutReceipt = await createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch: timeoutFetch,
  }).start_session({});
  const malformedReceipt = await createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch: malformedFetch,
  }).start_session({});
  const nonJsonReceipt = await createFirecrawlAdapter({
    apiKey: API_KEY,
    fetch: nonJsonFetch,
  }).start_session({});

  assert.equal(timeoutReceipt.label, LABEL.TIMEOUT);
  assert.equal(malformedReceipt.label, LABEL.PROVIDER_FAILED);
  assert.equal(nonJsonReceipt.label, LABEL.PROVIDER_FAILED);
  assertNoProviderSecrets(timeoutReceipt);
  assertNoProviderSecrets(malformedReceipt);
  assertNoProviderSecrets(nonJsonReceipt);
});

test("missing Firecrawl credentials return auth_required without a network call", async () => {
  const previous = process.env.FIRECRAWL_API_KEY;
  delete process.env.FIRECRAWL_API_KEY;
  const fetch = createFetch([]);

  try {
    const receipt = await createFirecrawlAdapter({ fetch }).start_session({});

    assert.equal(fetch.calls.length, 0);
    assert.equal(receipt.ok, false);
    assert.equal(receipt.label, LABEL.AUTH_REQUIRED);
    assertNoProviderSecrets(receipt);
  } finally {
    if (previous === undefined) {
      delete process.env.FIRECRAWL_API_KEY;
    } else {
      process.env.FIRECRAWL_API_KEY = previous;
    }
  }
});

function assertNoProviderSecrets(receipt) {
  const serialized = JSON.stringify(receipt);
  assert.doesNotMatch(serialized, /fc_test_secret/);
  assert.doesNotMatch(serialized, /Bearer /);
  assert.doesNotMatch(serialized, /fc_raw_session/);
  assert.doesNotMatch(serialized, /cdp\.firecrawl/);
  assert.doesNotMatch(serialized, /cdpUrl/);
}
