import { chromium } from "playwright-core";

import { PROTOCOL_READ_ONLY_POLICY_MODE } from "../../core/network-policy.mjs";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const METHOD_OVERRIDE_HEADERS = Object.freeze([
  "x-http-method-override",
  "x-method-override",
  "x-http-method",
]);

export const PROTOCOL_GUARD_CONTROL = Symbol.for(
  "browsey.protocol-read-only-guard-control",
);

export async function armProtocolReadOnlyGuard({
  cdp_url: cdpUrl,
  allowed_hosts: allowedHosts,
  connectOverCDP = (url) => chromium.connectOverCDP(url),
} = {}) {
  if (typeof cdpUrl !== "string" || cdpUrl === "") {
    throw new TypeError("A CDP URL is required to arm the protocol guard.");
  }
  const allowed = new Set(allowedHosts);
  const browser = await connectOverCDP(cdpUrl);
  const contexts = browser.contexts();
  if (contexts.length !== 1) {
    await safelyCloseConnection(browser);
    throw unsupportedGuardError("Protocol guard requires one observable browser context.");
  }

  const context = contexts[0];
  const pages = context.pages();
  const blankPages = pages.filter((page) => ["", "about:blank"].includes(page.url()));
  if (blankPages.length !== 1) {
    await safelyCloseConnection(browser);
    throw unsupportedGuardError("Protocol guard requires one unambiguous blank target page.");
  }
  const targetPage = blankPages[0];
  const state = {
    active: true,
    complete: true,
    expected_disconnect: false,
    target_active: false,
    target_committed: false,
    dispatch_observed: false,
    allowed_requests: 0,
    blocked_requests: 0,
    violation_kind: null,
  };

  if (
    typeof context.newCDPSession !== "function" ||
    typeof context.serviceWorkers !== "function"
  ) {
    await safelyCloseConnection(browser);
    throw unsupportedGuardError(
      "Protocol guard cannot prove service-worker bypass support.",
    );
  }
  if (context.serviceWorkers().length !== 0) {
    await safelyCloseConnection(browser);
    throw unsupportedGuardError(
      "Protocol guard requires a context without active service workers.",
    );
  }
  try {
    const cdpSession = await context.newCDPSession(targetPage);
    await cdpSession.send("Network.setBypassServiceWorker", { bypass: true });
  } catch {
    await safelyCloseConnection(browser);
    throw unsupportedGuardError(
      "Protocol guard could not activate service-worker bypass.",
    );
  }

  browser.on("disconnected", () => {
    state.active = false;
    if (!state.expected_disconnect) state.complete = false;
  });
  targetPage.on("close", () => {
    state.active = false;
    if (!state.expected_disconnect) state.complete = false;
  });
  context.on("page", (page) => {
    if (page === targetPage) return;
    if (state.target_active) markViolation(state, "secondary_channel");
    void page.close().catch(() => {
      state.complete = false;
    });
  });
  context.on("serviceworker", () => {
    markViolation(state, "secondary_channel");
  });

  await context.route("**/*", async (route) => {
    try {
      if (!state.target_active) {
        await route.abort("blockedbyclient");
        return;
      }
      const request = route.request();
      if (isBlankFrameBackgroundRequest(request)) {
        await route.abort("blockedbyclient");
        return;
      }
      const violation = requestViolation(request, allowed);
      if (!state.target_committed && request.isNavigationRequest?.() !== true) {
        await route.abort("blockedbyclient");
        return;
      }
      if (violation !== null) {
        markViolation(state, violation);
        await route.abort("blockedbyclient");
        return;
      }
      if (!state.target_committed) state.target_committed = true;
      state.allowed_requests += 1;
      await route.continue();
    } catch {
      state.complete = false;
      try {
        await route.abort("blockedbyclient");
      } catch {
        // The browser may already be closing. Completeness remains false.
      }
    }
  });

  if (typeof context.routeWebSocket !== "function") {
    state.complete = false;
    await safelyCloseConnection(browser);
    throw unsupportedGuardError("Protocol guard cannot completely intercept WebSockets.");
  }
  await context.routeWebSocket("**/*", () => {
    if (state.target_active) markViolation(state, "secondary_channel");
    // Deliberately do not connect to the server.
  });

  return Object.freeze({
    assertHealthy({ after_dispatch: afterDispatch = false } = {}) {
      if (state.complete && state.active && state.violation_kind === null) return;
      const error = new Error(
        state.violation_kind === null
          ? "Protocol guard lost complete request interception."
          : "Protocol guard blocked a request outside the read-only policy.",
      );
      error.code = afterDispatch || state.dispatch_observed
        ? "EFFECT_UNCERTAIN"
        : "PROTOCOL_POLICY_VIOLATION";
      throw error;
    },
    beginNavigation() {
      this.assertHealthy({ after_dispatch: state.dispatch_observed });
      state.target_active = true;
    },
    markDispatch() {
      this.assertHealthy();
      state.dispatch_observed = true;
    },
    async inspectControl({ target, expected }) {
      this.assertHealthy({ after_dispatch: state.dispatch_observed });
      const page = activePage(targetPage);
      const locator = page.getByRole(target.role, {
        name: target.name,
        exact: true,
      });
      if (await locator.count() !== 1) {
        return { ok: false, label: "target_ambiguous", satisfied: false };
      }
      if (!(await locator.isVisible()) || !(await locator.isEnabled())) {
        return { ok: false, label: "target_not_actionable", satisfied: false };
      }
      const meta = await locator.evaluate(controlMetadata);
      if (!controlTypeMatches(target.control_type, meta)) {
        return { ok: false, label: "target_not_actionable", satisfied: false };
      }
      return {
        ok: true,
        label: null,
        satisfied: meta.value === expected,
      };
    },
    async inspectGetForm({ target, controls }) {
      this.assertHealthy({ after_dispatch: state.dispatch_observed });
      const page = activePage(targetPage);
      const submit = page.getByRole(target.role, {
        name: target.name,
        exact: true,
      });
      if (await submit.count() !== 1) {
        return { ok: false, label: "target_ambiguous" };
      }
      if (!(await submit.isVisible()) || !(await submit.isEnabled())) {
        return { ok: false, label: "target_not_actionable" };
      }
      const submitHandle = await submit.elementHandle();
      if (submitHandle === null) return { ok: false, label: "target_not_found" };
      const form = await submit.evaluate((element) => {
        const owner = element.form;
        if (!owner) return null;
        return {
          method: String(owner.method || "get").toUpperCase(),
          action: owner.action,
          has_file: owner.querySelector('input[type="file"]') !== null,
          submit_type: String(element.type || "submit").toLowerCase(),
        };
      });
      if (
        form === null ||
        form.method !== "GET" ||
        form.has_file ||
        form.submit_type !== "submit"
      ) return { ok: false, label: "protocol_policy_violation" };
      let action;
      try {
        action = new URL(form.action);
      } catch {
        return { ok: false, label: "protocol_policy_violation" };
      }
      if (!["http:", "https:"].includes(action.protocol) || !allowed.has(action.hostname)) {
        return { ok: false, label: "protocol_policy_violation" };
      }

      for (const control of controls) {
        const locator = page.getByRole(control.target.role, {
          name: control.target.name,
          exact: true,
        });
        if (await locator.count() !== 1) {
          return { ok: false, label: "target_ambiguous" };
        }
        const handle = await locator.elementHandle();
        if (handle === null) return { ok: false, label: "target_not_found" };
        const sameForm = await handle.evaluate(
          (element, owner) => element.form === owner.form,
          submitHandle,
        );
        const meta = await locator.evaluate(controlMetadata);
        if (
          !sameForm ||
          !controlTypeMatches(control.target.control_type, meta) ||
          meta.value !== control.expected
        ) return { ok: false, label: "postcondition_failed" };
      }
      return { ok: true, label: null };
    },
    async inspectResultProofs({ proofs }) {
      this.assertHealthy({ after_dispatch: state.dispatch_observed });
      const page = activePage(targetPage);
      const results = [];
      for (const proof of proofs) {
        if (proof.kind === "url_query_equals_input") {
          let ok = false;
          try {
            const values = new URL(page.url()).searchParams.getAll(proof.query_key);
            ok = values.length === 1 && values[0] === proof.expected;
          } catch {
            // A malformed or unavailable URL cannot prove the declaration.
          }
          results.push({ kind: proof.kind, ok });
          continue;
        }
        const locator = page.getByRole(proof.target.role, {
          name: proof.target.name,
          exact: true,
        });
        const count = await locator.count();
        const visible = count === 1 && await locator.isVisible();
        results.push({
          kind: proof.kind,
          ok: proof.kind === "semantic_visible" ? visible : !visible,
        });
      }
      return { ok: true, results };
    },
    beginCleanup() {
      state.expected_disconnect = true;
    },
    finishCleanup({ close_confirmed: closeConfirmed }) {
      state.active = false;
      if (closeConfirmed !== true) state.complete = false;
    },
    attestation() {
      return Object.freeze({
        mode: PROTOCOL_READ_ONLY_POLICY_MODE,
        complete: state.complete,
        active: state.active,
        violated: state.violation_kind !== null,
        violation_kind: state.violation_kind,
        dispatch_observed: state.dispatch_observed,
        allowed_requests: state.allowed_requests,
        blocked_requests: state.blocked_requests,
      });
    },
  });
}

function activePage(page) {
  if (page.isClosed()) {
    throw new Error("Protocol guard target page is unavailable.");
  }
  return page;
}

function controlMetadata(element) {
  const tag = String(element.tagName || "").toLowerCase();
  const type = String(element.type || "").toLowerCase();
  return {
    tag,
    type,
    value: type === "checkbox"
      ? (element.checked ? "true" : "false")
      : String(element.value ?? ""),
  };
}

function controlTypeMatches(expected, meta) {
  if (expected === "select-one") return meta.tag === "select" && meta.type === "select-one";
  if (expected === "submit") {
    return ["button", "input"].includes(meta.tag) && meta.type === "submit";
  }
  return meta.tag === "input" && meta.type === expected;
}

function requestViolation(request, allowedHosts) {
  let url;
  try {
    url = new URL(request.url());
  } catch {
    return "invalid_url";
  }
  if (!["http:", "https:"].includes(url.protocol)) return "secondary_channel";
  if (!allowedHosts.has(url.hostname)) return "undeclared_host";

  const method = String(request.method()).toUpperCase();
  if (!SAFE_METHODS.has(method)) return "unsafe_method";
  if (request.postData() !== null) return "request_body";

  const headerNames = new Set(
    Object.keys(request.headers()).map((name) => name.toLowerCase()),
  );
  if (METHOD_OVERRIDE_HEADERS.some((name) => headerNames.has(name))) {
    return "method_override";
  }
  const overrideQueryNames = new Set(["_method", "http_method", "method_override"]);
  for (const name of url.searchParams.keys()) {
    if (overrideQueryNames.has(name.toLowerCase())) return "method_override";
  }
  return null;
}

function isBlankFrameBackgroundRequest(request) {
  if (request.isNavigationRequest?.() === true) return false;
  try {
    const frameUrl = request.frame().url();
    return frameUrl === "" || frameUrl === "about:blank";
  } catch {
    return false;
  }
}

function markViolation(state, kind) {
  state.blocked_requests += 1;
  state.violation_kind ??= kind;
}

function unsupportedGuardError(message) {
  const error = new Error(message);
  error.code = "UNSUPPORTED_CAPABILITY";
  return error;
}

async function safelyCloseConnection(browser) {
  try {
    await browser.close();
  } catch {
    // Best effort only during a failed arm.
  }
}
