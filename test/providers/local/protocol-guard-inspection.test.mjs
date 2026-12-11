import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { armProtocolReadOnlyGuard } from "../../../src/providers/local/protocol-guard.mjs";

// A fake DOM element for locator.evaluate closures: the production inspection
// code runs its page functions against these objects, so attribute presence
// semantics are exercised for real.
function fakeElement({
  tag = "button",
  type = null,
  attributes = {},
  form = null,
  formAction = "",
} = {}) {
  return {
    tagName: tag.toUpperCase(),
    type: type ?? (tag === "button" ? "submit" : ""),
    form,
    formAction,
    hasAttribute: (name) => Object.hasOwn(attributes, name),
    getAttribute: (name) => attributes[name] ?? null,
  };
}

function fakeForm({
  method = "get",
  action = "https://golf.example/search",
  enctype = "application/x-www-form-urlencoded",
  hasFile = false,
} = {}) {
  return {
    method,
    action,
    enctype,
    querySelector: () => (hasFile ? {} : null),
  };
}

function locatorFor(elements) {
  return {
    count: async () => elements.length,
    isVisible: async () => elements[0]?.hidden !== true,
    isEnabled: async () => elements[0]?.disabled !== true,
    elementHandle: async () => (elements.length === 0 ? null : { element: elements[0] }),
    evaluate: async (fn) => fn(elements[0]),
  };
}

// getByRole fake: applies the accessible-name option the way the guard builds
// it (exact string or RegExp), against declared accessible names.
function pageWith(entries) {
  return {
    on: () => {},
    url: () => "about:blank",
    isClosed: () => false,
    close: async () => {},
    getByRole: (role, options = {}) => {
      const matched = entries.filter((entry) => {
        if (entry.role !== role) return false;
        if (options.name === undefined) return true;
        if (options.name instanceof RegExp) return options.name.test(entry.name);
        return options.exact === true
          ? entry.name === options.name
          : entry.name.toLowerCase().includes(String(options.name).toLowerCase());
      });
      return locatorFor(matched.map((entry) => entry.element ?? entry));
    },
  };
}

async function armedGuard(page, allowedHosts = ["golf.example"]) {
  const browser = new EventEmitter();
  const context = new EventEmitter();
  const cdpSession = { on: () => {}, send: async () => {} };
  browser.contexts = () => [context];
  browser.close = async () => {};
  context.pages = () => [page];
  context.serviceWorkers = () => [];
  context.newCDPSession = async () => cdpSession;
  context.route = async () => {};
  context.routeWebSocket = async () => {};
  return armProtocolReadOnlyGuard({
    cdp_url: "ws://fixture",
    allowed_hosts: allowedHosts,
    connectOverCDP: async () => browser,
  });
}

const submitTarget = { role: "button", name: "Search", exact: true, control_type: "submit" };

async function inspectSubmit(attributes = {}, options = {}) {
  const form = fakeForm(options.form ?? {});
  const submit = fakeElement({
    tag: "button",
    type: "submit",
    attributes,
    form,
    formAction: options.formAction ?? "",
  });
  const page = pageWith([{ role: "button", name: "Search", element: submit }]);
  const guard = await armedGuard(page);
  return guard.inspectGetForm({ target: submitTarget, controls: [] });
}

test("GET-form inspection accepts a submit button without override attributes", async () => {
  assert.deepEqual(await inspectSubmit(), { ok: true, label: null });
});

test("GET-form inspection rejects a present formmethod override that is not GET", async () => {
  const rejected = await inspectSubmit({ formmethod: "post" });
  assert.deepEqual(rejected, { ok: false, label: "protocol_policy_violation" });

  const uppercase = await inspectSubmit(
    { formmethod: "GET", formaction: "https://golf.example/other" },
    { formAction: "https://golf.example/other" },
  );
  assert.deepEqual(uppercase, { ok: true, label: null });
});

test("GET-form inspection resolves a present formaction against the declared hosts", async () => {
  const undeclared = await inspectSubmit(
    { formaction: "https://evil.example/collect" },
    { formAction: "https://evil.example/collect" },
  );
  assert.deepEqual(undeclared, { ok: false, label: "protocol_policy_violation" });

  const unparseable = await inspectSubmit({ formaction: "//" }, { formAction: "" });
  assert.deepEqual(unparseable, { ok: false, label: "protocol_policy_violation" });
});

test("GET-form inspection rejects a present non-urlencoded formenctype", async () => {
  const multipart = await inspectSubmit({ formenctype: "multipart/form-data" });
  assert.deepEqual(multipart, { ok: false, label: "protocol_policy_violation" });

  const urlencoded = await inspectSubmit({ formenctype: "application/x-www-form-urlencoded" });
  assert.deepEqual(urlencoded, { ok: true, label: null });
});

const clickTarget = { role: "button", name: "Show more", exact: true };

async function inspectClick(element) {
  const page = pageWith(
    element === null ? [] : [].concat(element).map((entry) => ({
      role: "button",
      name: "Show more",
      element: entry,
    })),
  );
  const guard = await armedGuard(page);
  return guard.inspectClickButton({ target: clickTarget });
}

async function inspectButtonMetadata(element) {
  const page = pageWith([{ role: "button", name: "Show more", element }]);
  const guard = await armedGuard(page);
  return guard.inspectButtonMetadata({ target: clickTarget });
}

test("click inspection resolves gone, ambiguous, and non-actionable targets honestly", async () => {
  assert.deepEqual(await inspectClick(null), { ok: true, label: null, resolution: "gone" });

  const twin = fakeElement({ tag: "button", type: "button" });
  assert.deepEqual(await inspectClick([twin, twin]), { ok: false, label: "target_ambiguous" });

  const hidden = fakeElement({ tag: "button", type: "button" });
  hidden.hidden = true;
  assert.deepEqual(await inspectClick(hidden), { ok: false, label: "target_not_actionable" });
});

test("click inspection refuses any form-submitting control", async () => {
  const submitInForm = fakeElement({ tag: "button", type: "submit", form: fakeForm() });
  assert.deepEqual(await inspectClick(submitInForm), {
    ok: false,
    label: "protocol_policy_violation",
  });

  const inputSubmit = fakeElement({ tag: "input", type: "submit" });
  assert.deepEqual(await inspectClick(inputSubmit), {
    ok: false,
    label: "protocol_policy_violation",
  });
});

test("click inspection accepts non-submitting semantic buttons", async () => {
  for (const element of [
    fakeElement({ tag: "button", type: "button", form: fakeForm() }),
    fakeElement({ tag: "button", type: "submit", form: null }),
    fakeElement({ tag: "input", type: "button" }),
    fakeElement({ tag: "div", type: "" }),
  ]) {
    assert.deepEqual(await inspectClick(element), {
      ok: true,
      label: null,
      resolution: "actionable",
    });
  }
});

test("button metadata distinguishes plain buttons from native GET-form submitters", async () => {
  assert.deepEqual(
    await inspectButtonMetadata(fakeElement({ tag: "button", type: "button", form: fakeForm() })),
    { ok: true, label: null, button_kind: "plain_button" },
  );
  assert.deepEqual(
    await inspectButtonMetadata(fakeElement({ tag: "button", type: "submit", form: fakeForm() })),
    { ok: true, label: null, button_kind: "native_get_form_submitter" },
  );
  assert.deepEqual(
    await inspectButtonMetadata(fakeElement({
      tag: "button",
      type: "submit",
      form: fakeForm({ method: "post" }),
    })),
    { ok: true, label: null, button_kind: "unsupported_button" },
  );
});

test("semantic counting applies exact, prefix, and contains name predicates", async () => {
  const page = pageWith([
    { role: "link", name: "Story 1", element: fakeElement({ tag: "a" }) },
    { role: "link", name: "Story 2", element: fakeElement({ tag: "a" }) },
    { role: "link", name: "About (Story)", element: fakeElement({ tag: "a" }) },
    { role: "button", name: "Show more", element: fakeElement({ tag: "button", type: "button" }) },
  ]);
  const guard = await armedGuard(page);

  const prefix = await guard.countSemantic({ match: { role: "link", name_prefix: "Story " } });
  assert.deepEqual(prefix, { ok: true, label: null, count: 2 });

  const exact = await guard.countSemantic({ match: { role: "link", name: "Story 1" } });
  assert.equal(exact.count, 1);

  const contains = await guard.countSemantic({ match: { role: "link", name_contains: "Story" } });
  assert.equal(contains.count, 3);

  const all = await guard.countSemantic({ match: { role: "link" } });
  assert.equal(all.count, 3);

  const literalDot = await guard.countSemantic({ match: { role: "link", name_prefix: "Story." } });
  assert.equal(literalDot.count, 0);
});

test("semantic-gone proof refuses ambiguous matches instead of treating them as absent", async () => {
  const page = pageWith([
    { role: "region", name: "Details", element: fakeElement({ tag: "section" }) },
    { role: "region", name: "Details", element: fakeElement({ tag: "section" }) },
  ]);
  const guard = await armedGuard(page);

  const ambiguous = await guard.inspectResultProofs({
    proofs: [
      {
        kind: "semantic_gone",
        target: { role: "region", name: "Details", exact: true },
      },
    ],
  });
  assert.deepEqual(ambiguous, {
    ok: true,
    results: [{ kind: "semantic_gone", ok: false }],
  });
});
