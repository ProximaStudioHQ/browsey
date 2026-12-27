import { isChallengeLabel, LABEL } from "../core/labels.mjs";
import { createReceipt } from "../core/receipts.mjs";
import { STATUS } from "../core/statuses.mjs";
import { summarizeCommandForTrace } from "../core/traces.mjs";

// Provider-agnostic run_prompt brain loop. It lives at the client layer and
// drives the injected `client`'s traced `page_map` + `run_command` — it never
// touches an LLM SDK itself (token generation is delegated to `brain`). Each
// step: page_map -> brain(state) -> validate + run_command -> repeat. It stops
// on done, give_up, a challenge receipt, or the max_steps budget.
//
//   runPromptLoop({ client, input, brain, trace }) -> run_prompt receipt
//     input = { session_id, goal, max_steps, allowed_commands }  (validated)
//     brain(state) -> { action: "command", command: [...] }
//                   | { action: "done", summary }
//                   | { action: "give_up", reason }

const STEP_BUDGET_RETRY_HINT =
  "Increase max_steps or narrow the goal, then run the prompt again.";

/**
 * @param {{
 *   client?: import("../browsey.mjs").BrowseyClient,
 *   input?: { session_id: string, goal: string, max_steps: number, allowed_commands?: string[] },
 *   brain?: Function, trace?: object,
 * }} [options]
 */
export async function runPromptLoop({ client, input, brain, trace = {} } = {}) {
  const sessionId = input.session_id;
  const goal = input.goal;
  const maxSteps = input.max_steps;
  const allowedCommands = normalizeAllowed(input.allowed_commands);
  // Step commands share the prompt's trace_id but mint their own action_id.
  const childTrace = stepTraceContext(trace);

  const history = [];
  let currentUrl = null;
  let provider = null;

  for (let step = 1; step <= maxSteps; step += 1) {
    // 1. Read the current page.
    const page = await client.page_map({ session_id: sessionId }, childTrace);
    provider = provider ?? page?.provider ?? null;
    if (page?.current_url) currentUrl = page.current_url;

    if (isChallengeReceipt(page)) {
      return challengeReceipt(page, { history, currentUrl, provider, sessionId }, trace);
    }
    if (page?.ok !== true) {
      return terminalReceipt(
        {
          ok: false,
          status: STATUS.FAILED,
          label: page?.label ?? LABEL.PROVIDER_FAILED,
          error: page?.error ?? {
            label: page?.label ?? LABEL.PROVIDER_FAILED,
            message: "page_map failed during the prompt loop.",
          },
          retry_hint: page?.retry_hint ?? null,
        },
        { history, currentUrl, provider, sessionId },
        trace,
      );
    }

    // 2. Assemble state (redacted history + counters) and ask the brain.
    const state = {
      goal,
      page: page.page_map ?? null,
      history: history.map((entry) => ({
        ...entry,
        command: [...entry.command],
      })),
      step,
      max_steps: maxSteps,
    };
    const decision = await brain(state);
    const action = decision?.action;

    // 3. Terminal decisions.
    if (action === "done") {
      return terminalReceipt(
        {
          ok: true,
          status: STATUS.SUCCEEDED,
          label: LABEL.TASK_SUCCEEDED,
          summary: normalizeText(decision?.summary),
        },
        { history, currentUrl, provider, sessionId },
        trace,
      );
    }
    if (action === "give_up") {
      const truncated = decision?.label === LABEL.BRAIN_REPLY_TRUNCATED;
      const label = truncated ? LABEL.BRAIN_REPLY_TRUNCATED : LABEL.TASK_FAILED;
      const reason =
        normalizeText(decision?.reason) ??
        (truncated ? "Brain reply was truncated." : "Brain gave up on the goal.");
      return terminalReceipt(
        {
          ok: false,
          status: STATUS.FAILED,
          label,
          summary: reason,
          error: { label, message: reason },
          retry_hint: truncated ? normalizeText(decision?.retry_hint) : null,
        },
        { history, currentUrl, provider, sessionId },
        trace,
      );
    }
    if (action !== "command") {
      return terminalReceipt(
        {
          ok: false,
          status: STATUS.FAILED,
          label: LABEL.TASK_FAILED,
          error: {
            label: LABEL.TASK_FAILED,
            message: `Brain returned an unrecognized decision: ${String(action)}`,
          },
        },
        { history, currentUrl, provider, sessionId },
        trace,
      );
    }

    // 4. Command decision: gate, run, record. The client's run_command applies
    //    the existing deny-filter/validation safety; `allowed_commands` is an
    //    optional additional allowlist on the leading verb.
    const gate = gateCommand(decision.command, allowedCommands);
    if (!gate.ok) {
      return terminalReceipt(
        {
          ok: false,
          status: STATUS.FAILED,
          label: LABEL.COMMAND_REJECTED,
          error: { label: LABEL.COMMAND_REJECTED, message: gate.message },
        },
        { history, currentUrl, provider, sessionId },
        trace,
      );
    }

    const result = await client.run_command(
      { session_id: sessionId, command: decision.command },
      childTrace,
    );
    provider = provider ?? result?.provider ?? null;
    if (result?.current_url) currentUrl = result.current_url;
    history.push({
      command: summarizeCommandForTrace(decision.command),
      label: result?.label ?? null,
      status: result?.status ?? null,
      current_url: result?.current_url ?? null,
    });

    // 5. A challenge short-circuits the loop (Steel may auto-solve; a surfaced
    //    challenge means yield to a human rather than fight it).
    if (isChallengeReceipt(result)) {
      return challengeReceipt(result, { history, currentUrl, provider, sessionId }, trace);
    }
    // Non-challenge command failures are recorded and the brain reacts next step.
  }

  // 6. Budget exhausted.
  return terminalReceipt(
    {
      ok: false,
      status: STATUS.FAILED,
      label: LABEL.PROMPT_STEP_BUDGET_EXHAUSTED,
      error: {
        label: LABEL.PROMPT_STEP_BUDGET_EXHAUSTED,
        message: `Prompt did not finish within ${maxSteps} steps.`,
      },
      retry_hint: STEP_BUDGET_RETRY_HINT,
    },
    { history, currentUrl, provider, sessionId },
    trace,
  );
}

function terminalReceipt(fields, ctx, trace) {
  return createReceipt(
    {
      operation: "run_prompt",
      ok: fields.ok,
      session_id: ctx.sessionId,
      provider: ctx.provider ?? undefined,
      status: fields.status,
      label: fields.label,
      current_url: ctx.currentUrl,
      summary: fields.summary ?? null,
      steps: buildSteps(ctx.history),
      retry_hint: fields.retry_hint,
      error: fields.error ?? null,
    },
    trace,
  );
}

function challengeReceipt(source, ctx, trace) {
  return createReceipt(
    {
      operation: "run_prompt",
      ok: false,
      session_id: ctx.sessionId,
      provider: ctx.provider ?? source?.provider ?? undefined,
      status: source?.status ?? STATUS.BLOCKED,
      label: source?.label ?? LABEL.HUMAN_REQUIRED,
      current_url: ctx.currentUrl ?? source?.current_url ?? null,
      summary: null,
      steps: buildSteps(ctx.history),
      challenge: source?.challenge ?? null,
      human_required: true,
      retry_hint: source?.retry_hint ?? null,
    },
    trace,
  );
}

// Steps surface ONLY the redacted fields — never provider raw fields, evidence,
// storage_state, or CDP urls. Field selection IS the boundary here; the client
// receipts they derive from are already boundary-enforced.
function buildSteps(history) {
  return history.map((entry, index) => ({
    step: index + 1,
    command: [...entry.command],
    label: entry.label,
    status: entry.status,
    current_url: entry.current_url,
  }));
}

function gateCommand(command, allowedCommands) {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((token) => typeof token === "string" && token !== "")
  ) {
    return { ok: false, message: "Brain command must be a non-empty argv array of strings." };
  }
  if (allowedCommands && !allowedCommands.includes(command[0].toLowerCase())) {
    return {
      ok: false,
      message: "Command verb is not allowed by allowed_commands.",
    };
  }
  return { ok: true };
}

function normalizeAllowed(allowedCommands) {
  if (!Array.isArray(allowedCommands) || allowedCommands.length === 0) return null;
  return allowedCommands.map((verb) => String(verb).toLowerCase());
}

function normalizeText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function isChallengeReceipt(receipt) {
  return Boolean(
    receipt?.challenge ||
      receipt?.human_required ||
      (typeof receipt?.label === "string" && isChallengeLabel(receipt.label)),
  );
}

// Preserve the prompt's trace_id (and all trace plumbing) for per-step command
// traces, but drop the prompt's action_id so each client call mints its own.
function stepTraceContext(trace) {
  if (!trace || typeof trace !== "object") return {};
  const rest = { ...trace };
  delete rest.action_id;
  return rest;
}
