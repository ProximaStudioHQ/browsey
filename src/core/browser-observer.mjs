// Console / network observer, salvaged from scripts/browser-inspect.mjs.
//
// The observer is a self-contained IIFE injected into the page (via
// `agent-browser eval -b <base64>`) that monkey-patches console.*,
// window error/unhandledrejection, fetch, and XMLHttpRequest into bounded ring
// buffers under one global key. The global does NOT survive navigation, so the
// adapter re-injects after every open/navigation.
//
// This module owns the observer source and the pure report-shaping functions
// (no DOM scrape, no page chooser, no CLI). The same source can later attach to
// Firecrawl's cdpUrl via playwright-core connectOverCDP, so this is not
// local-only throwaway work.

export const OBSERVER_GLOBAL_KEY = "__BROWSEY_BROWSER_OBSERVER__";

const DEFAULT_MAX_CONSOLE = 80;
const DEFAULT_MAX_NETWORK = 120;
const REDACTED = "[redacted-provider-value]";

export function buildObserverSource(maxConsoleEntries, maxNetworkEntries) {
  const maxConsole = Number.isFinite(maxConsoleEntries)
    ? maxConsoleEntries
    : DEFAULT_MAX_CONSOLE;
  const maxNetwork = Number.isFinite(maxNetworkEntries)
    ? maxNetworkEntries
    : DEFAULT_MAX_NETWORK;

  return `
(() => {
  const KEY = ${JSON.stringify(OBSERVER_GLOBAL_KEY)};
  const MAX_CONSOLE = ${maxConsole};
  const MAX_NETWORK = ${maxNetwork};
  const root = globalThis;

  const formatArg = (value) => {
    try {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.stack || value.message || String(value);
      return JSON.stringify(value);
    } catch {
      try {
        return String(value);
      } catch {
        return '[unserializable]';
      }
    }
  };

  const formatArgs = (args) => Array.from(args || []).map(formatArg).join(' ');

  const ensureState = () => {
    if (!root[KEY]) {
      root[KEY] = {
        installedAt: new Date().toISOString(),
        console: [],
        network: [],
        sequence: 0,
      };
    }
    return root[KEY];
  };

  const pushBounded = (list, entry, limit) => {
    list.push(entry);
    if (list.length > limit) {
      list.splice(0, list.length - limit);
    }
  };

  const pushConsole = (level, text) => {
    const state = ensureState();
    pushBounded(state.console, {
      ts: new Date().toISOString(),
      level,
      text: String(text || ''),
    }, MAX_CONSOLE);
  };

  const pushNetwork = (entry) => {
    const state = ensureState();
    state.sequence += 1;
    pushBounded(state.network, {
      seq: state.sequence,
      ts: new Date().toISOString(),
      ...entry,
    }, MAX_NETWORK);
  };

  if (!root.__browseyBrowserObserverConsolePatched) {
    root.__browseyBrowserObserverConsolePatched = true;
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = console[level]?.bind(console);
      if (typeof original !== 'function') continue;
      console[level] = (...args) => {
        pushConsole(level, formatArgs(args));
        return original(...args);
      };
    }
  }

  if (!root.__browseyBrowserObserverWindowErrorsPatched) {
    root.__browseyBrowserObserverWindowErrorsPatched = true;
    root.addEventListener('error', (event) => {
      const text = [
        event.message,
        event.filename ? '@ ' + event.filename : '',
        Number.isFinite(event.lineno) ? ':' + event.lineno : '',
      ].filter(Boolean).join(' ');
      pushConsole('error', text || 'window error');
    });
    root.addEventListener('unhandledrejection', (event) => {
      pushConsole('error', 'unhandledrejection: ' + formatArg(event.reason));
    });
  }

  if (!root.__browseyBrowserObserverFetchPatched && typeof root.fetch === 'function') {
    root.__browseyBrowserObserverFetchPatched = true;
    const originalFetch = root.fetch.bind(root);
    root.fetch = async (...args) => {
      const request = args[0];
      const init = args[1] || {};
      const method = String(init.method || request?.method || 'GET').toUpperCase();
      const url = String(typeof request === 'string' ? request : request?.url || '');
      const started = performance.now();
      try {
        const response = await originalFetch(...args);
        pushNetwork({
          kind: 'fetch',
          method,
          url,
          status: response.status,
          ok: response.ok,
          duration_ms: Math.round(performance.now() - started),
        });
        return response;
      } catch (error) {
        pushNetwork({
          kind: 'fetch',
          method,
          url,
          error: formatArg(error),
          duration_ms: Math.round(performance.now() - started),
        });
        throw error;
      }
    };
  }

  if (!root.__browseyBrowserObserverXHRPatched && typeof root.XMLHttpRequest === 'function') {
    root.__browseyBrowserObserverXHRPatched = true;
    const OriginalXHR = root.XMLHttpRequest;
    root.XMLHttpRequest = function PatchedXHR() {
      const xhr = new OriginalXHR();
      let method = 'GET';
      let url = '';
      let started = 0;
      const originalOpen = xhr.open;
      xhr.open = function patchedOpen(...args) {
        method = String(args[0] || 'GET').toUpperCase();
        url = String(args[1] || '');
        return originalOpen.apply(xhr, args);
      };
      xhr.addEventListener('loadstart', () => {
        started = performance.now();
      });
      xhr.addEventListener('loadend', () => {
        pushNetwork({
          kind: 'xhr',
          method,
          url,
          status: xhr.status,
          ok: xhr.status >= 200 && xhr.status < 400,
          duration_ms: started ? Math.round(performance.now() - started) : null,
        });
      });
      xhr.addEventListener('error', () => {
        pushNetwork({
          kind: 'xhr',
          method,
          url,
          status: xhr.status || null,
          error: 'xhr error',
          duration_ms: started ? Math.round(performance.now() - started) : null,
        });
      });
      return xhr;
    };
    root.XMLHttpRequest.prototype = OriginalXHR.prototype;
  }

  ensureState();
})();
`;
}

export function buildObserverReadbackSource() {
  return `JSON.stringify(globalThis[${JSON.stringify(OBSERVER_GLOBAL_KEY)}] || { console: [], network: [] })`;
}

export function buildObserverResetSource() {
  return `
(() => {
  const state = globalThis[${JSON.stringify(OBSERVER_GLOBAL_KEY)}];
  if (!state) return false;
  state.console = [];
  state.network = [];
  state.sequence = 0;
  state.resetAt = new Date().toISOString();
  return true;
})();
`;
}

export function shapeObserverReport(rawState) {
  const state = normalizeState(rawState);
  const consoleEntries = Array.isArray(state.console) ? state.console : [];
  const networkEntries = Array.isArray(state.network) ? state.network : [];

  const failingNetwork = networkEntries.filter(
    (entry) => entry?.error || (Number.isFinite(entry?.status) && entry.status >= 400),
  );
  const consoleIssues = consoleEntries.filter((entry) =>
    ["error", "warn"].includes(entry?.level),
  );

  return {
    console: consoleEntries,
    network: networkEntries,
    failingNetwork,
    consoleIssues,
    hasFailures: failingNetwork.length > 0 || consoleIssues.length > 0,
    installedAt: state.installedAt ?? null,
    resetAt: state.resetAt ?? null,
  };
}

export function scrubNetworkOrigins(entries, origins = []) {
  if (!Array.isArray(entries) || origins.length === 0) return entries;

  const secrets = origins.filter((origin) => typeof origin === "string" && origin !== "");
  if (secrets.length === 0) return entries;

  return entries.map((entry) => {
    if (!entry || typeof entry.url !== "string") return entry;
    let url = entry.url;
    for (const secret of secrets) {
      url = url.replaceAll(secret, REDACTED);
    }
    return url === entry.url ? entry : { ...entry, url };
  });
}

function normalizeState(rawState) {
  if (typeof rawState === "string" && rawState.trim() !== "") {
    try {
      return normalizeState(JSON.parse(rawState));
    } catch {
      return {};
    }
  }
  if (rawState && typeof rawState === "object") return rawState;
  return {};
}
