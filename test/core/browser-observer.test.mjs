import assert from "node:assert/strict";
import test from "node:test";

import {
  OBSERVER_GLOBAL_KEY,
  buildObserverSource,
  buildObserverReadbackSource,
  buildObserverResetSource,
  scrubNetworkOrigins,
  shapeObserverReport,
} from "../../src/core/browser-observer.mjs";

test("buildObserverSource embeds the cap, marker, and observer global key", () => {
  const source = buildObserverSource(60, "obm_nonce123");
  assert.equal(typeof source, "string");
  assert.match(source, /\(\(\) => \{/);
  assert.ok(source.includes(JSON.stringify(OBSERVER_GLOBAL_KEY)));
  assert.match(source, /const MAX_NETWORK = 60;/);
  assert.ok(source.includes('const MARKER = "obm_nonce123";'), "marker nonce embedded");
  // patches the two network surfaces
  assert.match(source, /root\.fetch = async/);
  assert.match(source, /root\.XMLHttpRequest = function/);
});

test("buildObserverSource is network-only: no console or window-error hooks", () => {
  const source = buildObserverSource(60, "obm_x");
  assert.doesNotMatch(source, /console\[level\]/, "console.* is not patched");
  assert.doesNotMatch(source, /addEventListener\('error'/, "window error is not hooked");
  assert.doesNotMatch(source, /unhandledrejection/, "unhandledrejection is not hooked");
});

test("buildObserverSource stamps the marker even on re-injection over live state", () => {
  const source = buildObserverSource(60, "obm_y");
  // The marker assignment must run unconditionally (outside ensureState's
  // create-if-absent), so re-injecting on the same document refreshes it.
  assert.match(source, /state\.marker = MARKER;/);
});

test("buildObserverSource falls back to the default cap for non-finite values", () => {
  const source = buildObserverSource(Number.NaN, "obm_z");
  assert.match(source, /const MAX_NETWORK = 120;/);
});

test("buildObserverReadbackSource serializes the observer global", () => {
  const source = buildObserverReadbackSource();
  assert.ok(source.includes(OBSERVER_GLOBAL_KEY));
  assert.match(source, /JSON\.stringify/);
});

test("buildObserverResetSource clears the network buffer but preserves the marker", () => {
  const source = buildObserverResetSource();
  assert.ok(source.includes(OBSERVER_GLOBAL_KEY));
  assert.match(source, /network = \[\]/);
  assert.doesNotMatch(source, /marker/, "reset must not touch the attestation marker");
});

test("shapeObserverReport flags failing network and passes the marker through", () => {
  const state = {
    marker: "obm_live",
    network: [
      { kind: "fetch", method: "GET", url: "/ok", status: 200, ok: true },
      { kind: "fetch", method: "GET", url: "/missing", status: 404, ok: false },
      { kind: "xhr", method: "POST", url: "/down", error: "network error" },
    ],
  };

  const report = shapeObserverReport(state);
  assert.equal(report.marker, "obm_live");
  assert.equal(report.failingNetwork.length, 2);
  assert.deepEqual(
    report.failingNetwork.map((entry) => entry.url),
    ["/missing", "/down"],
  );
  assert.equal(report.hasFailures, true);
  // raw buffer preserved for evidence
  assert.equal(report.network.length, 3);
});

test("shapeObserverReport flags status-0 XHR (connection refused / DNS / CORS) as failing", () => {
  // A dead endpoint hit via XHR (axios et al) fires only loadend with status 0
  // and no error field — it must be a failing request, never a silent pass.
  const report = shapeObserverReport({
    network: [
      { kind: "xhr", method: "GET", url: "http://127.0.0.1:9/dead", status: 0, ok: false },
      { kind: "fetch", method: "GET", url: "/fine", status: 200, ok: true },
    ],
  });
  assert.equal(report.failingNetwork.length, 1);
  assert.equal(report.failingNetwork[0].status, 0);
  assert.equal(report.hasFailures, true);
});

test("shapeObserverReport reports no failures for a clean page", () => {
  const report = shapeObserverReport({
    network: [{ kind: "fetch", method: "GET", url: "/ok", status: 200, ok: true }],
  });
  assert.equal(report.failingNetwork.length, 0);
  assert.equal(report.hasFailures, false);
});

test("shapeObserverReport tolerates a missing/empty state and yields a null marker", () => {
  const report = shapeObserverReport(null);
  assert.deepEqual(report.network, []);
  assert.equal(report.hasFailures, false);
  assert.equal(report.marker, null, "no state -> no marker (never a match)");
});

test("shapeObserverReport parses a JSON-string readback payload", () => {
  const report = shapeObserverReport(
    JSON.stringify({ marker: "obm_s", network: [{ url: "/x", status: 500 }] }),
  );
  assert.equal(report.marker, "obm_s");
  assert.equal(report.failingNetwork.length, 1);
  assert.equal(report.hasFailures, true);
});

test("shapeObserverReport never returns a non-string marker", () => {
  const report = shapeObserverReport({ marker: 42, network: [] });
  assert.equal(report.marker, null);
});

test("scrubNetworkOrigins removes cdp/live-view origins from urls", () => {
  const entries = [
    { url: "wss://cdp.example.test/abc", method: "GET" },
    { url: "https://app.local/api?token=wss://cdp.example.test/abc", method: "GET" },
    { url: "/clean", method: "GET" },
  ];
  const scrubbed = scrubNetworkOrigins(entries, ["wss://cdp.example.test/abc"]);
  assert.equal(scrubbed[0].url, "[redacted-provider-value]");
  assert.ok(!scrubbed[1].url.includes("cdp.example.test"));
  assert.equal(scrubbed[2].url, "/clean");
});

test("scrubNetworkOrigins is a no-op with no origins", () => {
  const entries = [{ url: "/x", method: "GET" }];
  assert.deepEqual(scrubNetworkOrigins(entries, []), entries);
  assert.deepEqual(scrubNetworkOrigins(entries), entries);
});
