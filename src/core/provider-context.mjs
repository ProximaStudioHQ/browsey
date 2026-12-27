const PROVIDER_CONTEXT = Symbol("browsey.provider-context");
const OPERATION_RUNTIME_CONTEXT = Symbol("browsey.operation-runtime-context");
const SESSION_LEASE_RUNTIME_CONTEXT = Symbol("browsey.session-lease-runtime-context");
const START_RUNTIME_CONTEXT = Symbol("browsey.start-runtime-context");
const STOP_RUNTIME_CONTEXT = Symbol("browsey.stop-runtime-context");
const TYPED_VALUES_CONTEXT = Symbol("browsey.typed-values-context");

export function createProviderContext(context = {}, provider) {
  const normalizedProvider = normalizeNonEmptyString(provider);
  if (!normalizedProvider) {
    throw new TypeError("Browsey provider context requires a provider.");
  }

  return writeInternalRecord(context, PROVIDER_CONTEXT, normalizedProvider);
}

export function getProviderContext(context = {}) {
  const provider = readInternalRecord(context, PROVIDER_CONTEXT);
  return normalizeNonEmptyString(provider);
}

/**
 * @param {object} [context]
 * @param {{ signal?: AbortSignal }} [options]
 */
export function createOperationRuntimeContext(context = {}, { signal } = {}) {
  if (!isAbortSignalLike(signal)) {
    throw new TypeError("Browsey operation runtime is invalid.");
  }

  return writeInternalRecord(
    context,
    OPERATION_RUNTIME_CONTEXT,
    Object.freeze({ signal }),
  );
}

export function getOperationRuntimeContext(context = {}) {
  const runtime = readInternalRecord(context, OPERATION_RUNTIME_CONTEXT);
  if (!isExactObject(runtime, ["signal"]) || !isAbortSignalLike(runtime.signal)) {
    return null;
  }
  return runtime;
}

export function withoutOperationRuntimeContext(context = {}) {
  if (!isObjectLike(context)) return {};
  const copy = { ...context };
  delete copy[OPERATION_RUNTIME_CONTEXT];
  return copy;
}

/**
 * @param {object} [context]
 * @param {{ idle_ms?: number, hard_ms?: number }} [options]
 */
export function createSessionLeaseRuntimeContext(
  context = {},
  { idle_ms, hard_ms } = {},
) {
  if (
    !Number.isInteger(idle_ms) ||
    idle_ms <= 0 ||
    !Number.isInteger(hard_ms) ||
    hard_ms <= 0
  ) {
    throw new TypeError("Browsey session lease runtime is invalid.");
  }

  return writeInternalRecord(
    context,
    SESSION_LEASE_RUNTIME_CONTEXT,
    Object.freeze({ idle_ms, hard_ms }),
  );
}

export function getSessionLeaseRuntimeContext(context = {}) {
  const runtime = readInternalRecord(context, SESSION_LEASE_RUNTIME_CONTEXT);
  if (!isExactObject(runtime, ["idle_ms", "hard_ms"])) return null;
  if (
    !Number.isInteger(runtime.idle_ms) ||
    runtime.idle_ms <= 0 ||
    !Number.isInteger(runtime.hard_ms) ||
    runtime.hard_ms <= 0
  ) {
    return null;
  }
  return runtime;
}

/**
 * @param {object} [context]
 * @param {{ session_id?: string }} [options]
 */
export function createStartRuntimeContext(context = {}, { session_id } = {}) {
  const normalizedSessionId = normalizeNonEmptyString(session_id);
  if (!normalizedSessionId) {
    throw new TypeError("Browsey start runtime requires a session ID.");
  }

  return writeInternalRecord(
    context,
    START_RUNTIME_CONTEXT,
    Object.freeze({ session_id: normalizedSessionId }),
  );
}

export function getStartRuntimeContext(context = {}) {
  const runtime = readInternalRecord(context, START_RUNTIME_CONTEXT);
  if (!isExactObject(runtime, ["session_id"])) return null;
  if (!normalizeNonEmptyString(runtime.session_id)) return null;
  return runtime;
}

/**
 * @param {object} [context]
 * @param {{ signal?: AbortSignal, deadline_at?: number }} [options]
 */
export function createStopRuntimeContext(
  context = {},
  { signal, deadline_at } = {},
) {
  if (!isAbortSignalLike(signal) || !Number.isFinite(deadline_at)) {
    throw new TypeError("Browsey stop runtime is invalid.");
  }

  return writeInternalRecord(
    context,
    STOP_RUNTIME_CONTEXT,
    Object.freeze({ signal, deadline_at }),
  );
}

export function getStopRuntimeContext(context = {}) {
  const runtime = readInternalRecord(context, STOP_RUNTIME_CONTEXT);
  if (!isExactObject(runtime, ["signal", "deadline_at"])) return null;
  if (!isAbortSignalLike(runtime.signal) || !Number.isFinite(runtime.deadline_at)) {
    return null;
  }
  return runtime;
}

// A client method for reports about a session. It returns a function that says
// what was typed so far, also after the session has ended.
export const SESSION_TYPED_VALUES = Symbol("browsey.session_typed_values.v1");

// What was typed in the session so far, so that providers and traces can keep it
// out of what they save. `read` is asked each time, because it grows.
export function createTypedValuesContext(context = {}, read = () => []) {
  return writeInternalRecord(context, TYPED_VALUES_CONTEXT, read);
}

export function getTypedValues(context = {}) {
  return [...(readInternalRecord(context, TYPED_VALUES_CONTEXT)?.() ?? [])];
}

function writeInternalRecord(context, symbol, value) {
  const copy = isObjectLike(context) ? { ...context } : {};
  Object.defineProperty(copy, symbol, {
    configurable: true,
    enumerable: true,
    value,
    writable: false,
  });
  return copy;
}

function readInternalRecord(context, symbol) {
  if (!isObjectLike(context)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(context, symbol);
  return descriptor && Object.hasOwn(descriptor, "value")
    ? descriptor.value
    : null;
}

function normalizeNonEmptyString(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized === "" ? null : normalized;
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

function isExactObject(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isObjectLike(value) {
  return value !== null && (typeof value === "object" || typeof value === "function");
}
