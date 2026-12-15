// Network observer, salvaged from scripts/browser-inspect.mjs.
//
// The observer is a self-contained IIFE injected into the page (via
// `agent-browser eval -b <base64>`) that monkey-patches fetch and
// XMLHttpRequest into a bounded ring buffer under one global key. Console
// capture does NOT live here anymore: it moved to agent-browser's native
// `console`/`errors` buffers (zero injection, survives navigation), so this
// observer is network-only. The global does NOT survive navigation, so the
// adapter re-injects after every open/navigation.
//
// Attestation: every injection embeds a caller-supplied MARKER nonce into the
// observer state, and the readback returns it. The adapter treats network
// evidence as "watched" only when the readback echoes the marker it injected —
// a verified liveness claim, not "we attempted injection".
//
// This module owns the observer source and the pure report-shaping functions
// (no DOM scrape, no page chooser, no CLI). The same source can later attach to
// Firecrawl's cdpUrl via playwright-core connectOverCDP, so this is not
// local-only throwaway work.

export const OBSERVER_GLOBAL_KEY = "__BROWSEY_BROWSER_OBSERVER__";

const DEFAULT_MAX_NETWORK = 120;
const REDACTED = "[redacted-provider-value]";

export function buildObserverSource(maxNetworkEntries, marker) {
  const maxNetwork = Number.isFinite(maxNetworkEntries)
    ? maxNetworkEntries
    : DEFAULT_MAX_NETWORK;
  const markerValue = typeof marker === "string" ? marker : "";

  return `
(() => {
  const KEY = ${JSON.stringify(OBSERVER_GLOBAL_KEY)};
  const MAX_NETWORK = ${maxNetwork};
  const MARKER = ${JSON.stringify(markerValue)};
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

  const ensureState = () => {
    if (!root[KEY]) {
      root[KEY] = {
        installedAt: new Date().toISOString(),
        marker: MARKER,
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

  const pushNetwork = (entry) => {
    const state = ensureState();
    state.sequence += 1;
    pushBounded(state.network, {
      seq: state.sequence,
      ts: new Date().toISOString(),
      ...entry,
    }, MAX_NETWORK);
  };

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
      return xhr;
    };
    root.XMLHttpRequest.prototype = OriginalXHR.prototype;
  }

  // Stamp the marker unconditionally: re-injection on an already-observed
  // document must refresh the attestation nonce, not keep the stale one.
  const state = ensureState();
  state.marker = MARKER;
})();
`;
}

export function buildObserverReadbackSource() {
  return `JSON.stringify(globalThis[${JSON.stringify(OBSERVER_GLOBAL_KEY)}] || { network: [] })`;
}

export function buildObserverResetSource(selector = null) {
  return `
(() => {
  const state = globalThis[${JSON.stringify(OBSERVER_GLOBAL_KEY)}];
  if (!state) return false;
  state.network = [];
  state.sequence = 0;
  state.pointer = null;
  if (state.pointerListener) removeEventListener("pointerdown", state.pointerListener, true);
  const selector = ${JSON.stringify(selector)};
  if (selector) {
    try {
      const matches = document.querySelectorAll(selector);
      if (matches.length === 1) {
        state.pointerListener = event => {
          if (!event.isTrusted) return;
          state.pointer = { on_target: matches[0].contains(event.target), tag: event.target?.tagName };
          removeEventListener("pointerdown", state.pointerListener, true);
        };
        addEventListener("pointerdown", state.pointerListener, true);
      }
    } catch { /* Non-CSS locators cannot be attributed to a DOM node. */ }
  }
  state.resetAt = new Date().toISOString();
  return true;
})();
`;
}

export function shapeObserverReport(rawState) {
  const state = normalizeState(rawState);
  const networkEntries = Array.isArray(state.network) ? state.network : [];

  // Failing = an explicit error, a >= 400 status, or a status-0 non-ok entry.
  // Status 0 is how XHR reports connection-refused / DNS / CORS failures (only
  // loadend fires, no error field); `ok !== true` leaves room for capture paths
  // that know a 0 was a legitimate non-http success.
  const failingNetwork = networkEntries.filter(
    (entry) =>
      entry?.error ||
      (Number.isFinite(entry?.status) &&
        (entry.status >= 400 || (entry.status === 0 && entry.ok !== true))),
  );

  return {
    ...(typeof state.pointer?.on_target === "boolean" && typeof state.pointer.tag === "string"
      ? { pointer: { on_target: state.pointer.on_target, tag: /^(A|BUTTON|DIV|BODY|SPAN|P|HEADER|MAIN|INPUT|DIALOG|NAV|SECTION)$/.test(state.pointer.tag) ? state.pointer.tag : "OTHER" } } : {}),
    network: networkEntries,
    failingNetwork,
    hasFailures: failingNetwork.length > 0,
    marker: typeof state.marker === "string" ? state.marker : null,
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
