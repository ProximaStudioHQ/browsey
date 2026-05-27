import { LABEL } from "../../core/labels.mjs";
import { writeEvidenceArtifact } from "../../core/evidence.mjs";
import {
  createErrorReceipt,
  createReceipt,
  createCommandRejectedReceipt,
  createUnsupportedCapabilityReceipt,
  createUnsupportedSessionPromptReceipt,
} from "../../core/receipts.mjs";
import { evaluatePostcondition } from "../../core/postconditions.mjs";
import { createSession, DEFAULT_FIRECRAWL_CAPABILITIES } from "../../core/sessions.mjs";
import { STATUS } from "../../core/statuses.mjs";
import { createSessionId } from "../../core/ids.mjs";
import { TRACE_EVENT, recordTraceEvent } from "../../core/traces.mjs";
import { validatePageMapInput } from "../../core/validation.mjs";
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
    "scroll",
    "wait",
    "inspect",
    "page_map",
    "screenshot",
  ]),
  unsupported_commands: Object.freeze([]),
  page_map: true,
});

const UNSUPPORTED_COMMANDS = new Set([]);
const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const RAW_PROVIDER_OUTPUT_KEYS = new Set([
  "raw",
  "rawProvider",
  "raw_provider",
  "providerResponse",
  "provider_response",
  "providerSession",
  "provider_session",
  "sdkResponse",
  "sdk_response",
  "firecrawl",
  "firecrawlSession",
  "firecrawl_session",
  "cdpUrl",
  "liveViewUrl",
  "interactiveLiveViewUrl",
  "expiresAt",
]);
const PAGE_MAP_SNAPSHOT_COMMAND = "agent-browser --json snapshot -i --urls -d 5";
const SCREENSHOT_COMMAND =
  'tmp="$(mktemp /tmp/browsey-screenshot-XXXXXX.png)"; agent-browser screenshot "$tmp" >/dev/null; base64 "$tmp"; rm -f "$tmp"';
const PAGE_MAP_SOURCE = "agent-browser-snapshot";
const INTERACTIVE_PAGE_MAP_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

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

    const providerSummary = createProviderSummary({
      provider_operation: "browser.create",
      method: "POST",
      request: createSessionRequestSummary(input),
    });

    try {
      const raw = await this.#client.createBrowserSession(input);
      const providerSession = normalizeStartedSession(raw);
      await recordProviderCall(context, "start_session", {
        ...providerSummary,
        response: createSessionResponseSummary(providerSession),
      });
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
      await recordProviderError(context, "start_session", providerSummary, error);
      return providerErrorReceipt("start_session", error, {}, context);
    }
  }

  async stop_session(input = {}, context = {}) {
    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);

    if (!session || session.stopped) {
      return stoppedReceipt(sessionId, context);
    }

    const providerSummary = createProviderSummary({
      provider_operation: "browser.delete",
      method: "DELETE",
      session_id: sessionId,
      request: timeoutRequestSummary(input),
    });

    try {
      await this.#client.deleteBrowserSession(session.id, input);
      await recordProviderCall(context, "stop_session", providerSummary);
      session.stopped = true;
      return stoppedReceipt(sessionId, context);
    } catch (error) {
      await recordProviderError(context, "stop_session", providerSummary, error);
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
    if (input.command === "page_map") {
      return this.page_map(input, context);
    }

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

    const providerSummary = createProviderSummary({
      provider_operation: "browser.execute",
      method: "POST",
      session_id: sessionId,
      request: executeRequestSummary(input),
    });

    try {
      let beforeState = { url: session.current_url };
      if (input.postcondition?.kind === "page_changed") {
        const observation = await observePostconditionState(
          this.#client,
          session,
          input,
          context,
        );
        if (!observation.ok) {
          return postconditionObservationFailedReceipt(
            "run_command",
            session,
            null,
            observation,
            context,
          );
        }
        beforeState = observation.state;
      }

      const raw = await this.#client.executeBrowserSession(session.id, {
        code: command.code,
        timeout_ms: input.timeout_ms,
      });
      const output = normalizeExecuteOutput(raw, session);
      let receiptOutput = command.evidence_kind === "screenshot"
        ? summarizeScreenshotExecuteOutput(output)
        : output;
      let evidence = {};
      await recordProviderCall(context, "run_command", {
        ...providerSummary,
        response: executeResponseSummary(output),
      });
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
            output: receiptOutput,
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

      if (command.evidence_kind === "screenshot") {
        const screenshot = await writeScreenshotEvidence(raw, session, context);
        evidence = { screenshot };
        receiptOutput = summarizeScreenshotExecuteOutput(output, screenshot.byte_length);
      }

      const postcondition = await evaluateCommandPostcondition(
        this.#client,
        session,
        input,
        context,
        beforeState,
        receiptOutput,
      );
      if (!postcondition.ok) {
        if (postcondition.observation_failed) {
          return postconditionObservationFailedReceipt(
            "run_command",
            session,
            receiptOutput,
            postcondition,
            context,
          );
        }
        return postconditionFailedReceipt(
          "run_command",
          session,
          receiptOutput,
          postcondition.result,
          context,
        );
      }

      return createReceipt(
        {
          operation: "run_command",
          ok: true,
          session_id: sessionId,
          provider: this.name,
          current_url: session.current_url,
          evidence,
          output: receiptOutput,
        },
        context,
      );
    } catch (error) {
      await recordProviderError(context, "run_command", providerSummary, error);
      return providerErrorReceipt("run_command", error, { session_id: sessionId }, context);
    }
  }

  async page_map(input = {}, context = {}) {
    const validation = validatePageMapInput(input, context);
    if (!validation.ok) return validation.receipt;

    const options = validation.input;
    const sessionId = options.session_id;
    const session = this.#sessions.get(sessionId);

    if (!session || session.stopped) {
      return sessionExpiredReceipt("page_map", sessionId, context);
    }

    const providerSummary = createProviderSummary({
      provider_operation: "browser.execute",
      method: "POST",
      session_id: sessionId,
      request: executeRequestSummary({ ...options, command: "page_map" }),
    });

    try {
      const raw = await this.#client.executeBrowserSession(session.id, {
        code: PAGE_MAP_SNAPSHOT_COMMAND,
        timeout_ms: options.timeout_ms,
      });
      const output = normalizeExecuteOutput(raw, session);
      await recordProviderCall(context, "page_map", {
        ...providerSummary,
        response: executeResponseSummary(output),
      });
      const failed =
        raw?.success === false || raw?.error || output.exit_code !== 0 || output.killed;
      if (failed) {
        return createReceipt(
          {
            operation: "page_map",
            ok: false,
            session_id: sessionId,
            provider: this.name,
            label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output,
            error: {
              label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
              message: output.killed
                ? "Firecrawl page_map execution timed out."
                : "Firecrawl page_map execution failed.",
            },
          },
          context,
        );
      }

      const normalized = normalizePageMap(raw, output, session, options);
      if (!normalized.ok) {
        return createReceipt(
          {
            operation: "page_map",
            ok: false,
            session_id: sessionId,
            provider: this.name,
            label: LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output,
            error: {
              label: LABEL.ACTION_FAILED,
              message: normalized.message,
            },
          },
          context,
        );
      }

      if (normalized.page_map.url) {
        session.current_url = normalized.page_map.url;
      }

      return createReceipt(
        {
          operation: "page_map",
          ok: true,
          session_id: sessionId,
          provider: this.name,
          current_url: session.current_url,
          page_map: normalized.page_map,
        },
        context,
      );
    } catch (error) {
      await recordProviderError(context, "page_map", providerSummary, error);
      return providerErrorReceipt("page_map", error, { session_id: sessionId }, context);
    }
  }
}

async function evaluateCommandPostcondition(
  client,
  session,
  input,
  context,
  beforeState,
  commandOutput,
) {
  const postcondition = input.postcondition ?? { kind: "none" };
  const kind = postcondition.kind ?? "none";
  if (kind === "none") {
    return { ok: true, result: evaluatePostcondition(postcondition) };
  }

  let afterState = {
    url: session.current_url,
    text: commandOutput?.stdout ?? "",
  };

  if (needsPostconditionObservation(kind)) {
    const observation = await observePostconditionState(client, session, input, context);
    if (!observation.ok) return { ok: false, observation_failed: true, ...observation };
    afterState = observation.state;
  }

  const result = evaluatePostcondition(postcondition, {
    before: beforeState,
    after: afterState,
  });
  await recordPostconditionTrace(context, "run_command", postcondition, result);
  return { ok: result.ok, result };
}

async function observePostconditionState(client, session, input, context) {
  const providerSummary = createProviderSummary({
    provider_operation: "browser.execute",
    method: "POST",
    session_id: session.session_id,
    request: {
      command: "postcondition.observe",
      timeout_ms: input.timeout_ms,
    },
  });

  try {
    const raw = await client.executeBrowserSession(session.id, {
      code: PAGE_MAP_SNAPSHOT_COMMAND,
      timeout_ms: input.timeout_ms,
    });
    const output = normalizeExecuteOutput(raw, session);
    await recordProviderCall(context, "run_command", {
      ...providerSummary,
      response: executeResponseSummary(output),
    });

    const failed =
      raw?.success === false || raw?.error || output.exit_code !== 0 || output.killed;
    if (failed) {
      return {
        ok: false,
        label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
        message: output.killed
          ? "Postcondition observation timed out."
          : "Postcondition observation failed.",
        output,
      };
    }

    const pageMap = normalizePageMap(raw, output, session, {
      scope: "viewport",
      include_bounds: true,
      include_selectors: true,
      include_values: true,
      max_elements: 100,
    });
    if (!pageMap.ok) {
      return {
        ok: false,
        label: LABEL.POSTCONDITION_FAILED,
        message: pageMap.message,
        output,
      };
    }

    if (pageMap.page_map.url) {
      session.current_url = pageMap.page_map.url;
    }

    return {
      ok: true,
      state: {
        url: session.current_url,
        text: snapshotText(raw, output),
        page_map: pageMap.page_map,
      },
      output,
    };
  } catch (error) {
    await recordProviderError(context, "run_command", providerSummary, error);
    return { ok: false, error };
  }
}

async function recordPostconditionTrace(context, operation, postcondition, result) {
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.POSTCONDITION,
    operation,
    provider: "firecrawl",
    input: {
      postcondition,
      details: result.details,
    },
    ok: result.ok,
    label: result.label,
  });
}

function needsPostconditionObservation(kind) {
  return !["none", "url_contains", "url_changed"].includes(kind);
}

function postconditionFailedReceipt(operation, session, output, postcondition, context) {
  return createReceipt(
    {
      operation,
      ok: false,
      session_id: session.session_id,
      provider: "firecrawl",
      label: LABEL.POSTCONDITION_FAILED,
      current_url: session.current_url,
      output,
      error: {
        label: LABEL.POSTCONDITION_FAILED,
        message: postcondition.message,
      },
    },
    context,
  );
}

function postconditionObservationFailedReceipt(
  operation,
  session,
  output,
  observation,
  context,
) {
  return createReceipt(
    {
      operation,
      ok: false,
      session_id: session.session_id,
      provider: "firecrawl",
      label: observation.label ?? LABEL.PROVIDER_FAILED,
      current_url: session.current_url,
      output: {
        command: output,
        observation: observation.output
          ? executeResponseSummary(observation.output)
          : null,
      },
      error: {
        label: observation.label ?? LABEL.PROVIDER_FAILED,
        message: observation.message ?? "Postcondition observation failed.",
      },
    },
    context,
  );
}

function createProviderSummary(fields) {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
}

async function recordProviderCall(context, operation, summary) {
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.PROVIDER_CALL,
    operation,
    provider: "firecrawl",
    input: summary,
    ok: true,
  });
}

async function recordProviderError(context, operation, summary, error) {
  const normalized = normalizeFirecrawlError(error);
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.PROVIDER_ERROR,
    operation,
    provider: "firecrawl",
    input: {
      ...summary,
      error: {
        label: normalized.label,
        status: Number.isInteger(error?.status) ? error.status : null,
        has_retry_hint: Boolean(normalized.retry_hint),
      },
    },
    ok: false,
    label: normalized.label,
  });
}

async function safeRecordProviderTrace(context, fields) {
  try {
    await recordTraceEvent(context, fields);
  } catch (error) {
    if (context.trace?.strict === true) throw error;
  }
}

function createSessionRequestSummary(input = {}) {
  return {
    live_view: Object.hasOwn(input, "live_view") ? Boolean(input.live_view) : null,
    has_profile: hasText(input.profile_key),
    timeout_ms: numberOrNull(input.timeout_ms),
  };
}

function createSessionResponseSummary(session) {
  return {
    has_cdp_url: Boolean(session.cdpUrl),
    has_live_view_url: Boolean(session.liveViewUrl),
    has_interactive_live_view_url: Boolean(session.interactiveLiveViewUrl),
    has_expires_at: Boolean(session.expiresAt),
  };
}

function timeoutRequestSummary(input = {}) {
  return {
    timeout_ms: numberOrNull(input.timeout_ms),
  };
}

function executeRequestSummary(input = {}) {
  return {
    command: input.command ?? null,
    timeout_ms: numberOrNull(input.timeout_ms),
  };
}

function executeResponseSummary(output = {}) {
  const stdout = typeof output.stdout === "string" ? output.stdout : "";
  const stderr = typeof output.stderr === "string" ? output.stderr : "";
  return {
    exit_code: Number.isInteger(output.exit_code) ? output.exit_code : null,
    killed: output.killed === true,
    stdout_length: stdout.length,
    stderr_length: stderr.length,
    has_result: output.result !== null && output.result !== undefined,
  };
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

  if (command === "inspect") {
    return { ok: true, code: PAGE_MAP_SNAPSHOT_COMMAND };
  }

  if (command === "screenshot") {
    return { ok: true, code: SCREENSHOT_COMMAND, evidence_kind: "screenshot" };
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

  if (command === "scroll") {
    const scroll = normalizeScrollCommand(input.value);
    if (!scroll.ok) return rejected(scroll.message);
    return { ok: true, code: `agent-browser scroll ${scroll.args.join(" ")}` };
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

async function writeScreenshotEvidence(raw, session, context) {
  const bytes = decodeScreenshotBytes(raw?.stdout);
  const artifact = await writeEvidenceArtifact(context, {
    kind: "screenshot",
    name: "screenshot",
    session_id: session.session_id,
    content_type: "image/png",
    data: bytes,
    metadata: {
      provider: "firecrawl",
      source: "agent-browser-screenshot",
    },
  });
  return { ...artifact, byte_length: bytes.byteLength };
}

function decodeScreenshotBytes(stdout) {
  const base64 = typeof stdout === "string" ? stdout.replace(/\s+/g, "") : "";
  if (base64 === "") {
    throw new FirecrawlProviderError("Firecrawl screenshot output was empty.");
  }

  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength === 0) {
    throw new FirecrawlProviderError("Firecrawl screenshot output was malformed.");
  }
  return bytes;
}

function summarizeScreenshotExecuteOutput(output, byteLength = null) {
  return {
    ...output,
    stdout: byteLength === null
      ? `[screenshot-output:${String(output.stdout ?? "").length}]`
      : `[screenshot-bytes:${byteLength}]`,
    result: null,
  };
}

function normalizePageMap(raw, output, session, options) {
  const extracted = extractAgentBrowserSnapshotPayload(raw, output);
  if (!extracted.ok) {
    return { ok: false, message: "Agent Browser snapshot output was not valid JSON." };
  }

  const payload = extracted.payload;
  if (payload?.success === false || payload?.error) {
    return { ok: false, message: "Agent Browser snapshot failed." };
  }

  const data = isPlainObject(payload?.data) ? payload.data : payload;
  const refs = isPlainObject(data?.refs) ? data.refs : {};
  const snapshot = typeof data?.snapshot === "string" ? data.snapshot : "";
  const snapshotEntries = extractSnapshotEntries(snapshot);
  const elementRefs = orderedElementRefs(refs, snapshotEntries).filter(isInteractivePageMapEntry);
  const url = firstString(data?.origin, data?.url, session.current_url);
  const elements = elementRefs
    .slice(0, options.max_elements)
    .map((entry) => normalizePageMapElement(entry, session, options))
    .filter(Boolean);

  return {
    ok: true,
    page_map: {
      source: PAGE_MAP_SOURCE,
      scope: options.scope,
      url: url ? redactProviderString(url, session) : null,
      elements,
      element_count: elements.length,
      raw_element_count: elementRefs.length,
      max_elements: options.max_elements,
      truncated: elementRefs.length > elements.length,
    },
  };
}

function isInteractivePageMapEntry(entry) {
  const role = firstString(entry.raw.role, entry.role);
  return role
    ? INTERACTIVE_PAGE_MAP_ROLES.has(role.toLowerCase()) && isVisiblePageMapEntry(entry.raw)
    : false;
}

function isVisiblePageMapEntry(raw) {
  const hidden = firstBoolean(raw.hidden, raw.isHidden, raw.ariaHidden, raw["aria-hidden"]);
  if (hidden === true) return false;

  const visible = firstBoolean(raw.visible, raw.isVisible);
  return visible ?? true;
}

function extractAgentBrowserSnapshotPayload(raw, output) {
  for (const candidate of [raw?.result, output?.result, raw?.stdout, output?.stdout]) {
    const parsed = parseMaybeJson(candidate);
    if (!parsed.ok) continue;
    if (looksLikeAgentBrowserSnapshot(parsed.value)) {
      return { ok: true, payload: parsed.value };
    }
  }

  return { ok: false };
}

function snapshotText(raw, output) {
  const extracted = extractAgentBrowserSnapshotPayload(raw, output);
  if (!extracted.ok) return output?.stdout ?? "";

  const payload = extracted.payload;
  const data = isPlainObject(payload?.data) ? payload.data : payload;
  return firstString(data?.snapshot, data?.text, output?.stdout) ?? "";
}

function parseMaybeJson(value) {
  if (isPlainObject(value)) return { ok: true, value };

  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false };
  }

  try {
    return { ok: true, value: JSON.parse(value.trim()) };
  } catch {
    return { ok: false };
  }
}

function looksLikeAgentBrowserSnapshot(value) {
  if (!isPlainObject(value)) return false;
  if (isPlainObject(value.data)) {
    return isPlainObject(value.data.refs) || typeof value.data.snapshot === "string";
  }
  return isPlainObject(value.refs) || typeof value.snapshot === "string";
}

function extractSnapshotEntries(snapshot) {
  const entries = new Map();

  for (const line of snapshot.split(/\r?\n/)) {
    const ref = line.match(/\[ref=([^,\]\s]+)/)?.[1];
    if (!ref || entries.has(ref)) continue;

    const role = line.match(/^\s*-\s*([^\s"]+)/)?.[1] ?? null;
    const label = extractQuotedSnapshotLabel(line);
    entries.set(ref, { ref, role, label });
  }

  return entries;
}

function extractQuotedSnapshotLabel(line) {
  const match = line.match(/"((?:\\.|[^"\\])*)"/);
  if (!match) return null;

  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

function orderedElementRefs(refs, snapshotEntries) {
  const ordered = [];
  const seen = new Set();

  for (const entry of snapshotEntries.values()) {
    ordered.push({ ...entry, raw: isPlainObject(refs[entry.ref]) ? refs[entry.ref] : {} });
    seen.add(entry.ref);
  }

  for (const [ref, raw] of Object.entries(refs)) {
    if (seen.has(ref)) continue;
    ordered.push({ ref, raw: isPlainObject(raw) ? raw : {} });
  }

  return ordered;
}

function normalizePageMapElement(entry, session, options) {
  const raw = entry.raw;
  const element = {
    ref: redactProviderString(entry.ref, session),
  };
  const role = firstString(raw.role, entry.role);
  const label = firstString(raw.name, raw.label, entry.label);
  const text = firstString(raw.text);
  const selectors = options.include_selectors
    ? normalizeSelectorCandidates(entry.ref, raw, session)
    : [];
  const visible = firstBoolean(raw.visible, raw.isVisible) ?? true;
  const enabled = normalizeEnabled(raw);
  const checked = firstBoolean(raw.checked, raw.isChecked);
  const value = options.include_values ? firstString(raw.value) : null;
  const bounds = options.include_bounds ? normalizeBounds(raw.bounds ?? raw.boundingBox ?? raw.box) : null;

  if (role) element.role = redactProviderString(role, session);
  if (label) element.label = redactProviderString(label, session);
  if (text && text !== label) element.text = redactProviderString(text, session);
  if (value) element.value = value;
  if (selectors.length > 0) element.selectors = selectors;
  if (visible !== null) element.visible = visible;
  if (enabled !== null) element.enabled = enabled;
  if (checked !== null) element.checked = checked;
  if (bounds) element.bounds = bounds;

  return element;
}

function normalizeSelectorCandidates(ref, raw, session) {
  const candidates = [];
  if (hasText(ref)) candidates.push(`@${ref}`);

  for (const selector of [raw.selector, raw.css, raw.xpath]) {
    if (hasText(selector)) candidates.push(selector.trim());
  }

  if (Array.isArray(raw.selectors)) {
    for (const selector of raw.selectors) {
      if (hasText(selector)) candidates.push(selector.trim());
    }
  }

  return Array.from(new Set(candidates))
    .slice(0, 5)
    .map((selector) => redactProviderString(selector, session));
}

function normalizeEnabled(raw) {
  const enabled = firstBoolean(raw.enabled, raw.isEnabled);
  if (enabled !== null) return enabled;
  if (typeof raw.disabled === "boolean") return !raw.disabled;
  return true;
}

function normalizeBounds(bounds) {
  if (!isPlainObject(bounds)) return null;

  const x = numberOrNull(bounds.x ?? bounds.left);
  const y = numberOrNull(bounds.y ?? bounds.top);
  const width = numberOrNull(bounds.width);
  const height = numberOrNull(bounds.height);
  if (x === null || y === null || width === null || height === null) return null;

  return { x, y, width, height };
}

function firstString(...values) {
  for (const value of values) {
    if (hasText(value)) return value.trim();
  }
  return null;
}

function firstBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return null;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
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

function normalizeScrollCommand(value) {
  const parts = (hasText(value) ? value.trim() : "down").split(/\s+/);
  if (parts.length > 2 || !SCROLL_DIRECTIONS.has(parts[0])) {
    return {
      ok: false,
      message: "scroll value must be up, down, left, right, or direction plus pixels.",
    };
  }

  if (parts.length === 1) {
    return { ok: true, args: [parts[0]] };
  }

  const pixels = Number(parts[1]);
  if (!Number.isInteger(pixels) || pixels < 1 || pixels > 10000) {
    return { ok: false, message: "scroll pixels must be an integer from 1 to 10000." };
  }

  return { ok: true, args: [parts[0], String(pixels)] };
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
      Object.entries(value)
        .filter(([key]) => !RAW_PROVIDER_OUTPUT_KEYS.has(key))
        .map(([key, item]) => [key, redactProviderValue(item, session)]),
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
    .replace(/fc[-_][A-Za-z0-9_=-]+/g, "[redacted-firecrawl-key]");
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
