import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createFileCaptureStore } from "../../src/capture/store.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";
import { createFileRecipeStore } from "../../src/recipes/store.mjs";
import { createRecipeService } from "../../src/recipes/service.mjs";

const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";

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
