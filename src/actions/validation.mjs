import { normalizePostcondition } from "../core/commands.mjs";
import { createValidationErrorReceipt } from "../core/receipts.mjs";

const TOP_LEVEL_FIELDS = new Set([
  "session_id",
  "action",
  "postcondition",
  "timeout_ms",
  "metadata",
]);

const ACTION_FIELDS = Object.freeze({
  navigate: new Set(["type", "url"]),
  click: new Set(["type", "target"]),
  fill: new Set(["type", "target", "value", "secret"]),
  select: new Set(["type", "target", "value", "secret"]),
  check: new Set(["type", "target"]),
  uncheck: new Set(["type", "target"]),
});

const TARGET_FIELDS = new Set(["ref", "role", "name", "exact"]);

const POSTCONDITION_FIELDS = Object.freeze({
  none: new Set(["kind"]),
  url_contains: new Set(["kind", "text"]),
  url_matches: new Set(["kind", "url", "ignore_query_order"]),
  url_changed: new Set(["kind"]),
  text_visible: new Set(["kind", "text"]),
  visible: new Set(["kind", "target"]),
  gone: new Set(["kind", "target"]),
  value_equals: new Set(["kind", "target", "value"]),
  checked: new Set(["kind", "target"]),
  unchecked: new Set(["kind", "target"]),
  page_changed: new Set(["kind"]),
});

const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function validateRunActionInput(input, context = {}) {
  if (!isPlainObject(input)) {
    return invalid("input must be an object.", context);
  }

  const topLevelFields = rejectUnknownFields(input, TOP_LEVEL_FIELDS, "input");
  if (!topLevelFields.ok) return invalid(topLevelFields.message, context);

  const sessionId = normalizeRequiredString(input.session_id, "session_id");
  if (!sessionId.ok) return invalid(sessionId.message, context);

  const action = normalizeAction(input.action);
  if (!action.ok) return invalid(action.message, context);

  const postcondition = normalizeActionPostcondition(input.postcondition);
  if (!postcondition.ok) {
    return invalid(postcondition.message, context, postcondition.retry_hint);
  }

  if (action.value.type === "click" && postcondition.value.kind === "none") {
    return invalid("click requires a non-none postcondition.", context);
  }

  const timeout = normalizeTimeout(input.timeout_ms);
  if (!timeout.ok) return invalid(timeout.message, context);

  const metadata = normalizeMetadata(input.metadata);
  if (!metadata.ok) return invalid(metadata.message, context);

  return {
    ok: true,
    input: {
      session_id: sessionId.value,
      action: action.value,
      postcondition: postcondition.value,
      timeout_ms: timeout.value,
      metadata: metadata.value,
    },
  };
}

function normalizeAction(action) {
  if (!isPlainObject(action)) {
    return failure("action must be an object.");
  }

  const fields = ACTION_FIELDS[action.type];
  if (!fields) {
    return failure(
      "action.type must be navigate, click, fill, select, check, or uncheck.",
    );
  }

  const actionFields = rejectUnknownFields(action, fields, "action");
  if (!actionFields.ok) return actionFields;

  if (action.type === "navigate") {
    const url = normalizeHttpUrl(action.url);
    if (!url.ok) return url;
    return success({ type: "navigate", url: url.value });
  }

  const target = normalizeTarget(action.target);
  if (!target.ok) return target;

  if (action.type === "fill" || action.type === "select") {
    if (typeof action.value !== "string") {
      return failure(`${action.type} value must be a string.`);
    }
    if (action.secret !== undefined && typeof action.secret !== "boolean") {
      return failure(`${action.type} secret must be a boolean.`);
    }
    return success({
      type: action.type,
      target: target.value,
      value: action.value,
      ...(action.secret === false ? { secret: false } : {}),
    });
  }

  return success({ type: action.type, target: target.value });
}

function normalizeTarget(target) {
  if (!isPlainObject(target)) {
    return failure("action.target must be an object.");
  }

  const fields = rejectUnknownFields(target, TARGET_FIELDS, "action.target");
  if (!fields.ok) return fields;

  if (target.ref !== undefined && (!target.role || !target.name)) {
    return failure("A ref needs action.target.role and action.target.name from the same page map. Use the element label for name. A ref alone can point to a different control after navigation.");
  }
  const role = normalizeRequiredString(target.role, "action.target.role");
  if (!role.ok) return role;

  const name = normalizeRequiredString(target.name, "action.target.name");
  if (!name.ok) return name;

  let ref;
  if (target.ref !== undefined) {
    if (typeof target.ref !== "string") {
      return failure("action.target.ref must be a non-empty element ref.");
    }
    ref = target.ref.trim().replace(/^@/, "");
    if (!REF_PATTERN.test(ref)) {
      return failure("action.target.ref must be a non-empty element ref.");
    }
  }

  const exact = target.exact === undefined ? true : target.exact;
  if (typeof exact !== "boolean") {
    return failure("action.target.exact must be a boolean.");
  }

  return success({
    ...(ref === undefined ? {} : { ref }),
    role: role.value,
    name: name.value,
    exact,
  });
}

function normalizeActionPostcondition(postcondition) {
  const normalized = normalizePostcondition(postcondition);
  if (!normalized.ok) return failure(normalized.message, normalized.retry_hint);

  if (isPlainObject(postcondition)) {
    const fields = rejectUnknownFields(
      postcondition,
      POSTCONDITION_FIELDS[normalized.value.kind],
      "postcondition",
    );
    if (!fields.ok) return fields;
  }

  return success(normalized.value);
}

function normalizeHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return failure("navigate url must be a non-empty HTTP(S) URL.");
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return failure("navigate url must use http or https.");
    }
    return success(url.href);
  } catch {
    return failure("navigate url must be a valid HTTP(S) URL.");
  }
}

function normalizeTimeout(value) {
  if (value === undefined) return success(DEFAULT_TIMEOUT_MS);

  if (
    !Number.isInteger(value) ||
    value < MIN_TIMEOUT_MS ||
    value > MAX_TIMEOUT_MS
  ) {
    return failure(
      `timeout_ms must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}.`,
    );
  }

  return success(value);
}

function normalizeMetadata(value) {
  if (value === undefined) return success({});
  if (!isPlainObject(value)) return failure("metadata must be an object.");
  return success(value);
}

function normalizeRequiredString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    return failure(`${field} is required.`);
  }
  return success(value.trim());
}

function rejectUnknownFields(value, allowed, field) {
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    return failure(`${field} contains unsupported fields.`);
  }
  return { ok: true };
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function invalid(message, context, retryHint = null) {
  return {
    ok: false,
    receipt: createValidationErrorReceipt(
      "run_action",
      message,
      { retry_hint: retryHint },
      context,
    ),
  };
}

function success(value) {
  return { ok: true, value };
}

function failure(message, retryHint = null) {
  return { ok: false, message, retry_hint: retryHint };
}
