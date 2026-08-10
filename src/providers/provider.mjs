import { redactEvidenceString, redactPublicUrl } from "../core/evidence.mjs";
import { isChallengeLabel, isCoreLabel, LABEL } from "../core/labels.mjs";
import { createErrorReceipt } from "../core/receipts.mjs";
import { snapshotNativeCapabilities } from "../core/sessions.mjs";
import { isReceiptStatus, STATUS } from "../core/statuses.mjs";
import { PROTOCOL_GUARD_CONTROL } from "./local/protocol-guard.mjs";

export const PROVIDER_ADAPTER_METHODS = Object.freeze([
  "capabilities",
  "start_session",
  "run_prompt",
  "run_command",
  "page_map",
  "stop_session",
]);

const RAW_PROVIDER_KEY_ALIASES = new Set([
  "raw",
  "rawprovider",
  "providerresponse",
  "providersession",
  "sdkresponse",
  "firecrawl",
  "firecrawlsession",
  "cdpurl",
  "liveviewurl",
  "interactiveliveviewurl",
  "expiresat",
]);

const SENSITIVE_KEY_FRAGMENTS = Object.freeze([
  "apikey",
  "authorization",
  "cookie",
  "password",
  "secret",
  "token",
  "value",
]);

const CONFIGURATION_ERROR = "Browsey provider adapter configuration is invalid.";
const RECEIPT_ERROR = "Provider adapter returned an invalid receipt.";
const MAX_GRAPH_DEPTH = 32;
const MAX_GRAPH_NODES = 10_000;
const MAX_ARRAY_LENGTH = 2_000;
const MAX_OBJECT_KEYS = 1_000;
const MAX_INPUT_STRING = 262_144;
const MAX_OUTPUT_STRING = 65_536;
const MAX_TOTAL_STRING = 1_048_576;

export function assertProviderAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("BrowseyClient requires a provider adapter.");
  }

  if (typeof adapter.name !== "string" || adapter.name.trim() === "") {
    throw new TypeError("Provider adapter is missing name.");
  }

  for (const method of PROVIDER_ADAPTER_METHODS) {
    if (typeof adapter[method] !== "function") {
      throw new TypeError(`Provider adapter is missing method: ${method}`);
    }
  }

  return adapter;
}

export function snapshotProviderAdapter(adapter) {
  try {
    if (!adapter || (typeof adapter !== "object" && typeof adapter !== "function")) {
      throw new TypeError();
    }

    const rawName = adapter.name;
    if (typeof rawName !== "string" || rawName.trim() === "") {
      throw new TypeError();
    }
    const provider = rawName.trim();

    const operations = {};
    for (const method of PROVIDER_ADAPTER_METHODS) {
      const callable = adapter[method];
      if (typeof callable !== "function") throw new TypeError();
      operations[method] = callable.bind(adapter);
    }

    const observeActionState = adapter.observe_action_state;
    if (observeActionState !== undefined && typeof observeActionState !== "function") {
      throw new TypeError();
    }
    const protocolGuardControl = adapter[PROTOCOL_GUARD_CONTROL];
    if (protocolGuardControl !== undefined && typeof protocolGuardControl !== "function") {
      throw new TypeError();
    }

    const nativeCapabilities = snapshotNativeCapabilities(
      operations.capabilities(),
      provider,
    );

    return Object.freeze({
      provider,
      native_capabilities: nativeCapabilities,
      operations: Object.freeze(operations),
      observe_action_state:
        typeof observeActionState === "function"
          ? observeActionState.bind(adapter)
          : null,
      protocol_guard_control:
        typeof protocolGuardControl === "function"
          ? protocolGuardControl.bind(adapter)
          : null,
    });
  } catch {
    throw new TypeError(CONFIGURATION_ERROR);
  }
}

export function enforceProviderReceiptBoundary(expectation, receipt, context = {}) {
  try {
    const cloned = cloneJsonLike(receipt);
    assertReceiptCoherence(cloned, expectation);

    const redacted = redactPublicGraph(cloned);
    if (cloned.ok === true && cloned.operation === "start_session") {
      redacted.session.capabilities = expectation.final_capabilities;
    }
    return redacted;
  } catch {
    return createBoundaryFailure(expectation, context);
  }
}

function assertReceiptCoherence(receipt, expectation) {
  if (!isPlainObject(receipt) || typeof receipt.ok !== "boolean") throw new TypeError();
  if (receipt.operation !== expectation.operation) throw new TypeError();
  if (receipt.provider !== expectation.provider) throw new TypeError();
  if (!isReceiptStatus(receipt.status) || !isCoreLabel(receipt.label)) throw new TypeError();
  if (
    Object.hasOwn(expectation, "session_id") &&
    receipt.session_id !== expectation.session_id
  ) {
    throw new TypeError();
  }
  if (receipt.trace_id !== expectation.trace_id) throw new TypeError();
  if (receipt.action_id !== expectation.action_id) throw new TypeError();

  if (receipt.ok) {
    if (receipt.label !== LABEL.TASK_SUCCEEDED) throw new TypeError();
    const expectedStatus =
      receipt.operation === "stop_session" ? STATUS.STOPPED : STATUS.SUCCEEDED;
    if (receipt.status !== expectedStatus) throw new TypeError();
    if (
      receipt.error !== null ||
      receipt.challenge !== null ||
      receipt.human_required !== false
    ) {
      throw new TypeError();
    }
  } else if (receipt.status === STATUS.BLOCKED) {
    if (
      receipt.label === LABEL.TASK_SUCCEEDED ||
      !isChallengeLabel(receipt.label) ||
      !isPlainObject(receipt.challenge) ||
      receipt.challenge.label !== receipt.label ||
      typeof receipt.challenge.description !== "string" ||
      receipt.human_required !== true ||
      receipt.error !== null
    ) {
      throw new TypeError();
    }
  } else if (
    receipt.status !== STATUS.FAILED ||
    receipt.label === LABEL.TASK_SUCCEEDED ||
    receipt.challenge !== null ||
    receipt.human_required !== false ||
    !isPlainObject(receipt.error) ||
    receipt.error.label !== receipt.label ||
    typeof receipt.error.message !== "string"
  ) {
    throw new TypeError();
  }

  if (receipt.ok && receipt.operation === "start_session") {
    if (!isPlainObject(receipt.session)) throw new TypeError();
    if (
      receipt.session_id !== expectation.session_id ||
      receipt.session.session_id !== expectation.session_id ||
      receipt.session.provider !== expectation.provider ||
      receipt.session.provider !== receipt.provider ||
      !sameJsonValue(receipt.session.capabilities, expectation.native_capabilities)
    ) {
      throw new TypeError();
    }
  }
}

function cloneJsonLike(value) {
  const seen = new Set();
  const budget = { nodes: 0, stringLength: 0 };
  return cloneJsonNode(value, 0, seen, budget);
}

function cloneJsonNode(value, depth, seen, budget) {
  budget.nodes += 1;
  if (budget.nodes > MAX_GRAPH_NODES || depth > MAX_GRAPH_DEPTH) throw new TypeError();

  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError();
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_INPUT_STRING) throw new TypeError();
    budget.stringLength += value.length;
    if (budget.stringLength > MAX_TOTAL_STRING) throw new TypeError();
    return value;
  }
  if (typeof value !== "object") throw new TypeError();
  if (seen.has(value)) throw new TypeError();
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_ARRAY_LENGTH) throw new TypeError();
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const keys = Reflect.ownKeys(descriptors);
      for (const key of keys) {
        if (key === "length") continue;
        if (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key)) throw new TypeError();
        const descriptor = descriptors[key];
        if (!isDataDescriptor(descriptor) || descriptor.enumerable !== true) {
          throw new TypeError();
        }
      }
      if (keys.length - 1 !== value.length) throw new TypeError();
      return Array.from({ length: value.length }, (_, index) =>
        cloneJsonNode(descriptors[String(index)].value, depth + 1, seen, budget));
    }

    if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length > MAX_OBJECT_KEYS) throw new TypeError();
    const output = {};
    for (const key of keys) {
      if (typeof key !== "string") throw new TypeError();
      const descriptor = descriptors[key];
      if (!isDataDescriptor(descriptor) || descriptor.enumerable !== true) {
        throw new TypeError();
      }
      Object.defineProperty(output, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: cloneJsonNode(descriptor.value, depth + 1, seen, budget),
      });
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function redactPublicGraph(value, key = "") {
  if (typeof value === "string") {
    const redacted = isUrlKey(key)
      ? redactPublicUrl(value)
      : redactEvidenceString(value);
    return redacted.slice(0, MAX_OUTPUT_STRING);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPublicGraph(item, key));
  }
  if (!isPlainObject(value)) return value;

  const output = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    if (isDangerousObjectKey(childKey) || isRawProviderKey(childKey)) continue;
    const redacted = isSensitiveKey(childKey) && childValue !== null
      ? "[redacted]"
      : redactPublicGraph(childValue, childKey);
    Object.defineProperty(output, childKey, {
      configurable: true,
      enumerable: true,
      value: redacted,
      writable: true,
    });
  }
  return output;
}

function createBoundaryFailure(expectation = {}, _context = {}) {
  const safeContext = {
    trace_id: expectation.trace_id,
    action_id: expectation.action_id,
  };
  return createErrorReceipt(
    expectation.operation,
    LABEL.PROVIDER_FAILED,
    RECEIPT_ERROR,
    {
      ...(Object.hasOwn(expectation, "session_id")
        ? { session_id: expectation.session_id }
        : {}),
      provider: expectation.provider ?? null,
    },
    safeContext,
  );
}

function sameJsonValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJsonValue(value, right[index]))
    );
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]),
    )
  );
}

function isRawProviderKey(key) {
  if (key === "live_view_url") return false;
  const normalized = normalizeKey(key);
  const isInternalHandleOrEndpoint =
    /^(?:provider|runtime|session|browser|devtools).*(?:handle|endpoint)$/.test(
      normalized,
    );
  return (
    RAW_PROVIDER_KEY_ALIASES.has(normalized) ||
    normalized.includes("cdp") ||
    normalized.includes("websocket") ||
    isInternalHandleOrEndpoint ||
    (normalized.startsWith("provider") && /(sessionid|connection)/.test(normalized)) ||
    (normalized.startsWith("connection") && /(endpoint|url|uri)/.test(normalized)) ||
    (/^(?:ws|wss)/.test(normalized) && /(endpoint|url|uri)/.test(normalized))
  );
}

function isDangerousObjectKey(key) {
  return key === "__proto__" || key === "prototype" || key === "constructor";
}

function isSensitiveKey(key) {
  const normalized = normalizeKey(key);
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function isUrlKey(key) {
  const normalized = normalizeKey(key);
  return normalized === "url" || normalized.endsWith("url");
}

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isDataDescriptor(descriptor) {
  return Boolean(descriptor) && Object.hasOwn(descriptor, "value");
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
