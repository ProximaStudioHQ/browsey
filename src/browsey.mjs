import { validateRunActionInput } from "./actions/validation.mjs";
import { validatePrivateActionObservation } from "./actions/observation.mjs";
import {
  createQueuedActionTimeoutReceipt,
  runActionTransaction,
} from "./actions/runner.mjs";
import { runPromptLoop } from "./brain/loop.mjs";
import { createSessionId } from "./core/ids.mjs";
import {
  createProviderContext,
  createStartRuntimeContext,
  createStopRuntimeContext,
} from "./core/provider-context.mjs";
import {
  createBrainRequiredReceipt,
  createErrorReceipt,
} from "./core/receipts.mjs";
import { deriveCapabilities, hasPromptLoopCapability } from "./core/sessions.mjs";
import { SessionCoordinator } from "./core/session-coordinator.mjs";
import { LABEL } from "./core/labels.mjs";
import {
  TRACE_EVENT,
  createTraceContext,
  recordTraceEvent,
} from "./core/traces.mjs";
import {
  validatePageMapInput,
  validateRunCommandInput,
  validateRunPromptInput,
  validateStartSessionInput,
  validateStopSessionInput,
} from "./core/validation.mjs";
import { createFirecrawlAdapter } from "./providers/firecrawl/adapter.mjs";
import {
  enforceProviderReceiptBoundary,
  snapshotProviderAdapter,
} from "./providers/provider.mjs";

export function createBrowsey(options = {}) {
  const adapter = options.adapter ?? createFirecrawlAdapter(options.firecrawl ?? options);
  return new BrowseyClient(adapter, {
    actionClock: options.actionClock,
    actionDelay: options.actionDelay,
    setTimeout: options.setTimeout,
    clearTimeout: options.clearTimeout,
  });
}

export class BrowseyClient {
  #provider;
  #nativeCapabilities;
  #capabilities;
  #operations;
  #observeActionState;
  #actionClock;
  #actionDelay;
  #setTimeout;
  #clearTimeout;
  #coordinator;

  constructor(adapter, options = {}) {
    const snapshot = snapshotProviderAdapter(adapter);
    this.#provider = snapshot.provider;
    this.#nativeCapabilities = snapshot.native_capabilities;
    this.#operations = snapshot.operations;
    this.#observeActionState = snapshot.observe_action_state;
    this.#capabilities = deriveCapabilities(this.#nativeCapabilities, {
      action_observer: this.#observeActionState !== null,
    });
    this.#actionClock = options.actionClock ?? Date.now;
    this.#actionDelay = options.actionDelay;
    this.#setTimeout = options.setTimeout ?? globalThis.setTimeout;
    this.#clearTimeout = options.clearTimeout ?? globalThis.clearTimeout;
    this.#coordinator = new SessionCoordinator({
      now: this.#actionClock,
      setTimeout: this.#setTimeout,
      clearTimeout: this.#clearTimeout,
    });
  }

  capabilities() {
    return this.#capabilities;
  }

  async start_session(input = {}, context = {}) {
    const traceContext = this.#traceContext(context);
    const validation = validateStartSessionInput(input, traceContext, {
      provider: this.#provider,
      capabilities: this.#nativeCapabilities,
    });

    let receipt;
    if (!validation.ok) {
      receipt = this.#boundValidation("start_session", validation.receipt, input, traceContext);
    } else {
      const sessionId = createSessionId(traceContext.idFactory);
      const runtimeContext = createStartRuntimeContext(traceContext, {
        session_id: sessionId,
      });
      receipt = await this.#invoke(
        "start_session",
        validation.input,
        runtimeContext,
        this.#expectation("start_session", traceContext, sessionId),
      );
    }

    try {
      await traceFinal(traceContext, TRACE_EVENT.SESSION_START, "start_session", input, receipt);
    } catch (error) {
      // A successful start transfers cleanup ownership to the caller. Once the
      // session exists, final trace persistence cannot hide its session ID.
      if (receipt.ok !== true) throw error;
    }
    return receipt;
  }

  async run_prompt(input = {}, context = {}) {
    const traceContext = this.#traceContext(context);
    await traceStart(traceContext, TRACE_EVENT.PROMPT_START, "run_prompt", input);

    const validation = validateRunPromptInput(input, traceContext);
    let receipt;
    if (!validation.ok) {
      receipt = this.#boundValidation("run_prompt", validation.receipt, input, traceContext);
    } else if (context.brain && hasPromptLoopCapability(this.#capabilities)) {
      const result = await runPromptLoop({
        client: this,
        input: validation.input,
        brain: context.brain,
        trace: traceContext,
      });
      receipt = this.#bound(
        result,
        this.#expectation("run_prompt", traceContext, validation.input.session_id),
        traceContext,
      );
    } else {
      receipt = this.#bound(
        createBrainRequiredReceipt(
          { session_id: validation.input.session_id, provider: this.#provider },
          traceContext,
        ),
        this.#expectation("run_prompt", traceContext, validation.input.session_id),
        traceContext,
      );
    }

    await traceFinal(traceContext, TRACE_EVENT.PROMPT_END, "run_prompt", input, receipt);
    return receipt;
  }

  async run_action(input = {}, context = {}) {
    const traceContext = this.#traceContext(context);
    const validation = validateRunActionInput(input, traceContext);
    if (!validation.ok) {
      const receipt = this.#boundValidation(
        "run_action",
        validation.receipt,
        input,
        traceContext,
      );
      await traceFinal(traceContext, TRACE_EVENT.ACTION_END, "run_action", input, receipt);
      return receipt;
    }

    const deadlineAt = this.#actionClock() + validation.input.timeout_ms;
    const finish = async (result) => {
      const receipt = this.#bound(
        result,
        this.#expectation("run_action", traceContext, validation.input.session_id),
        traceContext,
      );
      await traceFinal(traceContext, TRACE_EVENT.ACTION_END, "run_action", input, receipt);
      return receipt;
    };

    return this.#coordinator.runExclusive(
      validation.input.session_id,
      {
        deadline_at: deadlineAt,
        onExpired: async () => finish(createQueuedActionTimeoutReceipt({
          input: validation.input,
          provider: this.#provider,
          context: traceContext,
        })),
      },
      async () => {
        await traceStart(traceContext, TRACE_EVENT.ACTION_START, "run_action", input);
        const receipt = await runActionTransaction({
          input: validation.input,
          provider: this.#provider,
          capabilities: this.#capabilities,
          observe: (observeInput, internalContext) =>
            this.#observeActionStateSafely(observeInput, internalContext),
          command: (commandInput, internalContext) =>
            this.#runActionCommand(commandInput, internalContext),
          context: traceContext,
          deadline_at: deadlineAt,
          now: this.#actionClock,
          delay: this.#actionDelay,
          recordPhase: (phase) => safeRecordTraceEvent(traceContext, {
            type: TRACE_EVENT.ACTION_PHASE,
            operation: "run_action",
            input: { phase },
          }),
        });
        return finish(receipt);
      },
    );
  }

  async run_command(input = {}, context = {}) {
    const traceContext = this.#traceContext(context);
    const validation = validateRunCommandInput(input, traceContext);
    if (!validation.ok) {
      const receipt = this.#boundValidation(
        "run_command",
        validation.receipt,
        input,
        traceContext,
      );
      await traceFinal(traceContext, TRACE_EVENT.COMMAND_END, "run_command", input, receipt);
      return receipt;
    }
    if (validation.input.command[0] === "page_map") {
      return this.page_map(input, traceContext);
    }

    return this.#coordinator.runShared(validation.input.session_id, async () => {
      await traceStart(traceContext, TRACE_EVENT.COMMAND_START, "run_command", input);
      const receipt = await this.#invoke(
        "run_command",
        validation.input,
        traceContext,
        this.#expectation("run_command", traceContext, validation.input.session_id),
      );
      await traceFinal(traceContext, TRACE_EVENT.COMMAND_END, "run_command", input, receipt);
      return receipt;
    });
  }

  async page_map(input = {}, context = {}) {
    const traceContext = this.#traceContext(context);
    const validation = validatePageMapInput(input, traceContext);
    if (!validation.ok) {
      const receipt = this.#boundValidation("page_map", validation.receipt, input, traceContext);
      await traceFinal(traceContext, TRACE_EVENT.PAGE_MAP, "page_map", input, receipt);
      return receipt;
    }
    return this.#coordinator.runShared(validation.input.session_id, async () => {
      const receipt = await this.#invoke(
        "page_map",
        validation.input,
        traceContext,
        this.#expectation("page_map", traceContext, validation.input.session_id),
      );
      await traceFinal(traceContext, TRACE_EVENT.PAGE_MAP, "page_map", input, receipt);
      return receipt;
    });
  }

  async stop_session(input = {}, context = {}) {
    const traceContext = this.#traceContext(context);
    const validation = validateStopSessionInput(input, traceContext);
    if (!validation.ok) {
      const receipt = this.#boundValidation(
        "stop_session",
        validation.receipt,
        input,
        traceContext,
      );
      await traceFinal(traceContext, TRACE_EVENT.SESSION_STOP, "stop_session", input, receipt);
      return receipt;
    }

    const deadlineAt = this.#actionClock() + validation.input.timeout_ms;
    const expectation = this.#expectation(
      "stop_session",
      traceContext,
      validation.input.session_id,
    );
    const finish = async (result) => {
      const receipt = this.#bound(result, expectation, traceContext);
      await traceFinal(traceContext, TRACE_EVENT.SESSION_STOP, "stop_session", input, receipt);
      return receipt;
    };

    return this.#coordinator.runExclusive(
      validation.input.session_id,
      {
        deadline_at: deadlineAt,
        onExpired: async () => finish(this.#stopTimeoutReceipt(
          validation.input.session_id,
          traceContext,
          "The stop deadline expired while waiting for the session.",
        )),
      },
      async () => {
        const controller = new AbortController();
        let deadlineWon = this.#actionClock() >= deadlineAt;
        if (deadlineWon) controller.abort();

        const remaining = Math.max(0, deadlineAt - this.#actionClock());
        let timer = null;
        if (!deadlineWon) {
          timer = this.#setTimeout(() => {
            deadlineWon = true;
            controller.abort();
          }, remaining);
        }

        let providerReceipt;
        try {
          const runtimeContext = createStopRuntimeContext(traceContext, {
            signal: controller.signal,
            deadline_at: deadlineAt,
          });
          providerReceipt = await this.#invoke(
            "stop_session",
            { ...validation.input, timeout_ms: remaining },
            runtimeContext,
            expectation,
          );
        } finally {
          if (timer !== null) this.#clearTimeout(timer);
        }

        if (deadlineWon) {
          return finish(this.#stopTimeoutReceipt(
            validation.input.session_id,
            traceContext,
            "The stop deadline expired during provider cleanup.",
          ));
        }
        return finish(providerReceipt);
      },
    );
  }

  #traceContext(context) {
    return createTraceContext(createProviderContext(context, this.#provider));
  }

  #expectation(operation, context, sessionId) {
    return {
      operation,
      provider: this.#provider,
      ...(sessionId === undefined ? {} : { session_id: sessionId }),
      trace_id: context.trace_id,
      action_id: context.action_id,
      native_capabilities: this.#nativeCapabilities,
      final_capabilities: this.#capabilities,
    };
  }

  #boundValidation(operation, receipt, input, context) {
    const sessionId = authoritativeSessionId(input);
    const canonical = sessionId === undefined || receipt.session_id === sessionId
      ? receipt
      : { ...receipt, session_id: sessionId };
    return this.#bound(
      canonical,
      this.#expectation(operation, context, sessionId),
      context,
    );
  }

  #bound(receipt, expectation, context) {
    return enforceProviderReceiptBoundary(expectation, receipt, context);
  }

  async #invoke(operation, input, context, expectation) {
    try {
      const receipt = await this.#operations[operation](input, context);
      return this.#bound(receipt, expectation, context);
    } catch {
      return this.#bound(null, expectation, context);
    }
  }

  async #observeActionStateSafely(input, context) {
    if (!this.#observeActionState) {
      return validatePrivateActionObservation(null);
    }
    try {
      return validatePrivateActionObservation(
        await this.#observeActionState(input, context),
      );
    } catch {
      return validatePrivateActionObservation(null);
    }
  }

  async #runActionCommand(input, context) {
    const validation = validateRunCommandInput(input, context);
    if (!validation.ok) {
      return this.#boundValidation("run_command", validation.receipt, input, context);
    }
    return this.#invoke(
      "run_command",
      validation.input,
      context,
      this.#expectation("run_command", context, validation.input.session_id),
    );
  }

  #stopTimeoutReceipt(sessionId, context, message) {
    return createErrorReceipt(
      "stop_session",
      LABEL.TIMEOUT,
      message,
      {
        session_id: sessionId,
        provider: this.#provider,
        retry_hint: "Retry stop_session to continue cleanup.",
      },
      context,
    );
  }
}

function authoritativeSessionId(input) {
  if (
    !input ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    typeof input.session_id !== "string" ||
    input.session_id.trim() === ""
  ) {
    return undefined;
  }
  return input.session_id.trim();
}

async function traceStart(context, type, operation, input) {
  await safeRecordTraceEvent(context, { type, operation, input });
}

async function traceFinal(context, type, operation, input, receipt) {
  await safeRecordTraceEvent(context, {
    type,
    operation,
    input,
    receipt,
  });
  if (isChallengeReceipt(receipt)) {
    await safeRecordTraceEvent(context, {
      type: TRACE_EVENT.CHALLENGE_DETECTED,
      operation,
      input,
      receipt,
    });
  }
}

async function safeRecordTraceEvent(context, fields) {
  try {
    await recordTraceEvent(context, fields);
  } catch (error) {
    if (context.trace?.strict === true) throw error;
  }
}

function isChallengeReceipt(receipt) {
  return Boolean(
    receipt?.challenge ||
      receipt?.human_required ||
      receipt?.status === "blocked",
  );
}
