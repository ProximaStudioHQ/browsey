import { LABEL } from "./labels.mjs";

export const ALLOWED_COMMANDS = Object.freeze([
  "navigate",
  "observe",
  "click",
  "fill",
  "type",
  "press",
  "scroll",
  "wait",
  "screenshot",
  "inspect",
  "page_map",
]);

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

const TARGET_COMMANDS = new Set(["click", "fill", "type"]);
const VALUE_COMMANDS = new Set(["fill", "type", "press"]);
const TARGET_POSTCONDITIONS = new Set([
  "visible",
  "gone",
  "value_equals",
  "checked",
  "unchecked",
]);

export function isAllowedCommand(command) {
  return ALLOWED_COMMANDS.includes(command);
}

export function validateCommandInput(input) {
  if (!isPlainObject(input)) {
    return reject(LABEL.VALIDATION_FAILED, "Command input must be an object.");
  }

  if (typeof input.command !== "string" || input.command.trim() === "") {
    return reject(LABEL.VALIDATION_FAILED, "command is required.");
  }

  const command = input.command.trim();
  if (!isAllowedCommand(command)) {
    return reject(LABEL.COMMAND_REJECTED, `Command is not allowlisted: ${command}`);
  }

  const target = normalizeOptionalString(input.target, "target");
  if (!target.ok) return target;

  const value = normalizeOptionalString(input.value, "value");
  if (!value.ok) return value;

  const url = normalizeCommandUrl(input.url);
  if (!url.ok) return url;

  if (command === "navigate" && url.value === null) {
    return reject(LABEL.VALIDATION_FAILED, "url is required for navigate.");
  }

  if (TARGET_COMMANDS.has(command) && target.value === null) {
    return reject(LABEL.VALIDATION_FAILED, `target is required for ${command}.`);
  }

  if (VALUE_COMMANDS.has(command) && value.value === null) {
    return reject(LABEL.VALIDATION_FAILED, `value is required for ${command}.`);
  }

  const postcondition = normalizePostcondition(input.postcondition);
  if (!postcondition.ok) return postcondition;

  return {
    ok: true,
    input: {
      command,
      target: target.value,
      value: value.value,
      url: url.value,
      postcondition: postcondition.value,
    },
  };
}

function normalizePostcondition(postcondition) {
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

function normalizeOptionalString(value, field) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (typeof value !== "string" || value.trim() === "") {
    return reject(LABEL.VALIDATION_FAILED, `${field} must be a non-empty string.`);
  }

  return { ok: true, value: value.trim() };
}

function normalizeCommandUrl(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (typeof value !== "string" || value.trim() === "") {
    return reject(LABEL.VALIDATION_FAILED, "url must be a non-empty string.");
  }

  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) {
      return reject(LABEL.VALIDATION_FAILED, "url must use http or https.");
    }
    return { ok: true, value: url.href };
  } catch {
    return reject(LABEL.VALIDATION_FAILED, "url must be a valid URL.");
  }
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
