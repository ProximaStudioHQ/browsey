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

/**
 * @param {{
 *   cdp_url?: string, allowed_hosts?: string[],
 *   connectOverCDP?: (url: string) => Promise<import("playwright-core").Browser>,
 * }} [options]
 */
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
  const pageServiceWorkers = context
    .serviceWorkers()
    .filter((worker) => !isBuiltinExtensionServiceWorker(worker));
  if (pageServiceWorkers.length !== 0) {
    await safelyCloseConnection(browser);
    throw unsupportedGuardError(
      "Protocol guard requires a context without active service workers.",
    );
  }
  try {
    const cdpSession = await context.newCDPSession(targetPage);
    await cdpSession.send("Network.setBypassServiceWorker", { bypass: true });
    await guardRedirects(cdpSession, allowed, state);
  } catch {
    await safelyCloseConnection(browser);
    throw unsupportedGuardError(
      "Protocol guard could not activate service-worker bypass or redirect checks.",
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
  context.on("serviceworker", (worker) => {
    if (isBuiltinExtensionServiceWorker(worker)) return;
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
      /** @type {Error & { code?: string }} */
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
        // Submit-button overrides are read presence-aware: the reflected IDL
        // values (formMethod/formAction) collapse an absent attribute into a
        // default that is indistinguishable from an explicit one.
        return {
          method: String(owner.method || "get").toUpperCase(),
          action: owner.action,
          has_file: owner.querySelector('input[type="file"]') !== null,
          submit_type: String(element.type || "submit").toLowerCase(),
          formmethod: element.hasAttribute("formmethod")
            ? String(element.getAttribute("formmethod"))
            : null,
          formaction: element.hasAttribute("formaction")
            ? String(element.formAction)
            : null,
          formenctype: element.hasAttribute("formenctype")
            ? String(element.getAttribute("formenctype"))
            : null,
        };
      });
      if (
        form === null ||
        form.method !== "GET" ||
        form.has_file ||
        form.submit_type !== "submit" ||
        (form.formmethod !== null && form.formmethod.toLowerCase() !== "get") ||
        (form.formenctype !== null &&
          form.formenctype.toLowerCase() !== "application/x-www-form-urlencoded")
      ) return { ok: false, label: "protocol_policy_violation" };
      // The effective submission URL is the button's formaction override when
      // the attribute is present, and the form's action otherwise. Both must
      // stay inside the declared read-only boundary.
      for (const candidate of form.formaction === null
        ? [form.action]
        : [form.action, form.formaction]) {
        let action;
        try {
          action = new URL(candidate);
        } catch {
          return { ok: false, label: "protocol_policy_violation" };
        }
        if (!["http:", "https:"].includes(action.protocol) || !allowed.has(action.hostname)) {
          return { ok: false, label: "protocol_policy_violation" };
        }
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
    async inspectClickButton({ target }) {
      this.assertHealthy({ after_dispatch: state.dispatch_observed });
      const page = activePage(targetPage);
      const locator = page.getByRole("button", {
        name: target.name,
        exact: true,
      });
      const count = await locator.count();
      if (count === 0) return { ok: true, label: null, resolution: "gone" };
      if (count !== 1) return { ok: false, label: "target_ambiguous" };
      if (!(await locator.isVisible()) || !(await locator.isEnabled())) {
        return { ok: false, label: "target_not_actionable" };
      }
      // A click_button target must not be a form submitter: form dispatch is
      // exclusively the declared submit_get_form vocabulary. The check runs
      // fresh in the DOM before every dispatch rather than trusting any
      // declared control type.
      const meta = await locator.evaluate(buttonMetadata);
      if (isFormSubmittingButton(meta)) {
        return { ok: false, label: "protocol_policy_violation" };
      }
      return { ok: true, label: null, resolution: "actionable" };
    },
    async inspectButtonMetadata({ target }) {
      this.assertHealthy({ after_dispatch: state.dispatch_observed });
      const page = activePage(targetPage);
      const locator = page.getByRole("button", {
        name: target.name,
        exact: true,
      });
      const count = await locator.count();
      if (count === 0) return { ok: false, label: "target_not_found" };
      if (count !== 1) return { ok: false, label: "target_ambiguous" };
      const meta = await locator.evaluate(buttonMetadata);
      return {
        ok: true,
        label: null,
        button_kind: classifyCapturedButton(meta),
      };
    },
    async countSemantic({ match }) {
      this.assertHealthy({ after_dispatch: state.dispatch_observed });
      const page = activePage(targetPage);
      const locator = page.getByRole(match.role, semanticNameOption(match));
      return { ok: true, label: null, count: await locator.count() };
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
          // "Gone" means the exact semantic target is absent. Multiple
          // matches are ambiguous, not evidence that the target disappeared.
          ok: proof.kind === "semantic_visible" ? visible : count === 0,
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

// Role selectors match only elements exposed to the accessibility tree, so a
// count is a visible-content measurement without extra visibility filtering.
function semanticNameOption(match) {
  if (typeof match.name === "string") return { name: match.name, exact: true };
  if (typeof match.name_prefix === "string") {
    return { name: new RegExp(`^${escapeRegExp(match.name_prefix)}`) };
  }
  if (typeof match.name_contains === "string") {
    return { name: new RegExp(escapeRegExp(match.name_contains)) };
  }
  return {};
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function buttonMetadata(element) {
  const form = element.form;
  return {
    tag: String(element.tagName || "").toLowerCase(),
    effective_type: String(element.type || "").toLowerCase(),
    form_owner: Boolean(form),
    form_method: form ? String(form.method || "get").toLowerCase() : null,
    form_enctype: form
      ? String(form.enctype || "application/x-www-form-urlencoded").toLowerCase()
      : null,
    formmethod: element.hasAttribute("formmethod")
      ? String(element.getAttribute("formmethod") || "").toLowerCase()
      : null,
    formenctype: element.hasAttribute("formenctype")
      ? String(element.getAttribute("formenctype") || "").toLowerCase()
      : null,
  };
}

function isFormSubmittingButton(meta) {
  return (meta.tag === "input" && meta.effective_type !== "button") ||
    (meta.tag === "button" && meta.form_owner && meta.effective_type !== "button");
}

function classifyCapturedButton(meta) {
  if (!isFormSubmittingButton(meta)) return "plain_button";
  const method = meta.formmethod ?? meta.form_method;
  const enctype = meta.formenctype ?? meta.form_enctype;
  if (
    meta.form_owner === true &&
    meta.effective_type === "submit" &&
    method === "get" &&
    enctype === "application/x-www-form-urlencoded"
  ) return "native_get_form_submitter";
  return "unsupported_button";
}

function controlTypeMatches(expected, meta) {
  if (expected === "select-one") return meta.tag === "select" && meta.type === "select-one";
  if (expected === "submit") {
    return ["button", "input"].includes(meta.tag) && meta.type === "submit";
  }
  return meta.tag === "input" && meta.type === expected;
}

// Playwright routes the first request in a redirect chain. Chromium's
// Fetch domain pauses each subsequent hop *before* it reaches its target.
// Recheck the browser's resolved URL and method, including chained redirects.
// A CDP failure is a loss of coverage, never permission to resume the request.
async function guardRedirects(session, allowed, state) {
  session.on("Fetch.requestPaused", async ({ requestId, request, redirectedRequestId }) => {
    try {
      if (redirectedRequestId) {
        const violation = requestViolation({
          url: () => request.url,
          method: () => request.method,
          headers: () => request.headers,
          postData: () => request.hasPostData ? "[present]" : null,
        }, allowed);
        if (violation || !state.target_active) {
          if (violation) markViolation(state, violation);
          await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
          return;
        }
        state.allowed_requests++;
      }
      await session.send("Fetch.continueRequest", { requestId });
    } catch {
      if (!state.expected_disconnect) state.complete = false;
      try { await session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }); } catch {}
    }
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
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

function isBuiltinExtensionServiceWorker(worker) {
  try {
    const url = typeof worker?.url === "function" ? worker.url() : worker?.url;
    return typeof url === "string" && url.startsWith("chrome-extension://");
  } catch {
    return false;
  }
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
  /** @type {Error & { code?: string }} */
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
