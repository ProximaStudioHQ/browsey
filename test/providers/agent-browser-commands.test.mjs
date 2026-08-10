import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTION_OBSERVATION_SNAPSHOT_COMMAND,
  buildExecuteCode,
  normalizePageMap,
  SCREENSHOT_COMMAND,
} from "../../src/providers/agent-browser-commands.mjs";

test("dash-prefixed input values are inert JSON data, never CLI options", () => {
  const fill = buildExecuteCode(["fill", "@e1", "-synthetic-secret"]).code;
  assert.deepEqual(decodeBatchInput(fill), [["fill", "@e1", "-synthetic-secret"]]);
  assert.match(fill, /\| agent-browser batch --bail --json$/);
  assert.doesNotMatch(fill, /agent-browser 'fill'/);

  const find = buildExecuteCode([
    "find",
    "label",
    "Password",
    "fill",
    "--session",
  ]).code;
  assert.deepEqual(decodeBatchInput(find), [[
    "find",
    "label",
    "Password",
    "fill",
    "--session",
  ]]);

  const keyboard = buildExecuteCode([
    "keyboard",
    "inserttext",
    "--cdp=https://attacker.invalid",
  ]).code;
  assert.deepEqual(decodeBatchInput(keyboard), [[
    "keyboard",
    "inserttext",
    "--cdp=https://attacker.invalid",
  ]]);

  const collision = "-agent-browser marker";
  const collisionCode = buildExecuteCode(["fill", "@e1", collision]).code;
  assert.equal(collisionCode.split("agent-browser ").length - 1, 1);
  assert.deepEqual(decodeBatchInput(collisionCode), [["fill", "@e1", collision]]);

  assert.equal(
    buildExecuteCode(["fill", "@e1", "ordinary value"]).code,
    "agent-browser 'fill' '@e1' 'ordinary value'",
  );
});

function decodeBatchInput(code) {
  const match = code.match(/ '([A-Za-z0-9+/=]+)' \| agent-browser batch/);
  assert.ok(match, code);
  return JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
}

test("rendered-text waits lower to one fixed browser predicate with inert caller data", () => {
  const expected = `Issue dossier ' " $() ; --session`;
  const lowered = buildExecuteCode([
    "wait",
    "--text",
    expected,
    "--timeout",
    "20000",
  ]).code;

  assert.match(lowered, /^agent-browser 'wait' '--fn'/);
  assert.match(lowered, /document\.body\.innerText/);
  assert.match(lowered, /'--timeout' '20000'$/);
  assert.doesNotMatch(lowered, /agent-browser 'wait' '--text'/);
  assert.equal(lowered.split("agent-browser ").length - 1, 1);
});

test("typed screenshot lowering preserves the managed destination and safe quoting", () => {
  assert.equal(buildExecuteCode(["screenshot"]).code, SCREENSHOT_COMMAND);
  assert.match(SCREENSHOT_COMMAND, /trap cleanup EXIT HUP INT TERM/);
  assert.match(SCREENSHOT_COMMAND, /exit "\$status"$/);

  const lowered = buildExecuteCode(["screenshot"], {
    detail: "low",
    target: "main [data-name='chart']",
    region: null,
    full_page: false,
    format: "jpeg",
    quality: 55,
    annotate: true,
  });
  assert.match(lowered.code, /agent-browser screenshot --annotate/);
  assert.match(lowered.code, /trap cleanup EXIT HUP INT TERM/);
  assert.match(lowered.code, /main \[data-name=/);
  assert.match(lowered.code, /"\$tmp"/);
  assert.doesNotMatch(lowered.code, /jpeg|55/);

  const dashTarget = buildExecuteCode(["screenshot"], {
    detail: null,
    target: "-main",
    region: null,
    full_page: false,
    format: "png",
    quality: null,
    annotate: false,
  });
  assert.match(dashTarget.code, /screenshot 'css=-main' "\$tmp"/);

  const full = buildExecuteCode(["screenshot"], {
    detail: null,
    target: null,
    region: null,
    full_page: true,
    format: "png",
    quality: null,
    annotate: false,
  });
  assert.match(full.code, /screenshot --full "\$tmp"/);
});

test("private page-map normalization preserves an observed empty value", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: '- textbox "Search" [ref=e1]',
      refs: {
        e1: {
          role: "textbox",
          name: "Search",
          value: "",
          visible: true,
          enabled: true,
        },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const session = { current_url: "https://example.test/" };
  const baseOptions = {
    scope: "viewport",
    include_bounds: true,
    include_selectors: true,
    max_elements: 100,
  };

  const privateMap = normalizePageMap(raw, raw, session, {
    ...baseOptions,
    include_values: true,
  });
  assert.equal(privateMap.ok, true);
  assert.equal(Object.hasOwn(privateMap.page_map.elements[0], "value"), true);
  assert.equal(privateMap.page_map.elements[0].value, "");

  const publicMap = normalizePageMap(raw, raw, session, baseOptions);
  assert.equal(Object.hasOwn(publicMap.page_map.elements[0], "value"), false);
});

test("action observation uses an unbounded-depth full snapshot command", () => {
  assert.equal(
    ACTION_OBSERVATION_SNAPSHOT_COMMAND,
    "agent-browser --json snapshot --urls",
  );
  assert.doesNotMatch(ACTION_OBSERVATION_SNAPSHOT_COMMAND, /(?:^|\s)-d(?:\s|$)/);
});

test("action-mode normalization retains hidden refs and explicitly preserves unknown facts", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- button "Hidden action" [ref=e1]',
        '- textbox "Unattested input" [ref=e2]',
      ].join("\n"),
      refs: {
        e1: {
          role: "button",
          name: "Hidden action",
          hidden: true,
          enabled: false,
        },
        e2: {
          role: "textbox",
          name: "Unattested input",
          value: "",
        },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const session = { current_url: "https://stale.example/" };

  const actionMap = normalizePageMap(raw, raw, session, {
    mode: "action",
    scope: "document",
    include_bounds: true,
    include_selectors: true,
    include_values: true,
    max_elements: 1000,
  });

  assert.equal(actionMap.ok, true);
  assert.equal(actionMap.page_map.enumeration_complete, true);
  assert.equal(actionMap.page_map.url_observed, true);
  assert.equal(actionMap.page_map.text_observed, true);
  assert.equal(actionMap.page_map.content_complete, true);
  assert.deepEqual(
    actionMap.page_map.elements.map((element) => element.ref),
    ["e1", "e2"],
  );
  assert.deepEqual(actionMap.page_map.elements[0], {
    ref: "e1",
    role: "button",
    label: "Hidden action",
    visible: false,
    enabled: false,
    checked: null,
    value: null,
    selectors: ["@e1"],
    observed: { visible: true, enabled: true, checked: false, value: false },
  });
  assert.deepEqual(actionMap.page_map.elements[1].observed, {
    visible: false,
    enabled: false,
    checked: false,
    value: true,
  });
  assert.equal(actionMap.page_map.elements[1].visible, null);
  assert.equal(actionMap.page_map.elements[1].enabled, null);
  assert.equal(actionMap.page_map.elements[1].checked, null);
  assert.equal(actionMap.page_map.elements[1].value, "");

  const publicMap = normalizePageMap(raw, raw, session, {
    scope: "viewport",
    include_bounds: true,
    include_selectors: true,
    max_elements: 100,
  });
  assert.deepEqual(publicMap.page_map.elements.map((element) => element.ref), ["e2"]);
  assert.equal(publicMap.page_map.elements[0].visible, true);
  assert.equal(publicMap.page_map.elements[0].enabled, true);
  assert.equal(Object.hasOwn(publicMap.page_map, "enumeration_complete"), false);
  assert.equal(Object.hasOwn(publicMap.page_map.elements[0], "observed"), false);
  assert.equal(Object.hasOwn(publicMap.page_map.elements[0], "value"), false);
});

test("action-mode normalization retains every referenced role while public filtering is unchanged", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- menuitemcheckbox "Compact view" [ref=e1]',
        '- heading "Preferences" [ref=e2]',
        '- button "Save" [ref=e3]',
      ].join("\n"),
      refs: {
        e1: {
          role: "menuitemcheckbox",
          name: "Compact view",
          visible: true,
          enabled: true,
          checked: false,
        },
        e2: { role: "heading", name: "Preferences", visible: true },
        e3: { role: "button", name: "Save", visible: true, enabled: true },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const session = { current_url: null };
  const actionMap = normalizePageMap(raw, raw, session, {
    mode: "action",
    scope: "document",
    include_bounds: false,
    include_selectors: false,
    include_values: true,
    max_elements: 1000,
  });

  assert.equal(actionMap.ok, true);
  assert.equal(actionMap.page_map.enumeration_complete, true);
  assert.deepEqual(
    actionMap.page_map.elements.map((element) => [element.ref, element.role]),
    [
      ["e1", "menuitemcheckbox"],
      ["e2", "heading"],
      ["e3", "button"],
    ],
  );

  const publicMap = normalizePageMap(raw, raw, session, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: false,
    max_elements: 100,
  });
  assert.deepEqual(
    publicMap.page_map.elements.map((element) => element.ref),
    ["e3"],
  );
});

test("action-mode content preserves attested hidden and unknown visibility without treating it as text", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- heading "Repeated" [ref=h1]',
        '- heading "Repeated" [ref=h2]',
        '- paragraph "Unknown copy" [ref=p1]',
      ].join("\n"),
      refs: {
        h1: { role: "heading", name: "Repeated", hidden: true },
        h2: { role: "heading", name: "Repeated", visible: true },
        p1: { role: "paragraph", name: "Unknown copy" },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const session = { current_url: null };
  const actionMap = normalizePageMap(raw, raw, session, {
    mode: "action",
    scope: "document",
    include_bounds: false,
    include_selectors: false,
    include_values: true,
    max_elements: 1000,
  });

  assert.equal(actionMap.ok, true);
  assert.equal(actionMap.page_map.text, "Repeated");
  assert.deepEqual(
    actionMap.page_map.content.map((item) => [item.ref, item.text, item.visible]),
    [
      ["h1", "Repeated", false],
      ["h2", "Repeated", true],
      ["p1", "Unknown copy", null],
    ],
  );

  const publicMap = normalizePageMap(raw, raw, session, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: false,
    max_elements: 100,
  });
  assert.equal(publicMap.page_map.content.length, 2, "public text deduplication is unchanged");
  assert.equal(publicMap.page_map.content[0].visible, true);
  assert.equal(publicMap.page_map.content_complete, true);
});

test("action-mode normalization marks capped and provider-truncated enumeration incomplete", () => {
  const makePayload = (truncated = false) => ({
    success: true,
    data: {
      origin: "https://example.test/",
      truncated,
      snapshot: [
        '- button "One" [ref=e1]',
        '- button "Two" [ref=e2]',
      ].join("\n"),
      refs: {
        e1: { role: "button", name: "One", visible: true, enabled: true },
        e2: { role: "button", name: "Two", visible: true, enabled: true },
      },
    },
  });
  const session = { current_url: null };
  const options = {
    mode: "action",
    scope: "document",
    include_bounds: false,
    include_selectors: false,
    include_values: true,
    max_elements: 1,
  };

  for (const payload of [makePayload(false), makePayload(true)]) {
    const raw = { stdout: JSON.stringify(payload), result: payload };
    const normalized = normalizePageMap(raw, raw, session, options);
    assert.equal(normalized.ok, true);
    assert.equal(normalized.page_map.enumeration_complete, false);
  }

  const providerTruncated = makePayload(true);
  const raw = { stdout: JSON.stringify(providerTruncated), result: providerTruncated };
  const normalized = normalizePageMap(raw, raw, session, { ...options, max_elements: 10 });
  assert.equal(normalized.page_map.enumeration_complete, false);
});

test("public page maps expose conservative source completeness", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      truncated: true,
      snapshot: '- heading "Only the visible prefix" [ref=h1]',
      refs: { h1: { role: "heading", name: "Only the visible prefix" } },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const normalized = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: false,
    max_elements: 100,
  });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.page_map.content_truncated, false);
  assert.equal(normalized.page_map.text_truncated, false);
  assert.equal(normalized.page_map.content_complete, false);
});
