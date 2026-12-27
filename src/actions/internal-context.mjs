const INTERNAL_ACTION = Symbol("browsey.internal_action");

/**
 * @template {Record<string, unknown>} T
 * @param {T} [context]
 */
export function createInternalActionContext(context = /** @type {T} */ ({}), options = {}) {
  const sensitiveValues = Array.isArray(options.sensitive_values)
    ? options.sensitive_values.filter((value) => typeof value === "string" && value !== "")
    : [];
  const traceCommand = Array.isArray(options.trace_command) &&
    options.trace_command.length > 0 &&
    options.trace_command.every((token) => typeof token === "string")
    ? [...options.trace_command]
    : null;
  return {
    ...context,
    [INTERNAL_ACTION]: Object.freeze({
      mode: options.mode === "dispatch" ? "dispatch" : "observation",
      suppress_raw_evidence: true,
      ...(options.click_target && { click_target: options.click_target }),
      sensitive_values: [...new Set(sensitiveValues)],
      ...(traceCommand === null
        ? {}
        : { trace_command: Object.freeze(traceCommand) }),
    }),
  };
}

export function getInternalActionContext(context = {}) {
  return context?.[INTERNAL_ACTION] ?? null;
}

export function scrubInternalActionValue(value, context = {}) {
  const internal = getInternalActionContext(context);
  if (!internal || internal.sensitive_values.length === 0) return value;
  return scrub(value, internal.sensitive_values);
}

function scrub(value, sensitiveValues) {
  if (typeof value === "string") {
    let scrubbed = value;
    for (const sensitive of sensitiveValues) {
      scrubbed = scrubbed.replaceAll(sensitive, "[redacted-action-value]");
    }
    return scrubbed;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrub(item, sensitiveValues));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, scrub(item, sensitiveValues)]),
    );
  }
  return value;
}
