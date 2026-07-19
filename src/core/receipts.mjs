import { createActionId, createTraceId } from "./ids.mjs";
import { isChallengeLabel, LABEL } from "./labels.mjs";
import { getProviderContext } from "./provider-context.mjs";
import { STATUS } from "./statuses.mjs";

const UNSUPPORTED_SESSION_PROMPT_MESSAGE =
  "The configured provider does not support native prompt mode for existing sessions.";

const UNSUPPORTED_SESSION_PROMPT_RETRY_HINT =
  "Use Browsey's page_map plus run_command flow instead.";

const BRAIN_REQUIRED_MESSAGE =
  "run_prompt requires an injected brain. Provide context.brain (for example createOpenAICompatibleBrain from browsey/brain).";

const BRAIN_REQUIRED_RETRY_HINT =
  "Pass a brain via context.brain, or drive the session directly with page_map plus run_command.";

export function createReceipt(fields, context = {}) {
  const ok = Boolean(fields.ok);
  const receipt = {
    ok,
    operation: fields.operation,
    session_id: fields.session_id ?? null,
    action_id: fields.action_id ?? context.action_id ?? createActionId(context.idFactory),
    trace_id: fields.trace_id ?? context.trace_id ?? createTraceId(context.idFactory),
    provider: fields.provider ?? getProviderContext(context),
    status: fields.status ?? (ok ? STATUS.SUCCEEDED : STATUS.FAILED),
    label: fields.label ?? (ok ? LABEL.TASK_SUCCEEDED : LABEL.UNKNOWN),
    current_url: fields.current_url ?? null,
    evidence: fields.evidence ?? {},
    challenge: fields.challenge ?? null,
    retry_hint: fields.retry_hint ?? null,
    human_required: Boolean(fields.human_required),
    error: fields.error ?? null,
  };

  for (const key of ["session", "output", "page_map", "action", "receipts", "summary", "steps"]) {
    if (Object.hasOwn(fields, key)) {
      receipt[key] = fields[key];
    }
  }

  return receipt;
}

export function createErrorReceipt(operation, label, message, options = {}, context = {}) {
  const error = {
    label,
    message,
    ...(options.details === undefined ? {} : { details: options.details }),
  };

  return createReceipt(
    {
      operation,
      ok: false,
      session_id: options.session_id,
      provider: options.provider,
      status: options.status ?? STATUS.FAILED,
      label,
      current_url: options.current_url,
      evidence: options.evidence,
      retry_hint: options.retry_hint,
      human_required: options.human_required,
      error,
    },
    context,
  );
}

export function createValidationErrorReceipt(operation, message, options = {}, context = {}) {
  return createErrorReceipt(
    operation,
    LABEL.VALIDATION_FAILED,
    message,
    options,
    context,
  );
}

export function createCommandRejectedReceipt(operation, message, options = {}, context = {}) {
  return createErrorReceipt(
    operation,
    LABEL.COMMAND_REJECTED,
    message,
    options,
    context,
  );
}

export function createUnsupportedCapabilityReceipt(
  operation,
  message,
  options = {},
  context = {},
) {
  return createErrorReceipt(
    operation,
    LABEL.UNSUPPORTED_CAPABILITY,
    message,
    options,
    context,
  );
}

export function createUnsupportedSessionPromptReceipt(options = {}, context = {}) {
  return createUnsupportedCapabilityReceipt(
    "run_prompt",
    UNSUPPORTED_SESSION_PROMPT_MESSAGE,
    {
      ...options,
      retry_hint: options.retry_hint ?? UNSUPPORTED_SESSION_PROMPT_RETRY_HINT,
    },
    context,
  );
}

export function createBrainRequiredReceipt(options = {}, context = {}) {
  return createErrorReceipt(
    "run_prompt",
    LABEL.BRAIN_REQUIRED,
    BRAIN_REQUIRED_MESSAGE,
    {
      ...options,
      retry_hint: options.retry_hint ?? BRAIN_REQUIRED_RETRY_HINT,
    },
    context,
  );
}

export function createChallengeReceipt(
  operation,
  label,
  description,
  options = {},
  context = {},
) {
  if (!isChallengeLabel(label)) {
    throw new TypeError(`Unsupported challenge label: ${label}`);
  }

  return createReceipt(
    {
      operation,
      ok: false,
      session_id: options.session_id,
      provider: options.provider,
      status: STATUS.BLOCKED,
      label,
      current_url: options.current_url,
      evidence: options.evidence,
      challenge: { label, description },
      retry_hint: options.retry_hint,
      human_required: true,
      error: null,
    },
    context,
  );
}
