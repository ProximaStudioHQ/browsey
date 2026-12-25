import { validateRunActionInput } from "./actions/validation.mjs";
import { validatePrivateActionObservation } from "./actions/observation.mjs";
import { PRIVATE_TEXT_EXPRESSION, sawNoPrivateText } from "./actions/private-field.mjs";
import {
  createInternalActionContext,
  getInternalActionContext,
} from "./actions/internal-context.mjs";
import {
  createQueuedActionTimeoutReceipt,
  runActionTransaction,
} from "./actions/runner.mjs";
import {
  buildDomCollectionDiscoveryCommand,
  buildDomEntryGuardCommand,
  buildDomItemExecutionCommand,
  buildDomPointerProofCommand,
  buildDomPointerTargetCommand,
  parseDomHelperOutput,
  parseDomEntryGuardOutput,
  parseDomPointerProofOutput,
  parseDomPointerTargetOutput,
} from "./batches/dom-helper.mjs";
import { executeBatch } from "./batches/executor.mjs";
import { ENTRY_GUARD_INSPECTOR } from "./batches/guards.mjs";
import { createFileBatchLedgerStore } from "./batches/ledger-store.mjs";
import { assertValidBatchPlan } from "./batches/schema.mjs";
import { dispatchPacedPointerClick } from "./actions/pointer.mjs";
import { runPromptLoop } from "./brain/loop.mjs";
import { createCaptureRecord } from "./capture/schema.mjs";
import { createFileCaptureStore } from "./capture/store.mjs";
import { createSessionId } from "./core/ids.mjs";
import { sanitizePublicEvidenceOutput } from "./core/evidence.mjs";
import {
  createOperationRuntimeContext,
  createProviderContext,
  createStartRuntimeContext,
  createTypedValuesContext,
  SESSION_TYPED_VALUES,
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
  publicCommandSensitiveValues,
  scrubPublicCommandReceipt,
  scrubPublicReceiptKnownValues,
  summarizePublicCommandOutput,
} from "./core/commands.mjs";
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
import { PROTOCOL_GUARD_CONTROL } from "./providers/local/protocol-guard.mjs";

export function createBrowsey(options = {}) {
  const adapter = options.adapter ?? createFirecrawlAdapter(options.firecrawl ?? options);
  return new BrowseyClient(adapter, {
    actionClock: options.actionClock,
    actionDelay: options.actionDelay,
    setTimeout: options.setTimeout,
    clearTimeout: options.clearTimeout,
    captureStore: options.captureStore,
    capture: options.capture,
    batchLedgerStore: options.batchLedgerStore,
    batchDelay: options.batchDelay,
    batchRandom: options.batchRandom,
    batchHelpers: options.batchHelpers,
  });
}

export class BrowseyClient {
  #provider;
  #nativeCapabilities;
  #capabilities;
  #operations;
  #observeActionState;
  #protocolGuardControl;
  #actionClock;
  #actionDelay;
  #setTimeout;
  #clearTimeout;
  #coordinator;
  #captureStore;
  #captureOptions;
  #batchLedgerStore;
  #batchDelay;
  #batchRandom;
  #sessionSensitiveValues = new Map();

  constructor(adapter, options = {}) {
    const snapshot = snapshotProviderAdapter(adapter);
    this.#provider = snapshot.provider;
    this.#nativeCapabilities = snapshot.native_capabilities;
    this.#operations = snapshot.operations;
    this.#observeActionState = snapshot.observe_action_state;
    this.#protocolGuardControl = snapshot.protocol_guard_control;
    this.#capabilities = deriveCapabilities(this.#nativeCapabilities, {
      action_observer: this.#observeActionState !== null,
      protocol_guard: this.#protocolGuardControl !== null,
      batch_helpers: options.batchHelpers ??
        ["local", "steel"].includes(this.#provider),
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
    this.#captureStore = options.captureStore ?? null;
    this.#captureOptions = options.capture ?? {};
    this.#batchLedgerStore = options.batchLedgerStore ?? null;
    this.#batchDelay = options.batchDelay;
    this.#batchRandom = options.batchRandom;
  }

  capabilities() {
    return this.#capabilities;
  }

  [PROTOCOL_GUARD_CONTROL](input) {
    if (this.#protocolGuardControl === null) {
      throw new Error("The configured provider cannot attest protocol-read-only replay.");
    }
    return this.#protocolGuardControl(input);
  }

  async start_session(input = {}, context = {}) {
    return this.#withCapture("start_session", input, context, (cleanContext) =>
      this.#startSession(input, cleanContext));
  }

  async #startSession(input = {}, context = {}) {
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
      if (receipt.ok === true || receipt.label === LABEL.CLEANUP_FAILED) {
        this.#sessionSensitiveValues.set(sessionId, new Set());
      }
    }

    try {
      await traceFinal(traceContext, TRACE_EVENT.SESSION_START, "start_session", input, receipt);
    } catch (error) {
      // A successful start transfers cleanup ownership to the caller. A failed
      // start whose cleanup is still pending does too. Once either receipt
      // carries an owned session, final trace persistence cannot hide its ID.
      if (receipt.ok !== true && receipt.label !== LABEL.CLEANUP_FAILED) throw error;
    }
    return receipt;
  }

  async run_prompt(input = {}, context = {}) {
    return this.#withCapture("run_prompt", input, context, (cleanContext) =>
      this.#runPrompt(input, cleanContext));
  }

  async #runPrompt(input = {}, context = {}) {
    const traceContext = this.#traceContext(context, input?.session_id);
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

    receipt = this.#scrubSessionReceipt(receipt, validation.input?.session_id);
    await traceFinal(traceContext, TRACE_EVENT.PROMPT_END, "run_prompt", input, receipt);
    return receipt;
  }

  async run_action(input = {}, context = {}) {
    return this.#withCapture("run_action", input, context, (cleanContext, captureMetadata) =>
      this.#runAction(input, cleanContext, captureMetadata));
  }

  async #runAction(input = {}, context = {}, captureMetadata = null) {
    const traceContext = this.#traceContext(context, input?.session_id);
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
    const typedValues = ["fill", "select"].includes(validation.input.action.type)
      ? [validation.input.action.value]
      : [];
    if (validation.input.action.secret !== false) {
      this.#rememberSessionValues(validation.input.session_id, typedValues);
    }
    this.#rememberSessionValues(
      validation.input.session_id,
      getInternalActionContext(traceContext)?.sensitive_values ?? [],
    );
    const finish = async (result) => {
      const bounded = this.#bound(
        result,
        this.#expectation("run_action", traceContext, validation.input.session_id),
        traceContext,
      );
      const receipt = this.#scrubSessionReceipt(
        bounded,
        validation.input.session_id,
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
          beforeDispatch: typeof captureMetadata === "function" &&
            validation.input.action.type === "click" &&
            validation.input.action.target?.role === "button" &&
            this.#protocolGuardControl !== null
            ? async () => {
                let metadata = null;
                try {
                  const inspected = await this.#protocolGuardControl({
                    session_id: validation.input.session_id,
                    operation: "inspect_button_metadata",
                    target: validation.input.action.target,
                  });
                  if (inspected?.ok === true) {
                    metadata = { button_kind: inspected.button_kind };
                  }
                } catch {
                  // Missing structural evidence leaves the capture safely
                  // unpromotable; it does not change the action transaction.
                }
                captureMetadata(metadata);
              }
            : null,
        }).finally(async () => {
          // Also when it failed halfway, because the text may be in the field.
          if (validation.input.action.secret === false) {
            await this.#keepPrivateText(
              validation.input.session_id, typedValues, deadlineAt, traceContext,
            );
          }
        });
        return finish(receipt);
      },
    );
  }

  async screenshot(input = {}, context = {}) {
    if (!input || Object.getPrototypeOf(input) !== Object.prototype) {
      return this.run_command(input, context);
    }
    const {
      session_id: sessionId,
      timeout_ms: timeoutMs,
      metadata,
      ...screenshot
    } = input;
    return this.run_command({
      session_id: sessionId,
      command: ["screenshot"],
      ...(Object.keys(screenshot).length === 0 ? {} : { screenshot }),
      ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
      ...(metadata === undefined ? {} : { metadata }),
    }, context);
  }

  async run_command(input = {}, context = {}) {
    const captureOperation = captureCommandOperation(input);
    return this.#withCapture(captureOperation, input, context, (cleanContext) =>
      this.#runCommand(input, cleanContext));
  }

  async #runCommand(input = {}, context = {}) {
    const traceContext = this.#traceContext(context, input?.session_id);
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

    const deadlineAt = this.#actionClock() + validation.input.timeout_ms;
    const typedValues = publicCommandSensitiveValues(validation.input.command);
    let readable = validation.input.secret === false;
    if (!readable) {
      this.#rememberSessionValues(validation.input.session_id, typedValues);
    }
    const expectation = this.#expectation(
      "run_command",
      traceContext,
      validation.input.session_id,
    );
    const finish = async (result) => {
      const bounded = this.#bound(result, expectation, traceContext);
      const summarized = bounded?.output
        ? { ...bounded, output: summarizePublicCommandOutput(validation.input.command, bounded.output) }
        : bounded;
      const receipt = this.#scrubSessionReceipt(
        readable
          ? summarized
          : scrubPublicCommandReceipt(summarized, validation.input.command),
        validation.input.session_id,
        { textOutput: validation.input.command[0] === "get" && validation.input.command[1] === "text" },
      );
      await traceFinal(traceContext, TRACE_EVENT.COMMAND_END, "run_command", input, receipt);
      return receipt;
    };

    return this.#coordinator.runExclusive(
      validation.input.session_id,
      {
        deadline_at: deadlineAt,
        onExpired: async () => finish(createErrorReceipt(
          "run_command",
          LABEL.TIMEOUT,
          "The command deadline expired while waiting for the session.",
          {
            session_id: validation.input.session_id,
            provider: this.#provider,
            retry_hint: "Inspect the session before deciding whether to retry.",
          },
          traceContext,
        )),
      },
      async () => {
        await traceStart(traceContext, TRACE_EVENT.COMMAND_START, "run_command", input);
        const result = await this.#invoke("run_command", validation.input, traceContext, expectation);
        const late = result?.ok && this.#actionClock() > deadlineAt;
        // Also when the command came back late, because the text may be in the field.
        if (readable) {
          readable = !(await this.#keepPrivateText(
            validation.input.session_id, typedValues, deadlineAt, traceContext,
          ));
        }
        // Keep the session lock until dispatch actually settles. A provider can
        // report success after the caller’s overall time budget has expired.
        if (late) {
          return finish(createErrorReceipt("run_command", LABEL.TIMEOUT,
            "The browser finished after the command deadline.", {
              session_id: validation.input.session_id, provider: this.#provider,
              retry_hint: "Check the result before repeating any write. Stop and restart an unresponsive session.",
            }, traceContext));
        }
        return finish(result);
      },
    );
  }

  async page_map(input = {}, context = {}) {
    return this.#withCapture("page_map", input, context, (cleanContext) =>
      this.#pageMap(input, cleanContext));
  }

  async run_batch(input = {}, context = {}) {
    const traceContext = this.#traceContext(context, input?.session_id);
    const validation = validateRunBatchInput(input);
    if (!validation.ok) {
      const receipt = createErrorReceipt(
        "run_batch",
        LABEL.VALIDATION_FAILED,
        validation.message,
        {
          session_id: authoritativeSessionId(input),
          provider: this.#provider,
          retry_hint: "Correct the Batch Plan and retry.",
        },
        traceContext,
      );
      await traceFinal(
        traceContext,
        TRACE_EVENT.BATCH_END,
        "run_batch",
        batchTraceInput(input),
        receipt,
      );
      return receipt;
    }

    if (this.#capabilities.batch_execution.supported !== true) {
      const receipt = createErrorReceipt(
        "run_batch",
        LABEL.UNSUPPORTED_CAPABILITY,
        "The configured provider cannot run Browsey Batch Plans.",
        {
          session_id: validation.input.session_id,
          provider: this.#provider,
          retry_hint: "Use a provider with command and action-observation support.",
        },
        traceContext,
      );
      await traceFinal(
        traceContext,
        TRACE_EVENT.BATCH_END,
        "run_batch",
        batchTraceInput(validation.input),
        receipt,
      );
      return receipt;
    }

    const deadlineAt = this.#actionClock() + validation.input.timeout_ms;
    const finish = async (receipt) => {
      const safe = sanitizePublicEvidenceOutput(receipt);
      await traceFinal(
        traceContext,
        TRACE_EVENT.BATCH_END,
        "run_batch",
        batchTraceInput(validation.input),
        safe,
      );
      return safe;
    };

    return this.#coordinator.runExclusive(
      validation.input.session_id,
      {
        deadline_at: deadlineAt,
        onExpired: async () => finish(createErrorReceipt(
          "run_batch",
          LABEL.TIMEOUT,
          "The batch deadline expired while waiting for the session.",
          {
            session_id: validation.input.session_id,
            provider: this.#provider,
            retry_hint: "Inspect the batch ledger before retrying the same run key.",
          },
          traceContext,
        )),
      },
      async () => {
        await traceStart(
          traceContext,
          TRACE_EVENT.BATCH_START,
          "run_batch",
          batchTraceInput(validation.input),
        );
        try {
          this.#batchLedgerStore ??= createFileBatchLedgerStore();
          const internalCommand = (
            command,
            mode,
            sensitiveValues = [],
            traceCommand = ["eval", "[browsey-batch-helper]"],
          ) => {
            const timeoutMs = batchCommandTimeout(deadlineAt, this.#actionClock);
            return this.#runBatchCommand(
              {
                session_id: validation.input.session_id,
                command,
                timeout_ms: timeoutMs,
              },
              traceContext,
              mode,
              sensitiveValues,
              traceCommand,
            );
          };
          const result = await executeBatch({
            plan: validation.input.plan,
            session_id: validation.input.session_id,
            provider: this.#provider,
            trace_id: traceContext.trace_id,
            action_id: traceContext.action_id,
            ledger_store: this.#batchLedgerStore,
            inspect_guards: async (guards) => {
              const receipt = await internalCommand(
                buildDomEntryGuardCommand(guards),
                "observation",
              );
              if (receipt?.ok !== true) return batchProviderFailure(receipt);
              return parseDomEntryGuardOutput(receipt);
            },
            observe: () => {
              const timeoutMs = batchCommandTimeout(deadlineAt, this.#actionClock);
              if (timeoutMs === 0) {
                return { ok: false, label: LABEL.TIMEOUT };
              }
              return this.#observeActionStateSafely(
                {
                  session_id: validation.input.session_id,
                  timeout_ms: timeoutMs,
                },
                createInternalActionContext(traceContext, {
                  mode: "observation",
                  trace_command: ["page_map", "[browsey-batch-guard]"],
                }),
              );
            },
            discover: async () => {
              const receipt = await internalCommand(
                buildDomCollectionDiscoveryCommand(validation.input.plan),
                "observation",
              );
              if (receipt?.ok !== true) return batchProviderFailure(receipt);
              return parseDomHelperOutput(receipt);
            },
            execute_item: async ({ raw_key: rawKey }) => {
              const command = buildDomItemExecutionCommand({
                plan: validation.input.plan,
                raw_key: rawKey,
              });
              const receipt = await internalCommand(
                command,
                "dispatch",
                [rawKey, command[2]],
              );
              if (receipt?.ok !== true) {
                return {
                  ...batchProviderFailure(receipt),
                  dispatched: receipt?.details?.dispatch_state === "not_started"
                    ? false
                    : null,
                  proofs: [],
                };
              }
              return parseDomHelperOutput(receipt);
            },
            execute_pointer_item: async ({ raw_key: rawKey }) =>
              this.#executePointerBatchItem({
                plan: validation.input.plan,
                rawKey,
                sessionId: validation.input.session_id,
                deadlineAt,
                traceContext,
                internalCommand,
              }),
            deadline_at: deadlineAt,
            context: {
              idFactory: traceContext.idFactory,
              clock: this.#actionClock,
              ...(this.#batchDelay === undefined ? {} : { delay: this.#batchDelay }),
              ...(this.#batchRandom === undefined ? {} : { random: this.#batchRandom }),
            },
          });
          return finish(result);
        } catch (error) {
          return finish(createErrorReceipt(
            "run_batch",
            batchErrorLabel(error),
            "Browsey could not complete the Batch Plan.",
            {
              session_id: validation.input.session_id,
              provider: this.#provider,
              retry_hint: "Inspect the batch ledger before retrying the same run key.",
              details: { code: batchErrorCode(error) },
            },
            traceContext,
          ));
        }
      },
    );
  }

  async batch_status(input = {}, context = {}) {
    const traceContext = this.#traceContext(context);
    if (
      !isPlainObject(input) ||
      Object.keys(input).length !== 1 ||
      typeof input.ledger_id !== "string" ||
      !/^bld_[a-f0-9]{32}$/.test(input.ledger_id)
    ) {
      return createErrorReceipt(
        "batch_status",
        LABEL.VALIDATION_FAILED,
        "ledger_id must be one valid Browsey batch ledger ID.",
        { provider: this.#provider },
        traceContext,
      );
    }
    try {
      this.#batchLedgerStore ??= createFileBatchLedgerStore();
      const ledger = await this.#batchLedgerStore.read(input.ledger_id);
      return {
        ok: true,
        operation: "batch_status",
        status: "succeeded",
        label: LABEL.TASK_SUCCEEDED,
        provider: this.#provider,
        action_id: traceContext.action_id,
        trace_id: traceContext.trace_id,
        ledger: publicBatchLedger(ledger),
      };
    } catch (error) {
      return createErrorReceipt(
        "batch_status",
        LABEL.TASK_FAILED,
        "Browsey could not read the requested batch ledger.",
        {
          provider: this.#provider,
          details: { code: batchErrorCode(error) },
        },
        traceContext,
      );
    }
  }

  async [ENTRY_GUARD_INSPECTOR]({ session_id: sessionId, guards } = {}, context = {}) {
    const traceContext = this.#traceContext(context, sessionId);
    const deadlineAt = this.#actionClock() + 30_000;
    if (
      typeof sessionId !== "string" ||
      !/^bsn_[A-Za-z0-9_-]+$/.test(sessionId)
    ) {
      return { ok: false, label: LABEL.VALIDATION_FAILED, proofs: [] };
    }
    try {
      return await this.#coordinator.runExclusive(
        sessionId,
        {
          deadline_at: deadlineAt,
          onExpired: async () => ({
            ok: false,
            label: LABEL.TIMEOUT,
            proofs: [],
          }),
        },
        async () => {
          const receipt = await this.#runBatchCommand(
            {
              session_id: sessionId,
              command: buildDomEntryGuardCommand(guards),
              timeout_ms: batchCommandTimeout(deadlineAt, this.#actionClock),
            },
            traceContext,
            "observation",
          );
          if (receipt?.ok !== true) return batchProviderFailure(receipt);
          return parseDomEntryGuardOutput(receipt);
        },
      );
    } catch {
      return { ok: false, label: LABEL.PROVIDER_FAILED, proofs: [] };
    }
  }

  async #pageMap(input = {}, context = {}) {
    const traceContext = this.#traceContext(context, input?.session_id);
    const validation = validatePageMapInput(input, traceContext);
    if (!validation.ok) {
      const receipt = this.#boundValidation("page_map", validation.receipt, input, traceContext);
      await traceFinal(traceContext, TRACE_EVENT.PAGE_MAP, "page_map", input, receipt);
      return receipt;
    }
    return this.#coordinator.runShared(validation.input.session_id, async () => {
      const bounded = await this.#invoke(
        "page_map",
        validation.input,
        traceContext,
        this.#expectation("page_map", traceContext, validation.input.session_id),
      );
      const receipt = this.#scrubSessionReceipt(
        bounded,
        validation.input.session_id,
      );
      await traceFinal(traceContext, TRACE_EVENT.PAGE_MAP, "page_map", input, receipt);
      return receipt;
    });
  }

  async stop_session(input = {}, context = {}) {
    return this.#withCapture("stop_session", input, context, (cleanContext) =>
      this.#stopSession(input, cleanContext));
  }

  async #stopSession(input = {}, context = {}) {
    const traceContext = this.#traceContext(context, input?.session_id);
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
      const receipt = this.#scrubSessionReceipt(
        this.#bound(result, expectation, traceContext),
        validation.input.session_id,
      );
      await traceFinal(traceContext, TRACE_EVENT.SESSION_STOP, "stop_session", input, receipt);
      if (receipt.ok === true) {
        this.#sessionSensitiveValues.delete(validation.input.session_id);
      }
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

  #traceContext(context, sessionId = null) {
    const source = context && (typeof context === "object" || typeof context === "function")
      ? context
      : {};
    const {
      signal,
      capture_id: _captureId,
      captureStore: _captureStore,
      capture_store: _captureStoreSnake,
      ...publicContext
    } = source;
    let providerContext = createProviderContext(publicContext, this.#provider);
    if (isAbortSignalLike(signal)) {
      providerContext = createOperationRuntimeContext(providerContext, { signal });
    }
    return createTraceContext(createTypedValuesContext(
      providerContext,
      this.#typedValuesReader(sessionId),
    ));
  }

  // Keeps what it saw last, because the values are dropped with the session just
  // before the last trace is written.
  #typedValuesReader(sessionId) {
    const key = typeof sessionId === "string" ? sessionId.trim() : sessionId;
    let values = this.#sessionSensitiveValues.get(key);
    return () => {
      values = this.#sessionSensitiveValues.get(key) ?? values;
      return values;
    };
  }

  [SESSION_TYPED_VALUES](sessionId) {
    return this.#typedValuesReader(sessionId);
  }

  async #withCapture(operation, input, context, execute) {
    const captureId = context?.capture_id;
    const cleanContext = withoutCaptureContext(context);
    if (captureId === undefined) return execute(cleanContext);

    const injectedStore = context?.captureStore ?? context?.capture_store;
    if (!injectedStore) {
      this.#captureStore ??= createFileCaptureStore(this.#captureOptions);
    }
    const store = injectedStore ?? this.#captureStore;
    let reservation;
    try {
      reservation = await store.reserve(captureId, {
        operation,
        provider: this.#provider,
        session_id: authoritativeSessionId(input),
      });
    } catch (error) {
      const traceContext = this.#traceContext(cleanContext);
      const receipt = createErrorReceipt(
        operation,
        LABEL.TASK_FAILED,
        "Browsey could not reserve the operation in the requested capture.",
        {
          session_id: authoritativeSessionId(input),
          provider: this.#provider,
          retry_hint: "Inspect or abandon the capture before retrying.",
          details: { code: error?.code ?? "capture_failed" },
        },
        traceContext,
      );
      return {
        ...receipt,
        capture: captureFailure(captureId, "reserve", error),
      };
    }

    let captureMetadata = null;
    const typedValues = this.#typedValuesReader(input?.session_id);
    const receipt = await execute(cleanContext, (metadata) => {
      captureMetadata = metadata;
    });
    try {
      const record = createCaptureRecord({
        capture_id: captureId,
        operation,
        input,
        receipt,
        provider: this.#provider,
        capture_metadata: captureMetadata,
        typed_values: [...(typedValues() ?? [])],
      });
      await store.complete(captureId, reservation.sequence, record);
      return {
        ...receipt,
        capture: {
          ok: true,
          capture_id: captureId,
          sequence: reservation.sequence,
        },
      };
    } catch (error) {
      return {
        ...receipt,
        capture: captureFailure(captureId, "complete", error, reservation.sequence),
      };
    }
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
    return sanitizePublicEvidenceOutput(
      enforceProviderReceiptBoundary(expectation, receipt, context),
    );
  }

  #rememberSessionValues(sessionId, values) {
    if (typeof sessionId !== "string" || !Array.isArray(values)) return;
    let remembered = this.#sessionSensitiveValues.get(sessionId);
    if (!remembered) {
      remembered = new Set();
      this.#sessionSensitiveValues.set(sessionId, remembered);
    }
    for (const value of values) {
      if (typeof value === "string" && value !== "") remembered.add(value);
    }
  }

  #scrubSessionReceipt(receipt, sessionId, options) {
    const remembered = this.#sessionSensitiveValues.get(sessionId);
    const scrubbed = remembered?.size
      ? scrubPublicReceiptKnownValues(receipt, [...remembered], options)
      : receipt;
    if (scrubbed?.label === LABEL.SESSION_EXPIRED) {
      this.#sessionSensitiveValues.delete(sessionId);
    }
    return scrubbed;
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
    const validation = validateRunCommandInput(input, context, { trusted_internal: true });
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

  // `secret: false` never counts for a password, one-time code or card field.
  async #keepPrivateText(sessionId, values, deadlineAt, context) {
    if (values.length === 0) return false;
    const receipt = await this.#runActionCommand(
      {
        session_id: sessionId,
        command: ["eval", PRIVATE_TEXT_EXPRESSION],
        postcondition: { kind: "none" },
        timeout_ms: Math.max(1000, deadlineAt - this.#actionClock()),
        metadata: {},
      },
      createInternalActionContext(context, {
        mode: "observation",
        trace_command: ["eval", "[browsey-private-field-check]"],
      }),
    );
    if (sawNoPrivateText(receipt)) return false;
    this.#rememberSessionValues(sessionId, values);
    return true;
  }

  async #runBatchCommand(
    input,
    context,
    mode,
    sensitiveValues,
    traceCommand = ["eval", "[browsey-batch-helper]"],
  ) {
    if (!Number.isInteger(input.timeout_ms) || input.timeout_ms < 1000) {
      return createErrorReceipt(
        "run_command",
        LABEL.TIMEOUT,
        "The batch command deadline expired before dispatch.",
        {
          session_id: input.session_id,
          provider: this.#provider,
          details: { dispatch_state: "not_started" },
        },
        context,
      );
    }
    const internalContext = createInternalActionContext(context, {
      mode,
      sensitive_values: sensitiveValues,
      trace_command: traceCommand,
    });
    const validation = validateRunCommandInput(
      {
        ...input,
        postcondition: { kind: "none" },
        metadata: {},
      },
      internalContext,
      { trusted_internal: true },
    );
    if (!validation.ok) {
      return this.#boundValidation(
        "run_command",
        validation.receipt,
        input,
        internalContext,
      );
    }
    return this.#invoke(
      "run_command",
      validation.input,
      internalContext,
      this.#expectation("run_command", internalContext, input.session_id),
    );
  }

  async #executePointerBatchItem({
    plan,
    rawKey,
    sessionId,
    deadlineAt,
    traceContext,
    internalCommand,
  }) {
    const proofs = [];
    let dispatched = false;
    let previousBounds = null;

    for (const step of plan.steps) {
      const targetCommand = buildDomPointerTargetCommand({
        plan,
        raw_key: rawKey,
        step_id: step.id,
      });
      const targetReceipt = await internalCommand(
        targetCommand,
        "observation",
        [rawKey, targetCommand[2]],
      );
      if (targetReceipt?.ok !== true) {
        return {
          ...batchProviderFailure(targetReceipt),
          dispatched,
          proofs,
        };
      }
      const target = parseDomPointerTargetOutput(targetReceipt);
      if (!target.ok) {
        return {
          ok: false,
          dispatched,
          label: target.label,
          proofs,
        };
      }

      const startBounds = previousBounds ?? {
        x: target.viewport.width / 2,
        y: target.viewport.height / 2,
        width: 1,
        height: 1,
      };
      const pointer = await dispatchPacedPointerClick({
        start_bounds: startBounds,
        target_bounds: target.bounds,
        random: this.#batchRandom,
        viewport: target.viewport,
        move: async (point) => internalCommand(
          ["mouse", "move", String(point.x), String(point.y)],
          "observation",
          [],
          ["mouse", "move", "[coordinates]"],
        ),
        recheck: async () => {
          const recheckCommand = buildDomPointerTargetCommand({
            plan,
            raw_key: rawKey,
            step_id: step.id,
          });
          const recheckReceipt = await internalCommand(
            recheckCommand,
            "observation",
            [rawKey, recheckCommand[2]],
          );
          if (recheckReceipt?.ok !== true) return batchProviderFailure(recheckReceipt);
          const rechecked = parseDomPointerTargetOutput(recheckReceipt);
          return rechecked.ok
            ? rechecked.bounds
            : { ok: false, label: rechecked.label };
        },
        down: async () => internalCommand(
          ["mouse", "down", "left"],
          "dispatch",
          [],
          ["mouse", "down", "left"],
        ),
        up: async () => internalCommand(
          ["mouse", "up", "left"],
          "dispatch",
          [],
          ["mouse", "up", "left"],
        ),
      });
      if (!pointer.ok) {
        return {
          ok: false,
          dispatched: dispatched || pointer.dispatched,
          label: pointer.label,
          proofs,
        };
      }
      dispatched = true;
      previousBounds = target.bounds;

      if (plan.policy.settle_ms > 0) {
        const remaining = deadlineAt - this.#actionClock();
        if (remaining <= plan.policy.settle_ms) {
          return {
            ok: false,
            dispatched: true,
            label: LABEL.TIMEOUT,
            proofs,
          };
        }
        let settled;
        try {
          settled = await settleBeforeDeadline(
            () => (this.#batchDelay ?? defaultDelay)(plan.policy.settle_ms),
            remaining,
            this.#setTimeout,
            this.#clearTimeout,
          );
        } catch {
          return {
            ok: false,
            dispatched: true,
            label: LABEL.PROVIDER_FAILED,
            proofs,
          };
        }
        if (!settled) {
          return {
            ok: false,
            dispatched: true,
            label: LABEL.TIMEOUT,
            proofs,
          };
        }
      }
      if (this.#actionClock() >= deadlineAt) {
        return {
          ok: false,
          dispatched: true,
          label: LABEL.TIMEOUT,
          proofs,
        };
      }

      const proofCommand = buildDomPointerProofCommand({
        plan,
        raw_key: rawKey,
        step_id: step.id,
      });
      const proofReceipt = await internalCommand(
        proofCommand,
        "observation",
        [rawKey, proofCommand[2]],
      );
      if (proofReceipt?.ok !== true) {
        return {
          ...batchProviderFailure(proofReceipt),
          dispatched: true,
          proofs,
        };
      }
      const proved = parseDomPointerProofOutput(proofReceipt);
      if (!proved.ok) {
        return {
          ok: false,
          dispatched: true,
          label: proved.label,
          proofs,
        };
      }
      proofs.push(proved.proof);
    }

    return {
      ok: true,
      dispatched,
      label: null,
      proofs,
    };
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

function withoutCaptureContext(context) {
  if (!context || (typeof context !== "object" && typeof context !== "function")) {
    return {};
  }
  const {
    capture_id: _captureId,
    captureStore: _captureStore,
    capture_store: _captureStoreSnake,
    ...clean
  } = context;
  return clean;
}

function captureCommandOperation(input) {
  const command = Array.isArray(input?.command) ? input.command[0] : null;
  if (command === "page_map") return "page_map";
  if (command === "screenshot") return "screenshot";
  return "run_command";
}

function captureFailure(captureId, phase, error, sequence) {
  return {
    ok: false,
    label: "capture_failed",
    capture_id: typeof captureId === "string" ? captureId : null,
    phase,
    ...(sequence === undefined ? {} : { sequence }),
    error: {
      code: error?.code ?? "capture_failed",
      message: "Browsey could not persist the operation in the requested capture.",
    },
  };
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

function isAbortSignalLike(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.aborted === "boolean" &&
      typeof value.addEventListener === "function" &&
      typeof value.removeEventListener === "function",
  );
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function validateRunBatchInput(input) {
  if (!isPlainObject(input)) {
    return { ok: false, message: "run_batch input must be an object." };
  }
  const allowed = new Set(["session_id", "plan", "timeout_ms"]);
  const unknown = Object.keys(input).find((key) => !allowed.has(key));
  if (unknown) {
    return { ok: false, message: `run_batch input contains unsupported field: ${unknown}.` };
  }
  if (
    typeof input.session_id !== "string" ||
    input.session_id.trim() === "" ||
    input.session_id.length > 256
  ) {
    return { ok: false, message: "session_id must be a bounded non-empty string." };
  }
  let plan;
  try {
    plan = assertValidBatchPlan(input.plan);
  } catch {
    return { ok: false, message: "plan must be a valid closed Batch Plan v1." };
  }
  const timeoutMs = input.timeout_ms ?? 10 * 60_000;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > 2 * 60 * 60_000
  ) {
    return {
      ok: false,
      message: "timeout_ms must be an integer from 1000 to 7200000.",
    };
  }
  return {
    ok: true,
    input: {
      session_id: input.session_id.trim(),
      plan,
      timeout_ms: timeoutMs,
    },
  };
}

function batchCommandTimeout(deadlineAt, now) {
  const remaining = deadlineAt - now();
  if (remaining < 1000) return 0;
  return Math.min(120000, remaining);
}

function batchTraceInput(input) {
  return {
    session_id: authoritativeSessionId(input) ?? null,
    batch_id: typeof input?.plan?.batch_id === "string"
      ? input.plan.batch_id
      : null,
  };
}

function batchProviderFailure(receipt) {
  return {
    ok: false,
    label: typeof receipt?.label === "string"
      ? receipt.label
      : LABEL.PROVIDER_FAILED,
    ...(receipt?.challenge ? { challenge: receipt.challenge } : {}),
    ...(typeof receipt?.retry_hint === "string"
      ? { retry_hint: receipt.retry_hint }
      : {}),
  };
}

function batchErrorLabel(error) {
  if (error?.code === "ledger_plan_mismatch") return LABEL.PAGE_DRIFTED;
  return LABEL.TASK_FAILED;
}

function batchErrorCode(error) {
  return typeof error?.code === "string" &&
    /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(error.code)
    ? error.code
    : "batch_execution_failed";
}

function publicBatchLedger(ledger) {
  return {
    schema_version: ledger.schema_version,
    ledger_id: ledger.ledger_id,
    batch_id: ledger.batch_id,
    plan_digest: ledger.plan_digest,
    created_at: ledger.created_at,
    updated_at: ledger.updated_at,
    items: ledger.items.map((item) => ({
      item_id: item.item_id,
      status: item.status,
      attempts: item.attempts,
      batch_run_id: item.batch_run_id,
      label: item.label,
      proofs: item.proofs,
      updated_at: item.updated_at,
    })),
  };
}

function defaultDelay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function settleBeforeDeadline(
  work,
  timeoutMs,
  setTimeoutFn,
  clearTimeoutFn,
) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(work).then(() => true),
      new Promise((resolve) => {
        timer = setTimeoutFn(() => resolve(false), Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeoutFn(timer);
  }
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
