import assert from "node:assert/strict";
import test from "node:test";

import {
  bindParameterizedRecipe,
  createRecipeToolDefinition,
  deriveParameterizedRecipe,
  enumerateEligibleRecipeSlots,
  serializeRecipeInput,
} from "../../src/recipes/parameterization.mjs";
import {
  computeRecipeDigest,
  validateRecipe,
} from "../../src/recipes/schema.mjs";

function literalRecipe(url = "https://golf.example/courses/pine-hills/tee-times?date=2026-08-01&players=4") {
  const value = {
    schema_version: 2,
    recipe_id: "golf-availability",
    recipe_version: 1,
    source_capture_id: "bcp_capture1",
    input_schema: {
      type: "object",
      properties: {
        profile_key: {
          type: "string",
          title: "Browser profile",
          description: "Saved session to use for the golf portal.",
        },
      },
      required: ["profile_key"],
      additionalProperties: false,
    },
    session: { profile_key_input: "profile_key" },
    entry_guards: [],
    nodes: [
      {
        id: "open_slots",
        kind: "navigate",
        url: { literal: url },
        proof: { kind: "url_contains", text: "/tee-times" },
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
          min_items: 0,
          max_items: 100,
          unique_by: ["name"],
        },
      },
    ],
    output_contract: {
      schema_id: "golf-slots",
      schema_version: 1,
      json_schema: {
        type: "object",
        properties: {
          slots: {
            type: "array",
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
  };
  value.digest = computeRecipeDigest(value);
  return value;
}

function deriveSpec(slots, overrides = {}) {
  const byLocation = new Map(slots.map((slot) => [
    `${slot.component}:${slot.name ?? slot.index}`,
    slot,
  ]));
  return {
    tool: {
      name: "golf_availability",
      title: "Golf availability",
      description: "Collect available tee times for one course and day.",
    },
    bindings: [
      {
        slot_id: byLocation.get("path:1").slot_id,
        codec: "slug_v1",
        input: {
          name: "course_id",
          title: "Course",
          description: "Course identifier from the booking portal.",
          schema: { type: "string", minLength: 1, maxLength: 64 },
        },
      },
      {
        slot_id: byLocation.get("query:date").slot_id,
        codec: "component_text_v1",
        input: {
          name: "play_date",
          title: "Play date",
          description: "Calendar date to check.",
          schema: { type: "string", minLength: 10, maxLength: 10 },
        },
      },
      {
        slot_id: byLocation.get("query:players").slot_id,
        codec: "uint_decimal_v1",
        input: {
          name: "players",
          title: "Players",
          description: "Number of players.",
          schema: { type: "integer", enum: [1, 2, 3, 4] },
        },
      },
    ],
    ...overrides,
  };
}

test("closed Recipe codecs canonicalize values and reject delimiter/control injection", () => {
  assert.equal(serializeRecipeInput("component_text_v1", "cafe\u0301"), "café");
  assert.equal(serializeRecipeInput("uint_decimal_v1", 4), "4");
  assert.equal(serializeRecipeInput("slug_v1", "pine-hills_2"), "pine-hills_2");

  assert.throws(
    () => serializeRecipeInput("component_text_v1", "line\nbreak"),
    /control/i,
  );
  assert.throws(
    () => serializeRecipeInput("uint_decimal_v1", "4"),
    /integer/i,
  );
  assert.throws(
    () => serializeRecipeInput("slug_v1", "../admin?delete=true"),
    /slug/i,
  );
  assert.throws(
    () => serializeRecipeInput("caller_javascript", "anything"),
    /codec/i,
  );
});

test("eligible slots are stable and disclose structure without captured values", () => {
  const source = literalRecipe();
  const first = enumerateEligibleRecipeSlots(source);
  const second = enumerateEligibleRecipeSlots(source);

  assert.deepEqual(second, first);
  assert.ok(first.some((slot) => (
    slot.component === "path" &&
    slot.index === 1 &&
    slot.allowed_codecs.includes("slug_v1")
  )));
  assert.ok(first.some((slot) => slot.component === "query" && slot.name === "date"));
  assert.ok(first.some((slot) => slot.component === "query" && slot.name === "players"));
  assert.doesNotMatch(JSON.stringify(first), /pine-hills|2026-08-01|\"4\"/);
  assert.ok(first.every((slot) => /^rsl_[a-f0-9]{24}$/.test(slot.slot_id)));
});

test("fragment-query slots are structured while duplicate query names are ineligible", () => {
  const fragmentSource = literalRecipe(
    "https://golf.example/search#date=2026-08-01",
  );
  const fragment = enumerateEligibleRecipeSlots(fragmentSource);
  assert.ok(fragment.some((slot) => (
    slot.component === "fragment_query" && slot.name === "date"
  )));
  const fragmentDate = fragment.find((slot) => (
    slot.component === "fragment_query" && slot.name === "date"
  ));
  const fragmentDraft = deriveParameterizedRecipe({
    source: fragmentSource,
    spec: {
      tool: {
        name: "fragment_search",
        title: "Fragment search",
        description: "Collect one structured fragment search.",
      },
      bindings: [{
        slot_id: fragmentDate.slot_id,
        codec: "component_text_v1",
        input: {
          name: "play_date",
          title: "Play date",
          description: "Calendar date to check.",
          schema: { type: "string", minLength: 10, maxLength: 10 },
        },
      }],
    },
  });
  const fragmentRecipe = {
    ...fragmentDraft,
    recipe_version: 2,
    digest: "sha256:placeholder",
  };
  fragmentRecipe.digest = computeRecipeDigest(fragmentRecipe);
  assert.equal(
    bindParameterizedRecipe(fragmentRecipe, {
      profile_key: "account",
      play_date: "2026-08-08",
    }).urls.open_slots,
    "https://golf.example/search#date=2026-08-08",
  );

  const duplicate = enumerateEligibleRecipeSlots(literalRecipe(
    "https://golf.example/search?date=2026-08-01&date=2026-08-02",
  ));
  assert.equal(
    duplicate.some((slot) => slot.component === "query" && slot.name === "date"),
    false,
  );
});

test("derivation creates immutable Recipe v3 semantics and structured URLs", () => {
  const source = literalRecipe();
  const slots = enumerateEligibleRecipeSlots(source);
  const derived = deriveParameterizedRecipe({
    source,
    spec: deriveSpec(slots),
  });

  assert.equal(derived.schema_version, 3);
  assert.deepEqual(derived.derived_from, {
    recipe_version: source.recipe_version,
    recipe_digest: source.digest,
  });
  assert.deepEqual(derived.network_policy, {
    mode: "recipe_hosts_v1",
    allowed_hosts: ["golf.example"],
    allow_private_networks: false,
  });
  assert.equal(derived.recipe_version, undefined);
  assert.equal(derived.digest, undefined);
  assert.equal(derived.nodes[0].url.origin, "https://golf.example");
  assert.deepEqual(derived.nodes[0].url.path[1], {
    input: "course_id",
    codec: "slug_v1",
    slot_id: slots.find((slot) => (
      slot.component === "path" && slot.index === 1
    )).slot_id,
  });
  assert.deepEqual(derived.nodes[0].proof, {
    kind: "url_matches_declared",
    ignore_query_order: true,
  });
  assert.doesNotMatch(JSON.stringify(derived), /pine-hills|2026-08-01/);

  const persisted = {
    ...derived,
    recipe_version: 2,
    digest: "sha256:placeholder",
  };
  persisted.digest = computeRecipeDigest(persisted);
  assert.equal(validateRecipe(persisted).ok, true);
});

test("derivation can explicitly allow fixed page resource hosts without changing navigation", () => {
  const source = literalRecipe();
  const derived = deriveParameterizedRecipe({
    source,
    spec: deriveSpec(enumerateEligibleRecipeSlots(source), {
      network_policy: {
        resource_hosts: ["api.golf.example", "static.golf.example"],
      },
    }),
  });

  assert.deepEqual(derived.network_policy, {
    mode: "recipe_hosts_v1",
    allowed_hosts: [
      "api.golf.example",
      "golf.example",
      "static.golf.example",
    ],
    allow_private_networks: false,
  });
  const persisted = {
    ...derived,
    recipe_version: 2,
    digest: "sha256:placeholder",
  };
  persisted.digest = computeRecipeDigest(persisted);
  assert.equal(validateRecipe(persisted).ok, true);
  assert.throws(
    () => deriveParameterizedRecipe({
      source,
      spec: deriveSpec(enumerateEligibleRecipeSlots(source), {
        network_policy: { resource_hosts: ["*.golf.example"] },
      }),
    }),
    /host/i,
  );
});

test("derivation is explicit, closed, and cannot parameterize structural fields", () => {
  const source = literalRecipe();
  const slots = enumerateEligibleRecipeSlots(source);
  const spec = deriveSpec(slots);

  assert.throws(
    () => deriveParameterizedRecipe({
      source,
      spec: { ...spec, unexpected: true },
    }),
    /unknown|closed/i,
  );
  assert.throws(
    () => deriveParameterizedRecipe({
      source,
      spec: {
        ...spec,
        bindings: [{
          ...spec.bindings[0],
          slot_id: "rsl_000000000000000000000000",
        }],
      },
    }),
    /eligible/i,
  );
  assert.throws(
    () => deriveParameterizedRecipe({
      source,
      spec: {
        ...spec,
        bindings: [{
          ...spec.bindings[0],
          input: {
            ...spec.bindings[0].input,
            schema: { type: "string", pattern: ".*" },
          },
        }],
      },
    }),
    /schema|keyword|pattern/i,
  );
});

test("binding validates every input before assembling fixed-origin URLs", () => {
  const source = literalRecipe();
  const derived = deriveParameterizedRecipe({
    source,
    spec: deriveSpec(enumerateEligibleRecipeSlots(source)),
  });
  const recipe = {
    ...derived,
    recipe_version: 2,
    digest: "sha256:placeholder",
  };
  recipe.digest = computeRecipeDigest(recipe);

  const bound = bindParameterizedRecipe(recipe, {
    profile_key: "account-a",
    course_id: "ocean-view",
    play_date: "2026-08-08",
    players: 2,
  });

  assert.equal(
    bound.urls.open_slots,
    "https://golf.example/courses/ocean-view/tee-times?date=2026-08-08&players=2",
  );
  assert.deepEqual(bound.commitment_values.map(({ input_name, canonical }) => ({
    input_name,
    canonical,
  })).sort((left, right) => left.input_name.localeCompare(right.input_name)), [
    { input_name: "course_id", canonical: "ocean-view" },
    { input_name: "play_date", canonical: "2026-08-08" },
    { input_name: "players", canonical: "2" },
  ]);
  assert.ok(bound.sensitive_values.includes("2026-08-08"));
  assert.equal(new URL(bound.urls.open_slots).host, "golf.example");

  assert.throws(
    () => bindParameterizedRecipe(recipe, {
      profile_key: "account-a",
      course_id: "../admin",
      play_date: "2026-08-08",
      players: 2,
    }),
    /slug/i,
  );
});

test("persisted Recipe v3 enforces binding semantics independently of derivation", () => {
  const source = literalRecipe();
  const derived = deriveParameterizedRecipe({
    source,
    spec: deriveSpec(enumerateEligibleRecipeSlots(source)),
  });
  const recipe = {
    ...derived,
    recipe_version: 2,
    digest: "sha256:placeholder",
  };
  recipe.digest = computeRecipeDigest(recipe);

  const wrongType = structuredClone(recipe);
  wrongType.input_schema.properties.players.type = "string";
  wrongType.digest = computeRecipeDigest(wrongType);
  assert.ok(validateRecipe(wrongType).errors.some(
    (error) => error.code === "invalid_input_codec",
  ));

  const duplicateSlot = structuredClone(recipe);
  duplicateSlot.nodes[0].url.query[1].value.slot_id =
    duplicateSlot.nodes[0].url.query[0].value.slot_id;
  duplicateSlot.digest = computeRecipeDigest(duplicateSlot);
  assert.ok(validateRecipe(duplicateSlot).errors.some(
    (error) => error.code === "duplicate_slot_id",
  ));

  const missingSemantics = structuredClone(recipe);
  delete missingSemantics.input_schema.properties.play_date.description;
  missingSemantics.digest = computeRecipeDigest(missingSemantics);
  assert.ok(validateRecipe(missingSemantics).errors.some(
    (error) => error.code === "missing_input_semantics",
  ));
});

test("generated tool definitions are transport-neutral and contain no captured values", () => {
  const source = literalRecipe();
  const derived = deriveParameterizedRecipe({
    source,
    spec: deriveSpec(enumerateEligibleRecipeSlots(source)),
  });
  const recipe = {
    ...derived,
    recipe_version: 2,
    digest: "sha256:placeholder",
  };
  recipe.digest = computeRecipeDigest(recipe);

  const tool = createRecipeToolDefinition(recipe);
  assert.deepEqual(Object.keys(tool), [
    "schema_version",
    "name",
    "title",
    "description",
    "input_schema",
    "output_schema",
    "recipe",
  ]);
  assert.equal(tool.name, "golf_availability");
  assert.equal(tool.input_schema.properties.play_date.title, "Play date");
  assert.deepEqual(tool.recipe, {
    id: recipe.recipe_id,
    version: recipe.recipe_version,
    digest: recipe.digest,
  });
  assert.doesNotMatch(JSON.stringify(tool), /pine-hills|2026-08-01/);
  assert.equal(Object.isFrozen(tool), true);
});
