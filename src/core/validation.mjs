import { parseEmulation } from "./emulation.mjs";
import { validateCommandInput } from "./commands.mjs";
import { LABEL } from "./labels.mjs";
import {
  createCommandRejectedReceipt,
  createUnsupportedCapabilityReceipt,
  createValidationErrorReceipt,
} from "./receipts.mjs";
import { normalizeScreenshotOptions } from "../screenshots/schema.mjs";
import { normalizeNetworkPolicy } from "./network-policy.mjs";
import {
  PAGE_MAP_DETAILS,
  PAGE_MAP_DRILLABLE_ROLES,
} from "./page-map.mjs";

export function validateStartSessionInput(input = {}, context = {}, options = {}) {
  const object = requirePlainObject("start_session", input, context);
  if (!object.ok) return object;

  const expectedProvider = options.provider;
  const startOptions = options.capabilities?.start_options;
  const provider = input.provider ?? expectedProvider;
  if (
    typeof expectedProvider !== "string" ||
    expectedProvider.trim() === "" ||
    typeof provider !== "string" ||
    provider.trim() === ""
  ) {
    return invalid("start_session", "provider must be a non-empty string.", context);
  }
  if (provider !== expectedProvider) {
    return unsupported(
      "start_session",
      `Only ${expectedProvider} is supported by this Browsey client. Received: ${provider}`,
      context,
    );
  }

  const url = normalizeUrl(input.url, { required: false });
  if (!url.ok) return invalid("start_session", url.message, context);

  const profileKey = normalizeNullableString(input.profile_key, "profile_key");
  if (!profileKey.ok) return invalid("start_session", profileKey.message, context);

  const storageState = normalizeNullableString(input.storage_state, "storage_state");
  if (!storageState.ok) return invalid("start_session", storageState.message, context);

  const viewport = normalizeViewport(input.viewport);
  if (!viewport.ok) return invalid("start_session", viewport.message, context);
  let emulation;
  try {
    emulation = parseEmulation(input.emulation, viewport.value);
  } catch (error) {
    return invalid("start_session", error.message, context);
  }
  if (emulation && provider !== "local") {
    return unsupported("start_session", "Device emulation requires the local Chromium provider.", context);
  }

  const liveView = normalizeBoolean(
    input.live_view,
    startOptions?.live_view === true,
    "live_view",
  );
  if (!liveView.ok) return invalid("start_session", liveView.message, context);

  const profileWriteback = normalizeBoolean(
    input.profile_writeback,
    true,
    "profile_writeback",
  );
  if (!profileWriteback.ok) {
    return invalid("start_session", profileWriteback.message, context);
  }

  let networkPolicy;
  try {
    networkPolicy = normalizeNetworkPolicy(input.network_policy);
  } catch (error) {
    return invalid("start_session", error?.message ?? "network_policy is invalid.", context);
  }

  const timeout = normalizeInteger(input.timeout_ms, {
    field: "timeout_ms",
    defaultValue: 60000,
    min: 1000,
    max: 120000,
  });
  if (!timeout.ok) return invalid("start_session", timeout.message, context);

  const metadata = normalizeObject(input.metadata, {}, "metadata");
  if (!metadata.ok) return invalid("start_session", metadata.message, context);

  for (const [field, requested, capability] of /** @type {const} */ ([
    ["url", url.value !== null, "initial_url"],
    ["profile_key", profileKey.value !== null, "profile_key"],
    ["storage_state", storageState.value !== null, "storage_state"],
    ["viewport", viewport.value !== null, "viewport"],
    ["live_view", liveView.value === true, "live_view"],
    ["network_policy", networkPolicy !== null, "network_policy"],
  ])) {
    if (requested && startOptions?.[capability] !== true) {
      return unsupported(
        "start_session",
        `${field} is not supported by the configured ${expectedProvider} provider.`,
        context,
      );
    }
  }

  return {
    ok: true,
    input: {
      provider,
      url: url.value,
      profile_key: profileKey.value,
      ...(profileWriteback.value === false ? { profile_writeback: false } : {}),
      storage_state: storageState.value,
      viewport: viewport.value,
      ...(emulation && { emulation }),
      live_view: liveView.value,
      network_policy: networkPolicy,
      timeout_ms: timeout.value,
      metadata: metadata.value,
    },
  };
}

export function validateRunPromptInput(input, context = {}) {
  const object = requirePlainObject("run_prompt", input, context);
  if (!object.ok) return object;

  const sessionId = normalizeRequiredString(input.session_id, "session_id");
  if (!sessionId.ok) return invalid("run_prompt", sessionId.message, context);

  const goal = normalizeRequiredString(input.goal, "goal");
  if (!goal.ok) return invalid("run_prompt", goal.message, context);
  if (goal.value.length > 8000) {
    return invalid("run_prompt", "goal must be 8000 characters or fewer.", context);
  }

  const maxSteps = normalizeInteger(input.max_steps, {
    field: "max_steps",
    defaultValue: 12,
    min: 1,
    max: 50,
  });
  if (!maxSteps.ok) return invalid("run_prompt", maxSteps.message, context);

  const allowedCommands = normalizeAllowedCommands(input.allowed_commands);
  if (!allowedCommands.ok) return invalid("run_prompt", allowedCommands.message, context);

  return {
    ok: true,
    input: {
      session_id: sessionId.value,
      goal: goal.value,
      max_steps: maxSteps.value,
      allowed_commands: allowedCommands.value,
    },
  };
}

export function validateRunCommandInput(input, context = {}, options = {}) {
  const object = requirePlainObject("run_command", input, context);
  if (!object.ok) return object;

  const sessionId = normalizeRequiredString(input.session_id, "session_id");
  if (!sessionId.ok) return invalid("run_command", sessionId.message, context);

  const command = validateCommandInput(input, options);
  if (!command.ok) {
    if (command.label === LABEL.COMMAND_REJECTED) {
      return rejected("run_command", command.message, { session_id: sessionId.value }, context);
    }
    return invalid("run_command", command.message, context);
  }

  const timeout = normalizeInteger(input.timeout_ms, {
    field: "timeout_ms",
    defaultValue: 30000,
    min: 1000,
    max: 120000,
  });
  if (!timeout.ok) return invalid("run_command", timeout.message, context);

  const metadata = normalizeObject(input.metadata, {}, "metadata");
  if (!metadata.ok) return invalid("run_command", metadata.message, context);

  if (input.lean !== undefined && (typeof input.lean !== "boolean" ||
      (input.lean && (!["get", "is"].includes(command.input.command[0].toLowerCase()) || command.input.postcondition.kind !== "none")))) {
    return invalid("run_command", "Lean reads support only get and is without a postcondition.", context);
  }
  let screenshotOptions;
  if (command.input.command[0].toLowerCase() === "screenshot") {
    screenshotOptions = normalizeScreenshotOptions(input.screenshot);
    if (!screenshotOptions.ok) {
      return invalid("run_command", screenshotOptions.message, context);
    }
  } else if (Object.hasOwn(input, "screenshot")) {
    return invalid(
      "run_command",
      "screenshot options are valid only for the screenshot command.",
      context,
    );
  }

  return {
    ok: true,
    input: {
      session_id: sessionId.value,
      ...command.input,
      ...(input.lean && { lean: true }),
      ...(screenshotOptions?.value === null || screenshotOptions === undefined
        ? {}
        : { screenshot: screenshotOptions.value }),
      timeout_ms: timeout.value,
      metadata: metadata.value,
    },
  };
}

export function validateStopSessionInput(input, context = {}) {
  const object = requirePlainObject("stop_session", input, context);
  if (!object.ok) return object;

  const sessionId = normalizeRequiredString(input.session_id, "session_id");
  if (!sessionId.ok) return invalid("stop_session", sessionId.message, context);

  const reason = normalizeNullableString(input.reason ?? "done", "reason");
  if (!reason.ok) return invalid("stop_session", reason.message, context);

  const timeout = normalizeInteger(input.timeout_ms, {
    field: "timeout_ms",
    defaultValue: 30000,
    min: 1000,
    max: 120000,
  });
  if (!timeout.ok) return invalid("stop_session", timeout.message, context);

  return {
    ok: true,
    input: {
      session_id: sessionId.value,
      reason: reason.value,
      timeout_ms: timeout.value,
    },
  };
}

export function validatePageMapInput(input, context = {}) {
  const object = requirePlainObject("page_map", input, context);
  if (!object.ok) return object;

  const sessionId = normalizeRequiredString(input.session_id, "session_id");
  if (!sessionId.ok) return invalid("page_map", sessionId.message, context);

  const scope = input.scope ?? "viewport";
  if (scope !== "viewport") {
    return invalid("page_map", "scope must be viewport.", context);
  }

  const includeBounds = normalizeBoolean(input.include_bounds, true, "include_bounds");
  if (!includeBounds.ok) return invalid("page_map", includeBounds.message, context);

  const includeSelectors = normalizeBoolean(
    input.include_selectors,
    true,
    "include_selectors",
  );
  if (!includeSelectors.ok) return invalid("page_map", includeSelectors.message, context);

  const detail = input.detail ?? "standard";
  if (!PAGE_MAP_DETAILS.includes(detail)) {
    return invalid("page_map", "detail must be standard or structure.", context);
  }

  const within = normalizePageMapWithin(input.within);
  if (!within.ok) return invalid("page_map", within.message, context);

  const maxElements = normalizeInteger(input.max_elements, {
    field: "max_elements",
    defaultValue: 100,
    min: 1,
    max: 200,
  });
  if (!maxElements.ok) return invalid("page_map", maxElements.message, context);

  const maxStructure = normalizeInteger(input.max_structure, {
    field: "max_structure",
    defaultValue: 60,
    min: 1,
    max: 200,
  });
  if (!maxStructure.ok) return invalid("page_map", maxStructure.message, context);

  const timeout = normalizeInteger(input.timeout_ms, {
    field: "timeout_ms",
    defaultValue: 15000,
    min: 1000,
    max: 120000,
  });
  if (!timeout.ok) return invalid("page_map", timeout.message, context);

  return {
    ok: true,
    input: {
      session_id: sessionId.value,
      scope,
      include_bounds: includeBounds.value,
      include_selectors: includeSelectors.value,
      max_elements: maxElements.value,
      ...(input.detail === undefined ? {} : { detail }),
      ...(input.within === undefined ? {} : { within: within.value }),
      ...(input.max_structure === undefined
        ? {}
        : { max_structure: maxStructure.value }),
      timeout_ms: timeout.value,
    },
  };
}

function normalizePageMapWithin(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isPlainObject(value)) {
    return { ok: false, message: "within must be an object." };
  }

  const allowed = new Set(["role", "name", "exact", "occurrence"]);
  if (Object.keys(value).some((field) => !allowed.has(field))) {
    return {
      ok: false,
      message: "within supports only role, name, exact, and occurrence.",
    };
  }

  const role = normalizeRequiredString(value.role, "within.role");
  if (!role.ok) return role;
  const normalizedRole = role.value.toLowerCase();
  if (!PAGE_MAP_DRILLABLE_ROLES.includes(normalizedRole)) {
    return {
      ok: false,
      message: `within.role must be one of: ${PAGE_MAP_DRILLABLE_ROLES.join(", ")}.`,
    };
  }

  let name = null;
  if (value.name !== undefined && value.name !== null) {
    if (typeof value.name !== "string" || value.name.trim() === "") {
      return { ok: false, message: "within.name must be a non-empty string." };
    }
    if (value.name.length > 200) {
      return { ok: false, message: "within.name must contain at most 200 characters." };
    }
    name = value.name.trim();
  }

  const exact = value.exact ?? true;
  if (typeof exact !== "boolean") {
    return { ok: false, message: "within.exact must be a boolean." };
  }

  const occurrence = value.occurrence ?? 1;
  if (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > 10_000) {
    return {
      ok: false,
      message: "within.occurrence must be an integer from 1 to 10000.",
    };
  }

  return {
    ok: true,
    value: { role: normalizedRole, name, exact, occurrence },
  };
}

function requirePlainObject(operation, input, context) {
  if (!isPlainObject(input)) {
    return invalid(operation, "input must be an object.", context);
  }
  return { ok: true };
}

function invalid(operation, message, context) {
  return {
    ok: false,
    receipt: createValidationErrorReceipt(operation, message, {}, context),
  };
}

function rejected(operation, message, options, context) {
  return {
    ok: false,
    receipt: createCommandRejectedReceipt(operation, message, options, context),
  };
}

function unsupported(operation, message, context) {
  return {
    ok: false,
    receipt: createUnsupportedCapabilityReceipt(operation, message, {}, context),
  };
}

function normalizeUrl(value, { required }) {
  if (value === undefined || value === null) {
    if (required) return { ok: false, message: "url is required." };
    return { ok: true, value: null };
  }

  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, message: "url must be a non-empty string." };
  }

  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) {
      return { ok: false, message: "url must use http or https. Serve the file on a local HTTP server first." };
    }
    return { ok: true, value: url.href };
  } catch {
    return { ok: false, message: "url must be a valid URL." };
  }
}

function normalizeViewport(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (!isPlainObject(value)) {
    return { ok: false, message: "viewport must be an object." };
  }

  for (const field of ["width", "height"]) {
    if (!Number.isInteger(value[field]) || value[field] < 1 || value[field] > 10000) {
      return {
        ok: false,
        message: `viewport.${field} must be an integer from 1 to 10000.`,
      };
    }
  }

  return { ok: true, value: { width: value.width, height: value.height } };
}

function normalizeInteger(value, { field, defaultValue, min, max }) {
  if (value === undefined || value === null) {
    return { ok: true, value: defaultValue };
  }

  if (!Number.isInteger(value)) {
    return { ok: false, message: `${field} must be an integer.` };
  }

  return { ok: true, value: Math.min(max, Math.max(min, value)) };
}

function normalizeBoolean(value, defaultValue, field) {
  if (value === undefined || value === null) {
    return { ok: true, value: defaultValue };
  }

  if (typeof value !== "boolean") {
    return { ok: false, message: `${field} must be a boolean.` };
  }

  return { ok: true, value };
}

function normalizeAllowedCommands(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (!Array.isArray(value) || value.length === 0) {
    return {
      ok: false,
      message: "allowed_commands must be a non-empty array of verb strings.",
    };
  }

  const verbs = [];
  for (const verb of value) {
    if (typeof verb !== "string" || verb.trim() === "") {
      return { ok: false, message: "allowed_commands entries must be non-empty strings." };
    }
    verbs.push(verb.trim().toLowerCase());
  }
  return { ok: true, value: verbs };
}

function normalizeObject(value, defaultValue, field) {
  if (value === undefined || value === null) {
    return { ok: true, value: defaultValue };
  }

  if (!isPlainObject(value)) {
    return { ok: false, message: `${field} must be an object.` };
  }

  return { ok: true, value };
}

function normalizeRequiredString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, message: `${field} is required.` };
  }

  return { ok: true, value: value.trim() };
}

function normalizeNullableString(value, field) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, message: `${field} must be a non-empty string.` };
  }

  return { ok: true, value: value.trim() };
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
