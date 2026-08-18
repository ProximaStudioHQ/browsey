import assert from "node:assert/strict";
import test from "node:test";

import { computeRecipeDigest, validateRecipe } from "../../src/recipes/schema.mjs";
import { recipeV4 } from "./interactive-fixture.mjs";
import { oneClickRecipeV5, recipeV5 } from "./click-fixture.mjs";

test("Recipe v5 accepts one-click and bounded-repeat semantic button forms", () => {
  assert.equal(validateRecipe(recipeV5()).ok, true);
  assert.equal(validateRecipe(oneClickRecipeV5()).ok, true);
});

test("prior Recipe schemas stay closed: v4 rejects click_button and v5 keeps v4 nodes valid", () => {
  assert.equal(validateRecipe(recipeV4()).ok, true);

  const widenedV4 = recipeV4();
  widenedV4.nodes.splice(1, 0, {
    id: "load_all",
    kind: "click_button",
    target: { role: "button", name: "Show more", exact: true },
    result_proofs: [
      { kind: "semantic_gone", target: { role: "button", name: "Show more", exact: true } },
    ],
  });
  widenedV4.digest = computeRecipeDigest(widenedV4);
  assert.ok(validateRecipe(widenedV4).errors.some(
    (error) => error.code === "unsupported_node_kind",
  ));

  const v5WithV4Nodes = recipeV4({ schema_version: 5 });
  assert.equal(validateRecipe(v5WithV4Nodes).ok, true);
});

test("Recipe v5 requires the protocol-read-only policy and an initial navigation", () => {
  const wrongPolicy = recipeV5();
  wrongPolicy.network_policy.mode = "recipe_hosts_v1";
  wrongPolicy.digest = computeRecipeDigest(wrongPolicy);
  assert.ok(validateRecipe(wrongPolicy).errors.some(
    (error) => error.code === "invalid_network_policy",
  ));

  const noNavigation = recipeV5();
  noNavigation.nodes = noNavigation.nodes.slice(1);
  noNavigation.digest = computeRecipeDigest(noNavigation);
  assert.ok(validateRecipe(noNavigation).errors.some(
    (error) => error.code === "missing_initial_navigation",
  ));
});

test("Recipe v5 rejects loose targets, selectors, and unproved clicks", () => {
  const looseTarget = recipeV5();
  looseTarget.nodes[1].target = { role: "link", name: "Show more", exact: false };
  looseTarget.digest = computeRecipeDigest(looseTarget);
  const looseErrors = validateRecipe(looseTarget).errors;
  assert.ok(looseErrors.some((error) => error.code === "invalid_target"));

  const selector = recipeV5();
  selector.nodes[1].selector = "#more";
  selector.digest = computeRecipeDigest(selector);
  assert.ok(validateRecipe(selector).errors.some(
    (error) => error.code === "unknown_field",
  ));

  const unproved = recipeV5();
  unproved.nodes[1].result_proofs = [];
  unproved.digest = computeRecipeDigest(unproved);
  assert.ok(validateRecipe(unproved).errors.some(
    (error) => error.code === "invalid_proof",
  ));
});

test("Recipe v5 repeat declarations stay bounded and closed", () => {
  const nullRepeat = recipeV5();
  nullRepeat.nodes[1].repeat = null;
  nullRepeat.digest = computeRecipeDigest(nullRepeat);
  assert.ok(validateRecipe(nullRepeat).errors.some(
    (error) => error.code === "invalid_type",
  ));

  for (const maxClicks of [0, 26, "3"]) {
    const unbounded = recipeV5();
    unbounded.nodes[1].repeat.max_clicks = maxClicks;
    unbounded.digest = computeRecipeDigest(unbounded);
    assert.ok(validateRecipe(unbounded).errors.some(
      (error) => error.code === "invalid_integer",
    ), `max_clicks ${String(maxClicks)} must be rejected`);
  }

  const wrongProgress = recipeV5();
  wrongProgress.nodes[1].repeat.progress.kind = "url_changed";
  wrongProgress.digest = computeRecipeDigest(wrongProgress);
  assert.ok(validateRecipe(wrongProgress).errors.some(
    (error) => error.code === "invalid_proof",
  ));

  const twoPredicates = recipeV5();
  twoPredicates.nodes[1].repeat.progress.match = {
    role: "link",
    name_prefix: "Story ",
    name_contains: "Story",
  };
  twoPredicates.digest = computeRecipeDigest(twoPredicates);
  assert.ok(validateRecipe(twoPredicates).errors.some(
    (error) => error.code === "invalid_match",
  ));

  const contentPredicate = recipeV5();
  contentPredicate.nodes[1].repeat.progress.match = { role: "link", text: "Story" };
  contentPredicate.digest = computeRecipeDigest(contentPredicate);
  assert.ok(validateRecipe(contentPredicate).errors.some(
    (error) => error.code === "unknown_field",
  ));

  const wrongTerminal = recipeV5();
  wrongTerminal.nodes[1].repeat.terminal = { kind: "target_disabled" };
  wrongTerminal.digest = computeRecipeDigest(wrongTerminal);
  assert.ok(validateRecipe(wrongTerminal).errors.some(
    (error) => error.code === "invalid_proof",
  ));

  const unsupportedRole = recipeV5();
  unsupportedRole.nodes[1].repeat.progress.match.role = "story-card";
  unsupportedRole.digest = computeRecipeDigest(unsupportedRole);
  assert.ok(validateRecipe(unsupportedRole).errors.some((error) => (
    error.path === "$.nodes[1].repeat.progress.match.role" &&
    error.code === "invalid_target"
  )));
});
