import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import { evaluatePostcondition } from "../../src/core/postconditions.mjs";

test("passes the none postcondition", () => {
  assert.deepEqual(evaluatePostcondition({ kind: "none" }), {
    ok: true,
    kind: "none",
    label: LABEL.TASK_SUCCEEDED,
    message: null,
    details: {},
  });
});

test("evaluates URL postconditions", () => {
  assert.equal(
    evaluatePostcondition(
      { kind: "url_contains", text: "/account" },
      { after: { url: "https://example.com/account/settings" } },
    ).ok,
    true,
  );

  assert.equal(
    evaluatePostcondition(
      { kind: "url_changed" },
      {
        before: { url: "https://example.com/start" },
        after: { url: "https://example.com/done" },
      },
    ).ok,
    true,
  );

  const failed = evaluatePostcondition(
    { kind: "url_contains", text: "/checkout" },
    { after: { url: "https://example.com/account" } },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.label, LABEL.POSTCONDITION_FAILED);
});

test("evaluates text visibility from page text and page map elements", () => {
  assert.equal(
    evaluatePostcondition(
      { kind: "text_visible", text: "Saved" },
      { after: { text: "Your changes were Saved successfully." } },
    ).ok,
    true,
  );

  assert.equal(
    evaluatePostcondition(
      { kind: "text_visible", text: "Checkout" },
      {
        after: {
          page_map: {
            elements: [{ role: "button", label: "Proceed to Checkout" }],
          },
        },
      },
    ).ok,
    true,
  );
});

test("evaluates target visibility and absence from page map elements", () => {
  const after = {
    page_map: {
      elements: [
        { ref: "e1", role: "button", label: "Save changes", visible: true },
        { ref: "e2", role: "button", label: "Delete", visible: false },
      ],
    },
  };

  assert.equal(
    evaluatePostcondition({ kind: "visible", target: 'button "Save"' }, { after }).ok,
    true,
  );
  assert.equal(
    evaluatePostcondition({ kind: "gone", target: "Cancel" }, { after }).ok,
    true,
  );
  assert.equal(
    evaluatePostcondition({ kind: "visible", target: "Delete" }, { after }).ok,
    false,
  );
});

test("visible and gone evaluate display-only page-map content", () => {
  const after = {
    page_map: {
      elements: [],
      content: [
        { role: "heading", text: "Revenue", visible: true },
        { role: "StaticText", text: "$12,345", visible: true },
      ],
    },
  };

  assert.equal(
    evaluatePostcondition({ kind: "visible", target: "$12,345" }, { after }).ok,
    true,
  );
  assert.equal(
    evaluatePostcondition({ kind: "gone", target: "Old total" }, { after }).ok,
    true,
  );
  assert.equal(
    evaluatePostcondition({ kind: "gone", target: "Revenue" }, { after }).ok,
    false,
  );
});

test("evaluates form state postconditions from matched elements", () => {
  const after = {
    page_map: {
      elements: [
        { role: "textbox", label: "Email", value: "person@example.com" },
        { role: "checkbox", label: "Subscribe", checked: true },
      ],
    },
  };

  assert.equal(
    evaluatePostcondition(
      { kind: "value_equals", target: "Email", value: "person@example.com" },
      { after },
    ).ok,
    true,
  );
  assert.equal(
    evaluatePostcondition({ kind: "checked", target: "Subscribe" }, { after }).ok,
    true,
  );
  assert.equal(
    evaluatePostcondition({ kind: "unchecked", target: "Subscribe" }, { after }).ok,
    false,
  );
});

// --- failure facts: details are enriched on FAILURE only --------------------

test("text_visible failure carries the page url and capped observed text", () => {
  const longText = "Sign in to continue. ".repeat(20); // well over 200 chars
  const failed = evaluatePostcondition(
    { kind: "text_visible", text: "Welcome back" },
    { after: { url: "https://app.test/login", text: longText } },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.details.url, "https://app.test/login");
  assert.equal(failed.details.observed_text.length, 200, "observed text capped at 200 chars");
  assert.ok(longText.startsWith(failed.details.observed_text), "observed text is the page's text");
});

test("text_visible failure observed_text excludes form-field values", () => {
  const failed = evaluatePostcondition(
    { kind: "text_visible", text: "Welcome back" },
    {
      after: {
        url: "https://app.test/login",
        page_map: {
          elements: [
            { ref: "e1", role: "textbox", label: "Password", value: "hunter2-P@ssw0rdXyz" },
          ],
        },
      },
    },
  );
  assert.equal(failed.ok, false);
  assert.ok(
    !failed.details.observed_text.includes("hunter2-P@ssw0rdXyz"),
    "a field value must never be laundered into observed_text",
  );
  assert.match(failed.details.observed_text, /Password/, "role/label still observed");
});

test("text_visible still MATCHES against element values (only the snippet excludes them)", () => {
  const passed = evaluatePostcondition(
    { kind: "text_visible", text: "hunter2" },
    { after: { page_map: { elements: [{ role: "textbox", value: "hunter2-P@ssw0rdXyz" }] } } },
  );
  assert.equal(passed.ok, true, "matching semantics unchanged");
});

test("text_visible success details are unchanged (no observed_text)", () => {
  const passed = evaluatePostcondition(
    { kind: "text_visible", text: "Saved" },
    { after: { text: "Saved!" } },
  );
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.details, { text: "Saved" });
});

test("visible failure lists what IS on the page, capped at 10 elements", () => {
  const elements = Array.from({ length: 15 }, (_, i) => ({
    ref: `e${i}`,
    role: "button",
    label: `Button ${i}`,
    visible: true,
  }));
  const failed = evaluatePostcondition(
    { kind: "visible", target: "Missing thing" },
    { after: { page_map: { elements } } },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.details.observed_elements.length, 10, "element list capped at 10");
  assert.deepEqual(failed.details.observed_elements[0], {
    ref: "e0",
    role: "button",
    label: "Button 0",
  });
});

test("visible success details are unchanged (no observed_elements)", () => {
  const passed = evaluatePostcondition(
    { kind: "visible", target: "Save" },
    { after: { page_map: { elements: [{ ref: "e1", label: "Save", visible: true }] } } },
  );
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.details, { target: "Save" });
});

test("gone, checked, and unchecked failures list observed elements", () => {
  const after = {
    page_map: {
      elements: [
        { ref: "e1", role: "button", label: "Delete", visible: true },
        { ref: "e2", role: "checkbox", label: "Subscribe", checked: true },
      ],
    },
  };

  const gone = evaluatePostcondition({ kind: "gone", target: "Delete" }, { after });
  assert.equal(gone.ok, false);
  assert.equal(gone.details.observed_elements.length, 2);

  const unchecked = evaluatePostcondition({ kind: "unchecked", target: "Subscribe" }, { after });
  assert.equal(unchecked.ok, false);
  assert.ok(unchecked.details.observed_elements.some((e) => e.label === "Subscribe"));

  const checked = evaluatePostcondition({ kind: "checked", target: "Missing" }, { after });
  assert.equal(checked.ok, false);
  assert.ok(Array.isArray(checked.details.observed_elements));
});

test("value_equals failure carries the found element's actual value", () => {
  const after = {
    page_map: {
      elements: [{ ref: "e1", role: "textbox", label: "Email", value: "typo@example.com" }],
    },
  };
  const failed = evaluatePostcondition(
    { kind: "value_equals", target: "Email", value: "person@example.com" },
    { after },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.details.observed_value, "typo@example.com");
  assert.equal(failed.details.observed_elements.length, 1);
});

test("value_equals failure with no matching element carries observed_value null", () => {
  const failed = evaluatePostcondition(
    { kind: "value_equals", target: "Missing", value: "x" },
    { after: { page_map: { elements: [] } } },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.details.observed_value, null);
});

test("evaluates page_changed from URL, text, or page map changes", () => {
  assert.equal(
    evaluatePostcondition(
      { kind: "page_changed" },
      { before: { text: "Old" }, after: { text: "New" } },
    ).ok,
    true,
  );

  assert.equal(
    evaluatePostcondition(
      { kind: "page_changed" },
      {
        before: { page_map: { elements: [{ label: "Old" }] } },
        after: { page_map: { elements: [{ label: "Old" }] } },
      },
    ).ok,
    false,
  );
});

test("text_visible cannot pass from the URL or browser-tab title alone", () => {
  const check = { kind: "text_visible", text: "Approved" };
  assert.equal(evaluatePostcondition(check, { after: { url: "https://app.test/Approved", title: "Approved", text: "Pending" } }).ok, false);
});
