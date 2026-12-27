// Optional OpenAI-compatible brain for run_prompt.
//
// Browsey core never depends on an LLM SDK. This convenience helper talks to any
// OpenAI-compatible `/chat/completions` endpoint (OpenRouter by default) using
// `fetch` — no SDK, and no baked-in model (provider flexibility is the point).
// Callers opt in via `browsey/brain`, or inject their own brain(state) function.

import { LABEL } from "../core/labels.mjs";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TEMPERATURE = 0;
const MAX_COMPLETION_TOKENS = 131_072;
// Cap the error-body snippet so a large provider error page cannot flood a log.
const ERROR_SNIPPET_LIMIT = 200;
const TRUNCATED_REASON =
  "Brain reply was truncated at the configured completion-token limit.";
const TRUNCATED_RETRY_HINT =
  "Increase maxTokens or narrow the goal, then run the prompt again.";

export const SYSTEM_PROMPT = [
  "You drive a web browser one step at a time to accomplish a goal.",
  "You are given the goal, a compact map of the current page, the history of",
  "commands already run, the current step, and the step budget. Choose the",
  "single best next action.",
  "",
  "Reply with ONE JSON object and nothing else. Valid shapes:",
  '  {"action":"command","command":["<verb>", "<arg>", ...]}',
  '  {"action":"done","summary":"<what was accomplished>"}',
  '  {"action":"give_up","reason":"<why the goal cannot be met>"}',
  "",
  "Commands are agent-browser argv arrays, for example:",
  '  ["open","https://example.com"]',
  '  ["find","text","Sign in","click"]',
  '  ["fill","@e3","user@example.com"]',
  "Prefer element refs (like @e5) taken from the page map. Do not repeat a failed",
  "command unchanged. Emit done as soon as the goal is satisfied.",
].join("\n");

/**
 * @param {{
 *   baseURL?: string, apiKey?: string, model?: string, headers?: Record<string, string>,
 *   fetch?: typeof fetch, temperature?: number, maxTokens?: number,
 * }} [options]
 */
export function createOpenAICompatibleBrain({
  baseURL = DEFAULT_BASE_URL,
  apiKey,
  model,
  headers,
  fetch: fetchImpl,
  temperature = DEFAULT_TEMPERATURE,
  maxTokens = DEFAULT_MAX_TOKENS,
} = {}) {
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    throw new Error(
      "createOpenAICompatibleBrain requires an apiKey (for example your OpenRouter key). Pass { apiKey }.",
    );
  }
  if (typeof model !== "string" || model.trim() === "") {
    throw new Error(
      "createOpenAICompatibleBrain requires a model — there is no default. Pass { model }, " +
        'for example "anthropic/claude-3.5-sonnet" or "openai/gpt-4o".',
    );
  }
  if (
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > MAX_COMPLETION_TOKENS
  ) {
    throw new Error(
      `createOpenAICompatibleBrain maxTokens must be an integer from 1 to ${MAX_COMPLETION_TOKENS}.`,
    );
  }

  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new Error(
      "createOpenAICompatibleBrain needs a fetch implementation. Supported Node versions provide global fetch, " +
        "or pass { fetch }.",
    );
  }

  const endpoint = `${String(baseURL).replace(/\/+$/, "")}/chat/completions`;

  return async function brain(state) {
    const response = await doFetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Caller headers (e.g. OpenRouter's optional HTTP-Referer / X-Title) merge
        // in, but Authorization is set LAST so it can never be clobbered.
        ...headers,
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: renderBrainState(state) },
        ],
        temperature,
        max_tokens: maxTokens,
      }),
    });

    if (!response.ok) {
      // Include the status and a SHORT body snippet for diagnosis. NEVER the
      // Authorization header / apiKey — the snippet is the provider's own reply.
      const snippet = await readErrorSnippet(response);
      throw new Error(
        `OpenAI-compatible brain request failed with status ${response.status}` +
          (snippet ? `: ${snippet}` : "."),
      );
    }

    const data = await response.json();
    const choice = data?.choices?.[0];
    if (choice?.finish_reason === "length") {
      return {
        action: "give_up",
        label: LABEL.BRAIN_REPLY_TRUNCATED,
        reason: TRUNCATED_REASON,
        retry_hint: TRUNCATED_RETRY_HINT,
      };
    }
    // Defensive: a missing/non-string content degrades to give_up in parseBrainReply.
    return parseBrainReply(choice?.message?.content);
  };
}

export function renderBrainState(state = {}) {
  const goal = typeof state.goal === "string" ? state.goal : "";
  const step = Number.isInteger(state.step) ? state.step : 1;
  const maxSteps = Number.isInteger(state.max_steps) ? state.max_steps : 12;
  const payload = {
    goal,
    step,
    max_steps: maxSteps,
    page: state.page ?? null,
    history: Array.isArray(state.history) ? state.history : [],
  };
  return [
    `Step ${step} of ${maxSteps}. Goal: ${goal}`,
    "",
    "State (JSON):",
    safeJson(payload),
    "",
    "Respond with one JSON decision object.",
  ].join("\n");
}

// Defensive parse of the model reply into the decision shape. Anything the loop
// cannot act on becomes a give_up rather than a throw.
export function parseBrainReply(text) {
  const object = extractJsonObject(text);
  if (!object || typeof object !== "object") {
    return { action: "give_up", reason: "Brain reply was not valid JSON." };
  }

  const action = object.action;
  if (action === "command") {
    if (
      !Array.isArray(object.command) ||
      object.command.length === 0 ||
      !object.command.every((token) => typeof token === "string" && token !== "")
    ) {
      return { action: "give_up", reason: "Brain command was not a non-empty string array." };
    }
    return { action: "command", command: object.command };
  }
  if (action === "done") {
    return { action: "done", summary: typeof object.summary === "string" ? object.summary : "" };
  }
  if (action === "give_up") {
    return { action: "give_up", reason: typeof object.reason === "string" ? object.reason : "" };
  }
  return { action: "give_up", reason: `Brain returned an unsupported action: ${String(action)}` };
}

async function readErrorSnippet(response) {
  try {
    const text = await response.text();
    return text.trim().slice(0, ERROR_SNIPPET_LIMIT);
  } catch {
    return "";
  }
}

// Models sometimes wrap JSON in prose or fenced code blocks; fall back to a
// brace-bounded slice when the whole reply is not itself valid JSON.
function extractJsonObject(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (trimmed === "") return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "{}";
  }
}
