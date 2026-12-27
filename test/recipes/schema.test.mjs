import assert from "node:assert/strict";
import test from "node:test";

import {
  assertValidRecipe,
  computeRecipeDigest,
  validateJsonSchema,
  validatePromotionInput,
  validateRecipe,
} from "../../src/recipes/schema.mjs";

function recipe(overrides = {}) {
  const value = {
    schema_version: 1,
    recipe_id: "golf-friday-availability",
    recipe_version: 1,
    digest: "sha256:placeholder",
    source_capture_id: "bcp_0123456789abcdef",
    input_schema: {
      type: "object",
      properties: {
        profile_key: { type: "string" },
      },
      additionalProperties: false,
    },
    session: { profile_key_input: "profile_key" },
    nodes: [
      {
        id: "open_source",
        kind: "navigate",
        url: { literal: "https://example.test/golf" },
        proof: { kind: "url_contains", text: "/golf" },
      },
      {
        id: "open_friday",
        kind: "follow_link",
        target: {
          role: "link",
          name: "Friday tee times",
          exact: true,
        },
        proof: { kind: "url_changed" },
      },
      {
        id: "collect_slots",
        kind: "extract_page_map",
        collection: "elements",
        match: { role: "link", name_prefix: "Tee time " },
        project: ["name"],
        output_path: "slots",
        proof: {
          require_untruncated: true,
          min_items: 1,
          max_items: 100,
          unique_by: ["name"],
        },
      },
    ],
    output_contract: {
      schema_id: "golf-availability",
      schema_version: 1,
      json_schema: {
        type: "object",
        properties: {
          slots: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
              additionalProperties: false,
            },
          },
        },
        required: ["slots"],
        additionalProperties: false,
      },
    },
    ...overrides,
  };
  value.digest = computeRecipeDigest(value);
  return value;
}

test("validateRecipe accepts and copies a closed three-node Recipe", () => {
  const source = recipe();
  const validated = validateRecipe(source);

  assert.equal(validated.ok, true);
  assert.deepEqual(validated.value, source);
  assert.notEqual(validated.value, source);
  assert.notEqual(validated.value.nodes, source.nodes);
});

test("computeRecipeDigest is canonical and excludes only the top-level digest", () => {
  const source = recipe();
  const reordered = Object.fromEntries(
    Object.entries(JSON.parse(JSON.stringify(source))).reverse(),
  );
  reordered.digest = "sha256:different";

  assert.equal(computeRecipeDigest(source), computeRecipeDigest(reordered));

  reordered.nodes[0].proof.text = "/different";
  assert.notEqual(computeRecipeDigest(source), computeRecipeDigest(reordered));
});

test("validateRecipe rejects unknown fields, unknown node kinds, duplicate IDs and outputs", () => {
  const withUnknown = recipe({ unexpected: true });
  const unknown = validateRecipe(withUnknown);
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((error) => error.code === "unknown_field"));

  const withUnknownNode = recipe();
  withUnknownNode.nodes[0] = { id: "script", kind: "javascript", source: "1 + 1" };
  withUnknownNode.digest = computeRecipeDigest(withUnknownNode);
  const node = validateRecipe(withUnknownNode);
  assert.equal(node.ok, false);
  assert.ok(node.errors.some((error) => error.code === "unsupported_node_kind"));

  const withDuplicates = recipe();
  withDuplicates.nodes.push({
    ...withDuplicates.nodes[2],
    id: withDuplicates.nodes[1].id,
  });
  withDuplicates.digest = computeRecipeDigest(withDuplicates);
  const duplicate = validateRecipe(withDuplicates);
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((error) => error.code === "duplicate_node_id"));
  assert.ok(duplicate.errors.some((error) => error.code === "duplicate_output_path"));
});

test("validateRecipe enforces safe persisted URL literals", () => {
  for (const url of [
    "file:///tmp/private",
    // Synthetic URL used to verify credential handling.
    // secretlint-disable-next-line @secretlint/secretlint-rule-basicauth
    "https://user:pass@example.test/golf",
    "https://example.test/golf?token=secret",
    "https://example.test/golf?value=secret",
  ]) {
    const source = recipe();
    source.nodes[0].url = { literal: url };
    source.digest = computeRecipeDigest(source);
    const result = validateRecipe(source);
    assert.equal(result.ok, false, url);
    assert.ok(result.errors.some((error) => error.code === "unsafe_url"), url);
  }

  const source = recipe();
  source.nodes[0].url = { literal: "https://example.test/golf?day=friday" };
  source.digest = computeRecipeDigest(source);
  assert.equal(validateRecipe(source).ok, true);
});

test("validateRecipe limits runtime inputs to the profile seam and bounds extraction", () => {
  const dynamicUrl = recipe();
  dynamicUrl.nodes[0].url = { input: "source_url" };
  dynamicUrl.digest = computeRecipeDigest(dynamicUrl);
  assert.ok(
    validateRecipe(dynamicUrl).errors.some(
      (error) => error.code === "invalid_url_binding",
    ),
  );

  const missingInput = recipe();
  missingInput.session.profile_key_input = "missing";
  missingInput.digest = computeRecipeDigest(missingInput);
  assert.ok(
    validateRecipe(missingInput).errors.some((error) => error.code === "unknown_input"),
  );

  const unbounded = recipe();
  unbounded.nodes[2].proof.max_items = 10_000;
  unbounded.digest = computeRecipeDigest(unbounded);
  assert.ok(
    validateRecipe(unbounded).errors.some((error) => error.code === "invalid_bound"),
  );

  const multiplePredicates = recipe();
  multiplePredicates.nodes[2].match.text_contains = "available";
  multiplePredicates.digest = computeRecipeDigest(multiplePredicates);
  assert.ok(
    validateRecipe(multiplePredicates).errors.some(
      (error) => error.code === "invalid_match",
    ),
  );

  const hiddenUniqueField = recipe();
  hiddenUniqueField.nodes[2].proof.unique_by = ["role"];
  hiddenUniqueField.digest = computeRecipeDigest(hiddenUniqueField);
  assert.ok(
    validateRecipe(hiddenUniqueField).errors.some(
      (error) => error.code === "invalid_unique_by",
    ),
  );
});

test("hostile objects fail without invoking accessors or accepting cycles/prototypes", () => {
  let invoked = false;
  const accessor = recipe();
  Object.defineProperty(accessor, "recipe_id", {
    enumerable: true,
    get() {
      invoked = true;
      return "bad";
    },
  });
  assert.equal(validateRecipe(accessor).ok, false);
  assert.equal(invoked, false);

  const cyclic = recipe();
  cyclic.session.loop = cyclic;
  assert.equal(validateRecipe(cyclic).ok, false);

  const inherited = recipe();
  inherited.nodes[0].proof = Object.create({ kind: "url_contains", text: "/golf" });
  assert.equal(validateRecipe(inherited).ok, false);

  const nonFinite = recipe();
  nonFinite.recipe_version = Number.POSITIVE_INFINITY;
  assert.equal(validateRecipe(nonFinite).ok, false);
});

test("assertValidRecipe throws a bounded TypeError with structured errors", () => {
  const invalid = recipe({ schema_version: 3 });
  invalid.digest = computeRecipeDigest(invalid);

  assert.throws(
    () => assertValidRecipe(invalid),
    (error) => (
      error instanceof TypeError &&
      Array.isArray(error.errors) &&
      error.errors[0].path.startsWith("$")
    ),
  );
});

test("Recipe v2 adds only bounded current-state entry guards while v1 stays immutable", () => {
  const guard = {
    id: "authenticated",
    proof: { kind: "text_visible", text: "My Closet" },
    failure_label: "auth_required",
  };
  const guarded = recipe({
    schema_version: 2,
    entry_guards: [guard],
  });

  assert.equal(validateRecipe(guarded).ok, true);

  const v1WithGuard = recipe({ entry_guards: [guard] });
  assert.ok(
    validateRecipe(v1WithGuard).errors.some((error) => error.code === "unknown_field"),
  );

  const changeRelative = recipe({
    schema_version: 2,
    entry_guards: [{
      ...guard,
      proof: { kind: "page_changed" },
    }],
  });
  assert.ok(
    validateRecipe(changeRelative).errors.some((error) => error.code === "invalid_guard"),
  );

  const inventedMeaning = recipe({
    schema_version: 2,
    entry_guards: [{
      ...guard,
      failure_label: "logged_out",
    }],
  });
  assert.ok(
    validateRecipe(inventedMeaning).errors.some((error) => error.code === "invalid_guard"),
  );
});

test("validateJsonSchema supports the closed v1 subset and rejects unknown schemas", () => {
  const schema = {
    type: "object",
    properties: {
      slots: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            price: { type: "number" },
            holes: { type: "integer", enum: [9, 18] },
            open: { type: "boolean" },
            note: { type: "null" },
          },
          required: ["name", "holes"],
          additionalProperties: false,
        },
      },
    },
    required: ["slots"],
    additionalProperties: false,
  };

  assert.equal(
    validateJsonSchema(schema, {
      slots: [{ name: "07:30", price: 29.5, holes: 18, open: true, note: null }],
    }).ok,
    true,
  );
  assert.equal(
    validateJsonSchema(schema, { slots: [{ name: "07:30", holes: 12 }] }).ok,
    false,
  );
  assert.equal(
    validateJsonSchema(schema, { slots: [{ name: "07:30", holes: 18, extra: 1 }] }).ok,
    false,
  );

  for (const unsupported of [
    { $ref: "https://example.test/schema.json" },
    { type: "string", format: "uri" },
    { type: "string", pattern: "(a+)+$" },
    { type: "number", minimum: 0 },
  ]) {
    const result = validateJsonSchema(unsupported, "value");
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === "unsupported_schema"));
  }
});

test("validatePromotionInput closes extraction declarations and output contracts", () => {
  const result = validatePromotionInput({
    recipe_id: "golf-friday-availability",
    extractions: [
      {
        page_map_sequence: 4,
        collection: "elements",
        match: { role: "link", name_prefix: "Tee time " },
        project: ["name"],
        output_path: "slots",
        proof: {
          require_untruncated: true,
          min_items: 1,
          max_items: 100,
          unique_by: ["name"],
        },
      },
    ],
    output_contract: recipe().output_contract,
  });

  assert.equal(result.ok, true);

  const unknown = validatePromotionInput({
    recipe_id: "golf",
    input_bindings: {},
    extractions: [],
    output_contract: recipe().output_contract,
    action: ["eval", "process.exit()"],
  });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((error) => error.code === "unknown_field"));

  const legacyBinding = validatePromotionInput({
    recipe_id: "golf",
    input_bindings: { source_url: "source_url" },
    extractions: [],
    output_contract: recipe().output_contract,
  });
  assert.equal(legacyBinding.ok, false);
  assert.ok(legacyBinding.errors.some((error) => error.code === "unknown_field"));

  const guarded = validatePromotionInput({
    recipe_id: "golf",
    entry_guards: [{
      id: "authenticated",
      proof: { kind: "text_visible", text: "My Closet" },
      failure_label: "auth_required",
    }],
    extractions: [],
    output_contract: recipe().output_contract,
  });
  assert.equal(guarded.ok, true);
});
