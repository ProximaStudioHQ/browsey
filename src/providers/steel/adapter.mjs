// Steel provider adapter. Steel is a hosted remote-browser runtime. The entire
// agent-browser command layer (run_command, page_map, screenshots, storage_state
// reseed, the network observer) is reused verbatim from LocalAdapter through its
// lifecycle seam. This module supplies ONLY the remote-acquisition glue:
//   - onAcquire: optionally provision a Steel session, then `connect`
//     agent-browser to its CDP URL before the first command.
//   - onRelease: release the provisioned session on stop.
//
// This is Path A of .ystack/plans/steel-provider-adapter.md, validated by the
// CDP portability spike (2026-07-02): every command the adapter depends on
// works identically over an agent-browser `connect` to a browser it did not
// launch.

import { LocalAdapter } from "../local/adapter.mjs";
import { runShell as defaultRunShell } from "../local/exec.mjs";
import { shellQuote } from "../agent-browser-commands.mjs";
import { createSteelClient } from "./client.mjs";

const PROVIDER = "steel";

// Steel reuses the agent-browser command layer verbatim, so its capabilities
// mirror the local adapter's proven shape (raw command passthrough, page_map,
// no prompt support) and add provider flags callers may branch on.
const STEEL_CAPABILITIES = Object.freeze({
  session_prompt: false,
  sessionless_prompt: false,
  command: "raw_passthrough",
  page_map: true,
  residential_proxy: true,
  captcha_solving: true,
});

export function createSteelAdapter(options = {}) {
  const client =
    options.client ??
    createSteelClient({
      apiKey: options.apiKey,
      fetch: options.fetch,
      apiBase: options.apiBase,
      connectBase: options.connectBase,
    });

  const useProxy = options.useProxy ?? false;
  const solveCaptcha = options.solveCaptcha ?? false;
  const apiTimeout = options.apiTimeout;
  // An explicit session is required to pass proxy/captcha options; otherwise the
  // bare connect URL lets Steel auto-provision and auto-release.
  const explicitSession = useProxy || solveCaptcha || options.explicitSession === true;

  const lifecycle = {
    async onAcquire({ session, runCommand }) {
      let sessionId = null;
      if (explicitSession) {
        const created = await client.createSession({ useProxy, solveCaptcha, apiTimeout });
        sessionId = created.id;
        session.steel_session_id = sessionId;
      }
      const url = client.connectUrl(sessionId);
      // The URL carries the API key — pass a redaction placeholder as the trace
      // string so the secret never reaches the trace log (structural redaction,
      // matching the observer-inject / cookies-set call sites).
      await runCommand(`agent-browser connect ${shellQuote(url)}`, {
        trace: "agent-browser connect [steel-cdp-url]",
      });
    },

    async onRelease({ session }) {
      const sessionId = session.steel_session_id;
      if (!sessionId) return;
      try {
        await client.releaseSession(sessionId);
      } catch {
        // Best-effort: the session self-expires via apiTimeout.
      }
    },
  };

  return new LocalAdapter({
    name: PROVIDER,
    capabilities: STEEL_CAPABILITIES,
    lifecycle,
    runShell: options.runShell ?? defaultRunShell,
  });
}
