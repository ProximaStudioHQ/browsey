import {
  browseyRoot,
  traceFilePath,
  traceRoot,
  writeTraceEvent,
} from "./artifacts.mjs";
import { visibilitySelector } from "./selector-visibility.mjs";
import { publicCommandSensitiveValues } from "./commands.mjs";
import { createActionId, createTraceId } from "./ids.mjs";
import {
  containsKnownValueInAnyCase,
  redactEvidenceString,
  redactPublicUrl,
} from "./evidence.mjs";
import { getProviderContext, getTypedValues } from "./provider-context.mjs";
import { getInternalActionContext } from "../actions/internal-context.mjs";

const SENSITIVE_KEY_FRAGMENTS = Object.freeze([
  "apikey",
  "authorization",
  "cookie",
  "password",
  "secret",
  "token",
  "value",
]);

export const TRACE_EVENT = Object.freeze({
  SESSION_START: "session.start",
  SESSION_STOP: "session.stop",
  PROMPT_START: "prompt.start",
  PROMPT_END: "prompt.end",
  COMMAND_START: "command.start",
  COMMAND_END: "command.end",
  ACTION_START: "action.start",
  ACTION_PHASE: "action.phase",
  ACTION_END: "action.end",
  BATCH_START: "batch.start",
  BATCH_END: "batch.end",
  PAGE_MAP: "page_map",
  POSTCONDITION: "postcondition",
  CHALLENGE_DETECTED: "challenge.detected",
  PROVIDER_CALL: "provider.call",
  PROVIDER_ERROR: "provider.error",
});

/** @param {{ action_id?: string, trace_id?: string, idFactory?: () => string }} [context] */
export function createTraceContext(context = {}) {
  return {
    ...context,
    action_id: context.action_id ?? createActionId(context.idFactory),
    trace_id: context.trace_id ?? createTraceId(context.idFactory),
  };
}

export async function recordTraceEvent(context = {}, fields = {}) {
  if (context.trace === false || context.trace?.enabled === false) return null;

  const traceId = fields.trace_id ?? context.trace_id;
  if (!traceId) return null;

  const event = {
    timestamp: traceTimestamp(context),
    type: fields.type,
    operation: fields.operation,
    trace_id: traceId,
    action_id: fields.action_id ?? context.action_id ?? null,
    session_id: fields.session_id ?? fields.receipt?.session_id ?? null,
    provider:
      fields.provider ??
      fields.receipt?.provider ??
      getProviderContext(context),
    input: summarizeTraceInput(fields.operation, fields.input, context),
    ok: fields.receipt?.ok ?? fields.ok ?? null,
    status: fields.receipt?.status ?? fields.status ?? null,
    label: fields.receipt?.label ?? fields.label ?? null,
    challenge: challengeSummary(fields.receipt),
    evidence_paths: evidencePaths(fields.receipt),
  };

  const result = await writeTraceEvent(context, traceId, event);
  return { ...result, event };
}

export { browseyRoot, traceFilePath, traceRoot };

function summarizeTraceInput(operation, input, context = {}) {
  if (!input || typeof input !== "object") return null;

  const summary = redactTraceValue(input, "", {
    redactText: operation === "run_action",
  });
  if (visibilitySelector(input.postcondition) !== null) {
    summary.postcondition.target = "[redacted]";
  }
  if (operation === "run_command" && Array.isArray(input.command)) {
    summary.command = summarizeCommandForTrace(input.command);
  }
  if (operation === "run_action" && Object.hasOwn(input, "metadata")) {
    summary.metadata = "[redacted]";
  }
  if (operation === "run_prompt" && typeof input.goal === "string") {
    summary.goal = `[redacted:${input.goal.length}]`;
  }
  return scrubKnownTraceValues(summary, collectKnownTraceValues(operation, input, context));
}

// A later step, or a check, can name what was typed before. One or two letters
// are left alone, because they would blank out nearly every step.
function collectKnownTraceValues(operation, input, context) {
  return [
    ...(operation === "run_action"
      ? collectActionTraceValues(input, context)
      : publicCommandSensitiveValues(input.command)
        .filter((value) => value.length >= 3 && !/^\[redacted(?::\d+)?\]$/.test(value))),
    ...getTypedValues(context).filter((value) => value.length >= 3),
  ];
}

function collectActionTraceValues(input, context = {}) {
  return [
    input?.action?.value,
    input?.postcondition?.value,
    input?.postcondition?.text,
    input?.postcondition?.url,
    ...(getInternalActionContext(context)?.sensitive_values ?? []),
  ].flatMap((value) => collectStringLeaves(value));
}

function collectStringLeaves(value) {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (Array.isArray(value)) return value.flatMap((item) => collectStringLeaves(item));
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.values(value).flatMap((item) => collectStringLeaves(item));
  }
  return [];
}

function scrubKnownTraceValues(value, sensitiveValues, key = "") {
  if (sensitiveValues.length === 0) return value;
  if (typeof value === "string") {
    if (["kind", "operation", "provider", "role", "session_id", "type"]
      .includes(key)) return value;
    if (/^\[redacted(?::\d+)?\]$/.test(value)) return value;
    return containsKnownValueInAnyCase(value, sensitiveValues)
      ? "[redacted-action-value]"
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubKnownTraceValues(item, sensitiveValues, key));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        scrubKnownTraceValues(childValue, sensitiveValues, childKey),
      ]),
    );
  }
  return value;
}

function redactTraceValue(value, key = "", options = {}) {
  if (
    (isSensitiveKey(key) || (options.redactText && isExactKey(key, "text"))) &&
    value !== null &&
    value !== undefined
  ) {
    return "[redacted]";
  }
  if (typeof value === "string") {
    if (isUrlKey(key)) return redactPublicUrl(value);
    return redactTraceString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactTraceValue(item, key, options));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        redactTraceValue(childValue, childKey, options),
      ]),
    );
  }
  return value;
}

function redactTraceString(value) {
  return redactEvidenceString(value);
}

export function summarizeCommandForTrace(command) {
  if (!Array.isArray(command)) return redactTraceValue(command);

  const summary = command.map((token) => redactEvidenceString(String(token)));
  const first = String(command[0] ?? "").toLowerCase();
  const second = String(command[1] ?? "").toLowerCase();

  if (first === "eval") {
    redactCommandTail(summary, 1);
  } else if (["fill", "type", "select"].includes(first)) {
    redactCommandTail(summary, 2);
  } else if (first === "keyboard" && ["type", "inserttext"].includes(second)) {
    redactCommandTail(summary, 2);
  } else if (first === "find") {
    // `find <locator> <value> <action> [text]`: the optional tail is a value
    // for actions such as fill and must never enter traces, prompt history, or
    // other public command summaries.
    redactCommandTail(summary, 4);
  } else if (first === "cookies" && second === "set") {
    redactCommandTail(summary, 2);
  } else if (first === "storage" && ["local", "session"].includes(second)) {
    const operation = String(command[2] ?? "").toLowerCase();
    if (operation === "set") redactCommandTail(summary, 3);
  } else if (first === "set" && ["headers", "credentials"].includes(second)) {
    redactCommandTail(summary, 2);
  } else if (first === "wait") {
    redactCommandOption(summary, command, ["--text", "-t", "--url", "--fn"]);
  }

  if (first === "open" && typeof command[1] === "string") {
    summary[1] = redactPublicUrl(command[1]);
  } else if (first === "tab" && second === "new" && typeof command[2] === "string") {
    summary[2] = redactPublicUrl(command[2]);
  }
  return summary;
}

function redactCommandOption(summary, command, options) {
  for (let index = 1; index < command.length; index += 1) {
    const token = String(command[index]);
    const option = options.find((candidate) => (
      token === candidate || token.startsWith(`${candidate}=`)
    ));
    if (!option) continue;
    if (token === option && index + 1 < summary.length) {
      summary[index + 1] = "[redacted]";
    } else {
      summary[index] = `${option}=[redacted]`;
    }
  }
}

function redactCommandTail(command, from) {
  for (let index = from; index < command.length; index += 1) {
    command[index] = "[redacted]";
  }
}

function isSensitiveKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function isUrlKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized === "url" || normalized.endsWith("url");
}

function isExactKey(key, expected) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "") === expected;
}

function evidencePaths(receipt) {
  if (!receipt?.evidence || typeof receipt.evidence !== "object") return [];

  return Object.values(receipt.evidence)
    .flat()
    .filter((value) => typeof value === "string");
}

function challengeSummary(receipt) {
  if (!receipt?.challenge || typeof receipt.challenge !== "object") return null;
  return redactTraceValue(receipt.challenge);
}

function traceTimestamp(context) {
  const now = typeof context.now === "function" ? context.now() : new Date();
  if (now instanceof Date) return now.toISOString();
  return new Date(now).toISOString();
}
