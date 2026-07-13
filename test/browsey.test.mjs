import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createBrowsey } from "browsey";
import {
  LABEL,
  createChallengeReceipt,
  createReceipt,
  traceFilePath,
} from "browsey/core";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

function createFakeAdapter() {
  const calls = [];
  const adapter = {
    name: "fake",
    calls,
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input) {
      calls.push(["start_session", input]);
      return { ok: true, operation: "start_session", input };
    },
    async run_prompt(input) {
      calls.push(["run_prompt", input]);
      return { ok: true, operation: "run_prompt", input };
    },
    async run_command(input) {
      calls.push(["run_command", input]);
      return { ok: true, operation: "run_command", input };
    },
    async page_map(input) {
      calls.push(["page_map", input]);
      return { ok: true, operation: "page_map", input };
    },
    async stop_session(input) {
      calls.push(["stop_session", input]);
      return { ok: true, operation: "stop_session", input };
    },
  };
  return adapter;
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

function createFetch(responses = []) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return responses.shift() ?? createJsonResponse(200, {});
  };
  fetch.calls = calls;
  return fetch;
}

function createReceiptAdapter() {
  const calls = [];
  const adapter = {
    name: "fake",
    calls,
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input, context) {
      calls.push(["start_session", input]);
      return createReceipt(
        {
          operation: "start_session",
          ok: true,
          session_id: "bsn_1",
          provider: "fake",
        },
        context,
      );
    },
    async run_prompt(input, context) {
      calls.push(["run_prompt", input]);
      return createReceipt(
        {
          operation: "run_prompt",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
        },
        context,
      );
    },
    async run_command(input, context) {
      calls.push(["run_command", input]);
      return createReceipt(
        {
          operation: "run_command",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
        },
        context,
      );
    },
    async page_map(input, context) {
      calls.push(["page_map", input]);
      return createReceipt(
        {
          operation: "page_map",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
          page_map: { source: "fake", elements: [] },
        },
        context,
      );
    },
    async stop_session(input, context) {
      calls.push(["stop_session", input]);
      return createReceipt(
        {
          operation: "stop_session",
          ok: true,
          session_id: input.session_id,
          provider: "fake",
        },
        context,
      );
    },
  };
  return adapter;
}

async function tempArtifactRoot() {
  return mkdtemp(path.join(tmpdir(), "browsey-test-"));
}

async function readTraceEvents(root, traceId) {
  const content = await readFile(traceFilePath({ artifact_root: root }, traceId), "utf8");
  return content.trim().split("\n").map((line) => JSON.parse(line));
}

test("createBrowsey exposes a stable provider-backed operation surface", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const context = { artifact_root: await tempArtifactRoot() };

  assert.deepEqual(browsey.capabilities(), { provider: "fake" });

  await browsey.start_session(
    { live_view: false, metadata: { task: "smoke" } },
    context,
  );
  await browsey.run_prompt({
    session_id: "bsn_1",
    prompt: "Summarize this page",
  }, context);
  await browsey.run_command({
    session_id: "bsn_1",
    command: ["click", "@e1"],
  }, context);
  await browsey.stop_session({ session_id: "bsn_1" }, context);

  assert.deepEqual(adapter.calls, [
    [
      "start_session",
      {
        provider: "fake",
        url: null,
        profile_key: null,
        storage_state: null,
        viewport: null,
        live_view: false,
        timeout_ms: 60000,
        metadata: { task: "smoke" },
      },
    ],
    [
      "run_prompt",
      {
        session_id: "bsn_1",
        prompt: "Summarize this page",
        url: null,
        max_steps: 10,
        timeout_ms: 120000,
        evidence: {},
        metadata: {},
      },
    ],
    [
      "run_command",
      {
        session_id: "bsn_1",
        command: ["click", "@e1"],
        postcondition: { kind: "none" },
        timeout_ms: 30000,
        metadata: {},
      },
    ],
    [
      "stop_session",
      {
        session_id: "bsn_1",
        reason: "done",
        timeout_ms: 30000,
      },
    ],
  ]);
});

test("createBrowsey default Firecrawl start_session does not request viewport", async () => {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      liveViewUrl: "https://live.firecrawl.test/view",
    }),
  ]);
  const browsey = createBrowsey({
    firecrawl: {
      apiKey: "fc_test_secret",
      fetch,
      baseUrl: "https://api.firecrawl.test",
    },
  });

  const receipt = await browsey.start_session({}, { trace: false, idFactory: ids() });

  assert.equal(receipt.ok, true);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), {
    ttl: 600,
    activityTtl: 300,
    streamWebView: true,
  });
});

test("createBrowsey requires the full provider adapter contract", () => {
  assert.throws(
    () => createBrowsey({ adapter: { name: "incomplete", capabilities() {} } }),
    /Provider adapter is missing method: start_session/,
  );
});

test("createBrowsey requires provider adapters to name themselves", () => {
  assert.throws(
    () => createBrowsey({ adapter: { capabilities() {} } }),
    /Provider adapter is missing name/,
  );
});

test("createBrowsey validates public input before provider calls", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = await tempArtifactRoot();

  const receipt = await browsey.run_command(null, {
    artifact_root: artifactRoot,
    idFactory: ids(),
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.operation, "run_command");
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(receipt.action_id, "act_fixed1");
  assert.deepEqual(adapter.calls, []);

  const events = await readTraceEvents(artifactRoot, receipt.trace_id);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "command.end");
  assert.equal(events[0].label, LABEL.VALIDATION_FAILED);
});

test("createBrowsey rejects unsupported public providers before provider calls", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const context = { artifact_root: await tempArtifactRoot() };

  const receipt = await browsey.start_session({ provider: "steel" }, context);

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.match(receipt.error.message, /Only fake is supported/);
  assert.deepEqual(adapter.calls, []);
});

test("run_command page_map routes through the page_map helper after normalization", async () => {
  const adapter = createFakeAdapter();
  const browsey = createBrowsey({ adapter });
  const context = { artifact_root: await tempArtifactRoot() };

  const receipt = await browsey.run_command({
    session_id: "bsn_1",
    command: ["page_map"],
    max_elements: 2,
    include_selectors: false,
  }, context);

  assert.equal(receipt.ok, true);
  assert.equal(receipt.operation, "page_map");
  assert.deepEqual(adapter.calls, [
    [
      "page_map",
      {
        session_id: "bsn_1",
        scope: "viewport",
        include_bounds: true,
        include_selectors: false,
        max_elements: 2,
        timeout_ms: 15000,
      },
    ],
  ]);
});

test("package exports expose Browsey's public entrypoints", async () => {
  const root = await import("browsey");
  const core = await import("browsey/core");
  const providers = await import("browsey/providers");

  assert.equal(typeof root.createBrowsey, "function");
  assert.equal(typeof core.createFileArtifactStore, "function");
  assert.equal(typeof core.evaluatePostcondition, "function");
  assert.equal(typeof core.writeEvidenceArtifact, "function");
  assert.equal(typeof core.validateRunCommandInput, "function");
  assert.equal(typeof providers.assertProviderAdapter, "function");
  assert.equal(typeof providers.firecrawl.createFirecrawlAdapter, "function");
});

test("createBrowsey strips raw provider objects from adapter receipts", async () => {
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) =>
    createReceipt(
      {
        operation: "run_command",
        ok: true,
        session_id: input.session_id,
        provider: "fake",
        output: {
          stdout: "done",
          providerResponse: {
            id: "fc_raw_session",
            cdpUrl: "wss://cdp.firecrawl.test/raw",
          },
        },
        session: {
          session_id: input.session_id,
          provider: "fake",
          status: "running",
          live_view_url: "https://safe.example/view",
          providerSession: {
            id: "fc_raw_session",
            interactiveLiveViewUrl: "https://live.firecrawl.test/interactive",
          },
        },
        raw_provider: {
          id: "fc_raw_session",
          cdpUrl: "wss://cdp.firecrawl.test/raw",
        },
      },
      context,
    );
  const browsey = createBrowsey({ adapter });

  const receipt = await browsey.run_command(
    { session_id: "bsn_1", command: ["snapshot"] },
    { artifact_root: await tempArtifactRoot() },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.raw_provider, undefined);
  assert.equal(receipt.output.providerResponse, undefined);
  assert.equal(receipt.session.providerSession, undefined);
  assert.equal(receipt.session.live_view_url, "https://safe.example/view");
  assert.doesNotMatch(
    JSON.stringify(receipt),
    /fc_raw_session|cdp\.firecrawl|live\.firecrawl\.test/,
  );
});

test("createBrowsey records command traces under the artifact root", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = await tempArtifactRoot();

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["fill", "@e3", "email@example.com"],
      metadata: {
        access_token: "access-token-secret",
        firecrawl_api_key: "fc_test_secret",
        note: "Bearer abc123 plus fc-live-secret",
      },
    },
    {
      artifact_root: artifactRoot,
      idFactory: ids(),
      now: () => "2026-05-18T18:30:00.000Z",
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action_id, "act_fixed1");
  assert.equal(receipt.trace_id, "trc_fixed2");

  const events = await readTraceEvents(artifactRoot, receipt.trace_id);
  assert.deepEqual(
    events.map((event) => event.type),
    ["command.start", "command.end"],
  );
  assert.equal(events[0].timestamp, "2026-05-18T18:30:00.000Z");
  assert.equal(events[0].operation, "run_command");
  assert.equal(events[0].trace_id, receipt.trace_id);
  assert.equal(events[0].action_id, receipt.action_id);
  assert.deepEqual(events[0].input.command, ["fill", "@e3", "email@example.com"]);
  assert.equal(events[0].input.metadata.access_token, "[redacted]");
  assert.equal(events[0].input.metadata.firecrawl_api_key, "[redacted]");
  assert.equal(events[0].input.metadata.note, "[redacted-bearer-token] plus [redacted-firecrawl-key]");
  assert.equal(events[1].provider, "fake");
  assert.equal(events[1].label, LABEL.TASK_SUCCEEDED);
  assert.doesNotMatch(
    JSON.stringify(events),
    /access-token-secret|fc_test_secret|abc123|fc-live-secret/,
  );
  const tracePath = traceFilePath({ artifact_root: artifactRoot }, receipt.trace_id);
  assert.equal((await stat(tracePath)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(tracePath))).mode & 0o777, 0o700);
});

test("createBrowsey can write traces through an injected artifact store", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const writes = [];
  const artifactStore = {
    async appendTraceEvent(traceId, event) {
      writes.push({ traceId, event });
      return { kind: "memory", ref: `trace:${traceId}:${writes.length}` };
    },
  };

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["click", "@e1"],
    },
    {
      artifact_store: artifactStore,
      idFactory: ids(),
      now: () => "2026-05-25T00:00:00.000Z",
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action_id, "act_fixed1");
  assert.equal(receipt.trace_id, "trc_fixed2");
  assert.deepEqual(
    writes.map((write) => write.event.type),
    ["command.start", "command.end"],
  );
  assert.equal(writes[0].traceId, receipt.trace_id);
  assert.equal(writes[0].event.timestamp, "2026-05-25T00:00:00.000Z");
  assert.deepEqual(writes[0].event.input.command, ["click", "@e1"]);
  assert.equal(writes[1].event.provider, "fake");
});

test("createBrowsey records challenge detected traces", async () => {
  const adapter = createReceiptAdapter();
  adapter.run_command = async (input, context) =>
    createChallengeReceipt(
      "run_command",
      LABEL.CAPTCHA_REQUIRED,
      "Captcha or bot challenge detected",
      { session_id: input.session_id, provider: "fake" },
      context,
    );
  const browsey = createBrowsey({ adapter });
  const writes = [];
  const artifactStore = {
    async appendTraceEvent(traceId, event) {
      writes.push({ traceId, event });
    },
  };

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["click", "@e1"],
    },
    {
      artifact_store: artifactStore,
      idFactory: ids(),
      now: () => "2026-05-27T19:45:00.000Z",
    },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.CAPTCHA_REQUIRED);
  assert.deepEqual(
    writes.map((write) => write.event.type),
    ["command.start", "command.end", "challenge.detected"],
  );
  assert.equal(writes[2].traceId, receipt.trace_id);
  assert.equal(writes[2].event.operation, "run_command");
  assert.equal(writes[2].event.label, LABEL.CAPTCHA_REQUIRED);
  assert.deepEqual(writes[2].event.challenge, {
    label: LABEL.CAPTCHA_REQUIRED,
    description: "Captcha or bot challenge detected",
  });
});

test("trace write failures do not fail browser operations by default", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = path.join(await tempArtifactRoot(), "not-a-directory");
  await writeFile(artifactRoot, "blocking file", "utf8");

  const receipt = await browsey.run_command(
    {
      session_id: "bsn_1",
      command: ["click", "@e1"],
    },
    { artifact_root: artifactRoot },
  );

  assert.equal(receipt.ok, true);
  assert.equal(adapter.calls.length, 1);
});

test("trace write failures do not hide validation failures", async () => {
  const adapter = createReceiptAdapter();
  const browsey = createBrowsey({ adapter });
  const artifactRoot = path.join(await tempArtifactRoot(), "not-a-directory");
  await writeFile(artifactRoot, "blocking file", "utf8");

  const receipt = await browsey.run_command(null, { artifact_root: artifactRoot });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.VALIDATION_FAILED);
  assert.equal(adapter.calls.length, 0);
});
