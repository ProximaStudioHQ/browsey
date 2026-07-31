import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  deriveParameterizedRecipe,
  enumerateEligibleRecipeSlots,
  getDerivationBaselineValues,
} from "../../src/recipes/parameterization.mjs";
import { computeRecipeDigest } from "../../src/recipes/schema.mjs";
import {
  createFileRecipeStore,
  recipeBaselinePath,
} from "../../src/recipes/store.mjs";

function candidate(id = "golf-friday") {
  return {
    schema_version: 1,
    recipe_id: id,
    source_capture_id: "bcp_capture1",
    input_schema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    session: { profile_key_input: null },
    nodes: [
      {
        id: "open_source",
        kind: "navigate",
        url: { literal: "https://example.test/golf" },
        proof: { kind: "url_contains", text: "/golf" },
      },
    ],
    output_contract: {
      schema_id: "golf",
      schema_version: 1,
      json_schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  };
}

function parameterizedCandidate() {
  const sourceDraft = candidate("golf-daily");
  sourceDraft.schema_version = 2;
  sourceDraft.entry_guards = [];
  sourceDraft.nodes[0].url.literal =
    "https://golf.example/courses/pine-hills/tee-times?date=2026-08-01";
  const source = {
    ...sourceDraft,
    recipe_version: 1,
    digest: "sha256:placeholder",
  };
  source.digest = computeRecipeDigest(source);
  const slots = enumerateEligibleRecipeSlots(source);
  const pathSlot = slots.find((slot) => slot.component === "path" && slot.index === 1);
  const dateSlot = slots.find((slot) => slot.component === "query" && slot.name === "date");
  const draft = deriveParameterizedRecipe({
    source,
    spec: {
      tool: {
        name: "golf_daily",
        title: "Golf availability",
        description: "Collect available tee times for one course and date.",
      },
      bindings: [
        {
          slot_id: pathSlot.slot_id,
          codec: "slug_v1",
          input: {
            name: "course_id",
            title: "Course",
            description: "Course identifier.",
            schema: { type: "string", minLength: 1, maxLength: 64 },
          },
        },
        {
          slot_id: dateSlot.slot_id,
          codec: "component_text_v1",
          input: {
            name: "play_date",
            title: "Play date",
            description: "Calendar date to check.",
            schema: { type: "string", minLength: 10, maxLength: 10 },
          },
        },
      ],
    },
  });
  return {
    draft,
    baseline_values: getDerivationBaselineValues(draft),
  };
}

async function storeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "browsey-recipe-store-"));
  let tick = 0;
  const store = createFileRecipeStore({
    root,
    now: () => new Date(Date.UTC(2026, 6, 27, 0, 0, tick++)),
    idFactory: () => `validation-${tick}`,
  });
  return { root, store };
}

test("candidate versions are immutable and monotonically assigned", async () => {
  const { root, store } = await storeFixture();
  const first = await store.createCandidate(candidate());
  const second = await store.createCandidate(candidate());

  assert.equal(first.recipe_version, 1);
  assert.equal(second.recipe_version, 2);
  assert.match(first.digest, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(first.digest, second.digest);
  assert.equal((await store.inspect("golf-friday", { version: 1 })).lifecycle, "candidate");
  assert.equal((await store.inspect("golf-friday", { version: 2 })).lifecycle, "candidate");

  const persisted = JSON.parse(
    await readFile(path.join(root, "golf-friday", "versions", "1.json"), "utf8"),
  );
  assert.deepEqual(persisted, first);
});

test("concurrent candidate writers receive one immutable version each", async () => {
  const { store } = await storeFixture();
  const created = await Promise.all(
    Array.from({ length: 12 }, () => store.createCandidate(candidate())),
  );

  assert.deepEqual(
    created.map(({ recipe_version: version }) => version).sort((a, b) => a - b),
    Array.from({ length: 12 }, (_, index) => index + 1),
  );
  assert.equal(new Set(created.map(({ digest }) => digest)).size, 12);
});

test("candidate creation recovers the exact orphan left by a registry write failure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "browsey-recipe-orphan-"));
  const injected = new Error("injected registry write failure");
  const failing = createFileRecipeStore({
    root,
    registryWriter: async () => {
      throw injected;
    },
  });

  await assert.rejects(
    failing.createCandidate(candidate()),
    (error) => error === injected,
  );
  const orphanPath = path.join(root, "golf-friday", "versions", "1.json");
  const orphan = JSON.parse(await readFile(orphanPath, "utf8"));

  const recovered = await createFileRecipeStore({ root }).createCandidate(candidate());
  assert.deepEqual(recovered, orphan);
  const inspected = await createFileRecipeStore({ root }).inspect(
    "golf-friday",
    { version: 1 },
  );
  assert.equal(inspected.recipe.digest, orphan.digest);
  assert.equal(inspected.lifecycle, "candidate");
});

test("a different valid orphan is registered without being overwritten", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "browsey-recipe-orphan-"));
  const firstDraft = candidate();
  const first = {
    ...firstDraft,
    recipe_version: 1,
  };
  first.digest = computeRecipeDigest(first);
  const versionDirectory = path.join(root, "golf-friday", "versions");
  await mkdir(versionDirectory, { recursive: true });
  await writeFile(
    path.join(versionDirectory, "1.json"),
    `${JSON.stringify(first, null, 2)}\n`,
    { mode: 0o600 },
  );

  const changed = candidate();
  changed.nodes[0].proof = { kind: "url_contains", text: "/changed" };
  const created = await createFileRecipeStore({ root }).createCandidate(changed);

  assert.equal(created.recipe_version, 2);
  assert.equal(
    (await createFileRecipeStore({ root }).inspect(
      "golf-friday",
      { version: 1 },
    )).recipe.digest,
    first.digest,
  );
});

test("inspect verifies the immutable file against both its own and registry digests", async () => {
  const { root, store } = await storeFixture();
  const original = await store.createCandidate(candidate());
  const versionPath = path.join(root, "golf-friday", "versions", "1.json");
  const tampered = structuredClone(original);
  tampered.nodes[0].proof.text = "/tampered";
  tampered.digest = computeRecipeDigest(tampered);
  await writeFile(versionPath, `${JSON.stringify(tampered, null, 2)}\n`);

  await assert.rejects(
    store.inspect("golf-friday", { version: 1 }),
    /digest does not match the registry/i,
  );
});

test("activation requires a successful validation bound to the exact digest", async () => {
  const { store } = await storeFixture();
  const recipe = await store.createCandidate(candidate());

  await assert.rejects(
    store.activate({
      recipe_id: recipe.recipe_id,
      recipe_version: recipe.recipe_version,
      validation_id: "val_missing",
      expected_active_version: null,
    }),
    /validation/i,
  );

  const failed = await store.recordValidation({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    recipe_digest: recipe.digest,
    active_version_at_validation: null,
    provider: "local",
    receipt: { ok: false, status: "repair_required", run_id: "run_failed" },
  });
  assert.equal(failed.success, false);
  await assert.rejects(
    store.activate({
      recipe_id: recipe.recipe_id,
      recipe_version: recipe.recipe_version,
      validation_id: failed.validation_id,
      expected_active_version: null,
    }),
    /successful validation/i,
  );

  const passed = await store.recordValidation({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    recipe_digest: recipe.digest,
    active_version_at_validation: null,
    provider: "local",
    receipt: { ok: true, status: "acquisition_complete", run_id: "run_passed" },
  });
  const active = await store.activate({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    validation_id: passed.validation_id,
    expected_active_version: null,
  });
  assert.equal(active.active_version, 1);
  assert.equal((await store.inspect(recipe.recipe_id, { version: 1 })).lifecycle, "active");
});

test("Recipe v3 activation requires a successful alternate parameter commitment", async () => {
  const { root, store } = await storeFixture();
  const { draft, baseline_values: baselineValues } = parameterizedCandidate();
  const recipe = await store.createCandidate(draft, {
    baseline_values: baselineValues,
  });

  const baselineFile = JSON.parse(
    await readFile(recipeBaselinePath(root, recipe.recipe_id, recipe.recipe_version), "utf8"),
  );
  assert.match(baselineFile.parameter_commitment, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(baselineFile), /pine-hills|2026-08-01/);

  const same = await store.recordValidation({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    recipe_digest: recipe.digest,
    active_version_at_validation: null,
    provider: "local",
    parameter_values: baselineValues,
    receipt: { ok: true, status: "acquisition_complete", run_id: "run_same" },
  });
  assert.equal(Object.hasOwn(same, "parameter_commitment"), false);
  await assert.rejects(
    store.activate({
      recipe_id: recipe.recipe_id,
      recipe_version: recipe.recipe_version,
      validation_id: same.validation_id,
      expected_active_version: null,
    }),
    /alternate input/i,
  );

  const alternateValues = baselineValues.map((entry) => ({
    ...entry,
    canonical: entry.input_name === "play_date" ? "2026-08-08" : entry.canonical,
  }));
  const alternate = await store.recordValidation({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    recipe_digest: recipe.digest,
    active_version_at_validation: null,
    provider: "steel",
    parameter_values: alternateValues,
    receipt: { ok: true, status: "acquisition_complete", run_id: "run_alternate" },
  });
  await store.activate({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    validation_id: alternate.validation_id,
    expected_active_version: null,
  });
  assert.equal(
    (await store.inspect(recipe.recipe_id, { version: recipe.recipe_version })).lifecycle,
    "active",
  );

  const persistedValidation = JSON.parse(
    await readFile(
      path.join(root, recipe.recipe_id, "validations", `${alternate.validation_id}.json`),
      "utf8",
    ),
  );
  assert.match(persistedValidation.parameter_commitment, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(
    JSON.stringify(persistedValidation),
    /pine-hills|2026-08-01|2026-08-08/,
  );
});

test("Recipe v3 candidate creation fails closed without private baseline values", async () => {
  const { store } = await storeFixture();
  const { draft } = parameterizedCandidate();

  await assert.rejects(
    store.createCandidate(draft),
    /baseline/i,
  );
});

test("activation supersedes atomically and stale expected versions fail", async () => {
  const { store } = await storeFixture();
  const v1 = await store.createCandidate(candidate());
  const v2 = await store.createCandidate(candidate());
  const validate = async (recipe) => store.recordValidation({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    recipe_digest: recipe.digest,
    active_version_at_validation: recipe.recipe_version === 1 ? null : 1,
    provider: "local",
    receipt: { ok: true, status: "acquisition_complete", run_id: `run_${recipe.recipe_version}` },
  });
  const one = await validate(v1);

  await store.activate({
    recipe_id: v1.recipe_id,
    recipe_version: 1,
    validation_id: one.validation_id,
    expected_active_version: null,
  });
  await assert.rejects(
    store.activate({
      recipe_id: v2.recipe_id,
      recipe_version: 2,
      validation_id: "val_missing",
      expected_active_version: null,
    }),
    /active version changed/i,
  );
  const two = await validate(v2);
  await store.activate({
    recipe_id: v2.recipe_id,
    recipe_version: 2,
    validation_id: two.validation_id,
    expected_active_version: 1,
  });

  assert.equal((await store.inspect(v1.recipe_id, { version: 1 })).lifecycle, "superseded");
  assert.equal((await store.inspect(v2.recipe_id, { version: 2 })).lifecycle, "active");
});

test("validation persists the active-version snapshot supplied at replay start", async () => {
  const { store } = await storeFixture();
  const v1 = await store.createCandidate(candidate());
  const v2 = await store.createCandidate(candidate());
  const v1Pass = await store.recordValidation({
    recipe_id: v1.recipe_id,
    recipe_version: v1.recipe_version,
    recipe_digest: v1.digest,
    active_version_at_validation: null,
    provider: "local",
    receipt: { ok: true, status: "acquisition_complete", run_id: "run_v1" },
  });
  await store.activate({
    recipe_id: v1.recipe_id,
    recipe_version: v1.recipe_version,
    validation_id: v1Pass.validation_id,
    expected_active_version: null,
  });

  const stale = await store.recordValidation({
    recipe_id: v2.recipe_id,
    recipe_version: v2.recipe_version,
    recipe_digest: v2.digest,
    active_version_at_validation: null,
    provider: "local",
    receipt: { ok: true, status: "acquisition_complete", run_id: "run_v2" },
  });
  assert.equal(stale.active_version_at_validation, null);
  await assert.rejects(
    store.activate({
      recipe_id: v2.recipe_id,
      recipe_version: v2.recipe_version,
      validation_id: stale.validation_id,
      expected_active_version: 1,
    }),
    /stale for the current active version/i,
  );
});

test("rollback requires fresh validation and retirement preserves artifacts", async () => {
  const { store } = await storeFixture();
  const v1 = await store.createCandidate(candidate());
  const v2 = await store.createCandidate(candidate());
  const validation = async (recipe, suffix) => store.recordValidation({
    recipe_id: recipe.recipe_id,
    recipe_version: recipe.recipe_version,
    recipe_digest: recipe.digest,
    active_version_at_validation:
      suffix === "v1-old" ? null : suffix === "v2" ? 1 : 2,
    provider: "local",
    receipt: { ok: true, status: "acquisition_complete", run_id: `run_${suffix}` },
  });

  const v1Old = await validation(v1, "v1-old");
  await store.activate({
    recipe_id: v1.recipe_id,
    recipe_version: 1,
    validation_id: v1Old.validation_id,
    expected_active_version: null,
  });
  const v2Pass = await validation(v2, "v2");
  await store.activate({
    recipe_id: v2.recipe_id,
    recipe_version: 2,
    validation_id: v2Pass.validation_id,
    expected_active_version: 1,
  });

  await assert.rejects(
    store.rollback({
      recipe_id: v1.recipe_id,
      recipe_version: 1,
      validation_id: v1Old.validation_id,
      expected_active_version: 2,
    }),
    /fresh validation/i,
  );
  const v1Fresh = await validation(v1, "v1-fresh");
  await store.rollback({
    recipe_id: v1.recipe_id,
    recipe_version: 1,
    validation_id: v1Fresh.validation_id,
    expected_active_version: 2,
  });
  assert.equal((await store.inspect(v1.recipe_id, { version: 1 })).lifecycle, "active");

  await store.retire({ recipe_id: v1.recipe_id, expected_active_version: 1 });
  assert.equal((await store.inspect(v1.recipe_id, { version: 1 })).lifecycle, "retired");
  await assert.rejects(store.inspect(v1.recipe_id), /no active recipe/i);
  assert.equal((await store.inspect(v1.recipe_id, { version: 2 })).recipe.recipe_version, 2);
});
