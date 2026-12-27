// Steel remote-runtime REST client. Zero-dependency and fetch-injectable,
// mirroring the Firecrawl client. Two responsibilities:
//   1. Build the CDP websocket URL that agent-browser `connect`s to.
//   2. Optionally provision/release an explicit Steel session (needed when
//      residential proxy or captcha solving is requested; the bare connect URL
//      otherwise auto-provisions and auto-releases on disconnect).
//
// The connect URL embeds the API key and is a secret. Callers MUST keep it out
// of trace logs — the Steel adapter passes a redaction placeholder to
// runCommand so the raw URL never reaches the trace.

const DEFAULT_API_BASE = "https://api.steel.dev/v1";
const DEFAULT_CONNECT_BASE = "wss://connect.steel.dev";
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

export class SteelClientError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, cleanup_uncertain?: boolean }} [options]
   */
  constructor(message, { status, cleanup_uncertain = false } = {}) {
    super(message);
    this.name = "SteelClientError";
    this.status = status ?? null;
    this.cleanup_uncertain = cleanup_uncertain === true;
  }
}

export function createSteelClient(options = {}) {
  const apiKey = options.apiKey;
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    throw new Error("Steel client requires an apiKey (set STEEL_API_KEY).");
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Steel client requires a fetch implementation.");
  }
  const apiBase = stripTrailingSlash(options.apiBase ?? DEFAULT_API_BASE);
  const connectBase = options.connectBase ?? DEFAULT_CONNECT_BASE;
  const requestTimeoutMs = positiveTimeout(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);

  return {
    // With a sessionId the URL targets an explicitly-provisioned session; with
    // none, Steel auto-provisions and auto-releases a default session.
    connectUrl(sessionId) {
      const url = new URL(connectBase);
      url.searchParams.set("apiKey", apiKey);
      if (sessionId) url.searchParams.set("sessionId", sessionId);
      return url.toString();
    },

    async createSession(body = {}, options = {}) {
      const { res, data } = await request(fetchImpl, `${apiBase}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", "steel-api-key": apiKey },
        body: JSON.stringify(pruneUndefined(body)),
      }, requestTimeoutMs, {
        signal: options.signal,
        cleanupUncertainOnTransportFailure: true,
        consume: async (response) => ({
          res: response,
          data: response.ok ? await safeJson(response) : null,
        }),
      });
      if (!res.ok) {
        throw new SteelClientError(`Steel create-session failed (HTTP ${res.status}).`, {
          status: res.status,
          cleanup_uncertain: res.status >= 500,
        });
      }
      const id = data?.id ?? data?.sessionId ?? data?.session_id ?? null;
      if (!id) {
        throw new SteelClientError("Steel create-session response missing a session id.", {
          cleanup_uncertain: true,
        });
      }
      return { id };
    },

    async releaseSession(sessionId, options = {}) {
      const timeoutMs = positiveTimeout(options.timeout_ms, requestTimeoutMs);
      const res = await request(fetchImpl, `${apiBase}/sessions/${encodeURIComponent(sessionId)}/release`, {
        method: "POST",
        headers: { "steel-api-key": apiKey },
      }, timeoutMs, { signal: options.signal });
      if (!res.ok) {
        throw new SteelClientError(`Steel release-session failed (HTTP ${res.status}).`, {
          status: res.status,
        });
      }
      return true;
    },
  };
}

function stripTrailingSlash(value) {
  return String(value).replace(/\/+$/, "");
}

function pruneUndefined(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
}

async function safeJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit} init
 * @param {number} timeoutMs
 * @param {{
 *   signal?: AbortSignal, consume?: Function, cleanupUncertainOnTransportFailure?: boolean,
 * }} [options]
 */
async function request(
  fetchImpl,
  url,
  init,
  timeoutMs,
  { signal, consume, cleanupUncertainOnTransportFailure = false } = {},
) {
  if (signal?.aborted) {
    throw new SteelClientError("Steel request aborted.");
  }

  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  const onAbort = () => {
    externallyAborted = true;
    controller.abort();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    return consume ? await consume(response) : response;
  } catch (error) {
    if (externallyAborted) {
      throw new SteelClientError("Steel request aborted.", {
        cleanup_uncertain: cleanupUncertainOnTransportFailure,
      });
    }
    if (timedOut) {
      throw new SteelClientError(`Steel request timed out after ${timeoutMs}ms.`, {
        cleanup_uncertain: cleanupUncertainOnTransportFailure,
      });
    }
    if (error instanceof SteelClientError) throw error;
    throw new SteelClientError("Steel request failed.", {
      cleanup_uncertain: cleanupUncertainOnTransportFailure,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function positiveTimeout(value, fallback) {
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : fallback;
}
