import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runRecipeCli } from "../../src/cli/recipe.mjs";

function output() {
  const stdout = [];
  const stderr = [];
  return {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}

function fakeService() {
  const calls = [];
  const success = (status, fields = {}) => ({ ok: true, status, ...fields });
  return {
    calls,
    async promote(input) {
      calls.push(["promote", input]);
      return success("candidate_created");
    },
    async listRecipes() {
      calls.push(["listRecipes"]);
      return success("recipes_listed", { recipes: [] });
    },
    async inspectRecipe(input) {
      calls.push(["inspectRecipe", input]);
      return success("recipe_inspected");
    },
    async deriveRecipe(input) {
      calls.push(["deriveRecipe", input]);
      return success("recipe_derived");
    },
    async recipeTool(input) {
      calls.push(["recipeTool", input]);
      return success("recipe_tool_generated");
    },
    async validateRecipeVersion(input) {
      calls.push(["validateRecipeVersion", input]);
      return success("validation_passed");
    },
    async activateRecipe(input) {
      calls.push(["activateRecipe", input]);
      return success("recipe_activated");
    },
    async replayActive(input) {
      calls.push(["replayActive", input]);
      return success("acquisition_complete");
    },
    async rollbackRecipe(input) {
      calls.push(["rollbackRecipe", input]);
      return success("recipe_rolled_back");
    },
    async retireRecipe(input) {
      calls.push(["retireRecipe", input]);
      return success("recipe_retired");
    },
  };
}

async function run(argv, service = fakeService(), deps = {}) {
  const capture = output();
  const code = await runRecipeCli(argv, {
    service,
    stdout: capture.stdout,
    stderr: capture.stderr,
    ...deps,
  });
  return { code, service, capture };
}

test("recipe CLI maps promotion, read, validation, replay, and lifecycle requests", async () => {
  const promotion = {
    recipe_id: "golf-friday",
    extractions: [],
    output_contract: {
      schema_id: "golf",
      schema_version: 1,
      json_schema: {},
    },
  };
  const fixtures = [
    {
      argv: ["promote", "bcp_cli123", "--input", JSON.stringify(promotion)],
      call: ["promote", { capture_id: "bcp_cli123", spec: promotion }],
    },
    {
      argv: ["list"],
      call: ["listRecipes"],
    },
    {
      argv: ["inspect", "golf-friday"],
      call: ["inspectRecipe", { recipe_id: "golf-friday" }],
    },
    {
      argv: ["inspect", "golf-friday", "--version", "2"],
      call: ["inspectRecipe", { recipe_id: "golf-friday", version: 2 }],
    },
    {
      argv: ["inspect", "golf-friday", "--version", "2", "--eligible-inputs"],
      call: ["inspectRecipe", {
        recipe_id: "golf-friday",
        version: 2,
        eligible_inputs: true,
      }],
    },
    {
      argv: ["derive", "golf-friday", "1", "--input", JSON.stringify({
        tool: {
          name: "golf_daily",
          title: "Golf availability",
          description: "Collect golf availability for one day.",
        },
        bindings: [],
      })],
      call: ["deriveRecipe", {
        recipe_id: "golf-friday",
        version: 1,
        spec: {
          tool: {
            name: "golf_daily",
            title: "Golf availability",
            description: "Collect golf availability for one day.",
          },
          bindings: [],
        },
      }],
    },
    {
      argv: ["tool", "golf-friday", "--version", "2"],
      call: ["recipeTool", { recipe_id: "golf-friday", version: 2 }],
    },
    {
      argv: ["validate", "golf-friday", "2"],
      call: ["validateRecipeVersion", {
        recipe_id: "golf-friday",
        version: 2,
        inputs: {},
      }],
    },
    {
      argv: ["activate", "golf-friday", "2", "--input", JSON.stringify({
        validation_id: "val_cli123",
        expected_active_version: 1,
      })],
      call: ["activateRecipe", {
        recipe_id: "golf-friday",
        version: 2,
        validation_id: "val_cli123",
        expected_active_version: 1,
      }],
    },
    {
      argv: ["replay", "golf-friday", "--input", JSON.stringify({ course: "north" })],
      call: ["replayActive", {
        recipe_id: "golf-friday",
        inputs: { course: "north" },
      }],
    },
    {
      argv: ["rollback", "golf-friday", "1", "--input", JSON.stringify({
        validation_id: "val_old123",
        expected_active_version: 2,
      })],
      call: ["rollbackRecipe", {
        recipe_id: "golf-friday",
        version: 1,
        validation_id: "val_old123",
        expected_active_version: 2,
      }],
    },
    {
      argv: ["retire", "golf-friday", "--input", JSON.stringify({
        expected_active_version: 2,
      })],
      call: ["retireRecipe", {
        recipe_id: "golf-friday",
        expected_active_version: 2,
      }],
    },
  ];

  for (const fixture of fixtures) {
    const result = await run(fixture.argv);
    assert.equal(result.code, 0, fixture.argv.join(" "));
    assert.deepEqual(result.service.calls, [fixture.call]);
    assert.equal(JSON.parse(result.capture.stdoutText()).ok, true);
    assert.equal(result.capture.stderrText(), "");
  }
});

test("recipe CLI reads sensitive JSON input from stdin", async () => {
  const inputs = { profile_key: "profile-ref" };
  const result = await run(
    ["replay", "golf-friday", "--input", "-", "--provider", "steel"],
    fakeService(),
    { readStdin: async () => JSON.stringify(inputs) },
  );

  assert.equal(result.code, 0);
  assert.deepEqual(result.service.calls, [[
    "replayActive",
    { recipe_id: "golf-friday", inputs },
  ]]);
});

test("recipe CLI reads promotion and activation input from JSON files", async (t) => {
  const inputDir = await mkdtemp(path.join(tmpdir(), "browsey-recipe-cli-"));
  t.after(() => rm(inputDir, { recursive: true, force: true }));

  const promotion = {
    recipe_id: "golf-friday",
    extractions: [],
    output_contract: {
      schema_id: "golf",
      schema_version: 1,
      json_schema: {},
    },
  };
  const activation = {
    validation_id: "val_cli123",
    expected_active_version: 1,
  };
  const promotionPath = path.join(inputDir, "promotion.json");
  const activationPath = path.join(inputDir, "activation.json");
  await Promise.all([
    writeFile(promotionPath, JSON.stringify(promotion)),
    writeFile(activationPath, JSON.stringify(activation)),
  ]);

  for (const fixture of [
    {
      argv: ["promote", "bcp_cli123", "--input", promotionPath],
      call: ["promote", { capture_id: "bcp_cli123", spec: promotion }],
    },
    {
      argv: ["activate", "golf-friday", "2", "--input", activationPath],
      call: ["activateRecipe", {
        recipe_id: "golf-friday",
        version: 2,
        validation_id: "val_cli123",
        expected_active_version: 1,
      }],
    },
  ]) {
    const result = await run(fixture.argv);
    assert.equal(result.code, 0, fixture.argv.join(" "));
    assert.deepEqual(result.service.calls, [fixture.call]);
    assert.equal(result.capture.stderrText(), "");
  }
});

test("recipe CLI rejects unreadable, malformed, and non-object JSON files before dispatch", async (t) => {
  const inputDir = await mkdtemp(path.join(tmpdir(), "browsey-recipe-cli-"));
  t.after(() => rm(inputDir, { recursive: true, force: true }));

  const malformedPath = path.join(inputDir, "malformed.json");
  const nonObjectPath = path.join(inputDir, "non-object.json");
  await Promise.all([
    writeFile(malformedPath, "{"),
    writeFile(nonObjectPath, "[]"),
  ]);

  for (const argv of [
    ["promote", "bcp_cli123", "--input", path.join(inputDir, "missing.json")],
    ["promote", "bcp_cli123", "--input", malformedPath],
    ["activate", "golf-friday", "2", "--input", nonObjectPath],
  ]) {
    const result = await run(argv);
    assert.equal(result.code, 2, argv.join(" "));
    assert.match(result.capture.stderrText(), /Usage:/);
    assert.equal(result.capture.stdoutText(), "");
    assert.deepEqual(result.service.calls, []);
  }
});

test("recipe CLI constructs a provider client only for validate and replay", async () => {
  for (const fixture of [
    { argv: ["list"], expected: [] },
    { argv: ["replay", "golf-friday", "--provider", "steel"], expected: ["steel"] },
    { argv: ["validate", "golf-friday", "1", "--provider=local"], expected: ["local"] },
  ]) {
    const capture = output();
    const providers = [];
    let serviceDependencies;
    const service = fakeService();
    const code = await runRecipeCli(fixture.argv, {
      createClient(input) {
        providers.push(input.provider);
        return { kind: "browser-client" };
      },
      createCaptureStore: () => ({ kind: "capture-store" }),
      createRecipeStore: () => ({ kind: "recipe-store" }),
      createService(input) {
        serviceDependencies = input;
        return service;
      },
      stdout: capture.stdout,
      stderr: capture.stderr,
    });

    assert.equal(code, 0);
    assert.deepEqual(providers, fixture.expected);
    assert.equal(serviceDependencies.captureStore.kind, "capture-store");
    assert.equal(serviceDependencies.recipeStore.kind, "recipe-store");
    if (fixture.expected.length === 0) {
      assert.equal(serviceDependencies.client.capabilities().provider, null);
    } else {
      assert.equal(serviceDependencies.client.kind, "browser-client");
    }
  }
});

test("recipe CLI exits 1 when service returns or throws an operation failure", async () => {
  const failed = await run(["replay", "golf-friday"], {
    async replayActive() {
      return {
        ok: false,
        status: "repair_required",
        error: { code: "page_drifted", message: "link changed" },
      };
    },
  });
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.capture.stdoutText()).status, "repair_required");

  const thrown = await run(["list"], {
    async listRecipes() {
      const error = new Error("registry unavailable");
      error.code = "recipe_store_failed";
      throw error;
    },
  });
  assert.equal(thrown.code, 1);
  assert.deepEqual(JSON.parse(thrown.capture.stdoutText()), {
    ok: false,
    status: "command_failed",
    error: {
      code: "recipe_store_failed",
      message: "Recipe command failed.",
    },
  });

  const validation = await run(["derive", "golf-friday", "1", "--input", "{}"], {
    async deriveRecipe() {
      const error = new TypeError("Recipe derivation requires bindings.");
      error.code = "invalid_recipe";
      throw error;
    },
  });
  assert.equal(validation.code, 1);
  assert.deepEqual(JSON.parse(validation.capture.stdoutText()), {
    ok: false,
    status: "command_failed",
    error: {
      code: "invalid_recipe",
      message: "Recipe derivation requires bindings.",
    },
  });
});

test("recipe CLI strips private evidence references from replay receipts", async () => {
  const result = await run(["replay", "golf-friday"], {
    async replayActive() {
      return {
        ok: true,
        status: "acquisition_complete",
        evidence_refs: [
          {
            kind: "screenshot",
            evidence_id: "evd_safe",
            trace_id: "trc_safe",
            content_type: "image/png",
            ref: "opaque://evd_safe",
          },
          {
            kind: "provider_handle",
            ref: "wss://cdp.provider.test/session",
            provider_handle: "raw-provider",
          },
        ],
      };
    },
  });

  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.capture.stdoutText());
  assert.equal(parsed.evidence_refs.length, 1);
  assert.equal(parsed.evidence_refs[0].ref, "opaque://evd_safe");
  assert.doesNotMatch(result.capture.stdoutText(), /cdp\.provider|raw-provider/i);
});

test("recipe CLI rejects malformed, non-object, and incomplete input with exit 2", async () => {
  for (const argv of [
    ["promote", "bcp_cli123"],
    ["promote", "bcp_cli123", "--input", "{"],
    ["validate", "golf-friday", "zero"],
    ["replay", "golf-friday", "--input", "[]"],
    ["activate", "golf-friday", "2", "--input", JSON.stringify({
      validation_id: "val_cli123",
    })],
    ["rollback", "golf-friday", "1", "--input", JSON.stringify({
      validation_id: "val_cli123",
      expected_active_version: 2,
      extra: true,
    })],
    ["retire", "golf-friday", "--input", "{}"],
    ["list", "--input", "{}"],
    ["list", "--provider", "local"],
    ["inspect"],
    ["replay", "golf-friday", "--provider", "other"],
  ]) {
    const result = await run(argv);
    assert.equal(result.code, 2, argv.join(" "));
    assert.match(result.capture.stderrText(), /Usage:/);
    assert.equal(result.capture.stdoutText(), "");
    assert.deepEqual(result.service.calls, []);
  }
});

test("recipe CLI required-input diagnostics advertise file support exactly where available", async () => {
  const promote = await run(["promote", "bcp_cli123"]);
  assert.match(promote.capture.stderrText(), /--input <json\|path\|->/);

  const retire = await run(["retire", "golf-friday"]);
  assert.match(retire.capture.stderrText(), /--input <json\|->/);
});

test("recipe CLI help exits 0 without constructing dependencies", async () => {
  const capture = output();
  const code = await runRecipeCli(["--help"], {
    createService() {
      throw new Error("must not construct");
    },
    stdout: capture.stdout,
    stderr: capture.stderr,
  });

  assert.equal(code, 0);
  assert.match(capture.stdoutText(), /browsey recipe promote/);
  assert.equal(capture.stderrText(), "");

  const deriveHelp = output();
  const deriveCode = await runRecipeCli(["derive", "--help"], {
    createService() {
      throw new Error("must not construct");
    },
    stdout: deriveHelp.stdout,
    stderr: deriveHelp.stderr,
  });
  assert.equal(deriveCode, 0);
  assert.match(deriveHelp.stdoutText(), /allow_private_networks/);
  assert.match(deriveHelp.stdoutText(), /"bindings"/);
  assert.equal(deriveHelp.stderrText(), "");
});
