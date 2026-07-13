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
  constructor(message, { status } = {}) {
    super(message);
    this.name = "SteelClientError";
    this.status = status ?? null;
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

    async createSession(body = {}) {
      const res = await request(fetchImpl, `${apiBase}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", "steel-api-key": apiKey },
        body: JSON.stringify(pruneUndefined(body)),
      }, requestTimeoutMs);
      if (!res.ok) {
        throw new SteelClientError(`Steel create-session failed (HTTP ${res.status}).`, {
          status: res.status,
        });
      }
      const data = await safeJson(res);
      const id = data?.id ?? data?.sessionId ?? data?.session_id ?? null;
      if (!id) {
        throw new SteelClientError("Steel create-session response missing a session id.");
      }
      return { id };
    },

    // Best-effort teardown; provisioned sessions also self-expire via apiTimeout,
    // so a release failure is swallowed by the caller and is never fatal.
    async releaseSession(sessionId) {
      const res = await request(fetchImpl, `${apiBase}/sessions/${encodeURIComponent(sessionId)}/release`, {
        method: "POST",
        headers: { "steel-api-key": apiKey },
      }, requestTimeoutMs);
      return Boolean(res?.ok);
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

async function request(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new SteelClientError(`Steel request timed out after ${timeoutMs}ms.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function positiveTimeout(value, fallback) {
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : fallback;
}
