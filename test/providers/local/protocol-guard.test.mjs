import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { armProtocolReadOnlyGuard } from "../../../src/providers/local/protocol-guard.mjs";

function harness({
  websocket = true,
  serviceWorkerBypass = true,
  serviceWorkers = [],
} = {}) {
  const browser = new EventEmitter();
  const context = new EventEmitter();
  const page = new EventEmitter();
  const cdpSession = {
    on: (name, handler) => { context[name] = handler; },
    send: async (method, params) => {
      if (!serviceWorkerBypass) throw new Error("unsupported");
      context.cdpCalls.push({ method, params });
    },
  };
  context.cdpCalls = [];
  page.url = () => "about:blank";
  page.isClosed = () => false;
  page.close = async () => {};
  browser.contexts = () => [context];
  browser.close = async () => {};
  context.pages = () => [page];
  context.serviceWorkers = () => serviceWorkers;
  context.newCDPSession = async () => cdpSession;
  context.route = async (_pattern, handler) => { context.http = handler; };
  if (websocket) {
    context.routeWebSocket = async (_pattern, handler) => { context.websocket = handler; };
  }
  return { browser, context, page, connectOverCDP: async () => browser };
}

function request({
  url = "https://golf.example/search?date=2026-08-10",
  method = "GET",
  postData = null,
  headers = {},
  navigation = true,
  frameUrl = "https://golf.example/search",
} = {}) {
  return {
    url: () => url,
    method: () => method,
    postData: () => postData,
    headers: () => headers,
    isNavigationRequest: () => navigation,
    frame: () => ({ url: () => frameUrl }),
  };
}

async function dispatch(handler, input) {
  const outcome = [];
  await handler({
    request: () => request(input),
    continue: async () => outcome.push("continued"),
    abort: async () => outcome.push("blocked"),
  });
  return outcome;
}

test("protocol guard permits bodyless safe methods only to exact declared hosts", async () => {
  const fixture = harness();
  const guard = await armProtocolReadOnlyGuard({
    cdp_url: "ws://fixture",
    allowed_hosts: ["golf.example"],
    connectOverCDP: fixture.connectOverCDP,
  });

  assert.deepEqual(fixture.context.cdpCalls, [{
    method: "Network.setBypassServiceWorker",
    params: { bypass: true },
  }, {
    method: "Fetch.enable",
    params: { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
  }]);

  assert.deepEqual(await dispatch(fixture.context.http, {}), ["blocked"]);
  assert.doesNotThrow(() => guard.assertHealthy());
  guard.beginNavigation();
  assert.deepEqual(
    await dispatch(fixture.context.http, {
      url: "https://browser-background.example/bootstrap",
      method: "POST",
      navigation: false,
    }),
    ["blocked"],
  );
  assert.doesNotThrow(() => guard.assertHealthy());
  assert.deepEqual(await dispatch(fixture.context.http, {}), ["continued"]);
  assert.deepEqual(
    await dispatch(fixture.context.http, {
      url: "https://browser-background.example/log",
      method: "POST",
      navigation: false,
      frameUrl: "",
    }),
    ["blocked"],
  );
  assert.doesNotThrow(() => guard.assertHealthy());
  assert.deepEqual(
    await dispatch(fixture.context.http, { url: "https://evil.example/search" }),
    ["blocked"],
  );
  assert.throws(() => guard.assertHealthy(), (error) => (
    error.code === "PROTOCOL_POLICY_VIOLATION"
  ));
  assert.deepEqual(guard.attestation(), {
    mode: "protocol_read_only_v1",
    complete: true,
    active: true,
    violated: true,
    violation_kind: "undeclared_host",
    dispatch_observed: false,
    allowed_requests: 1,
    blocked_requests: 1,
  });
});

test("protocol guard blocks bodies, method overrides, unsafe methods, and WebSockets", async () => {
  for (const input of [
    { method: "POST" },
    { postData: "x=1" },
    { headers: { "X-HTTP-Method-Override": "DELETE" } },
    { url: "https://golf.example/search?_METHOD=DELETE" },
  ]) {
    const fixture = harness();
    const guard = await armProtocolReadOnlyGuard({
      cdp_url: "ws://fixture",
      allowed_hosts: ["golf.example"],
      connectOverCDP: fixture.connectOverCDP,
    });
    guard.beginNavigation();
    assert.deepEqual(await dispatch(fixture.context.http, input), ["blocked"]);
    assert.equal(guard.attestation().violated, true);
  }

  const fixture = harness();
  const guard = await armProtocolReadOnlyGuard({
    cdp_url: "ws://fixture",
    allowed_hosts: ["golf.example"],
    connectOverCDP: fixture.connectOverCDP,
  });
  guard.beginNavigation();
  fixture.context.websocket();
  assert.equal(guard.attestation().violation_kind, "secondary_channel");
});

test("guard loss after declared dispatch is effect-uncertain; expected cleanup is complete", async () => {
  const lost = harness();
  const uncertain = await armProtocolReadOnlyGuard({
    cdp_url: "ws://fixture",
    allowed_hosts: ["golf.example"],
    connectOverCDP: lost.connectOverCDP,
  });
  uncertain.markDispatch();
  lost.browser.emit("disconnected");
  assert.throws(() => uncertain.assertHealthy(), (error) => error.code === "EFFECT_UNCERTAIN");

  const clean = harness();
  const completed = await armProtocolReadOnlyGuard({
    cdp_url: "ws://fixture",
    allowed_hosts: ["golf.example"],
    connectOverCDP: clean.connectOverCDP,
  });
  completed.beginCleanup();
  clean.browser.emit("disconnected");
  completed.finishCleanup({ close_confirmed: true });
  assert.equal(completed.attestation().complete, true);
  assert.equal(completed.attestation().active, false);
});

test("guard refuses providers without complete WebSocket interception", async () => {
  const fixture = harness({ websocket: false });
  await assert.rejects(
    armProtocolReadOnlyGuard({
      cdp_url: "ws://fixture",
      allowed_hosts: ["golf.example"],
      connectOverCDP: fixture.connectOverCDP,
    }),
    /WebSocket/i,
  );
});

test("guard refuses incomplete service-worker isolation", async () => {
  for (const fixture of [
    harness({ serviceWorkerBypass: false }),
    harness({ serviceWorkers: [{}] }),
    harness({ serviceWorkers: [{ url: () => "https://golf.example/sw.js" }] }),
  ]) {
    await assert.rejects(
      armProtocolReadOnlyGuard({
        cdp_url: "ws://fixture",
        allowed_hosts: ["golf.example"],
        connectOverCDP: fixture.connectOverCDP,
      }),
      /service[- ]worker/i,
    );
  }

  // Built-in browser extension component workers (chrome-extension://) are ignored.
  const withExt = harness({
    serviceWorkers: [{ url: () => "chrome-extension://admccjkmockfdflocgggjfgdacdodkdf/background.js" }],
  });
  const extGuard = await armProtocolReadOnlyGuard({
    cdp_url: "ws://fixture",
    allowed_hosts: ["golf.example"],
    connectOverCDP: withExt.connectOverCDP,
  });
  assert.equal(extGuard.attestation().active, true);
  withExt.context.emit("serviceworker", {
    url: () => "chrome-extension://admccjkmockfdflocgggjfgdacdodkdf/background.js",
  });
  extGuard.assertHealthy();

  const fixture = harness();
  const guard = await armProtocolReadOnlyGuard({
    cdp_url: "ws://fixture",
    allowed_hosts: ["golf.example"],
    connectOverCDP: fixture.connectOverCDP,
  });
  fixture.context.emit("serviceworker", { url: () => "https://golf.example/sw.js" });
  assert.throws(
    () => guard.assertHealthy(),
    (error) => error.code === "PROTOCOL_POLICY_VIOLATION",
  );
});

test("every redirected request is checked before it continues, including a second hop", async () => {
  const { connectOverCDP, context } = harness();
  const guard = await armProtocolReadOnlyGuard({ cdp_url: "ws://fixture", allowed_hosts: ["golf.example"], connectOverCDP });
  guard.beginNavigation();
  const pause = (id, url) => context["Fetch.requestPaused"]({
    requestId: String(id), redirectedRequestId: String(id - 1), request: { url, method: "GET", headers: {} },
  });
  await pause(2, "https://golf.example/second");
  assert.equal(context.cdpCalls.at(-1).method, "Fetch.continueRequest");
  await pause(3, "https://another.example/");
  assert.equal(context.cdpCalls.at(-1).method, "Fetch.failRequest");
  assert.throws(() => guard.assertHealthy(), { code: "PROTOCOL_POLICY_VIOLATION" });
});
