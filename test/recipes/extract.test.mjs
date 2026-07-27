import assert from "node:assert/strict";
import test from "node:test";

import { extractPageMap } from "../../src/recipes/extract.mjs";

function node(overrides = {}) {
  return {
    id: "collect_slots",
    kind: "extract_page_map",
    collection: "elements",
    match: { role: "link", name_prefix: "Tee time " },
    project: ["role", "name", "text"],
    output_path: "slots",
    proof: {
      require_untruncated: true,
      min_items: 1,
      max_items: 3,
      unique_by: ["name"],
    },
    ...overrides,
  };
}

function pageMap(overrides = {}) {
  return {
    content_complete: true,
    enumeration_complete: true,
    content_truncated: false,
    truncated: false,
    elements: [
      {
        ref: "e1",
        role: "link",
        label: "Tee time 07:30",
        text: "$29",
        selectors: ["a.secret-selector"],
        value: "must-not-leak",
      },
      {
        ref: "e2",
        role: "link",
        label: "Tee time 08:00",
        text: "$39",
      },
      { ref: "e3", role: "button", label: "Tee time 09:00", text: "$49" },
    ],
    content: [
      { ref: "c1", role: "heading", text: "Available tee times", visible: true },
    ],
    ...overrides,
  };
}

test("extractPageMap filters, projects safe fields, and emits deterministic proofs", () => {
  const result = extractPageMap({ node: node(), page_map: pageMap() });

  assert.equal(result.ok, true);
  assert.deepEqual(result.output, {
    slots: [
      { role: "link", name: "Tee time 07:30", text: "$29" },
      { role: "link", name: "Tee time 08:00", text: "$39" },
    ],
  });
  assert.deepEqual(
    result.proofs.map(({ kind, ok }) => ({ kind, ok })),
    [
      { kind: "page_map_complete", ok: true },
      { kind: "cardinality", ok: true },
      { kind: "uniqueness", ok: true },
    ],
  );
  assert.doesNotMatch(JSON.stringify(result), /secret-selector|must-not-leak|e1/);
});

test("extractPageMap supports exact, prefix, and contains matching on content", () => {
  const contentNode = node({
    collection: "content",
    match: { role: "heading", text_contains: "tee times" },
    project: ["role", "text"],
    output_path: "headings",
    proof: {
      require_untruncated: true,
      min_items: 1,
      max_items: 1,
      unique_by: ["text"],
    },
  });

  const result = extractPageMap({ node: contentNode, page_map: pageMap() });
  assert.equal(result.ok, true);
  assert.deepEqual(result.output, {
    headings: [{ role: "heading", text: "Available tee times" }],
  });
});

test("matching is case-sensitive after whitespace normalization", () => {
  const spaced = pageMap({
    elements: [
      { role: " link ", label: "  Tee   time 07:30  ", text: "$29" },
    ],
  });
  const normalized = extractPageMap({ node: node(), page_map: spaced });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.output.slots.length, 1);

  const wrongCase = extractPageMap({
    node: node({ match: { role: "link", name_prefix: "tee time " } }),
    page_map: spaced,
  });
  assert.equal(wrongCase.ok, false);
  assert.equal(wrongCase.failure.code, "cardinality_mismatch");
});

test("extractPageMap fails closed on incomplete observations", () => {
  for (const incomplete of [
    pageMap({ content_complete: false }),
    pageMap({ enumeration_complete: false }),
    pageMap({ truncated: true }),
  ]) {
    const result = extractPageMap({ node: node(), page_map: incomplete });
    assert.equal(result.ok, false);
    assert.equal(result.output, null);
    assert.equal(result.failure.code, "incomplete_observation");
    assert.equal(result.proofs.at(-1).kind, "page_map_complete");
    assert.equal(result.proofs.at(-1).ok, false);
  }
});

test("extractPageMap enforces cardinality without truncating matches", () => {
  const result = extractPageMap({
    node: node({ proof: { ...node().proof, max_items: 1 } }),
    page_map: pageMap(),
  });

  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.code, "cardinality_mismatch");
  assert.deepEqual(result.failure.details, { observed_items: 2, min_items: 1, max_items: 1 });
});

test("extractPageMap enforces composite uniqueness", () => {
  const duplicate = pageMap({
    elements: [
      { role: "link", label: "Tee time 07:30", text: "$29" },
      { role: "link", label: "Tee time 07:30", text: "$39" },
    ],
  });
  const result = extractPageMap({ node: node(), page_map: duplicate });

  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.code, "uniqueness_mismatch");
  assert.deepEqual(result.failure.details, {
    unique_by: ["name"],
    duplicate_index: 1,
  });
});

test("extraction cannot waive observation completeness", () => {
  const relaxed = node({
    proof: {
      require_untruncated: false,
      min_items: 1,
      max_items: 3,
      unique_by: ["name"],
    },
  });
  const result = extractPageMap({
    node: relaxed,
    page_map: pageMap({ content_complete: false, enumeration_complete: false }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.failure.code, "invalid_extraction");
});

test("extractPageMap rejects hostile maps without invoking accessors", () => {
  let invoked = false;
  const hostile = pageMap();
  Object.defineProperty(hostile.elements[0], "label", {
    enumerable: true,
    get() {
      invoked = true;
      return "Tee time 07:30";
    },
  });

  const result = extractPageMap({ node: node(), page_map: hostile });
  assert.equal(result.ok, false);
  assert.equal(result.failure.code, "invalid_page_map");
  assert.equal(invoked, false);
});

test("extractPageMap validates its extraction node before reading the page", () => {
  const result = extractPageMap({
    node: {
      ...node(),
      project: ["name", "value"],
    },
    page_map: pageMap(),
  });

  assert.equal(result.ok, false);
  assert.equal(result.failure.code, "invalid_extraction");
});
