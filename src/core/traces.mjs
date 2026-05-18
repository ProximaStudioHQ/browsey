import { mkdir, appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { createActionId, createTraceId } from "./ids.mjs";

const DEFAULT_BROWSEY_HOME = ".browsey";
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
  PAGE_MAP: "page_map",
});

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

  const filePath = traceFilePath(context, traceId);
  const event = {
    timestamp: traceTimestamp(context),
    type: fields.type,
    operation: fields.operation,
    trace_id: traceId,
    action_id: fields.action_id ?? context.action_id ?? null,
    session_id: fields.session_id ?? fields.receipt?.session_id ?? null,
    provider: fields.provider ?? fields.receipt?.provider ?? null,
    input: summarizeTraceInput(fields.operation, fields.input),
    ok: fields.receipt?.ok ?? null,
    status: fields.receipt?.status ?? null,
    label: fields.receipt?.label ?? null,
    evidence_paths: evidencePaths(fields.receipt),
  };

  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(event)}\n`, "utf8");
  return { path: filePath, event };
}

export function traceFilePath(context = {}, traceId) {
  return path.join(traceRoot(context), `${safeFileName(traceId)}.jsonl`);
}

export function traceRoot(context = {}) {
  return path.join(browseyRoot(context), "traces");
}

export function browseyRoot(context = {}) {
  return (
    context.artifact_root ??
    context.trace?.artifact_root ??
    process.env.BROWSEY_ARTIFACT_ROOT ??
    path.join(homedir(), DEFAULT_BROWSEY_HOME)
  );
}

function summarizeTraceInput(operation, input) {
  if (!input || typeof input !== "object") return null;

  const summary = redactTraceValue(input);
  if (operation === "run_prompt" && typeof input.prompt === "string") {
    summary.prompt = `[redacted:${input.prompt.length}]`;
  }
  return summary;
}

function redactTraceValue(value, key = "") {
  if (typeof value === "string") {
    if (isSensitiveKey(key)) return "[redacted]";
    return redactTraceString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactTraceValue(item, key));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        redactTraceValue(childValue, childKey),
      ]),
    );
  }
  return value;
}

function redactTraceString(value) {
  return value
    .replace(/Bearer\s+[^\s"'`]+/g, "[redacted-bearer-token]")
    .replace(/fc[-_][A-Za-z0-9_=-]+/g, "[redacted-firecrawl-key]");
}

function isSensitiveKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function evidencePaths(receipt) {
  if (!receipt?.evidence || typeof receipt.evidence !== "object") return [];

  return Object.values(receipt.evidence)
    .flat()
    .filter((value) => typeof value === "string");
}

function traceTimestamp(context) {
  const now = typeof context.now === "function" ? context.now() : new Date();
  if (now instanceof Date) return now.toISOString();
  return new Date(now).toISOString();
}

function safeFileName(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, "_");
}
