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
