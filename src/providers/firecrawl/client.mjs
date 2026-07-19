import { FirecrawlProviderError } from "./errors.mjs";

const DEFAULT_BASE_URL = "https://api.firecrawl.dev";
const DEFAULT_TTL_SECONDS = 600;
const DEFAULT_ACTIVITY_TTL_SECONDS = 300;

export function createFirecrawlConfig(options = {}) {
  const apiKey = options.apiKey ?? process.env.FIRECRAWL_API_KEY ?? null;
  return {
    apiKey,
    baseUrl: normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL),
    fetch: options.fetch ?? globalThis.fetch,
    ttl: options.ttl ?? DEFAULT_TTL_SECONDS,
    activityTtl: options.activityTtl ?? DEFAULT_ACTIVITY_TTL_SECONDS,
    profileSaveChanges: options.profileSaveChanges ?? true,
  };
}

export function createFirecrawlClient(options = {}) {
  const config = createFirecrawlConfig(options);

  return {
    async createBrowserSession(input = {}) {
      return request(config, "/v2/browser", {
        method: "POST",
        body: buildCreateBrowserBody(input, config),
        timeout_ms: input.timeout_ms,
        signal: input.signal,
      });
    },

    async deleteBrowserSession(rawSessionId, input = {}) {
      const encoded = encodeURIComponent(rawSessionId);
      return request(config, `/v2/browser/${encoded}`, {
        method: "DELETE",
        timeout_ms: input.timeout_ms,
        signal: input.signal,
        allowEmptyResponse: true,
      });
    },

    async executeBrowserSession(rawSessionId, input = {}) {
      const encoded = encodeURIComponent(rawSessionId);
      return request(config, `/v2/browser/${encoded}/execute`, {
        method: "POST",
        body: buildExecuteBrowserBody(input),
        timeout_ms: input.timeout_ms,
        signal: input.signal,
      });
    },
  };
}

function buildCreateBrowserBody(input, config) {
  const body = {
    ttl: input.ttl ?? config.ttl,
    activityTtl: input.activityTtl ?? config.activityTtl,
  };

  if (Object.hasOwn(input, "live_view")) {
    body.streamWebView = Boolean(input.live_view);
  }
  if (input.profile_key) {
    body.profile = {
      name: input.profile_key,
      saveChanges: input.profile_save_changes ?? config.profileSaveChanges,
    };
  }

  return body;
}

function buildExecuteBrowserBody(input) {
  return {
    code: input.code,
    language: "bash",
    timeout: timeoutSeconds(input.timeout_ms),
  };
}

function timeoutSeconds(timeoutMs) {
  const seconds = Math.ceil(Number(timeoutMs) / 1000);
  if (!Number.isFinite(seconds)) return 30;
  return Math.min(300, Math.max(1, seconds));
}

async function request(config, path, options) {
  if (!config.apiKey) {
    throw new FirecrawlProviderError("Missing Firecrawl API key.", { status: 401 });
  }
  if (typeof config.fetch !== "function") {
    throw new FirecrawlProviderError("No fetch implementation available.");
  }

  const headers = {
    authorization: `Bearer ${config.apiKey}`,
    "content-type": "application/json",
  };
  const init = {
    method: options.method,
    headers,
  };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
  }

  const timeout = createRequestTimeout(options.timeout_ms, options.signal);
  if (timeout.signal) {
    init.signal = timeout.signal;
  }

  try {
    const response = await config.fetch(`${config.baseUrl}${path}`, init);

    if (!response || typeof response.ok !== "boolean") {
      throw new FirecrawlProviderError("Firecrawl returned a malformed response.");
    }

    if (!response.ok) {
      throw new FirecrawlProviderError("Firecrawl HTTP request failed.", {
        status: response.status,
      });
    }

    return await parseJsonResponse(response, {
      allowEmptyResponse: Boolean(options.allowEmptyResponse),
    });
  } finally {
    timeout.clear();
  }
}

async function parseJsonResponse(response, options = {}) {
  if (options.allowEmptyResponse && isEmptyResponse(response)) {
    return {};
  }

  try {
    return await response.json();
  } catch (error) {
    if (options.allowEmptyResponse && isEmptyResponse(response)) {
      return {};
    }

    throw new FirecrawlProviderError("Firecrawl returned malformed JSON.", {
      cause: error,
    });
  }
}

function isEmptyResponse(response) {
  return (
    response.status === 204 ||
    response.headers?.get?.("content-length") === "0"
  );
}

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl).replace(/\/+$/, "");
}

function createRequestTimeout(timeoutMs, externalSignal) {
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const hasExternalSignal = isAbortSignalLike(externalSignal);
  if (typeof AbortController !== "function") {
    return {
      signal: hasExternalSignal ? externalSignal : null,
      clear() {},
    };
  }
  if (!hasTimeout && !hasExternalSignal) {
    return { signal: null, clear() {} };
  }

  const controller = new AbortController();
  const abortFromExternal = () => controller.abort(externalSignal.reason);
  if (hasExternalSignal) {
    if (externalSignal.aborted) {
      abortFromExternal();
    } else {
      externalSignal.addEventListener("abort", abortFromExternal, { once: true });
    }
  }
  const timer = hasTimeout
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  timer?.unref?.();
  return {
    signal: controller.signal,
    clear() {
      if (timer !== null) clearTimeout(timer);
      if (hasExternalSignal) {
        externalSignal.removeEventListener("abort", abortFromExternal);
      }
    },
  };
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
