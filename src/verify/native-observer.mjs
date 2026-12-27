// Browser events originate outside the document. They survive navigation and
// cover typed actions even when those actions suppress raw command receipts.
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { redactEvidenceString, redactKnownValues } from "../core/evidence.mjs";

const MAX_JSON_BYTES = 64 * 1024;
// A single navigation can fetch hundreds of styles, scripts and images.
// Collection and snapshot validation must agree on what fits in each channel.
export const EVENT_LIMITS = Object.freeze({ network: 2048, console: 256 });
export const REQUEST_DRAIN_MS = 2000;
const ISSUE_LEVELS = new Set(["warning", "warn", "error", "assert"]);

/**
 * @param {import("playwright-core").Page} page
 * @param {{
 *   fieldChecks?: object[], requestChecks?: object[], sensitiveValues?: string[],
 *   typingValues?: string[], limit?: number, target?: string,
 * }} [options]
 */
export function observePage(page, { fieldChecks = [], requestChecks = [], sensitiveValues = [], typingValues = [],
  limit, target } = {}) {
  const context = page.context();
  const browser = context.browser();
  const byRequest = new WeakMap();
  const network = [], console = [], listeners = [];
  let sequence = 0, networkDropped = 0, consoleDropped = 0;
  let fault = null, networkFault = null;
  let mainDocumentObserved = false;
  const targetOrigin = new URL(target ?? "about:blank").origin;
  // Entries stay as the page wrote them until a snapshot, in memory only. By
  // then it is known which typed values are private, so each is cleaned once.
  const keep = text => String(text).length > 4096 ? "[long entry omitted]" : String(text);
  const clean = text => redactEvidenceString(
    redactKnownValues(text, [...sensitiveValues, ...typingValues])).slice(0, 512);

  function on(emitter, event, handler) {
    const receive = (...args) => {
      try { handler(...args); } catch { fault = "event_unreadable"; }
    };
    emitter.on(event, receive);
    listeners.push(() => emitter.off(event, receive));
  }
  function store(list, item) {
    list.push(item);
    const capacity = limit ?? (list === network ? EVENT_LIMITS.network : EVENT_LIMITS.console);
    if (list.length <= capacity) return;
    list.shift();
    if (list === network) networkDropped++;
    else consoleDropped++;
  }
  function requestStarted(request) {
    const url = new URL(request.url());
    if (!["http:", "https:"].includes(url.protocol)) return;
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) mainDocumentObserved = true;
    const entry = { url: keep(url.origin + url.pathname), method: request.method(), resource_type: request.resourceType(),
      status: null, duration_ms: null, state: "pending" };
    // Match before scrubbing. Even a one-character form value can redact
    // part of a legitimate URL. Only retain the declared route indices.
    if (requestChecks.length) entry.route_checks = requestChecks.flatMap((check, index) =>
      url.origin === (check.origin ?? targetOrigin) && url.pathname === check.path ? [index] : []);
    const record = { entry, start: ++sequence, last: sequence, startedAt: performance.now() };
    byRequest.set(request, record);
    store(network, record);
  }
  // A successful HTTP request must have both a start and a response. An
  // orphaned terminal event is evidence that part of the stream was missed.
  function lookup(request) {
    const record = byRequest.get(request);
    if (!record && /^https?:/i.test(request.url())) networkFault ??= "request_unobserved";
    return record;
  }
  function responseReceived(response) {
    const record = lookup(response.request());
    if (!record) return;
    record.entry.status = response.status();
    record.last = ++sequence;
  }
  function requestEnded(request, failed) {
    const record = lookup(request);
    if (!record) return;
    const entry = record.entry;
    if (!failed && (!Number.isInteger(entry.status) || entry.status < 100 || entry.status > 599)) {
      networkFault ??= "response_unobserved";
    }
    const timing = request.timing();
    entry.duration_ms = Math.ceil(timing.responseEnd >= 0 ? timing.responseEnd : performance.now() - record.startedAt);
    entry.state = failed ? "failed" : "finished";
    if (failed) entry.error = keep(request.failure()?.errorText ?? "transport_failure");
    record.last = ++sequence;
    if (failed || !fieldChecks.length || networkDropped || networkFault) return;
    const url = new URL(request.url());
    // Field proofs are opt-in and limited to the suite's own origin. The
    // observer never persists a body, a header, or even the selected value.
    const checks = fieldChecks.map((check, check_index) => ({ check, check_index })).filter(({ check }) =>
      url.origin === (check.origin ?? targetOrigin)
      && check.path === url.pathname && (!check.method || check.method === entry.method));
    if (!checks.length) return;
    if (url.origin !== targetOrigin) {
      entry.field_unavailable = "cross_origin";
      return;
    }
    record.reading = true;
    readFieldProofs(request, checks).then(proof => Object.assign(entry, proof))
      .catch(() => { entry.field_unavailable = "unreadable_response"; })
      .finally(() => { record.reading = false; record.last = ++sequence; });
  }
  function issue(level, text) {
    store(console, { last: ++sequence, entry: { level, text: keep(text) } });
  }
  on(page, "request", requestStarted);
  on(page, "response", responseReceived);
  on(page, "requestfinished", request => requestEnded(request, false));
  on(page, "requestfailed", request => requestEnded(request, true));
  on(page, "console", message => { if (ISSUE_LEVELS.has(message.type())) issue(message.type(), message.text()); });
  on(page, "pageerror", error => issue("pageerror", error.message));
  on(page, "crash", () => { fault = "page_crashed"; });
  on(page, "close", () => { fault = "page_closed"; });
  on(context, "close", () => { fault = "context_closed"; });
  // Chromium can open an internal settings tab, first reported with an
  // empty URL. Wait for its identity, but never exempt an application popup,
  // even if it closes before the next snapshot or reuses an internal tab.
  const unidentified = new Set();
  function trackOtherTab(other) {
    if (other === page) return;
    function identify() {
      const url = other.url?.();
      if (url === "") { unidentified.add(other); return; }
      unidentified.delete(other);
      if (!url?.startsWith("chrome://")) fault = "additional_page";
    }
    identify();
    if (!fault) {
      on(other, "framenavigated", identify);
      on(other, "close", () => {
        if (unidentified.delete(other)) fault = "additional_page";
      });
    }
  }
  for (const other of context.pages()) trackOtherTab(other);
  on(context, "page", trackOtherTab);
  // Browser extensions are outside the application document. A site worker
  // can initiate its own traffic and makes the page-only window incomplete.
  const siteWorker = worker => !worker.url().startsWith("chrome-extension://");
  on(context, "serviceworker", worker => { if (siteWorker(worker)) networkFault = "service_worker"; });
  on(browser, "disconnected", () => { fault = "browser_disconnected"; });
  if (context.serviceWorkers().some(siteWorker)) networkFault = "service_worker";
  if (page.isClosed() || !browser.isConnected()) fault = "page_unavailable";

  function channel(entries, reason, dropped, since) {
    return { entries, watched: !reason, capture_window: since ? "step" : "session",
      ...(reason ? { reason } : {}), ...(dropped ? { dropped } : {}) };
  }
  const unfinished = record => record.entry.state === "pending" || record.reading;
  const pending = () => network.some(unfinished);
  return {
    mark: () => sequence,
    async snapshot(since = 0, drainMs = REQUEST_DRAIN_MS) {
      const deadline = performance.now() + drainMs;
      // Drain in-flight work until the deadline. A long poll, dropped event or
      // detached listener makes absence unprovable and fails this window.
      while ((pending() || unidentified.size) && !fault && performance.now() < deadline) await delay(10);
      if (unidentified.size) fault = "unidentified_page";
      const requestEntries = network.filter(record => record.last > since).map(record =>
        ({ ...record.entry, url: clean(record.entry.url), started_in_window: record.start > since,
          ...(record.entry.error && { error: clean(record.entry.error) }) }));
      const issues = console.filter(record => record.last > since).map(({ entry }) =>
        ({ ...entry, text: clean(entry.text) }));
      // Name them even when they began before this window.
      const running = network.filter(unfinished).map(({ entry: { method, url, status } }) => ({ method, url: clean(url), status }));
      const missing = fault || networkFault || (!mainDocumentObserved && "initial_navigation_unobserved")
        || (networkDropped && "event_limit") || (pending() && "pending_requests");
      return {
        network: { ...channel(requestEntries, missing, networkDropped, since),
          failing: requestEntries.filter(entry => entry.state === "failed" || entry.status >= 400),
          ...(running.length && { running }) },
        console: { ...channel(issues, fault || (consoleDropped && "event_limit"), consoleDropped, since), issues },
      };
    },
    dispose() {
      fault = "disposed";
      for (const remove of listeners.splice(0)) remove();
    },
  };
}

async function readFieldProofs(request, checks) {
  const response = await request.response();
  const unreadable = { field_unavailable: "unreadable_response" };
  if (!response || response.fromServiceWorker()) return unreadable;
  const headers = response.headers();
  // For a chunked identity response Playwright can report the completed
  // transfer size. Never rely on a compressed size to bound decoded bytes.
  const encoding = headers["content-encoding"];
  if (encoding && encoding !== "identity") return { field_unavailable: "encoded_response" };
  if (response.status() >= 300 && response.status() < 400) return unreadable;
  const length = headers["content-length"] == null
    ? (await request.sizes?.())?.responseBodySize
    : Number(headers["content-length"]);
  if (!/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(headers["content-type"] ?? "")
    || !Number.isSafeInteger(length) || length < 1 || length > MAX_JSON_BYTES) return unreadable;
  const bytes = await response.body();
  if (bytes.length > length || (headers["content-length"] != null && bytes.length !== length)) return unreadable;
  const json = JSON.parse(bytes.toString("utf8"));
  const fields = checks.map(({ check, check_index }) => {
    let value = json;
    for (const segment of check.field.split(".")) {
      if (value === null || typeof value !== "object" || !Object.hasOwn(value, segment)) { value = undefined; break; }
      value = value[segment];
    }
    return { field: check.field, check_index, matched: value !== undefined && value === check.equals };
  });
  return { fields };
}
