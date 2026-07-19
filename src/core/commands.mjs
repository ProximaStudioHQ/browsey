import { LABEL } from "./labels.mjs";

export const POSTCONDITION_KINDS = Object.freeze([
  "none",
  "url_contains",
  "url_changed",
  "text_visible",
  "visible",
  "gone",
  "value_equals",
  "checked",
  "unchecked",
  "page_changed",
]);

const TARGET_POSTCONDITIONS = new Set([
  "visible",
  "gone",
  "value_equals",
  "checked",
  "unchecked",
]);

const DENIED_VERBS = new Set([
  "eval",
  "node",
  "python",
  "python3",
  "bash",
  "sh",
  "exec",
  "require",
  "import",
]);

export function denyFilterCommand(command) {
  if (!isArgv(command)) {
    return reject(LABEL.COMMAND_REJECTED, "command must be a non-empty argv array.");
  }

  const verb = command[0].toLowerCase();
  if (DENIED_VERBS.has(verb)) {
    return reject(LABEL.COMMAND_REJECTED, `Command verb is not allowed: ${verb}`);
  }

  return { ok: true };
}

export function validateCommandInput(input) {
  if (!isPlainObject(input)) {
    return reject(LABEL.VALIDATION_FAILED, "Command input must be an object.");
  }

  if (!isArgv(input.command)) {
    return reject(
      LABEL.VALIDATION_FAILED,
      "command must be a non-empty array of non-empty strings.",
    );
  }

  const command = input.command;

  const denied = denyFilterCommand(command);
  if (!denied.ok) return denied;

  const postcondition = normalizePostcondition(input.postcondition);
  if (!postcondition.ok) return postcondition;

  return {
    ok: true,
    input: {
      command,
      postcondition: postcondition.value,
    },
  };
}

function isArgv(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((token) => typeof token === "string" && token !== "")
  );
}

export function normalizePostcondition(postcondition) {
  if (postcondition === undefined || postcondition === null) {
    return { ok: true, value: { kind: "none" } };
  }

  if (!isPlainObject(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, "postcondition must be an object.");
  }

  const kind = postcondition.kind;
  if (typeof kind !== "string" || !POSTCONDITION_KINDS.includes(kind)) {
    return reject(
      LABEL.VALIDATION_FAILED,
      `Unsupported postcondition: ${String(kind)}`,
    );
  }

  if ((kind === "url_contains" || kind === "text_visible") && !hasText(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, `${kind} postcondition requires text.`);
  }

  if (TARGET_POSTCONDITIONS.has(kind) && !hasTarget(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, `${kind} postcondition requires target.`);
  }

  if (kind === "value_equals" && !hasValue(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, "value_equals postcondition requires value.");
  }

  return { ok: true, value: { ...postcondition, kind } };
}

function hasText(postcondition) {
  return typeof postcondition.text === "string" && postcondition.text.trim() !== "";
}

function hasTarget(postcondition) {
  return typeof postcondition.target === "string" && postcondition.target.trim() !== "";
}

function hasValue(postcondition) {
  return typeof postcondition.value === "string" && postcondition.value !== "";
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function reject(label, message) {
  return { ok: false, label, message };
}
