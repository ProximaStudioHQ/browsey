import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createFileCaptureStore } from "../../src/capture/store.mjs";
import { createSteelAdapter } from "../../src/providers/steel/index.mjs";
import { createFileRecipeStore } from "../../src/recipes/store.mjs";
import { createRecipeService } from "../../src/recipes/service.mjs";

const RUN_STEEL_LIVE = process.env.BROWSEY_STEEL_E2E === "1";

test(
  "real Steel Recipe v3 validates and replays through the same fixed-host contract",
  {
    skip: RUN_STEEL_LIVE
      ? false
      : "set BROWSEY_STEEL_E2E=1 and STEEL_API_KEY to run live",
  },
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "browsey-recipe-v3-steel-live-"));
    const captureStore = createFileCaptureStore({
      root: path.join(root, "captures"),
    });
    const recipeStore = createFileRecipeStore({
      root: path.join(root, "recipes"),
    });
    const client = createBrowsey({
      adapter: createSteelAdapter({ apiKey: process.env.STEEL_API_KEY }),
      captureStore,
    });
    const service = createRecipeService({ client, captureStore, recipeStore });
    const literal = await recipeStore.createCandidate({
      schema_version: 2,
      recipe_id: "public-probe-steel-live",
      source_capture_id: "bcp_steelparam1",
      input_schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      session: { profile_key_input: null },
      entry_guards: [],
      nodes: [{
        id: "open_probe",
        kind: "navigate",
        url: { literal: "https://example.com/?probe=baseline" },
        proof: { kind: "url_contains", text: "example.com" },
      }],
      output_contract: {
        schema_id: "public-probe",
        schema_version: 1,
        json_schema: {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    });
    const inspected = await service.inspectRecipe({
      recipe_id: literal.recipe_id,
      version: literal.recipe_version,
      eligible_inputs: true,
    });
    const probeSlot = inspected.eligible_inputs.find((slot) => (
      slot.component === "query" && slot.name === "probe"
    ));
    const derived = await service.deriveRecipe({
      recipe_id: literal.recipe_id,
      version: literal.recipe_version,
      spec: {
        tool: {
          name: "public_probe_steel_live",
          title: "Public probe",
          description: "Load one public probe value through Steel.",
        },
        bindings: [{
          slot_id: probeSlot.slot_id,
          codec: "component_text_v1",
          input: {
            name: "probe",
            title: "Probe",
            description: "Public probe value to load.",
            schema: { type: "string", minLength: 2, maxLength: 24 },
          },
        }],
      },
    });
    const validation = await service.validateRecipeVersion({
      recipe_id: literal.recipe_id,
      version: derived.candidate_version,
      inputs: { probe: "alternate" },
    });
    assert.equal(validation.ok, true, JSON.stringify(validation));
    assert.equal(validation.receipt.provider, "steel");
    await service.activateRecipe({
      recipe_id: literal.recipe_id,
      version: derived.candidate_version,
      validation_id: validation.validation_id,
      expected_active_version: null,
    });

    const replay = await service.replayActive({
      recipe_id: literal.recipe_id,
      inputs: { probe: "replay" },
    });
    assert.equal(replay.status, "acquisition_complete", JSON.stringify(replay));
    assert.equal(replay.provider, "steel");
    assert.deepEqual(replay.output, {});
    assert.doesNotMatch(JSON.stringify(replay), /[?=&](alternate|replay)(?:[&#"]|$)/);
  },
);
