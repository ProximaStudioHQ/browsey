import assert from "node:assert/strict";
import test from "node:test";

import { computeRecipeDigest, validateRecipe } from "../../src/recipes/schema.mjs";
import { recipeV4 } from "./interactive-fixture.mjs";

test("Recipe v4 accepts only explicit protocol-read-only native GET interaction", () => {
  assert.equal(validateRecipe(recipeV4()).ok, true);

  const wrongPolicy = recipeV4();
  wrongPolicy.network_policy.mode = "recipe_hosts_v1";
  wrongPolicy.digest = computeRecipeDigest(wrongPolicy);
  assert.ok(validateRecipe(wrongPolicy).errors.some((error) => error.code === "invalid_network_policy"));

  const click = recipeV4();
  click.nodes[1] = { id: "apply", kind: "click", target: { role: "button", name: "Apply" } };
  click.digest = computeRecipeDigest(click);
  assert.ok(validateRecipe(click).errors.some((error) => error.code === "unsupported_node_kind"));
});

test("Recipe v4 rejects dangerous controls, loose targets, bad codecs, and forward form references", () => {
  const password = recipeV4();
  password.nodes[1].target.control_type = "password";
  password.nodes[1].target.exact = false;
  password.nodes[1].value.codec = "component_text_v1";
  password.nodes[3].control_nodes = ["future_control"];
  password.digest = computeRecipeDigest(password);
  const errors = validateRecipe(password).errors;
  assert.ok(errors.some((error) => error.code === "invalid_target"));
  assert.ok(errors.some((error) => error.code === "invalid_control_reference"));
});

test("Recipe v4 requires stable post-submit proofs and typed input semantics", () => {
  const unsafe = recipeV4();
  unsafe.nodes[3].result_proofs = [{ kind: "url_changed" }];
  delete unsafe.input_schema.properties.play_date.description;
  unsafe.digest = computeRecipeDigest(unsafe);
  const errors = validateRecipe(unsafe).errors;
  assert.ok(errors.some((error) => error.code === "invalid_proof"));
  assert.ok(errors.some((error) => error.code === "missing_input_semantics"));
});
