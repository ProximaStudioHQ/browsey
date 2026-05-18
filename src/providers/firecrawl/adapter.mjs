import { LABEL } from "../../core/labels.mjs";
import {
  createErrorReceipt,
  createReceipt,
  createUnsupportedCapabilityReceipt,
  createUnsupportedSessionPromptReceipt,
} from "../../core/receipts.mjs";
import { createSession, DEFAULT_FIRECRAWL_CAPABILITIES } from "../../core/sessions.mjs";
import { STATUS } from "../../core/statuses.mjs";
import { createSessionId } from "../../core/ids.mjs";
import { createFirecrawlClient } from "./client.mjs";
import { FirecrawlProviderError, normalizeFirecrawlError } from "./errors.mjs";

const FIRECRAWL_LIFECYCLE_CAPABILITIES = Object.freeze({
  ...DEFAULT_FIRECRAWL_CAPABILITIES,
  command: false,
  page_map: false,
});

export function createFirecrawlAdapter(options = {}) {
  return new FirecrawlAdapter(options);
}

export class FirecrawlAdapter {
  name = "firecrawl";

  #client;
  #sessions = new Map();

  constructor(options = {}) {
    this.#client = options.client ?? createFirecrawlClient(options);
  }

  capabilities() {
    return FIRECRAWL_LIFECYCLE_CAPABILITIES;
  }

  async start_session(input = {}, context = {}) {
    const unsupportedRequest = unsupportedStartSessionOption(input, context);
    if (unsupportedRequest) return unsupportedRequest;

    try {
      const raw = await this.#client.createBrowserSession(input);
      const providerSession = normalizeStartedSession(raw);
      const sessionId = createSessionId(context.idFactory);
      const publicSession = createSession({
        session_id: sessionId,
        provider: this.name,
        current_url: null,
        live_view_url:
          providerSession.interactiveLiveViewUrl ?? providerSession.liveViewUrl ?? null,
        capabilities: this.capabilities(),
      });

      this.#sessions.set(sessionId, {
        ...providerSession,
        session_id: sessionId,
        current_url: null,
        stopped: false,
      });

      return createReceipt(
        {
          operation: "start_session",
          ok: true,
          session_id: sessionId,
          provider: this.name,
          current_url: publicSession.current_url,
          session: publicSession,
        },
        context,
      );
    } catch (error) {
      return providerErrorReceipt("start_session", error, {}, context);
    }
  }

  async stop_session(input = {}, context = {}) {
    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);

    if (!session || session.stopped) {
      return stoppedReceipt(sessionId, context);
    }

    try {
      await this.#client.deleteBrowserSession(session.id, input);
      session.stopped = true;
      return stoppedReceipt(sessionId, context);
    } catch (error) {
      const normalized = normalizeFirecrawlError(error);
      if (normalized.label === LABEL.SESSION_EXPIRED) {
        session.stopped = true;
        return stoppedReceipt(sessionId, context);
      }
      return providerErrorReceipt("stop_session", error, { session_id: sessionId }, context);
    }
  }

  async run_prompt(input = {}, context = {}) {
    return createUnsupportedSessionPromptReceipt(
      { session_id: input.session_id, provider: this.name },
      context,
    );
  }

  async run_command(input = {}, context = {}) {
    return unsupported("run_command", input.session_id, context);
  }

  async page_map(input = {}, context = {}) {
    return unsupported("page_map", input.session_id, context);
  }
}

function normalizeStartedSession(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || raw.id === "") {
    throw new FirecrawlProviderError("Firecrawl create browser response was malformed.");
  }

  return {
    id: raw.id,
    cdpUrl: stringOrNull(raw.cdpUrl),
    liveViewUrl: stringOrNull(raw.liveViewUrl),
    interactiveLiveViewUrl: stringOrNull(raw.interactiveLiveViewUrl),
    expiresAt: stringOrNull(raw.expiresAt),
  };
}

function stoppedReceipt(sessionId, context) {
  return createReceipt(
    {
      operation: "stop_session",
      ok: true,
      session_id: sessionId,
      status: STATUS.STOPPED,
      label: LABEL.TASK_SUCCEEDED,
    },
    context,
  );
}

function providerErrorReceipt(operation, error, options, context) {
  const normalized = normalizeFirecrawlError(error);
  return createErrorReceipt(
    operation,
    normalized.label,
    normalized.message,
    {
      ...options,
      provider: "firecrawl",
      retry_hint: normalized.retry_hint,
    },
    context,
  );
}

function unsupported(operation, sessionId, context) {
  return createUnsupportedCapabilityReceipt(
    operation,
    `${operation} is not implemented for Firecrawl Browser Sandbox in this slice.`,
    { session_id: sessionId, provider: "firecrawl" },
    context,
  );
}

function unsupportedStartSessionOption(input, context) {
  if (input.url) {
    return createUnsupportedCapabilityReceipt(
      "start_session",
      "Firecrawl Browser Sandbox session creation cannot navigate to an initial URL in this slice.",
      { provider: "firecrawl" },
      context,
    );
  }

  if (input.viewport) {
    return createUnsupportedCapabilityReceipt(
      "start_session",
      "Firecrawl Browser Sandbox session creation cannot set viewport in this slice.",
      { provider: "firecrawl" },
      context,
    );
  }

  return null;
}

function stringOrNull(value) {
  return typeof value === "string" && value !== "" ? value : null;
}
