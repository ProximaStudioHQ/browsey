import { createCaptureId } from "../core/ids.mjs";
import { sanitizePublicEvidenceOutput } from "../core/evidence.mjs";
import { promoteCapture } from "./promote.mjs";
import {
  failedActiveReplayReceipt,
  replayRecipe,
} from "./replay.mjs";

export function createRecipeService({
  client,
  captureStore,
  recipeStore,
  idFactory,
  now,
} = {}) {
  assertDependencies({ client, captureStore, recipeStore });

  return Object.freeze({
    async startCapture() {
      const capture = await captureStore.create({
        capture_id: createCaptureId(idFactory),
        ...(now === undefined ? {} : { now }),
      });
      return {
        ok: true,
        status: "capture_open",
        capture_id: capture.capture_id,
        state: capture.state,
        created_at: capture.created_at,
      };
    },

    async getCapture({ capture_id: captureId } = {}) {
      const capture = await captureStore.read(captureId);
      return {
        ok: true,
        status: "capture_found",
        capture: sanitizePublicEvidenceOutput(clone(capture)),
      };
    },

    async finishCapture({ capture_id: captureId } = {}) {
      const capture = await captureStore.finalize(captureId);
      return {
        ok: true,
        status: "capture_finalized",
        capture_id: capture.capture_id,
        state: capture.state,
        final_digest: capture.final_digest,
        operation_count: capture.operation_count,
        finalized_at: capture.finalized_at,
      };
    },

    async deleteCapture({ capture_id: captureId, abandon = false } = {}) {
      const deleted = await captureStore.delete(captureId, { abandon });
      return {
        ok: true,
        status: "capture_deleted",
        capture_id: deleted.capture_id,
        abandoned: deleted.abandoned === true,
      };
    },

    async promote({ capture_id: captureId, spec } = {}) {
      const capture = await captureStore.read(captureId);
      return promoteCapture({ capture, spec, recipeStore });
    },

    async listRecipes() {
      const recipes = await recipeStore.list();
      return {
        ok: true,
        status: "recipes_listed",
        recipes: clone(recipes),
      };
    },

    async inspectRecipe({ recipe_id: recipeId, version } = {}) {
      const inspected = version === undefined
        ? await recipeStore.inspect(recipeId)
        : await recipeStore.inspect(recipeId, { version });
      return {
        ok: true,
        status: "recipe_inspected",
        recipe_id: inspected.recipe.recipe_id,
        recipe_version: inspected.recipe.recipe_version,
        lifecycle: inspected.lifecycle,
        active_version: inspected.active_version,
        last_validation_id: inspected.last_validation_id,
        recipe: clone(inspected.recipe),
      };
    },

    async validateRecipeVersion({
      recipe_id: recipeId,
      version,
      inputs = {},
    } = {}) {
      const inspected = await recipeStore.inspect(recipeId, { version });
      const receipt = await replayRecipe({
        client,
        recipe: inspected.recipe,
        inputs,
      });
      const validation = await recipeStore.recordValidation({
        recipe_id: inspected.recipe.recipe_id,
        recipe_version: inspected.recipe.recipe_version,
        recipe_digest: inspected.recipe.digest,
        active_version_at_validation: inspected.active_version,
        provider: receipt.provider ?? client.capabilities().provider,
        receipt,
      });
      const passed = validation.success === true;
      return {
        ok: passed,
        status: passed ? "validation_passed" : "validation_failed",
        recipe_id: validation.recipe_id,
        recipe_version: validation.recipe_version,
        validation_id: validation.validation_id,
        validation: clone(validation),
        receipt: clone(receipt),
      };
    },

    async activateRecipe({
      recipe_id: recipeId,
      version,
      validation_id: validationId,
      expected_active_version: expectedActiveVersion,
    } = {}) {
      const registry = await recipeStore.activate({
        recipe_id: recipeId,
        recipe_version: version,
        validation_id: validationId,
        expected_active_version: expectedActiveVersion,
      });
      return lifecycleResult("recipe_activated", recipeId, version, registry);
    },

    async replayActive({ recipe_id: recipeId, inputs = {} } = {}) {
      let inspected;
      try {
        inspected = await recipeStore.inspect(recipeId);
      } catch (error) {
        return failedActiveReplayReceipt({
          client,
          label: /no active recipe version/i.test(String(error?.message ?? ""))
            ? "recipe_inactive"
            : "recipe_unavailable",
          context: { idFactory, now },
        });
      }
      return replayRecipe({
        client,
        recipe: inspected.recipe,
        inputs,
        context: { idFactory, now },
      });
    },

    async rollbackRecipe({
      recipe_id: recipeId,
      version,
      validation_id: validationId,
      expected_active_version: expectedActiveVersion,
    } = {}) {
      const registry = await recipeStore.rollback({
        recipe_id: recipeId,
        recipe_version: version,
        validation_id: validationId,
        expected_active_version: expectedActiveVersion,
      });
      return lifecycleResult("recipe_rolled_back", recipeId, version, registry);
    },

    async retireRecipe({
      recipe_id: recipeId,
      expected_active_version: expectedActiveVersion,
    } = {}) {
      const registry = await recipeStore.retire({
        recipe_id: recipeId,
        expected_active_version: expectedActiveVersion,
      });
      return {
        ok: true,
        status: "recipe_retired",
        recipe_id: recipeId,
        active_version: registry.active_version,
      };
    },
  });
}

function lifecycleResult(status, recipeId, version, registry) {
  return {
    ok: true,
    status,
    recipe_id: recipeId,
    recipe_version: version,
    active_version: registry.active_version,
  };
}

function assertDependencies({ client, captureStore, recipeStore }) {
  assertMethods(client, "client", [
    "capabilities",
    "start_session",
    "run_action",
    "page_map",
    "run_command",
    "stop_session",
  ]);
  assertMethods(captureStore, "captureStore", [
    "create",
    "read",
    "finalize",
    "delete",
  ]);
  assertMethods(recipeStore, "recipeStore", [
    "createCandidate",
    "inspect",
    "list",
    "recordValidation",
    "activate",
    "rollback",
    "retire",
  ]);
}

function assertMethods(value, name, methods) {
  if (!value || typeof value !== "object") {
    throw new TypeError(`${name} is required.`);
  }
  for (const method of methods) {
    if (typeof value[method] !== "function") {
      throw new TypeError(`${name}.${method} must be a function.`);
    }
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
