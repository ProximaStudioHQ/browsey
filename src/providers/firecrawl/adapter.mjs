import { LABEL } from "../../core/labels.mjs";
import {
  createErrorReceipt,
  createReceipt,
  createCommandRejectedReceipt,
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
  command: "partial",
  supported_commands: Object.freeze([
    "navigate",
    "observe",
    "click",
    "fill",
    "type",
    "press",
    "wait",
  ]),
  unsupported_commands: Object.freeze(["inspect", "scroll", "screenshot", "page_map"]),
  page_map: false,
});

const UNSUPPORTED_COMMANDS = new Set(["inspect", "scroll", "screenshot", "page_map"]);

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
    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);

    if (!session || session.stopped) {
      return sessionExpiredReceipt("run_command", sessionId, context);
    }

    const command = buildAgentBrowserCommand(input);
    if (!command.ok) {
      if (command.unsupported) return unsupported("run_command", sessionId, context);
      return createCommandRejectedReceipt(
        "run_command",
        command.message,
        { session_id: sessionId, provider: this.name },
        context,
      );
    }

    try {
      const raw = await this.#client.executeBrowserSession(session.id, {
        code: command.code,
        timeout_ms: input.timeout_ms,
      });
      const output = normalizeExecuteOutput(raw, session);
      const failed =
        raw?.success === false || raw?.error || output.exit_code !== 0 || output.killed;
      if (failed) {
        return createReceipt(
          {
            operation: "run_command",
            ok: false,
            session_id: sessionId,
            provider: this.name,
            label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output,
            error: {
              label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
              message: output.killed
                ? "Firecrawl command execution timed out."
                : "Firecrawl command execution failed.",
            },
          },
          context,
        );
      }

      if (input.command === "navigate") {
        session.current_url = command.current_url;
      }

      return createReceipt(
        {
          operation: "run_command",
          ok: true,
          session_id: sessionId,
          provider: this.name,
          current_url: session.current_url,
          output,
        },
        context,
      );
    } catch (error) {
      return providerErrorReceipt("run_command", error, { session_id: sessionId }, context);
    }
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

function sessionExpiredReceipt(operation, sessionId, context) {
  return createErrorReceipt(
    operation,
    LABEL.SESSION_EXPIRED,
    "Browser session is unknown, stopped, or expired.",
    {
      session_id: sessionId,
      provider: "firecrawl",
      retry_hint: "Start a new browser session.",
    },
    context,
  );
}

function buildAgentBrowserCommand(input) {
  const command = input.command;

  if (UNSUPPORTED_COMMANDS.has(command)) {
    return { ok: false, unsupported: true };
  }

  if (command === "navigate") {
    const url = normalizedHttpUrl(input.url);
    if (!url) return rejected("url is required for navigate.");
    return {
      ok: true,
      code: `agent-browser open ${shellQuote(url)}`,
      current_url: url,
    };
  }

  if (command === "observe") {
    return { ok: true, code: "agent-browser snapshot" };
  }

  if (command === "click") {
    if (!hasText(input.target)) return rejected("target is required for click.");
    return { ok: true, code: `agent-browser click ${shellQuote(input.target.trim())}` };
  }

  if (command === "fill" || command === "type") {
    if (!hasText(input.target)) return rejected(`target is required for ${command}.`);
    if (!hasText(input.value)) return rejected(`value is required for ${command}.`);
    return {
      ok: true,
      code: `agent-browser ${command} ${shellQuote(input.target.trim())} ${shellQuote(input.value.trim())}`,
    };
  }

  if (command === "press") {
    if (!hasText(input.value)) return rejected("value is required for press.");
    if (hasText(input.target)) {
      return {
        ok: true,
        code: `agent-browser press ${shellQuote(input.target.trim())} ${shellQuote(input.value.trim())}`,
      };
    }
    return { ok: true, code: `agent-browser press ${shellQuote(input.value.trim())}` };
  }

  if (command === "wait") {
    const waitTarget = hasText(input.value) ? input.value.trim() : "1000";
    return { ok: true, code: `agent-browser wait ${shellQuote(waitTarget)}` };
  }

  return rejected(`Command is not allowlisted: ${String(command)}`);
}

function normalizeExecuteOutput(raw, session) {
  const exitCode = Number.isInteger(raw?.exitCode) ? raw.exitCode : 0;
  return {
    stdout: redactProviderValue(typeof raw?.stdout === "string" ? raw.stdout : "", session),
    stderr: redactProviderValue(typeof raw?.stderr === "string" ? raw.stderr : "", session),
    result: raw?.result === undefined ? null : redactProviderValue(raw.result, session),
    exit_code: exitCode,
    killed: raw?.killed === true,
  };
}

function normalizedHttpUrl(value) {
  if (!hasText(value)) return null;
  try {
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function hasText(value) {
  return typeof value === "string" && value.trim() !== "";
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function redactProviderValue(value, session) {
  if (typeof value === "string") {
    return redactProviderString(value, session);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactProviderValue(item, session));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactProviderValue(item, session)]),
    );
  }
  return value;
}

function redactProviderString(value, session) {
  let redacted = value;

  for (const secret of [
    session?.id,
    session?.cdpUrl,
    session?.liveViewUrl,
    session?.interactiveLiveViewUrl,
  ]) {
    if (typeof secret === "string" && secret !== "") {
      redacted = redacted.replaceAll(secret, "[redacted-provider-value]");
    }
  }

  return redacted
    .replace(/Bearer\s+[^\s"'`]+/g, "[redacted-bearer-token]")
    .replace(/fc_[A-Za-z0-9_=-]+/g, "[redacted-firecrawl-key]");
}

function rejected(message) {
  return { ok: false, message };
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
