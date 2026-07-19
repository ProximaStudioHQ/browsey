import { createSessionId } from "./ids.mjs";
import { createReceipt } from "./receipts.mjs";

export const DEFAULT_FIRECRAWL_CAPABILITIES = Object.freeze({
  session_prompt: false,
  sessionless_prompt: "scrape_interact_optional",
  command: true,
  page_map: true,
});

// The Browsey-owned brain loop (run_prompt) is a DERIVED capability: it is
// available whenever the provider structurally supports both `command` and
// `page_map`, regardless of the native `session_prompt`/`sessionless_prompt`
// flags. Never flip those native flags to represent it.
export function hasPromptLoopCapability(capabilities) {
  return Boolean(capabilities?.command) && Boolean(capabilities?.page_map);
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

// Surface `prompt_loop` alongside the provider's native capabilities without
// mutating the (frozen) provider object.
export function deriveCapabilities(capabilities, options = {}) {
  if (!capabilities || typeof capabilities !== "object") return capabilities;
  const derived = {
    ...capabilities,
    prompt_loop: hasPromptLoopCapability(capabilities),
  };
  if (!hasPromptLoopCapability(capabilities)) return derived;

  const actions = capabilities.command === "raw_passthrough" && options.action_observer
    ? [...ACTION_TRANSACTION_ACTIONS]
    : [];
  derived.action_transaction = {
    schema_version: 1,
    source: "derived",
    actions,
    effects: { ...ACTION_TRANSACTION_EFFECTS },
  };
  return derived;
}

export function createSession(fields = {}, context = {}) {
  return {
    session_id: fields.session_id ?? createSessionId(context.idFactory),
    provider: fields.provider ?? "firecrawl",
    status: fields.status ?? "running",
    current_url: fields.current_url ?? null,
    live_view_url: fields.live_view_url ?? null,
    capabilities: fields.capabilities ?? DEFAULT_FIRECRAWL_CAPABILITIES,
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
