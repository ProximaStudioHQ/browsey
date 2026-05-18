import { createSessionId } from "./ids.mjs";
import { createReceipt } from "./receipts.mjs";

export const DEFAULT_FIRECRAWL_CAPABILITIES = Object.freeze({
  session_prompt: false,
  sessionless_prompt: "scrape_interact_optional",
  command: true,
  page_map: true,
});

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
