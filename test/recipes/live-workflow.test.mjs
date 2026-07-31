import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createFileCaptureStore } from "../../src/capture/store.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";
import { createSteelAdapter } from "../../src/providers/steel/index.mjs";
import { createFileRecipeStore } from "../../src/recipes/store.mjs";
import { createRecipeService } from "../../src/recipes/service.mjs";

const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";
const RUN_STEEL_LIVE = process.env.BROWSEY_STEEL_E2E === "1";

test(
  "real Local capture promotes, replays, detects drift, and activates a repaired version",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    let linkName = "Friday tee times";
    const fixture = createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url?.startsWith("/availability")) {
        response.end(`<!doctype html>
          <title>Friday availability</title>
          <main>
            <h1>Friday tee times</h1>
            <a href="/book/0730">Tee time 07:30</a>
            <a href="/book/0810">Tee time 08:10</a>
            <a href="/book/0940">Tee time 09:40</a>
          </main>`);
        return;
      }
      response.end(`<!doctype html>
        <title>Golf booking</title>
        <main>
          <h1>Book a tee time</h1>
          <a href="/availability?day=friday">${linkName}</a>
        </main>`);
    });
    await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${fixture.address().port}`;

    const root = await mkdtemp(path.join(tmpdir(), "browsey-recipe-live-"));
    const captureStore = createFileCaptureStore({
      root: path.join(root, "captures"),
    });
    const recipeStore = createFileRecipeStore({
      root: path.join(root, "recipes"),
    });
    const client = createBrowsey({
      adapter: createLocalAdapter(),
      captureStore,
    });
    const service = createRecipeService({ client, captureStore, recipeStore });

    try {
      const v1 = await discover({
        service,
        client,
        captureStore,
        origin,
        linkName: "Friday tee times",
      });
      const validatedV1 = await service.validateRecipeVersion({
        recipe_id: "golf-friday",
        version: v1.recipe_version,
      });
      assert.equal(validatedV1.ok, true);
      await service.activateRecipe({
        recipe_id: "golf-friday",
        version: v1.recipe_version,
        validation_id: validatedV1.validation_id,
        expected_active_version: null,
      });

      const healthy = await service.replayActive({ recipe_id: "golf-friday" });
      assert.equal(healthy.status, "acquisition_complete");
      assert.equal(healthy.execution.browsey_model_calls, 0);
      assert.deepEqual(healthy.output, {
        slots: [
          { name: "Tee time 07:30" },
          { name: "Tee time 08:10" },
          { name: "Tee time 09:40" },
        ],
      });

      linkName = "Friday booking times";
      const drifted = await service.replayActive({ recipe_id: "golf-friday" });
      assert.equal(drifted.status, "repair_required");
      assert.equal(drifted.output, null);
      assert.equal(drifted.failure.label, "target_not_found");

      const v2 = await discover({
        service,
        client,
        captureStore,
        origin,
        linkName,
      });
      await assert.rejects(
        service.activateRecipe({
          recipe_id: "golf-friday",
          version: v2.recipe_version,
          validation_id: "val_missing",
          expected_active_version: 1,
        }),
        /validation/i,
      );
      const validatedV2 = await service.validateRecipeVersion({
        recipe_id: "golf-friday",
        version: v2.recipe_version,
      });
      await service.activateRecipe({
        recipe_id: "golf-friday",
        version: v2.recipe_version,
        validation_id: validatedV2.validation_id,
        expected_active_version: 1,
      });
      const repaired = await service.replayActive({ recipe_id: "golf-friday" });
      assert.equal(repaired.status, "acquisition_complete");
      assert.deepEqual(repaired.output, healthy.output);
      assert.equal((await recipeStore.inspect("golf-friday", { version: 1 })).lifecycle, "superseded");
    } finally {
      await new Promise((resolve) => fixture.close(resolve));
    }
  },
);

test(
  "real Local Recipe v3 validates an alternate input and replays another with zero model calls",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    const fixture = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fixture.test");
      const date = url.searchParams.get("date") ?? "missing";
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<!doctype html>
        <title>Availability ${date}</title>
        <main>
          <h1>Tee times for ${date}</h1>
          <a href="/book/0730">Tee time 07:30</a>
          <a href="/book/0810">Tee time 08:10</a>
        </main>`);
    });
    await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${fixture.address().port}`;
    const root = await mkdtemp(path.join(tmpdir(), "browsey-recipe-v3-live-"));
    const captureStore = createFileCaptureStore({
      root: path.join(root, "captures"),
    });
    const recipeStore = createFileRecipeStore({
      root: path.join(root, "recipes"),
    });
    const client = createBrowsey({
      adapter: createLocalAdapter(),
      captureStore,
    });
    const service = createRecipeService({ client, captureStore, recipeStore });

    try {
      const literal = await recipeStore.createCandidate({
        schema_version: 2,
        recipe_id: "golf-daily-live",
        source_capture_id: "bcp_liveparam1",
        input_schema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        session: { profile_key_input: null },
        entry_guards: [],
        nodes: [
          {
            id: "open_slots",
            kind: "navigate",
            url: { literal: `${origin}/availability?date=2026-08-01` },
            proof: { kind: "url_contains", text: "/availability" },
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
              min_items: 2,
              max_items: 2,
              unique_by: ["name"],
            },
          },
        ],
        output_contract: {
          schema_id: "golf-daily-slots",
          schema_version: 1,
          json_schema: {
            type: "object",
            properties: {
              slots: {
                type: "array",
                minItems: 2,
                maxItems: 2,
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
      });
      const inspected = await service.inspectRecipe({
        recipe_id: literal.recipe_id,
        version: literal.recipe_version,
        eligible_inputs: true,
      });
      const dateSlot = inspected.eligible_inputs.find((slot) => (
        slot.component === "query" && slot.name === "date"
      ));
      const derived = await service.deriveRecipe({
        recipe_id: literal.recipe_id,
        version: literal.recipe_version,
        spec: {
          tool: {
            name: "golf_daily_live",
            title: "Golf availability",
            description: "Collect golf availability for one date.",
          },
          network_policy: { allow_private_networks: true },
          bindings: [{
            slot_id: dateSlot.slot_id,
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
      const validation = await service.validateRecipeVersion({
        recipe_id: literal.recipe_id,
        version: derived.candidate_version,
        inputs: { play_date: "2026-08-08" },
      });
      assert.equal(validation.ok, true, JSON.stringify(validation));
      await service.activateRecipe({
        recipe_id: literal.recipe_id,
        version: derived.candidate_version,
        validation_id: validation.validation_id,
        expected_active_version: null,
      });

      const replay = await service.replayActive({
        recipe_id: literal.recipe_id,
        inputs: { play_date: "2026-08-15" },
      });
      assert.equal(replay.status, "acquisition_complete", JSON.stringify(replay));
      assert.equal(replay.execution.browsey_model_calls, 0);
      assert.deepEqual(replay.output, {
        slots: [
          { name: "Tee time 07:30" },
          { name: "Tee time 08:10" },
        ],
      });
      assert.doesNotMatch(JSON.stringify(replay), /2026-08-15/);
    } finally {
      await new Promise((resolve) => fixture.close(resolve));
    }
  },
);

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

async function discover({ service, client, origin, linkName }) {
  const opened = await service.startCapture();
  const context = { capture_id: opened.capture_id };
  const started = await client.start_session({}, context);
  assert.equal(started.ok, true, JSON.stringify(started));
  const sessionId = started.session_id;

  const navigated = await client.run_action({
    session_id: sessionId,
    action: { type: "navigate", url: `${origin}/golf` },
    postcondition: { kind: "url_contains", text: "/golf" },
  }, context);
  assert.equal(navigated.ok, true, JSON.stringify(navigated));

  const followed = await client.run_action({
    session_id: sessionId,
    action: {
      type: "click",
      target: { role: "link", name: linkName, exact: true },
    },
    postcondition: { kind: "url_contains", text: "/availability" },
  }, context);
  assert.equal(followed.ok, true, JSON.stringify(followed));

  const mapped = await client.page_map({ session_id: sessionId }, context);
  assert.equal(mapped.ok, true, JSON.stringify(mapped));
  const stopped = await client.stop_session({ session_id: sessionId }, context);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  await service.finishCapture({ capture_id: opened.capture_id });

  const promoted = await service.promote({
    capture_id: opened.capture_id,
    spec: {
      recipe_id: "golf-friday",
      extractions: [{
        page_map_sequence: 4,
        collection: "elements",
        match: { role: "link", name_prefix: "Tee time " },
        project: ["name"],
        output_path: "slots",
        proof: {
          require_untruncated: true,
          min_items: 3,
          max_items: 3,
          unique_by: ["name"],
        },
      }],
      output_contract: {
        schema_id: "golf-availability",
        schema_version: 1,
        json_schema: {
          type: "object",
          required: ["slots"],
          properties: {
            slots: {
              type: "array",
              minItems: 3,
              maxItems: 3,
              items: {
                type: "object",
                required: ["name"],
                properties: {
                  name: { type: "string", minLength: 1 },
                },
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
      },
    },
  });
  assert.equal(promoted.ok, true, JSON.stringify(promoted));
  return promoted.recipe;
}
