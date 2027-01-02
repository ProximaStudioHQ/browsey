import { LABEL } from "../../core/labels.mjs";
import { redactEvidenceString, writeEvidenceArtifact } from "../../core/evidence.mjs";
import {
  createErrorReceipt,
  createReceipt,
  createCommandRejectedReceipt,
  createUnsupportedCapabilityReceipt,
  createUnsupportedSessionPromptReceipt,
} from "../../core/receipts.mjs";
import { evaluatePostcondition } from "../../core/postconditions.mjs";
import { selectorObservation, selectorVisibilityExpression, visibilitySelector } from "../../core/selector-visibility.mjs";
import { createSession, DEFAULT_FIRECRAWL_CAPABILITIES } from "../../core/sessions.mjs";
import { STATUS } from "../../core/statuses.mjs";
import { createSessionId } from "../../core/ids.mjs";
import { redactPublicUrl } from "../../core/evidence.mjs";
import {
  createProviderContext,
  getOperationRuntimeContext,
  getStartRuntimeContext,
  getStopRuntimeContext,
} from "../../core/provider-context.mjs";
import {
  TRACE_EVENT,
  recordTraceEvent,
  summarizeCommandForTrace,
} from "../../core/traces.mjs";
import { validatePageMapInput } from "../../core/validation.mjs";
import {
  denyFilterCommand,
  summarizePublicCommandOutput,
} from "../../core/commands.mjs";
import { createFirecrawlClient } from "./client.mjs";
import { FirecrawlProviderError, normalizeFirecrawlError } from "./errors.mjs";
import {
  ACTIVE_SURFACE_SNAPSHOT_COMMAND,
  ACTION_OBSERVATION_MAX_ELEMENTS,
  ACTION_OBSERVATION_SNAPSHOT_COMMAND,
  PAGE_MAP_SNAPSHOT_COMMAND,
  buildExecuteCode,
  commandVerb,
  decodeScreenshotBytes,
  normalizePageMap,
  parseOpenUrl,
  shellQuote,
  snapshotHasDialog,
  snapshotText,
  summarizePageMapExecuteOutput,
  summarizeScreenshotExecuteOutput,
} from "../agent-browser-commands.mjs";
import {
  getInternalActionContext,
  scrubInternalActionValue,
} from "../../actions/internal-context.mjs";
import { transformScreenshot } from "../../screenshots/transform.mjs";

const PROVIDER = "firecrawl";
const FIRECRAWL_LIFECYCLE_CAPABILITIES = DEFAULT_FIRECRAWL_CAPABILITIES;

const LIFECYCLE = Object.freeze({
  ACTIVE: "active",
  CLOSING: "closing",
  CLEANUP_FAILED: "cleanup_failed",
  STOPPED: "stopped",
});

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
export function createFirecrawlAdapter(options = {}) {
  return new FirecrawlAdapter(options);
}

export class FirecrawlAdapter {
  #client;
  #sessions = new Map();

  constructor(options = {}) {
    this.#client = options.client ?? createFirecrawlClient(options);
  }

  get name() {
    return PROVIDER;
  }

  capabilities() {
    return FIRECRAWL_LIFECYCLE_CAPABILITIES;
  }

  async start_session(input = {}, context = {}) {
    context = createProviderContext(context, this.name);
    const unsupportedRequest = unsupportedStartSessionOption(input, context);
    if (unsupportedRequest) return unsupportedRequest;

    const providerSummary = createProviderSummary({
      provider_operation: "browser.create",
      method: "POST",
      request: createSessionRequestSummary(input),
    });

    let providerSession;
    let ownedSession;
    try {
      assertOperationActive(context);
      const raw = await this.#client.createBrowserSession({
        ...input,
        ...(operationSignal(context) ? { signal: operationSignal(context) } : {}),
      });
      providerSession = normalizeStartedSession(raw);
      const sessionId = getStartRuntimeContext(context)?.session_id ??
        createSessionId(context.idFactory);
      ownedSession = {
        ...providerSession,
        session_id: sessionId,
        current_url: null,
        lifecycle: LIFECYCLE.ACTIVE,
      };
      // Ownership is committed before checking cancellation. A provider may
      // finish acquisition at the same instant the caller disconnects.
      this.#sessions.set(sessionId, ownedSession);
      assertOperationActive(context);
    } catch (error) {
      const cleanupConfirmed = ownedSession
        ? await this.#cleanupFailedStart(ownedSession, input.timeout_ms, context)
        : true;
      if (!cleanupConfirmed) {
        await recordProviderErrorAncillary(context, "start_session", providerSummary, error);
        return startCleanupFailedReceipt(ownedSession, normalizeFirecrawlError(error).label, context);
      }
      await recordProviderError(context, "start_session", providerSummary, error);
      return providerErrorReceipt(
        "start_session",
        error,
        ownedSession ? { session_id: ownedSession.session_id } : {},
        context,
      );
    }

    const sessionId = ownedSession.session_id;
    const publicSession = createSession({
      session_id: sessionId,
      provider: this.name,
      current_url: null,
      live_view_url: redactPublicUrl(
        providerSession.interactiveLiveViewUrl ?? providerSession.liveViewUrl ?? null,
      ),
      capabilities: this.capabilities(),
    });

    try {
      await recordProviderCall(context, "start_session", {
        ...providerSummary,
        response: createSessionResponseSummary(providerSession),
      });
    } catch {
      // Remote creation and local cleanup ownership are already committed.
      // Trace persistence is ancillary and cannot hide the authoritative ID.
    }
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
  }

  async #cleanupFailedStart(session, timeoutMs, context) {
    try {
      await this.#client.deleteBrowserSession(session.id, { timeout_ms: timeoutMs });
      session.lifecycle = LIFECYCLE.STOPPED;
      this.#sessions.delete(session.session_id);
      return true;
    } catch (error) {
      const normalized = normalizeSessionProviderError(session, error);
      if (normalized.label === LABEL.SESSION_EXPIRED) {
        this.#sessions.delete(session.session_id);
        return true;
      }
      session.lifecycle = LIFECYCLE.CLEANUP_FAILED;
      await recordProviderErrorAncillary(
        context,
        "start_session_cleanup",
        createProviderSummary({
          provider_operation: "browser.delete",
          method: "DELETE",
          session_id: session.session_id,
          request: timeoutRequestSummary({ timeout_ms: timeoutMs }),
        }),
        error,
      );
      return false;
    }
  }

  async stop_session(input = {}, context = {}) {
    context = createProviderContext(context, this.name);
    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);

    if (!session || session.lifecycle === LIFECYCLE.STOPPED) {
      return stoppedReceipt(sessionId, context);
    }

    const stopRuntime = getStopRuntimeContext(context);
    if (stopRuntime?.signal.aborted) {
      session.lifecycle = LIFECYCLE.CLEANUP_FAILED;
      return timeoutReceipt("stop_session", sessionId, context);
    }

    session.lifecycle = LIFECYCLE.CLOSING;

    const providerSummary = createProviderSummary({
      provider_operation: "browser.delete",
      method: "DELETE",
      session_id: sessionId,
      request: timeoutRequestSummary(input),
    });

    try {
      await this.#client.deleteBrowserSession(session.id, {
        ...input,
        ...(stopRuntime ? { signal: stopRuntime.signal } : {}),
      });
    } catch (error) {
      const normalized = normalizeSessionProviderError(session, error);
      if (normalized.label !== LABEL.SESSION_EXPIRED) {
        session.lifecycle = LIFECYCLE.CLEANUP_FAILED;
      }
      await recordProviderError(context, "stop_session", providerSummary, error);
      if (normalized.label === LABEL.SESSION_EXPIRED) {
        return stoppedReceipt(sessionId, context);
      }
      return providerErrorReceipt(
        "stop_session",
        error,
        { session_id: sessionId },
        context,
        session,
      );
    }

    session.lifecycle = LIFECYCLE.STOPPED;
    await recordProviderCall(context, "stop_session", providerSummary);
    return stoppedReceipt(sessionId, context);
  }

  async run_prompt(input = {}, context = {}) {
    context = createProviderContext(context, this.name);
    return createUnsupportedSessionPromptReceipt(
      { session_id: input.session_id, provider: this.name },
      context,
    );
  }

  async run_command(input = {}, context = {}) {
    context = createProviderContext(context, this.name);
    if (commandVerb(input.command) === "page_map") {
      return this.page_map(input, context);
    }

    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);

    if (!isActiveSession(session)) {
      return sessionExpiredReceipt("run_command", sessionId, context);
    }

    const internalAction = getInternalActionContext(context);
    const denied = internalAction ? { ok: true } : denyFilterCommand(input.command);
    if (!denied.ok) {
      return createCommandRejectedReceipt(
        "run_command",
        denied.message,
        { session_id: sessionId, provider: this.name },
        context,
      );
    }

    const command = internalAction && input.command[0] === "eval"
      ? { code: browserProbe(input.command[1]), verb: "eval" }
      : buildExecuteCode(input.command, input.screenshot ?? null);

    const providerSummary = createProviderSummary({
      provider_operation: "browser.execute",
      method: "POST",
      session_id: sessionId,
      request: executeRequestSummary(input, internalAction),
    });

    try {
      let beforeState = { url: session.current_url };
      if (["page_changed", "url_changed"].includes(input.postcondition?.kind)) {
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
        ...(operationSignal(context) ? { signal: operationSignal(context) } : {}),
      });
      const output = normalizeExecuteOutput(raw, session);
      let receiptOutput = command.evidence_kind === "screenshot"
        ? summarizeScreenshotExecuteOutput(output)
        : internalAction
          ? output
          : summarizePublicCommandOutput(input.command, output);
      if (internalAction?.mode === "dispatch") {
        receiptOutput = scrubInternalActionValue(receiptOutput, context);
      }
      let evidence = {};
      const failed =
        raw?.success === false || raw?.error || output.exit_code !== 0 || output.killed;
      await recordProviderCall(context, "run_command", {
        ...providerSummary,
        response: executeResponseSummary(output),
      }, {
        ok: !failed,
        label: failed ? (output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED) : null,
      });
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

      if (command.verb === "open") {
        const openedUrl = parseOpenUrl(input.command);
        if (openedUrl) session.current_url = openedUrl;
      }

      if (command.evidence_kind === "screenshot") {
        const screenshot = await writeScreenshotEvidence(
          raw,
          session,
          context,
          input.screenshot ?? null,
        );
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
        if ("observation_failed" in postcondition && postcondition.observation_failed) {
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
      normalizeSessionProviderError(session, error);
      await recordProviderError(context, "run_command", providerSummary, error);
      return providerErrorReceipt(
        "run_command",
        error,
        { session_id: sessionId },
        context,
        session,
      );
    }
  }

  async observe_action_state(input = {}, context = {}) {
    context = createProviderContext(context, this.name);
    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);
    if (!isActiveSession(session)) {
      return {
        ok: false,
        label: LABEL.SESSION_EXPIRED,
        message: "Browser session is unknown, stopped, or expired.",
      };
    }

    const observation = await observeActionState(
      this.#client,
      session,
      input,
      context,
    );
    if (!observation.ok) {
      return {
        ok: false,
        label: observation.label ?? LABEL.OBSERVATION_FAILED,
        message: observation.message ?? "Action state observation failed.",
      };
    }
    return { ok: true, state: observation.state };
  }

  async page_map(input = {}, context = {}) {
    context = createProviderContext(context, this.name);
    const validation = validatePageMapInput(input, context);
    if (!validation.ok) return validation.receipt;

    const options = validation.input;
    const sessionId = options.session_id;
    const session = this.#sessions.get(sessionId);

    if (!isActiveSession(session)) {
      return sessionExpiredReceipt("page_map", sessionId, context);
    }

    const providerSummary = createProviderSummary({
      provider_operation: "browser.execute",
      method: "POST",
      session_id: sessionId,
      request: executeRequestSummary({ ...options, command: "page_map" }),
    });

    try {
      const deadlineAt = Date.now() + options.timeout_ms;
      const raw = await this.#client.executeBrowserSession(session.id, {
        code: PAGE_MAP_SNAPSHOT_COMMAND,
        timeout_ms: options.timeout_ms,
        ...(operationSignal(context) ? { signal: operationSignal(context) } : {}),
      });
      const output = normalizeExecuteOutput(raw, session);
      const failed =
        raw?.success === false || raw?.error || output.exit_code !== 0 || output.killed;
      await recordProviderCall(context, "page_map", {
        ...providerSummary,
        response: executeResponseSummary(output),
      }, {
        ok: !failed,
        label: failed ? (output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED) : null,
      });
      if (failed) {
        return createReceipt(
          {
            operation: "page_map",
            ok: false,
            session_id: sessionId,
            provider: this.name,
            label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output: summarizePageMapExecuteOutput(output, (value) =>
              redactEvidenceString(redactProviderString(value, session))),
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

      let activeObservation = null;
      const activeTimeout = deadlineAt - Date.now();
      if (activeTimeout >= 1000 && snapshotHasDialog(raw, output)) {
        try {
          const activeRaw = await this.#client.executeBrowserSession(session.id, {
            code: ACTIVE_SURFACE_SNAPSHOT_COMMAND,
            timeout_ms: activeTimeout,
            ...(operationSignal(context) ? { signal: operationSignal(context) } : {}),
          });
          const activeOutput = normalizeExecuteOutput(activeRaw, session);
          const activeFailed = activeRaw?.success === false ||
            activeRaw?.error || activeOutput.exit_code !== 0 || activeOutput.killed;
          await recordProviderCall(context, "page_map.active_surface", {
            provider_operation: "browser.execute",
            method: "POST",
            session_id: sessionId,
            request: { command: "page_map.active_surface", timeout_ms: activeTimeout },
            response: executeResponseSummary(activeOutput),
          }, {
            ok: !activeFailed,
            label: activeFailed
              ? (activeOutput.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED)
              : null,
          });
          if (!activeFailed) activeObservation = { raw: activeRaw, output: activeOutput };
        } catch (error) {
          await recordProviderError(context, "page_map.active_surface", error);
        }
      }

      const normalized = normalizePageMap(
        raw,
        output,
        session,
        options,
        (value) => redactProviderString(value, session),
        activeObservation,
      );
      if (!normalized.ok) {
        return createReceipt(
          {
            operation: "page_map",
            ok: false,
            session_id: sessionId,
            provider: this.name,
            label: LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output: summarizePageMapExecuteOutput(output, (value) =>
              redactEvidenceString(redactProviderString(value, session))),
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
      normalizeSessionProviderError(session, error);
      await recordProviderError(context, "page_map", providerSummary, error);
      return providerErrorReceipt(
        "page_map",
        error,
        { session_id: sessionId },
        context,
        session,
      );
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

// Firecrawl receives a Bash script. Pass the probe as quoted input so the
// remote agent-browser process never receives its contents as arguments.
function browserProbe(source) {
  return `agent-browser eval --stdin <<< ${shellQuote(source)}`;
}

async function observePostconditionState(client, session, input, context) {
  const selector = visibilitySelector(input.postcondition);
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
      code: selector === null
        ? PAGE_MAP_SNAPSHOT_COMMAND
        : browserProbe(selectorVisibilityExpression(selector)),
      timeout_ms: input.timeout_ms,
      ...(operationSignal(context) ? { signal: operationSignal(context) } : {}),
    });
    const output = normalizeExecuteOutput(raw, session);
    const failed =
      raw?.success === false || raw?.error || output.exit_code !== 0 || output.killed;
    await recordProviderCall(context, "run_command", {
      ...providerSummary,
      response: executeResponseSummary(output),
    }, {
      ok: !failed,
      label: failed ? (output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED) : null,
    });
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

    if (selector !== null) return selectorObservation(output, session.current_url);
    const pageMap = normalizePageMap(
      raw,
      output,
      session,
      {
        scope: "viewport",
        include_bounds: true,
        include_selectors: true,
        include_values: true,
        max_elements: 100,
      },
      (value) => redactProviderString(value, session),
    );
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
    const normalized = normalizeSessionProviderError(session, error);
    await recordProviderError(context, "run_command", providerSummary, error);
    return {
      ok: false,
      label: normalized.label,
      message: normalized.message,
    };
  }
}

async function observeActionState(client, session, input, context) {
  const providerSummary = createProviderSummary({
    provider_operation: "browser.execute",
    method: "POST",
    session_id: session.session_id,
    request: {
      command: "action.observe",
      timeout_ms: input.timeout_ms,
    },
  });

  try {
    const raw = await client.executeBrowserSession(session.id, {
      code: ACTION_OBSERVATION_SNAPSHOT_COMMAND,
      timeout_ms: input.timeout_ms,
      ...(operationSignal(context) ? { signal: operationSignal(context) } : {}),
    });
    const output = normalizeExecuteOutput(raw, session);
    const failed =
      raw?.success === false || raw?.error || output.exit_code !== 0 || output.killed;
    await recordProviderCall(context, "run_command", {
      ...providerSummary,
      response: executeResponseSummary(output),
    }, {
      ok: !failed,
      label: failed ? (output.killed ? LABEL.TIMEOUT : LABEL.OBSERVATION_FAILED) : null,
    });
    if (failed) {
      return {
        ok: false,
        label: output.killed ? LABEL.TIMEOUT : LABEL.OBSERVATION_FAILED,
        message: output.killed
          ? "Action state observation timed out."
          : "Action state observation failed.",
      };
    }

    const normalized = normalizePageMap(
      raw,
      output,
      session,
      {
        mode: "action",
        scope: "document",
        include_bounds: true,
        include_selectors: true,
        include_values: true,
        max_elements: ACTION_OBSERVATION_MAX_ELEMENTS,
      },
      (value) => redactProviderString(value, session),
    );
    if (!normalized.ok) {
      return {
        ok: false,
        label: LABEL.OBSERVATION_FAILED,
        message: normalized.message,
      };
    }

    if ("url_observed" in normalized.page_map && normalized.page_map.url_observed && normalized.page_map.url) {
      session.current_url = normalized.page_map.url;
    }
    return { ok: true, state: normalized.page_map };
  } catch (error) {
    const normalized = normalizeSessionProviderError(session, error);
    await recordProviderError(context, "run_command", providerSummary, error);
    return {
      ok: false,
      label: normalized.label === LABEL.SESSION_EXPIRED
        ? LABEL.SESSION_EXPIRED
        : LABEL.OBSERVATION_FAILED,
      message: normalized.label === LABEL.SESSION_EXPIRED
        ? normalized.message
        : "Action state observation failed.",
    };
  }
}

async function recordPostconditionTrace(context, operation, postcondition, result) {
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.POSTCONDITION,
    operation,
    provider: PROVIDER,
    input: {
      postcondition,
      details: result.details,
    },
    ok: result.ok,
    label: result.label,
  });
}

function needsPostconditionObservation(kind) {
  return kind !== "none";
}

function operationSignal(context) {
  return getOperationRuntimeContext(context)?.signal ?? null;
}

function assertOperationActive(context) {
  if (operationSignal(context)?.aborted) {
    const error = new Error("Browsey operation was aborted.");
    error.name = "AbortError";
    throw error;
  }
}

function postconditionFailedReceipt(operation, session, output, postcondition, context) {
  return createReceipt(
    {
      operation,
      ok: false,
      session_id: session.session_id,
      provider: PROVIDER,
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
      provider: PROVIDER,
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

async function recordProviderCall(context, operation, summary, options = {}) {
  const ok = options.ok ?? true;
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.PROVIDER_CALL,
    operation,
    provider: PROVIDER,
    input: summary,
    ok,
    label: ok ? null : options.label ?? LABEL.PROVIDER_FAILED,
  });
}

async function recordProviderError(context, operation, summary, error) {
  const normalized = normalizeFirecrawlError(error);
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.PROVIDER_ERROR,
    operation,
    provider: PROVIDER,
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

async function recordProviderErrorAncillary(context, operation, summary, error) {
  try {
    await recordProviderError(context, operation, summary, error);
  } catch {
    // Cleanup ownership and its retry handle outrank strict trace persistence.
  }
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

function executeRequestSummary(input = {}, internalAction = null) {
  return {
    command: internalAction?.trace_command ??
      summarizeCommandForTrace(input.command ?? null),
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
      provider: PROVIDER,
      status: STATUS.STOPPED,
      label: LABEL.TASK_SUCCEEDED,
    },
    context,
  );
}

function timeoutReceipt(operation, sessionId, context) {
  return createErrorReceipt(
    operation,
    LABEL.TIMEOUT,
    "Firecrawl cleanup timed out.",
    {
      session_id: sessionId,
      provider: PROVIDER,
      retry_hint: "Retry cleanup for this browser session.",
    },
    context,
  );
}

function startCleanupFailedReceipt(session, startLabel, context) {
  return createErrorReceipt(
    "start_session",
    LABEL.CLEANUP_FAILED,
    "Browser session startup failed and cleanup was not confirmed.",
    {
      session_id: session.session_id,
      provider: PROVIDER,
      details: { start_label: startLabel },
      retry_hint: "Retry stop_session with this session ID to finish cleanup.",
    },
    context,
  );
}

function providerErrorReceipt(operation, error, options, context, session = null) {
  const normalized = normalizeSessionProviderError(session, error);
  return createErrorReceipt(
    operation,
    normalized.label,
    normalized.message,
    {
      ...options,
      provider: PROVIDER,
      retry_hint: normalized.retry_hint,
    },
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
      provider: PROVIDER,
      retry_hint: "Start a new browser session.",
    },
    context,
  );
}

function normalizeSessionProviderError(session, error) {
  const normalized = normalizeFirecrawlError(error);
  if (session && normalized.label === LABEL.SESSION_EXPIRED) {
    session.lifecycle = LIFECYCLE.STOPPED;
  }
  return normalized;
}

function isActiveSession(session) {
  return Boolean(session) && session.lifecycle === LIFECYCLE.ACTIVE;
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

async function writeScreenshotEvidence(raw, session, context, options = null) {
  const bytes = decodeScreenshotBytes(raw?.stdout);
  const transformed = await transformScreenshot(bytes, options);
  const artifact = await writeEvidenceArtifact(context, {
    kind: "screenshot",
    name: "screenshot",
    session_id: session.session_id,
    content_type: transformed.content_type,
    data: transformed.data,
    metadata: {
      provider: PROVIDER,
      source: "agent-browser-screenshot",
      ...transformed.metadata,
    },
  });
  return {
    ...artifact,
    byte_length: transformed.data.byteLength,
    ...transformed.metadata,
  };
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function hasText(value) {
  return typeof value === "string" && value.trim() !== "";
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

function unsupportedStartSessionOption(input, context) {
  if (input.url) {
    return createUnsupportedCapabilityReceipt(
      "start_session",
      "Firecrawl Browser Sandbox session creation cannot navigate to an initial URL in this slice.",
      { provider: PROVIDER },
      context,
    );
  }

  if (input.viewport) {
    return createUnsupportedCapabilityReceipt(
      "start_session",
      "Firecrawl Browser Sandbox session creation cannot set viewport in this slice.",
      { provider: PROVIDER },
      context,
    );
  }

  if (input.storage_state) {
    return createUnsupportedCapabilityReceipt(
      "start_session",
      "Firecrawl Browser Sandbox session creation cannot inject storage_state; use the local provider for storage_state-backed auth.",
      { provider: PROVIDER },
      context,
    );
  }

  return null;
}

function stringOrNull(value) {
  return typeof value === "string" && value !== "" ? value : null;
}
