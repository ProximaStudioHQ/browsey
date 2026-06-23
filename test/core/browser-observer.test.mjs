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

test("buildObserverSource embeds caps and the observer global key", () => {
  const source = buildObserverSource(40, 60);
  assert.equal(typeof source, "string");
  assert.match(source, /\(\(\) => \{/);
  assert.ok(source.includes(JSON.stringify(OBSERVER_GLOBAL_KEY)));
  assert.match(source, /const MAX_CONSOLE = 40;/);
  assert.match(source, /const MAX_NETWORK = 60;/);
  // patches the four observed surfaces
  assert.match(source, /console\[level\]/);
  assert.match(source, /addEventListener\('error'/);
  assert.match(source, /addEventListener\('unhandledrejection'/);
  assert.match(source, /root\.fetch = async/);
  assert.match(source, /root\.XMLHttpRequest = function/);
});

test("buildObserverSource falls back to default caps for non-finite values", () => {
  const source = buildObserverSource(Number.NaN, undefined);
  assert.match(source, /const MAX_CONSOLE = 80;/);
  assert.match(source, /const MAX_NETWORK = 120;/);
});

test("buildObserverReadbackSource serializes the observer global", () => {
  const source = buildObserverReadbackSource();
  assert.ok(source.includes(OBSERVER_GLOBAL_KEY));
  assert.match(source, /JSON\.stringify/);
});

test("buildObserverResetSource clears the buffers under the global", () => {
  const source = buildObserverResetSource();
  assert.ok(source.includes(OBSERVER_GLOBAL_KEY));
  assert.match(source, /console = \[\]/);
  assert.match(source, /network = \[\]/);
});

test("shapeObserverReport flags error/warn console and failing network", () => {
  const state = {
    console: [
      { level: "log", text: "hello" },
      { level: "warn", text: "deprecated" },
      { level: "error", text: "boom" },
    ],
    network: [
      { kind: "fetch", method: "GET", url: "/ok", status: 200, ok: true },
      { kind: "fetch", method: "GET", url: "/missing", status: 404, ok: false },
      { kind: "xhr", method: "POST", url: "/down", error: "network error" },
    ],
  };

  const report = shapeObserverReport(state);
  assert.equal(report.consoleIssues.length, 2);
  assert.deepEqual(
    report.consoleIssues.map((entry) => entry.level),
    ["warn", "error"],
  );
  assert.equal(report.failingNetwork.length, 2);
  assert.deepEqual(
    report.failingNetwork.map((entry) => entry.url),
    ["/missing", "/down"],
  );
  assert.equal(report.hasFailures, true);
  // raw buffers preserved for evidence
  assert.equal(report.console.length, 3);
  assert.equal(report.network.length, 3);
});

test("shapeObserverReport reports no failures for a clean page", () => {
  const report = shapeObserverReport({
    console: [{ level: "info", text: "ready" }],
    network: [{ kind: "fetch", method: "GET", url: "/ok", status: 200, ok: true }],
  });
  assert.equal(report.consoleIssues.length, 0);
  assert.equal(report.failingNetwork.length, 0);
  assert.equal(report.hasFailures, false);
});

test("shapeObserverReport tolerates a missing/empty state", () => {
  const report = shapeObserverReport(null);
  assert.deepEqual(report.console, []);
  assert.deepEqual(report.network, []);
  assert.equal(report.hasFailures, false);
});

test("shapeObserverReport parses a JSON-string readback payload", () => {
  const report = shapeObserverReport(
    JSON.stringify({ console: [{ level: "error", text: "x" }], network: [] }),
  );
  assert.equal(report.consoleIssues.length, 1);
  assert.equal(report.hasFailures, true);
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
