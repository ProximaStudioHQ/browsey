import {
  validatePageMapInput,
  validateRunCommandInput,
  validateRunPromptInput,
  validateStartSessionInput,
  validateStopSessionInput,
} from "./core/validation.mjs";
import { isChallengeLabel } from "./core/labels.mjs";
import { createBrainRequiredReceipt } from "./core/receipts.mjs";
import { deriveCapabilities, hasPromptLoopCapability } from "./core/sessions.mjs";
import {
  TRACE_EVENT,
  createTraceContext,
  recordTraceEvent,
} from "./core/traces.mjs";
import { runPromptLoop } from "./brain/loop.mjs";
import { createFirecrawlAdapter } from "./providers/firecrawl/adapter.mjs";
import {
  assertProviderAdapter,
  enforceProviderReceiptBoundary,
} from "./providers/provider.mjs";

export function createBrowsey(options = {}) {
  const adapter = options.adapter ?? createFirecrawlAdapter(options.firecrawl ?? options);
  return new BrowseyClient(adapter);
}

export class BrowseyClient {
  #adapter;

  constructor(adapter) {
    this.#adapter = assertProviderAdapter(adapter);
  }

  capabilities() {
    return deriveCapabilities(this.#adapter.capabilities());
  }

  async start_session(input = {}, context = {}) {
    const traceContext = createTraceContext(context);
    const validation = validateStartSessionInput(input, traceContext, {
      provider: this.#adapter.name,
    });
    const receipt = validation.ok
      ? enforceProviderReceiptBoundary(
          "start_session",
          await this.#adapter.start_session(validation.input, traceContext),
          traceContext,
        )
      : validation.receipt;
    await traceFinal(traceContext, TRACE_EVENT.SESSION_START, "start_session", input, receipt);
    return receipt;
  }

  async run_prompt(input = {}, context = {}) {
    const traceContext = createTraceContext(context);
    await traceStart(traceContext, TRACE_EVENT.PROMPT_START, "run_prompt", input);

    // run_prompt is the Browsey-owned brain loop. It runs when a `brain` is
    // injected AND the provider structurally supports `command` + `page_map`,
    // reusing this client's traced run_command/page_map. Without a brain it
    // returns a clean brain_required receipt — it never silently degrades. The
    // adapter.run_prompt native seam stays reserved for provider-native prompt
    // and is not wired here.
    const validation = validateRunPromptInput(input, traceContext);
    let receipt;
    if (!validation.ok) {
      receipt = validation.receipt;
    } else if (context.brain && hasPromptLoopCapability(this.#adapter.capabilities())) {
      receipt = enforceProviderReceiptBoundary(
        "run_prompt",
        await runPromptLoop({
          client: this,
          input: validation.input,
          brain: context.brain,
          trace: traceContext,
        }),
        traceContext,
      );
    } else {
      receipt = createBrainRequiredReceipt(
        { session_id: validation.input.session_id, provider: this.#adapter.name },
        traceContext,
      );
    }
    await traceFinal(traceContext, TRACE_EVENT.PROMPT_END, "run_prompt", input, receipt);
    return receipt;
  }

  async run_command(input = {}, context = {}) {
    const traceContext = createTraceContext(context);
    const validation = validateRunCommandInput(input, traceContext);
    if (!validation.ok) {
      await traceFinal(
        traceContext,
        TRACE_EVENT.COMMAND_END,
        "run_command",
        input,
        validation.receipt,
      );
      return validation.receipt;
    }
    if (validation.input.command[0] === "page_map") {
      return this.page_map(input, traceContext);
    }

    await traceStart(traceContext, TRACE_EVENT.COMMAND_START, "run_command", input);
    const receipt = enforceProviderReceiptBoundary(
      "run_command",
      await this.#adapter.run_command(validation.input, traceContext),
      traceContext,
    );
    await traceFinal(traceContext, TRACE_EVENT.COMMAND_END, "run_command", input, receipt);
    return receipt;
  }

  async page_map(input = {}, context = {}) {
    const traceContext = createTraceContext(context);
    const validation = validatePageMapInput(input, traceContext);
    const receipt = validation.ok
      ? enforceProviderReceiptBoundary(
          "page_map",
          await this.#adapter.page_map(validation.input, traceContext),
          traceContext,
        )
      : validation.receipt;
    await traceFinal(traceContext, TRACE_EVENT.PAGE_MAP, "page_map", input, receipt);
    return receipt;
  }

  async stop_session(input = {}, context = {}) {
    const traceContext = createTraceContext(context);
    const validation = validateStopSessionInput(input, traceContext);
    const receipt = validation.ok
      ? enforceProviderReceiptBoundary(
          "stop_session",
          await this.#adapter.stop_session(validation.input, traceContext),
          traceContext,
        )
      : validation.receipt;
    await traceFinal(traceContext, TRACE_EVENT.SESSION_STOP, "stop_session", input, receipt);
    return receipt;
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
      (typeof receipt?.label === "string" && isChallengeLabel(receipt.label)),
  );
}
