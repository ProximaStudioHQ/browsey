// Steel provider adapter. Steel is a hosted remote-browser runtime. The entire
// agent-browser command layer (run_command, page_map, screenshots, storage_state
// reseed, the network observer) is reused verbatim from LocalAdapter through two
// seams:
//   - lifecycle.onAcquire/onRelease: provision a Steel session on start, release
//     it on stop.
//   - execDecorator: bind EVERY agent-browser command to the Steel CDP URL.
//
// Why a per-command binding (not a one-shot `connect`): agent-browser is a
// client-daemon CLI and Browsey issues each command as a SEPARATE invocation. A
// one-shot `connect` does NOT persist the remote attachment across those
// invocations — the next `open` can silently self-launch a LOCAL browser. Every
// generated agent-browser program token is therefore routed through its
// documented `--cdp` flag.
// Verified live 2026-07-03: egress IP resolves to Steel's cloud, not the host.
// See .ystack/plans/steel-provider-adapter.md.

import { LocalAdapter } from "../local/adapter.mjs";
import { runShell as defaultRunShell } from "../local/exec.mjs";
import { shellQuote } from "../agent-browser-commands.mjs";
import { createSteelClient, SteelClientError } from "./client.mjs";

const PROVIDER = "steel";
const TRACE_PLACEHOLDER = "[steel-cdp-url]";

// Steel reuses the agent-browser command layer verbatim, so its capabilities
// mirror the local adapter's proven shape (raw command passthrough, page_map,
// no prompt support) and add provider flags callers may branch on.
export function createSteelAdapter(options = {}) {
  const client =
    options.client ??
    createSteelClient({
      apiKey: options.apiKey,
      fetch: options.fetch,
      apiBase: options.apiBase,
      connectBase: options.connectBase,
      requestTimeoutMs: options.requestTimeoutMs,
    });

  const useProxy = options.useProxy === true;
  const solveCaptcha = options.solveCaptcha === true;
  const apiTimeout = options.apiTimeout;
  const capabilities = {
    schema_version: 1,
    provider: PROVIDER,
    session_prompt: false,
    sessionless_prompt: false,
    command: "raw_passthrough",
    page_map: true,
    start_options: {
      initial_url: true,
      profile_key: true,
      storage_state: true,
      viewport: true,
      live_view: false,
      network_policy: true,
    },
    residential_proxy: useProxy,
    captcha_solving: solveCaptcha,
  };

  const lifecycle = {
    // Always provision an explicit session (the free tier allows plain sessions;
    // useProxy/solveCaptcha add residential egress / captcha solving) and stash
    // its CDP URL so every command can target it.
    async onAcquire({ session, signal }) {
      let created;
      try {
        created = await client.createSession(
          { useProxy, solveCaptcha, apiTimeout },
          { signal },
        );
      } catch (error) {
        session.steel_acquisition_uncertain = error?.cleanup_uncertain === true;
        throw error;
      }
      session.steel_session_id = created.id;
      session.steel_cdp_url = client.connectUrl(created.id);
    },

    async onRelease({ session, timeout_ms, signal }) {
      const sessionId = session.steel_session_id;
      if (!sessionId) {
        if (session.steel_acquisition_uncertain) {
          throw new SteelClientError(
            "Steel session acquisition outcome is unknown; provider lease cleanup is required.",
            { cleanup_uncertain: true },
          );
        }
        return;
      }
      try {
        await client.releaseSession(sessionId, { timeout_ms, signal });
      } catch (error) {
        // A typed 404 is trustworthy confirmation that no remote session
        // remains. Every other release failure must remain retryable.
        if (error instanceof SteelClientError && error.status === 404) return;
        throw error;
      }
    },
  };

  // Bind every generated executable token through Agent Browser's documented
  // global --cdp option. The scanner skips quoted caller data, so a selector,
  // URL, or value containing the text `agent-browser` remains inert.
  const execDecorator = (session, code, safeTrace = code) => {
    const url = session.steel_cdp_url;
    if (!url) return { exec: code, trace: safeTrace };
    return {
      exec: bindAgentBrowserCdp(code, url),
      trace: { command: safeTrace, remote_target: TRACE_PLACEHOLDER },
    };
  };

  return new LocalAdapter({
    name: PROVIDER,
    capabilities,
    lifecycle,
    execDecorator,
    runShell: options.runShell ?? defaultRunShell,
    ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
    ...(options.connectOverCDP ? { connectOverCDP: options.connectOverCDP } : {}),
  });
}

function bindAgentBrowserCdp(code, url) {
  const rewritten = rewriteProgramTokens(code);
  return `agent_browser_remote() { command agent-browser --cdp ${shellQuote(url)} "$@"; }; ${rewritten}`;
}

function rewriteProgramTokens(code) {
  let output = "";
  let quote = null;
  for (let index = 0; index < code.length;) {
    const char = code[index];
    if (quote === "'") {
      output += char;
      index += 1;
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      output += char;
      index += 1;
      if (char === "\\" && index < code.length) {
        output += code[index];
        index += 1;
      } else if (char === '"') {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      output += char;
      index += 1;
      continue;
    }
    if (char === "\\" && index + 1 < code.length) {
      output += code.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (
      code.startsWith("agent-browser", index) &&
      isProgramBoundary(code[index - 1]) &&
      isProgramBoundary(code[index + "agent-browser".length])
    ) {
      output += "agent_browser_remote";
      index += "agent-browser".length;
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

function isProgramBoundary(value) {
  return value === undefined || /[\s;|&()]/.test(value);
}
