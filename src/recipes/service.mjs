import { createCaptureId } from "../core/ids.mjs";
import { sanitizePublicEvidenceOutput } from "../core/evidence.mjs";
import { promoteCapture } from "./promote.mjs";
import {
  failedActiveReplayReceipt,
  getReplayParameterValues,
  replayRecipe,
} from "./replay.mjs";
import {
  createRecipeToolDefinition,
  deriveParameterizedRecipe,
  enumerateEligibleRecipeSlots,
  getDerivationBaselineValues,
} from "./parameterization.mjs";

/**
 * @param {{
 *   client?: import("../browsey.mjs").BrowseyClient,
 *   captureStore?: ReturnType<typeof import("../capture/store.mjs").createFileCaptureStore>,
 *   recipeStore?: ReturnType<typeof import("./store.mjs").createFileRecipeStore>,
 *   idFactory?: () => string, now?: () => Date | string | number,
 * }} [options]
 */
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

    /** @param {{ capture_id?: string }} [options] */
    async getCapture({ capture_id: captureId } = {}) {
      const capture = await captureStore.read(captureId);
      return {
        ok: true,
        status: "capture_found",
        capture: sanitizePublicEvidenceOutput(clone(capture)),
      };
    },

    /** @param {{ capture_id?: string }} [options] */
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

    /** @param {{ capture_id?: string, abandon?: boolean }} [options] */
    async deleteCapture({ capture_id: captureId, abandon = false } = {}) {
      const deleted = await captureStore.delete(captureId, { abandon });
      return {
        ok: true,
        status: "capture_deleted",
        capture_id: deleted.capture_id,
        abandoned: deleted.abandoned === true,
      };
    },

    /** @param {{ capture_id?: string, spec?: object }} [options] */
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

    /** @param {{ recipe_id?: string, version?: number, eligible_inputs?: boolean }} [options] */
    async inspectRecipe({
      recipe_id: recipeId,
      version,
      eligible_inputs: eligibleInputs = false,
    } = {}) {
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
        ...(eligibleInputs
          ? {
              eligible_inputs: clone(
                enumerateEligibleRecipeSlots(inspected.recipe),
              ),
            }
          : {}),
      };
    },

    /** @param {{ recipe_id?: string, version?: number, spec?: object }} [options] */
    async deriveRecipe({
      recipe_id: recipeId,
      version,
      spec,
    } = {}) {
      const inspected = await recipeStore.inspect(recipeId, { version });
      const draft = deriveParameterizedRecipe({
        source: inspected.recipe,
        spec,
      });
      const candidate = await recipeStore.createCandidate(draft, {
        baseline_values: getDerivationBaselineValues(draft),
      });
      return {
        ok: true,
        status: "recipe_derived",
        recipe_id: candidate.recipe_id,
        source_version: inspected.recipe.recipe_version,
        candidate_version: candidate.recipe_version,
        validation: {
          status: "required",
          reason: "alternate_input",
        },
        recipe: clone(candidate),
      };
    },

    /** @param {{ recipe_id?: string, version?: number }} [options] */
    async recipeTool({ recipe_id: recipeId, version } = {}) {
      const inspected = version === undefined
        ? await recipeStore.inspect(recipeId)
        : await recipeStore.inspect(recipeId, { version });
      return {
        ok: true,
        status: "recipe_tool_generated",
        tool: clone(createRecipeToolDefinition(inspected.recipe)),
      };
    },

    /** @param {{ recipe_id?: string, version?: number, inputs?: object }} [options] */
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
        parameter_values: getReplayParameterValues(receipt),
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

    /**
     * @param {{
     *   recipe_id?: string, version?: number, validation_id?: string,
     *   expected_active_version?: number,
     * }} [options]
     */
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

    /** @param {{ recipe_id?: string, inputs?: object }} [options] */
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

    /**
     * @param {{
     *   recipe_id?: string, version?: number, validation_id?: string,
     *   expected_active_version?: number,
     * }} [options]
     */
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

    /** @param {{ recipe_id?: string, expected_active_version?: number }} [options] */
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
