import assert from "node:assert/strict";
import test from "node:test";

import { createOpenAICompatibleBrain, parseBrainReply, renderBrainState } from "browsey/brain";

// These tests never hit the network and never call a live LLM: the brain talks
// to an OpenAI-compatible endpoint via an INJECTED fake `fetch`. We assert the
// request wiring, the reply parsing, error handling, and the required-arg gates.

// A fake Response with just the surface the brain touches (ok/status/json/text).
function fakeResponse({ status = 200, json, text } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return json ?? {};
    },
    async text() {
      return text ?? JSON.stringify(json ?? {});
    },
  };
}

// A fake fetch that records every call and returns a canned response.
function recordingFetch(response) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return response;
  };
  return { fetchImpl, calls };
}

const SAMPLE_STATE = { goal: "buy milk", step: 1, max_steps: 4, page: null, history: [] };

test("browsey/brain exports the OpenAI-compatible brain surface", () => {
  assert.equal(typeof createOpenAICompatibleBrain, "function");
  assert.equal(typeof parseBrainReply, "function");
  assert.equal(typeof renderBrainState, "function");
});

test("brain POSTs to <baseURL>/chat/completions with bearer auth, model, and messages", async () => {
  const { fetchImpl, calls } = recordingFetch(
    fakeResponse({
      json: { choices: [{ message: { content: '{"action":"command","command":["open","https://x.test"]}' } }] },
    }),
  );
  const brain = createOpenAICompatibleBrain({
    apiKey: "sk-secret",
    model: "openai/gpt-4o",
    baseURL: "https://example.test/api/v1",
    headers: { "X-Title": "Browsey" },
    fetch: fetchImpl,
  });

  await brain(SAMPLE_STATE);

  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url, "https://example.test/api/v1/chat/completions");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.Authorization, "Bearer sk-secret");
  assert.equal(options.headers["X-Title"], "Browsey", "caller headers merge in");

  const body = JSON.parse(options.body);
  assert.equal(body.model, "openai/gpt-4o");
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[1].role, "user");
  assert.match(body.messages[1].content, /buy milk/);
  assert.equal(body.max_tokens, 1024);
});

test("brain sends the caller's configured completion-token limit", async () => {
  const { fetchImpl, calls } = recordingFetch(
    fakeResponse({
      json: { choices: [{ message: { content: '{"action":"done","summary":"ok"}' } }] },
    }),
  );
  const brain = createOpenAICompatibleBrain({
    apiKey: "sk-x",
    model: "openai/gpt-4o",
    maxTokens: 8192,
    fetch: fetchImpl,
  });

  await brain(SAMPLE_STATE);

  assert.equal(JSON.parse(calls[0].options.body).max_tokens, 8192);
});

test("brain rejects an invalid completion-token limit before any request", () => {
  for (const maxTokens of [0, 1.5, 131_073]) {
    assert.throws(
      () => createOpenAICompatibleBrain({
        apiKey: "sk-x",
        model: "openai/gpt-4o",
        maxTokens,
        fetch: async () => {
          throw new Error("must not request");
        },
      }),
      /maxTokens/,
    );
  }
});

test("brain defaults its baseURL to OpenRouter", async () => {
  const { fetchImpl, calls } = recordingFetch(
    fakeResponse({ json: { choices: [{ message: { content: '{"action":"done","summary":"ok"}' } }] } }),
  );
  const brain = createOpenAICompatibleBrain({ apiKey: "sk-x", model: "openai/gpt-4o", fetch: fetchImpl });
  await brain(SAMPLE_STATE);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
});

test("brain parses choices[0].message.content into a decision", async () => {
  const { fetchImpl } = recordingFetch(
    fakeResponse({ json: { choices: [{ message: { content: '{"action":"done","summary":"all set"}' } }] } }),
  );
  const brain = createOpenAICompatibleBrain({ apiKey: "sk-x", model: "openai/gpt-4o", fetch: fetchImpl });
  const decision = await brain(SAMPLE_STATE);
  assert.deepEqual(decision, { action: "done", summary: "all set" });
});

test("brain classifies a length-finished reply as truncated before parsing its JSON", async () => {
  const { fetchImpl } = recordingFetch(
    fakeResponse({
      json: {
        choices: [{
          finish_reason: "length",
          message: { content: '{"action":"done","summary":"truncated mid-value' },
        }],
      },
    }),
  );
  const brain = createOpenAICompatibleBrain({
    apiKey: "sk-x",
    model: "openai/gpt-4o",
    fetch: fetchImpl,
  });

  const decision = await brain(SAMPLE_STATE);

  assert.equal(decision.action, "give_up");
  assert.equal(decision.label, "brain_reply_truncated");
  assert.match(decision.reason, /truncated/i);
  assert.match(decision.retry_hint, /maxTokens|narrow/i);
  assert.doesNotMatch(decision.reason, /not valid JSON/i);
});

test("brain retains invalid-JSON behavior for an untruncated malformed reply", async () => {
  const { fetchImpl } = recordingFetch(
    fakeResponse({
      json: {
        choices: [{
          finish_reason: "stop",
          message: { content: '{"action":"done","summary":' },
        }],
      },
    }),
  );
  const brain = createOpenAICompatibleBrain({
    apiKey: "sk-x",
    model: "openai/gpt-4o",
    fetch: fetchImpl,
  });

  const decision = await brain(SAMPLE_STATE);

  assert.deepEqual(decision, {
    action: "give_up",
    reason: "Brain reply was not valid JSON.",
  });
});

test("a non-2xx response throws with the status but never leaks the apiKey", async () => {
  const { fetchImpl } = recordingFetch(
    fakeResponse({ status: 401, text: '{"error":"invalid key"}' }),
  );
  const brain = createOpenAICompatibleBrain({
    apiKey: "sk-super-secret-value",
    model: "openai/gpt-4o",
    fetch: fetchImpl,
  });
  await assert.rejects(
    () => brain(SAMPLE_STATE),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /401/);
      assert.doesNotMatch(error.message, /sk-super-secret-value/, "must not leak the apiKey");
      return true;
    },
  );
});

test("createOpenAICompatibleBrain requires an apiKey", () => {
  assert.throws(() => createOpenAICompatibleBrain({ model: "openai/gpt-4o" }), /apiKey/i);
  assert.throws(() => createOpenAICompatibleBrain({ apiKey: "  ", model: "openai/gpt-4o" }), /apiKey/i);
});

test("createOpenAICompatibleBrain requires a model (no default)", () => {
  assert.throws(() => createOpenAICompatibleBrain({ apiKey: "sk-x" }), /model/i);
  assert.throws(() => createOpenAICompatibleBrain({ apiKey: "sk-x", model: "" }), /model/i);
});

test("renderBrainState produces a string carrying the goal and step counters", () => {
  const rendered = renderBrainState({
    goal: "Find the checkout button",
    step: 2,
    max_steps: 8,
    page: { source: "snapshot", elements: [] },
    history: [{ command: ["open", "https://example.test"], label: "task_succeeded" }],
  });
  assert.equal(typeof rendered, "string");
  assert.match(rendered, /Step 2 of 8/);
  assert.match(rendered, /Find the checkout button/);
  // The embedded state JSON carries the page map.
  assert.match(rendered, /"source": "snapshot"/);
});

test("parseBrainReply parses each valid decision shape", () => {
  assert.deepEqual(parseBrainReply('{"action":"command","command":["click","@e1"]}'), {
    action: "command",
    command: ["click", "@e1"],
  });
  assert.deepEqual(parseBrainReply('{"action":"done","summary":"all set"}'), {
    action: "done",
    summary: "all set",
  });
  assert.deepEqual(parseBrainReply('{"action":"give_up","reason":"no form"}'), {
    action: "give_up",
    reason: "no form",
  });
});

test("parseBrainReply extracts JSON wrapped in prose or code fences", () => {
  const fenced = 'Here is my choice:\n```json\n{"action":"command","command":["open","https://x.test"]}\n```';
  assert.deepEqual(parseBrainReply(fenced), {
    action: "command",
    command: ["open", "https://x.test"],
  });
});

test("parseBrainReply degrades to give_up on unusable replies", () => {
  assert.equal(parseBrainReply("not json at all").action, "give_up");
  assert.equal(parseBrainReply("").action, "give_up");
  assert.equal(parseBrainReply(null).action, "give_up");
  // Unsupported action.
  assert.equal(parseBrainReply('{"action":"navigate"}').action, "give_up");
  // Malformed command payload.
  assert.equal(parseBrainReply('{"action":"command","command":[]}').action, "give_up");
  assert.equal(parseBrainReply('{"action":"command","command":"click @e1"}').action, "give_up");
});
