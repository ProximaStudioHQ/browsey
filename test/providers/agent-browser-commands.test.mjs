import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTIVE_SURFACE_SNAPSHOT_COMMAND,
  ACTION_OBSERVATION_SNAPSHOT_COMMAND,
  PAGE_MAP_SNAPSHOT_COMMAND,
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
  assert.match(SCREENSHOT_COMMAND, /trap cleanup EXIT; trap 'exit 1' HUP INT TERM/);
  assert.match(SCREENSHOT_COMMAND, /base64 < "\$tmp"/);
  assert.doesNotMatch(SCREENSHOT_COMMAND, /base64 "\$tmp"/);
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
  assert.match(lowered.code, /trap cleanup EXIT; trap 'exit 1' HUP INT TERM/);
  assert.match(lowered.code, /base64 < "\$tmp"/);
  assert.doesNotMatch(lowered.code, /base64 "\$tmp"/);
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

test("page-map structure is compact, semantic, and explicit about completeness", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://golf.example/search",
      snapshot: [
        '- banner "Course booking"',
        '  - navigation "Primary"',
        '    - link "Home" [ref=e1]',
        '- main "Search results"',
        '  - heading "Available tee times" [level=1]',
        '  - region "Morning tee times"',
        '    - heading "Morning" [level=2]',
        '    - button "08:10" [ref=e2]',
        '    - button "08:20" [ref=e3]',
      ].join("\n"),
      refs: {
        e1: { role: "link", name: "Home", visible: true },
        e2: { role: "button", name: "08:10", visible: true },
        e3: { role: "button", name: "08:20", visible: true },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const options = {
    scope: "viewport",
    detail: "structure",
    include_bounds: false,
    include_selectors: false,
    max_elements: 100,
    max_structure: 20,
  };

  const normalized = normalizePageMap(raw, raw, { current_url: null }, options);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.page_map.detail, "structure");
  assert.equal(normalized.page_map.complete, true);
  assert.equal(normalized.page_map.truncated, false);
  assert.deepEqual(
    normalized.page_map.structure.map(({ role, name, drillable }) => ({ role, name, drillable })),
    [
      { role: "banner", name: "Course booking", drillable: true },
      { role: "navigation", name: "Primary", drillable: true },
      { role: "main", name: "Search results", drillable: true },
      { role: "heading", name: "Available tee times", drillable: false },
      { role: "region", name: "Morning tee times", drillable: true },
      { role: "heading", name: "Morning", drillable: false },
    ],
  );
  const standard = normalizePageMap(raw, raw, { current_url: null }, {
    ...options,
    detail: "standard",
  });
  assert.ok(
    JSON.stringify(normalized.page_map).length < JSON.stringify(standard.page_map).length,
  );
});

test("semantic page-map drill-down returns only the selected subtree and names its scope", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://golf.example/search",
      snapshot: [
        '- main "Search results"',
        '  - region "Morning tee times"',
        '    - button "08:10" [ref=e1]',
        '  - region "Afternoon tee times"',
        '    - button "14:20" [ref=e2]',
        '- contentinfo "Footer"',
        '  - link "Privacy" [ref=e3]',
      ].join("\n"),
      refs: {
        e1: { role: "button", name: "08:10", visible: true },
        e2: { role: "button", name: "14:20", visible: true },
        e3: { role: "link", name: "Privacy", visible: true },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const normalized = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    within: { role: "region", name: "Afternoon tee times", exact: true, occurrence: 1 },
    include_bounds: false,
    include_selectors: true,
    max_elements: 100,
  });

  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.page_map.elements.map((element) => element.label), ["14:20"]);
  assert.equal(normalized.page_map.scope.kind, "semantic_subtree");
  assert.equal(normalized.page_map.scope.match_count, 1);
  assert.equal(normalized.page_map.scope.selected, true);
  assert.equal(normalized.page_map.content_complete, true);
});

test("unnamed structure occurrences round-trip to the same semantic subtree", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- region "Named results"',
        '  - button "Named action" [ref=e1]',
        "- region",
        '  - button "Unnamed action" [ref=e2]',
      ].join("\n"),
      refs: {
        e1: { role: "button", name: "Named action", visible: true },
        e2: { role: "button", name: "Unnamed action", visible: true },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const structure = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    detail: "structure",
    include_bounds: false,
    include_selectors: false,
    max_elements: 100,
    max_structure: 20,
  });
  const unnamed = structure.page_map.structure.find((entry) =>
    entry.role === "region" && !Object.hasOwn(entry, "name"));
  assert.equal(unnamed.occurrence, 2);

  const scoped = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    within: { role: "region", name: null, exact: true, occurrence: unnamed.occurrence },
    include_bounds: false,
    include_selectors: true,
    max_elements: 100,
  });
  assert.deepEqual(scoped.page_map.elements.map((element) => element.label), ["Unnamed action"]);
});

test("active dialog receives bounded page-map budget before its background", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- main "Background"',
        '  - button "Background action" [ref=e1]',
        '- dialog "Confirm booking" [ref=e2]',
        '  - heading "Confirm booking" [level=2]',
        '  - button "Confirm" [ref=e3]',
      ].join("\n"),
      refs: {
        e1: { role: "button", name: "Background action", visible: true },
        e2: { role: "dialog", name: "Confirm booking", visible: true },
        e3: { role: "button", name: "Confirm", visible: true },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const activePayload = {
    success: true,
    data: {
      snapshot: [
        '- dialog "Confirm booking" [ref=e2]',
        '  - heading "Confirm booking" [level=2]',
        '  - button "Confirm" [ref=e3]',
      ].join("\n"),
      refs: payload.data.refs,
    },
  };
  const activeRaw = { stdout: JSON.stringify(activePayload), result: activePayload };
  const normalized = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: true,
    max_elements: 1,
  }, undefined, activeRaw);

  assert.equal(normalized.ok, true);
  assert.equal(normalized.page_map.elements[0].label, "Confirm");
  assert.deepEqual(normalized.page_map.active_surface, {
    role: "dialog",
    name: "Confirm booking",
  });
  assert.equal(normalized.page_map.truncated, true);
});

test("the deepest visible dialog wins and inert background controls stay excluded", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- button "Inert background" [ref=e1]',
        '- dialog "Outer" [ref=e2]',
        '  - button "Outer action" [ref=e3]',
        '  - alertdialog "Inner" [ref=e4]',
        '    - button "Inner action" [ref=e5]',
      ].join("\n"),
      refs: {
        e1: {
          role: "button",
          name: "Inert background",
          hidden: false,
          inert: true,
        },
        e2: { role: "dialog", name: "Outer", visible: true },
        e3: { role: "button", name: "Outer action", visible: true },
        e4: { role: "alertdialog", name: "Inner", visible: true },
        e5: { role: "button", name: "Inner action", visible: true },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const activePayload = {
    success: true,
    data: {
      snapshot: [
        '- alertdialog "Inner" [ref=e4]',
        '  - button "Inner action" [ref=e5]',
      ].join("\n"),
      refs: payload.data.refs,
    },
  };
  const activeRaw = { stdout: JSON.stringify(activePayload), result: activePayload };
  const normalized = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: true,
    max_elements: 10,
  }, undefined, activeRaw);

  assert.deepEqual(normalized.page_map.active_surface, {
    role: "alertdialog",
    name: "Inner",
  });
  assert.equal(normalized.page_map.elements[0].label, "Inner action");
  assert.equal(
    normalized.page_map.elements.some((element) => element.label === "Inert background"),
    false,
  );
});

test("a merely visible non-modal dialog is never labeled active or prioritized", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- main "Primary"',
        '  - button "Primary action" [ref=e1]',
        '- dialog "Persistent help" [ref=e2]',
        '  - button "Help action" [ref=e3]',
      ].join("\n"),
      refs: {
        e1: { role: "button", name: "Primary action", visible: true },
        e2: {
          role: "dialog",
          name: "Persistent help",
          visible: true,
          modal: false,
          ariaModal: false,
        },
        e3: { role: "button", name: "Help action", visible: true },
      },
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const normalized = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: true,
    max_elements: 1,
  });

  assert.equal(Object.hasOwn(normalized.page_map, "active_surface"), false);
  assert.equal(normalized.page_map.elements[0].label, "Primary action");
});

test("an exact modal ref wins over a non-modal dialog with the same accessible name", () => {
  const payload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- dialog "Confirm" [ref=m1]',
        '  - button "Modal action" [ref=e1]',
        '- dialog "Confirm" [ref=n1]',
        '  - button "Nonmodal action" [ref=e2]',
      ].join("\n"),
      refs: {
        m1: { role: "dialog", name: "Confirm", visible: true },
        e1: { role: "button", name: "Modal action", visible: true },
        n1: { role: "dialog", name: "Confirm", visible: true },
        e2: { role: "button", name: "Nonmodal action", visible: true },
      },
    },
  };
  const activePayload = {
    success: true,
    data: {
      snapshot: [
        '- dialog "Confirm" [ref=m1]',
        '  - button "Modal action" [ref=e1]',
      ].join("\n"),
      refs: payload.data.refs,
    },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const activeRaw = { stdout: JSON.stringify(activePayload), result: activePayload };
  const normalized = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: true,
    max_elements: 1,
  }, undefined, activeRaw);

  assert.deepEqual(normalized.page_map.active_surface, {
    role: "dialog",
    name: "Confirm",
  });
  assert.equal(normalized.page_map.elements[0].label, "Modal action");
});

test("ambiguous modal names without a stable ref fail closed", () => {
  const payload = {
    success: true,
    data: {
      snapshot: [
        '- dialog "Confirm" [ref=m1]',
        '  - button "First action" [ref=e1]',
        '- dialog "Confirm" [ref=n1]',
        '  - button "Second action" [ref=e2]',
      ].join("\n"),
      refs: {
        m1: { role: "dialog", name: "Confirm", visible: true },
        e1: { role: "button", name: "First action", visible: true },
        n1: { role: "dialog", name: "Confirm", visible: true },
        e2: { role: "button", name: "Second action", visible: true },
      },
    },
  };
  const activePayload = {
    success: true,
    data: { snapshot: '- dialog "Confirm"', refs: {} },
  };
  const raw = { stdout: JSON.stringify(payload), result: payload };
  const activeRaw = { stdout: JSON.stringify(activePayload), result: activePayload };
  const normalized = normalizePageMap(raw, raw, { current_url: null }, {
    scope: "viewport",
    include_bounds: false,
    include_selectors: true,
    max_elements: 1,
  }, undefined, activeRaw);

  assert.equal(Object.hasOwn(normalized.page_map, "active_surface"), false);
  assert.equal(normalized.page_map.elements[0].label, "First action");
});

test("action observation uses an unbounded-depth full snapshot command", () => {
  assert.equal(
    ACTION_OBSERVATION_SNAPSHOT_COMMAND,
    "agent-browser --json snapshot --urls",
  );
  assert.doesNotMatch(ACTION_OBSERVATION_SNAPSHOT_COMMAND, /(?:^|\s)-d(?:\s|$)/);
});

test("public page maps use a complete source and active surfaces require a modal probe", () => {
  assert.equal(PAGE_MAP_SNAPSHOT_COMMAND, "agent-browser --json snapshot --urls");
  assert.doesNotMatch(PAGE_MAP_SNAPSHOT_COMMAND, /(?:^|\s)-d(?:\s|$)/);
  assert.match(ACTIVE_SURFACE_SNAPSHOT_COMMAND, /:modal/);
  assert.match(ACTIVE_SURFACE_SNAPSHOT_COMMAND, /\[aria-modal=\"true\"\]/);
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

  const scopedPayload = {
    success: true,
    data: {
      origin: "https://example.test/",
      snapshot: [
        '- region "Release 22.14.0"',
        '  - heading "Commits" [level=3, ref=h1]',
        '    - StaticText "Commits"',
        '  - link "Compare" [ref=l1]',
        '    - StaticText " Compare "',
        '  - StaticText "Compare"',
        '  - list',
        '    - listitem',
        '      - StaticText "crypto"',
        '      - StaticText ": first commit"',
        '    - listitem',
        '      - StaticText "crypto"',
        '      - StaticText ": second commit"',
        '      - StaticText "Release 22.14.0"',
      ].join("\n"),
      refs: {},
    },
  };
  const scopedRaw = { stdout: JSON.stringify(scopedPayload), result: scopedPayload };
  const scopedMap = normalizePageMap(scopedRaw, scopedRaw, session, {
    scope: "viewport",
    within: { role: "region", name: "Release 22.14.0", exact: true, occurrence: 1 },
    include_bounds: false,
    include_selectors: false,
    max_elements: 100,
  });
  assert.equal(scopedMap.ok, true);
  assert.equal(
    scopedMap.page_map.content.filter((item) => item.text === "crypto").length,
    2,
    "within-scoped reads preserve repeated leaf labels",
  );
  assert.deepEqual(
    scopedMap.page_map.content.filter((item) => ["Commits", "Compare"].includes(item.text)).map((item) => item.role),
    ["heading", "link", "statictext"],
    "a heading or link doesn't repeat its own words, and a separate text with the same words stays",
  );
  assert.equal(
    scopedMap.page_map.content.filter((item) => item.text === "Release 22.14.0").length,
    2,
    "text that matches the name of the region around it stays",
  );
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
