import { getProviderContext } from "./provider-context.mjs";
import { createSessionId } from "./ids.mjs";
import { createReceipt } from "./receipts.mjs";

const NATIVE_CAPABILITY_KEYS = Object.freeze([
  "schema_version",
  "provider",
  "session_prompt",
  "sessionless_prompt",
  "command",
  "page_map",
  "start_options",
  "residential_proxy",
  "captcha_solving",
]);

const START_OPTION_KEYS = Object.freeze([
  "initial_url",
  "profile_key",
  "storage_state",
  "viewport",
  "live_view",
  "network_policy",
]);

export const DEFAULT_FIRECRAWL_CAPABILITIES = deepFreeze({
  schema_version: 1,
  provider: "firecrawl",
  session_prompt: false,
  sessionless_prompt: false,
  command: "raw_passthrough",
  page_map: true,
  start_options: {
    initial_url: false,
    profile_key: true,
    storage_state: false,
    viewport: false,
    live_view: true,
    network_policy: false,
  },
  residential_proxy: false,
  captcha_solving: false,
});

export function snapshotNativeCapabilities(value, provider) {
  const capabilities = readExactDataObject(
    value,
    NATIVE_CAPABILITY_KEYS,
    "Provider capabilities must use the exact v1 native shape.",
  );
  if (capabilities.schema_version !== 1) {
    throw new TypeError("Provider capabilities schema_version must be 1.");
  }
  if (capabilities.provider !== provider) {
    throw new TypeError("Provider capabilities identity does not match the adapter.");
  }
  if (
    capabilities.session_prompt !== false ||
    capabilities.sessionless_prompt !== false
  ) {
    throw new TypeError("Provider native prompt capabilities are unsupported in v1.");
  }
  if (capabilities.command !== false && capabilities.command !== "raw_passthrough") {
    throw new TypeError("Provider command capability is invalid.");
  }
  if (typeof capabilities.page_map !== "boolean") {
    throw new TypeError("Provider page_map capability must be boolean.");
  }
  const startOptions = readExactDataObject(
    capabilities.start_options,
    START_OPTION_KEYS,
    "Provider start_options must use the exact v1 shape.",
  );
  for (const key of START_OPTION_KEYS) {
    if (typeof startOptions[key] !== "boolean") {
      throw new TypeError(`Provider start_options.${key} must be boolean.`);
    }
  }
  for (const key of ["residential_proxy", "captcha_solving"]) {
    if (typeof capabilities[key] !== "boolean") {
      throw new TypeError(`Provider ${key} capability must be boolean.`);
    }
  }

  return deepFreeze({
    schema_version: capabilities.schema_version,
    provider: capabilities.provider,
    session_prompt: capabilities.session_prompt,
    sessionless_prompt: capabilities.sessionless_prompt,
    command: capabilities.command,
    page_map: capabilities.page_map,
    start_options: {
      initial_url: startOptions.initial_url,
      profile_key: startOptions.profile_key,
      storage_state: startOptions.storage_state,
      viewport: startOptions.viewport,
      live_view: startOptions.live_view,
      network_policy: startOptions.network_policy,
    },
    residential_proxy: capabilities.residential_proxy,
    captcha_solving: capabilities.captcha_solving,
  });
}

// The Browsey-owned brain loop is derived from provider command + page-map
// support. Native prompt flags remain unchanged.
export function hasPromptLoopCapability(capabilities) {
  return capabilities?.command !== false && capabilities?.page_map === true;
}

const ACTION_TRANSACTION_ACTIONS = Object.freeze([
  "navigate",
  "click",
  "fill",
  "select",
  "check",
  "uncheck",
]);

const ACTION_TRANSACTION_EFFECTS = Object.freeze({
  navigation: "not_watchable",
  popup: "not_watchable",
  download: "not_watchable",
  dialog: "not_watchable",
});

const BATCH_CLICK_STRATEGIES = Object.freeze([
  "direct",
  "paced_pointer",
]);

export function deriveCapabilities(capabilities, options = {}) {
  const promptLoop = hasPromptLoopCapability(capabilities);
  const actionSupported =
    promptLoop &&
    capabilities?.command === "raw_passthrough" &&
    options.action_observer === true;
  const batchSupported = actionSupported && options.batch_helpers === true;
  const protocolReadOnlySupported =
    actionSupported && options.protocol_guard === true;

  return deepFreeze({
    ...capabilities,
    start_options: { ...capabilities.start_options },
    prompt_loop: promptLoop,
    action_transaction: {
      schema_version: 1,
      source: "derived",
      actions: actionSupported ? [...ACTION_TRANSACTION_ACTIONS] : [],
      effects: { ...ACTION_TRANSACTION_EFFECTS },
    },
    batch_execution: {
      schema_version: 1,
      source: "derived",
      supported: batchSupported,
      actions: batchSupported ? ["click"] : [],
      click_strategies: batchSupported ? [...BATCH_CLICK_STRATEGIES] : [],
      durable_ledger: batchSupported,
      max_items: batchSupported ? 100 : 0,
    },
    protocol_read_only: {
      schema_version: 1,
      source: "derived",
      supported: protocolReadOnlySupported,
      policy_mode: protocolReadOnlySupported ? "protocol_read_only_v1" : null,
      methods: protocolReadOnlySupported ? ["GET", "HEAD", "OPTIONS"] : [],
      profile_writeback: false,
    },
  });
}

export function createSession(fields = {}, context = {}) {
  return {
    session_id: fields.session_id ?? createSessionId(context.idFactory),
    provider: fields.provider ?? getProviderContext(context),
    status: fields.status ?? "running",
    current_url: fields.current_url ?? null,
    live_view_url: fields.live_view_url ?? null,
    capabilities: fields.capabilities ?? null,
  };
}

export function createSessionReceipt(session, options = {}, context = {}) {
  return createReceipt(
    {
      operation: "start_session",
      ok: true,
      session_id: session.session_id,
      provider: session.provider,
      current_url: session.current_url,
      evidence: options.evidence,
      session,
    },
    context,
  );
}

function readExactDataObject(value, keys, message) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(message);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const actualKeys = Reflect.ownKeys(descriptors);
  if (
    actualKeys.length !== keys.length ||
    actualKeys.some((key) => typeof key !== "string" || !keys.includes(key))
  ) {
    throw new TypeError(message);
  }

  const output = {};
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (
      !descriptor ||
      !Object.hasOwn(descriptor, "value") ||
      descriptor.enumerable !== true
    ) {
      throw new TypeError(message);
    }
    output[key] = descriptor.value;
  }
  return output;
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
