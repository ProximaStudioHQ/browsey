import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { EVENT_LIMITS, observePage } from "../../src/verify/native-observer.mjs";
import { submittedValues, typingValues } from "../../src/verify/observation.mjs";
import { evaluateRequest } from "../../src/verify/result-assertions.mjs";
import { parseSuite } from "../../src/verify/suite.mjs";

const target = "https://app.test/order";
function fixture(options) {
  const page = new EventEmitter(), context = new EventEmitter(), browser = new EventEmitter();
  Object.assign(page, { context: () => context, isClosed: () => false, mainFrame: () => "main" });
  Object.assign(context, { browser: () => browser, pages: () => [page], serviceWorkers: () => [] });
  browser.isConnected = () => true;
  const observer = observePage(page, { target, ...options });
  function request(url = target, { status = 200, doc = false, headers = {}, data = "{}", fail = false } = {}) {
    let reads = 0;
    const req = { url: () => url, method: () => doc ? "GET" : "POST", resourceType: () => doc ? "document" : "fetch",
      frame: () => "main", isNavigationRequest: () => doc, timing: () => ({ responseEnd: 12 }), failure: () => ({ errorText: "aborted" }),
      response: async () => res };
    const res = { request: () => req, status: () => status, headers: () => headers, fromServiceWorker: () => false,
      body: async () => { reads++; return Buffer.from(data); } };
    page.emit("request", req);
    return { finish: () => { page.emit("response", res); page.emit(fail ? "requestfailed" : "requestfinished", req); }, reads: () => reads };
  }
  request(target, { doc: true }).finish();
  return { page, context, browser, observer, request };
}

test("step and whole-session windows include startup, late responses, errors and exceptions", async () => {
  const { page, observer, request } = fixture({ sensitiveValues: ["opaque-private"] });
  // Synthetic URL used to verify credential handling.
  // secretlint-disable-next-line @secretlint/secretlint-rule-basicauth
  const late = request("https://user:pass@app.test/api?key=sensitive#private");
  const mark = observer.mark();
  late.finish();
  page.emit("console", { type: () => "warning", text: () => "echo opaque-private" });
  page.emit("pageerror", new Error("unexpected exception"));
  request("https://app.test/broken", { status: 503 }).finish();
  request("https://app.test/offline", { status: 0, fail: true }).finish();
  const step = await observer.snapshot(mark);
  assert.equal(step.network.entries[0].started_in_window, false);
  assert.equal(step.network.entries[0].url, "https://app.test/api");
  assert.equal(step.network.entries[0].duration_ms, 12);
  assert.equal(step.network.failing.length, 2);
  assert.equal(step.console.issues.length, 2);
  assert.ok(!JSON.stringify(step).includes("opaque-private"));
  assert.equal(late.reads(), 0);
  assert.equal((await observer.snapshot()).network.entries.length, 4);
  observer.dispose();
  assert.equal(page.listenerCount("request"), 0);
});

test("the observer hides the beginnings a page logs while a value is typed", async () => {
  const typed = "hunter2-made-up";
  const plan = parseSuite({ target, steps: [{ type: ["#password", typed] }] });
  const { page, observer } = fixture({ typingValues: typingValues(plan) });
  for (const text of ["hun", "saw hunter2 so far", "hungry"]) {
    page.emit("console", { type: () => "warning", text: () => text });
  }
  assert.deepEqual((await observer.snapshot()).console.entries.map(({ text }) => text),
    ["[redacted-command-value]", "[redacted-command-value]", "hungry"]);
  observer.dispose();

  // The browser can find out afterwards that a value was private.
  const late = { sensitiveValues: [], typingValues: [] };
  const second = fixture(late);
  const cut = "a".repeat(508) + typed;
  for (const text of ["saw hunter2 so far", cut]) {
    second.page.emit("console", { type: () => "warning", text: () => text });
  }
  late.sensitiveValues.push(typed);
  late.typingValues.push({ typing: typed });
  assert.deepEqual((await second.observer.snapshot()).console.issues.map(({ text }) => text),
    ["[redacted-command-value]", "[redacted-command-value]"]);
  second.observer.dispose();

  const ordinary = parseSuite({ target, steps: [{ type: ["#search", typed], secret: false }] });
  assert.deepEqual(typingValues(ordinary), []);
  assert.deepEqual(submittedValues(ordinary), []);
});

test("read only the explicitly asserted small same-origin JSON and publish only the equality proof", async () => {
  const field = { kind: "request", path: "/api", method: "POST", field: "order.state", equals: "ready" };
  const { observer, request } = fixture({ fieldChecks: [field] });
  const data = '{"order":{"state":"ready"},"private":"canary"}';
  const headers = { "content-length": String(data.length), "content-type": "application/json" };
  const allowed = request("https://app.test/api", { data, headers });
  const foreign = request("https://elsewhere.test/api", { data, headers });
  const noLength = request("https://app.test/api", { data, headers: { "content-type": "application/json" } });
  const encoded = request("https://app.test/api", { data, headers: { ...headers, "content-encoding": "gzip" } });
  const oversized = request("https://app.test/api", { data, headers: { ...headers, "content-length": "1000000" } });
  for (const item of [allowed, foreign, noLength, encoded, oversized]) item.finish();
  const report = await observer.snapshot();
  assert.deepEqual([allowed, foreign, noLength, encoded, oversized].map(it => it.reads()), [1, 0, 0, 0, 0]);
  assert.ok(evaluateRequest(field, { report, target, fieldChecks: [field] }).ok);
  assert.ok(!JSON.stringify(report).includes("canary"));
  assert.ok(!JSON.stringify(report).includes("ready"));
});

test("a busy session keeps earlier failures and fails closed at the network limit", async () => {
  const { observer, request, page } = fixture();
  request("https://app.test/first", { status: 503 }).finish();
  // The initial document and failed request already occupy two slots.
  for (let i = 2; i < EVENT_LIMITS.network; i++) request().finish();
  const full = await observer.snapshot();
  assert.equal(full.network.watched, true);
  assert.equal(full.network.entries.length, EVENT_LIMITS.network);
  assert.deepEqual(full.network.failing.map(item => item.status), [503]);

  request().finish();
  const over = await observer.snapshot();
  assert.equal(over.network.watched, false);
  assert.equal(over.network.reason, "event_limit");
  assert.equal(over.network.dropped, 1);
  assert.equal(over.console.watched, true);
  for (let i = 0; i <= EVENT_LIMITS.console; i++) page.emit("pageerror", new Error("noisy page"));
  assert.equal((await observer.snapshot()).console.reason, "event_limit");
});

test("a dropped event, a pending request, a popup and lost CDP each invalidate clean evidence", async () => {
  const capped = fixture({ limit: 1 });
  capped.request().finish();
  assert.equal((await capped.observer.snapshot()).network.reason, "event_limit");
  const pending = fixture();
  const req = pending.request();
  assert.equal((await pending.observer.snapshot()).network.reason, "pending_requests");
  req.finish();
  pending.context.emit("page", {});
  assert.equal((await pending.observer.snapshot()).console.watched, false);
  const disconnected = fixture();
  disconnected.browser.emit("disconnected");
  assert.equal((await disconnected.observer.snapshot()).network.watched, false);
});

test("missing response events, unmatched terminations and dropped console entries cannot certify a clean window", async () => {
  const missing = fixture();
  const req = { url: () => target, method: () => "GET", resourceType: () => "fetch",
    isNavigationRequest: () => false, timing: () => ({ responseEnd: 5 }) };
  missing.page.emit("request", req);
  missing.page.emit("requestfinished", req);
  assert.equal((await missing.observer.snapshot()).network.reason, "response_unobserved");
  const orphan = fixture();
  orphan.page.emit("requestfailed", req);
  assert.equal((await orphan.observer.snapshot()).network.reason, "request_unobserved");
  const noisy = fixture({ limit: 1 });
  noisy.page.emit("pageerror", new Error("first"));
  noisy.page.emit("pageerror", new Error("second"));
  const { console } = await noisy.observer.snapshot();
  assert.equal(console.watched, false);
  assert.equal(console.dropped, 1);
});

test("route proofs survive redaction and never credit a request to the next step", async () => {
  const check = { kind: "request", path: "/api", method: "POST", status: 200 };
  const options = { target, fieldChecks: [], requestChecks: [check] };
  const { request, observer } = fixture({ ...options, sensitiveValues: ["a"] });
  const req = request("https://app.test/api?nonce=unsafe");
  const mark = observer.mark();
  req.finish();
  assert.equal(evaluateRequest(check, { ...options, report: await observer.snapshot(mark) }).ok, false);
  const report = await observer.snapshot();
  assert.equal(evaluateRequest(check, { ...options, report }).ok, true);
  assert.ok(!JSON.stringify(report).includes("unsafe"));
});

test("an internal Chrome tab can finish initializing, but a document in that tab invalidates coverage", async () => {
  const { context, observer } = fixture();
  const other = new EventEmitter();
  let url = "";
  other.url = () => url;
  context.emit("page", other);
  url = "chrome://settings/help";
  other.emit("framenavigated");
  assert.equal((await observer.snapshot()).network.watched, true);
  url = "https://app.test/other";
  other.emit("framenavigated");
  other.emit("close");
  assert.equal((await observer.snapshot()).network.reason, "additional_page");
});

test("free-form console and exception headers redact credentials", async () => {
  const { observer, page } = fixture();
  for (const line of ["Authorization: Basic key-canary", "cookie: sid=key-canary", "bearer key-canary", "x-api-key: key-canary"]) {
    page.emit("pageerror", new Error(line));
  }
  const result = await observer.snapshot();
  assert.equal(result.console.issues.length, 4);
  assert.doesNotMatch(JSON.stringify(result), /key-canary/);
});

test("a window names every unfinished request, including one that began earlier", async () => {
  const { observer, request } = fixture({ sensitiveValues: ["opaque-private"] });
  const slow = request("https://app.test/slow/opaque-private?key=1");
  const { network } = await observer.snapshot(observer.mark());
  assert.equal(network.reason, "pending_requests");
  assert.deepEqual(network.running, [{ method: "POST", url: "[redacted-command-value]", status: null }]);
  slow.finish();
  assert.equal("running" in (await observer.snapshot()).network, false);
});

test("request fields distinguish unreadable responses from mismatches without exposing values", async () => {
  const check = { kind: "request", path: "/save", method: "POST", status: 200, field: "state", equals: "expected-canary" };
  const data = '{"state":"actual-canary"}';
  const headers = { "content-length": String(data.length), "content-type": "application/json" };
  for (const [origin, encoding, expectedMessage, reason] of [
    ["https://api.test", "identity", /cross-origin/i, "cross_origin"],
    ["https://app.test", "gzip", /compressed|encoded/i, "encoded_response"],
    ["https://app.test", "br", /compressed|encoded/i, "encoded_response"],
    ["https://app.test", "identity", /did not satisfy/i, undefined],
  ]) {
    const field = { ...check, origin };
    const fieldChecks = [field];
    const { observer, request } = fixture({ fieldChecks });
    const response = request(origin + field.path, { data, headers: { ...headers, "content-encoding": encoding } });
    response.finish();
    const report = await observer.snapshot();
    const result = evaluateRequest(field, { report, target, fieldChecks });
    const readable = origin === "https://app.test" && encoding === "identity";
    assert.equal(response.reads(), readable ? 1 : 0);
    assert.equal(result.ok, false);
    assert.equal(result.details.observed[0].field_matched, readable ? false : null);
    assert.equal(result.details.observed[0].field_unavailable, reason);
    assert.match(result.message, expectedMessage);
    assert.doesNotMatch(JSON.stringify([result, report]), /expected-canary|actual-canary/);
  }
});
