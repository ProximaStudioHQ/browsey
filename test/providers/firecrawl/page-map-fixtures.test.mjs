import assert from "node:assert/strict";
import test from "node:test";

import { createFirecrawlAdapter } from "../../../src/providers/firecrawl/adapter.mjs";

const API_KEY = "fc_test_secret";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

function createJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    async json() {
      return body;
    },
  };
}

function createFetch(responses = []) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? createJsonResponse(200, {});
  };
  fetch.calls = calls;
  return fetch;
}

async function pageMapFor(data, input = {}) {
  const fetch = createFetch([
    createJsonResponse(200, {
      id: "fc_raw_session",
      cdpUrl: "wss://cdp.firecrawl.test/raw",
    }),
    createJsonResponse(200, {
      stdout: JSON.stringify({ success: true, data, error: null }),
      stderr: "",
      exitCode: 0,
      killed: false,
    }),
  ]);
  const adapter = createFirecrawlAdapter({ apiKey: API_KEY, fetch });
  const start = await adapter.start_session({}, { idFactory: ids() });
  const receipt = await adapter.page_map(
    { session_id: start.session_id, ...input },
    { idFactory: ids() },
  );

  return { receipt, fetch };
}

test("page_map normalizes common interactive controls from Agent Browser snapshots", async () => {
  const { receipt, fetch } = await pageMapFor({
    origin: "https://example.com/settings",
    refs: {
      save: {
        role: "button",
        name: "Save changes",
        selector: "button.save",
        bounds: { x: 8, y: 12, width: 120, height: 32 },
      },
      terms: {
        role: "link",
        visible: true,
        selectors: [" a[href='/terms'] ", "a[href='/terms']"],
      },
      email: {
        role: "textbox",
        name: "Email",
        value: "person@example.com",
        isVisible: true,
        isEnabled: true,
        css: "input[name=email]",
      },
      newsletter: {
        role: "checkbox",
        label: "Send newsletter",
        checked: true,
        disabled: false,
        boundingBox: { left: "18", top: "70", width: "16", height: "16" },
      },
      plan: {
        role: "combobox",
        name: "Plan",
        value: "Pro",
        enabled: false,
        xpath: "//select[@name='plan']",
      },
      monthly: {
        role: "radio",
        name: "Monthly",
        isChecked: false,
      },
      beta: {
        role: "switch",
        name: "Use beta editor",
        checked: true,
      },
      security: {
        role: "tab",
        name: "Security",
      },
    },
    snapshot: [
      '- button "Save changes" [ref=save]',
      '- link "Terms" [ref=terms, url=/terms]',
      '- textbox "Email" [ref=email]: person@example.com',
      '- checkbox "Send newsletter" [ref=newsletter]',
      '- combobox "Plan" [ref=plan]',
      '- radio "Monthly" [ref=monthly]',
      '- switch "Use beta editor" [ref=beta]',
      '- tab "Security" [ref=security]',
    ].join("\n"),
  });

  assert.equal(fetch.calls.length, 2);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.current_url, "https://example.com/settings");
  assert.deepEqual(receipt.page_map.elements, [
    {
      ref: "save",
      role: "button",
      label: "Save changes",
      selectors: ["@save", "button.save"],
      visible: true,
      enabled: true,
      bounds: { x: 8, y: 12, width: 120, height: 32 },
    },
    {
      ref: "terms",
      role: "link",
      label: "Terms",
      selectors: ["@terms", "a[href='/terms']"],
      visible: true,
      enabled: true,
    },
    {
      ref: "email",
      role: "textbox",
      label: "Email",
      selectors: ["@email", "input[name=email]"],
      visible: true,
      enabled: true,
    },
    {
      ref: "newsletter",
      role: "checkbox",
      label: "Send newsletter",
      selectors: ["@newsletter"],
      visible: true,
      enabled: true,
      checked: true,
      bounds: { x: 18, y: 70, width: 16, height: 16 },
    },
    {
      ref: "plan",
      role: "combobox",
      label: "Plan",
      selectors: ["@plan", "//select[@name='plan']"],
      visible: true,
      enabled: false,
    },
    {
      ref: "monthly",
      role: "radio",
      label: "Monthly",
      selectors: ["@monthly"],
      visible: true,
      enabled: true,
      checked: false,
    },
    {
      ref: "beta",
      role: "switch",
      label: "Use beta editor",
      selectors: ["@beta"],
      visible: true,
      enabled: true,
      checked: true,
    },
    {
      ref: "security",
      role: "tab",
      label: "Security",
      selectors: ["@security"],
      visible: true,
      enabled: true,
    },
  ]);
  assert.equal(receipt.page_map.raw_element_count, 8);
  assert.equal(receipt.page_map.truncated, false);
  assert.doesNotMatch(JSON.stringify(receipt), /person@example\.com|Pro/);
});

test("page_map skips hidden controls and non-interactive nodes before capping", async () => {
  const { receipt } = await pageMapFor(
    {
      origin: "https://example.com/checkout",
      refs: {
        hiddenMenu: {
          role: "button",
          name: "Hidden menu",
          visible: false,
        },
        hiddenSearch: {
          role: "textbox",
          name: "Hidden search",
          isVisible: false,
        },
        hiddenLegal: {
          role: "link",
          name: "Hidden legal",
          hidden: true,
        },
        title: {
          role: "heading",
          name: "Checkout",
          visible: true,
        },
        helper: {
          role: "text",
          name: "Cards are charged securely",
          visible: true,
        },
        decorativeImage: {
          role: "img",
          name: "Payment logo",
          visible: true,
        },
        continueButton: {
          role: "button",
          name: "Continue",
          visible: true,
        },
        coupon: {
          role: "textbox",
          name: "Coupon code",
          visible: true,
        },
        terms: {
          role: "link",
          name: "Terms",
          visible: true,
        },
      },
      snapshot: [
        '- button "Hidden menu" [ref=hiddenMenu]',
        '- textbox "Hidden search" [ref=hiddenSearch]',
        '- link "Hidden legal" [ref=hiddenLegal]',
        '- heading "Checkout" [ref=title]',
        '- text "Cards are charged securely" [ref=helper]',
        '- img "Payment logo" [ref=decorativeImage]',
        '- button "Continue" [ref=continueButton]',
        '- textbox "Coupon code" [ref=coupon]',
        '- link "Terms" [ref=terms]',
      ].join("\n"),
    },
    { max_elements: 2 },
  );

  assert.equal(receipt.ok, true);
  assert.deepEqual(
    receipt.page_map.elements.map((element) => element.ref),
    ["continueButton", "coupon"],
  );
  assert.equal(receipt.page_map.raw_element_count, 3);
  assert.equal(receipt.page_map.element_count, 2);
  assert.equal(receipt.page_map.truncated, true);
});

test("page_map parses ref-last annotations and surfaces non-interactive text", async () => {
  // Real agent-browser emits the ref AFTER other attributes, e.g.
  // `[level=1, ref=e1]`. Headings/text are non-interactive so they are dropped
  // from `elements`, but their accessible names must still reach
  // `page_map.text` so `text_visible` can match ordinary page copy.
  // Regression: the ref regex once only matched `[ref=...]` at the bracket
  // start, so a real heading was lost entirely and `text_visible` could never
  // see it (caught by a live run against example.com, green in all mocks).
  const { receipt } = await pageMapFor({
    origin: "https://example.com/",
    refs: {
      e2: { role: "link", name: "Learn more", isVisible: true },
    },
    snapshot: [
      '- heading "Example Domain" [level=1, ref=e1]',
      '- link "Learn more" [ref=e2, url=https://iana.org/]',
    ].join("\n"),
  });

  assert.equal(receipt.ok, true);
  // The non-interactive heading is not a targetable element ...
  assert.deepEqual(
    receipt.page_map.elements.map((element) => element.ref),
    ["e2"],
  );
  // ... but its text is surfaced even though `ref` was not the first attribute.
  assert.match(receipt.page_map.text, /Example Domain/);
  assert.match(receipt.page_map.text, /Learn more/);
});

test("page_map observes display-only content without exposing form values", async () => {
  // Full accessibility snapshots contain the display-only content that `-i`
  // drops, but they also contain input values as descendant StaticText nodes.
  // Browsey must retain the former and structurally exclude the latter.
  const { receipt, fetch } = await pageMapFor({
    origin: "https://example.com/report",
    refs: {
      e1: { role: "heading", name: "Revenue" },
      e2: { role: "textbox", name: "API key", value: "sk-secret" },
      e3: { role: "button", name: "Refresh" },
    },
    snapshot: [
      "- main",
      '  - heading "Revenue" [level=1, ref=e1]',
      "  - paragraph",
      '    - StaticText "Generated today"',
      "  - generic",
      '    - StaticText "Total"',
      "    - strong",
      '      - StaticText "$12,345"',
      "  - group",
      '    - DisclosureTriangle "4 more rows" [expanded=false]',
      '      - StaticText "4 more rows"',
      "  - LabelText",
      '    - StaticText "API key"',
      '    - textbox "API key" [ref=e2]: sk-secret',
      '      - StaticText "sk-secret"',
      '  - button "Refresh" [ref=e3]',
    ].join("\n"),
  });

  assert.equal(receipt.ok, true);
  assert.match(receipt.page_map.text, /Revenue/);
  assert.match(receipt.page_map.text, /Generated today/);
  assert.match(receipt.page_map.text, /Total/);
  assert.match(receipt.page_map.text, /\$12,345/);
  assert.match(receipt.page_map.text, /4 more rows/);
  assert.doesNotMatch(receipt.page_map.text, /sk-secret/);
  assert.ok(
    receipt.page_map.content.some((item) => item.text === "$12,345"),
    "display-only values are structured observations",
  );
  assert.deepEqual(
    receipt.page_map.elements.map((element) => element.ref),
    ["e2", "e3"],
    "actionable controls stay separate from display-only content",
  );
  assert.doesNotMatch(JSON.stringify(receipt.page_map.elements), /sk-secret/);

  const executeBody = JSON.parse(fetch.calls[1].init.body);
  assert.doesNotMatch(executeBody.code, /snapshot\s+-i\b/);
});
