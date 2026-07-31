import assert from "node:assert/strict";
import test from "node:test";

import { computeRecipeDigest } from "../../src/recipes/schema.mjs";
import { createRecipeService } from "../../src/recipes/service.mjs";

function recipe() {
  const value = {
    schema_version: 1,
    recipe_id: "golf-friday",
    recipe_version: 1,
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
  value.digest = computeRecipeDigest(value);
  return value;
}

function successReceipt(operation, fields = {}) {
  return {
    ok: true,
    operation,
    provider: "local",
    session_id: "bsn_service",
    trace_id: "trc_service",
    action_id: "act_service",
    status: operation === "stop_session" ? "stopped" : "succeeded",
    label: "task_succeeded",
    current_url: fields.current_url ?? null,
    evidence: {},
    challenge: null,
    retry_hint: null,
    human_required: false,
    error: null,
    ...(fields.action ? { action: fields.action } : {}),
  };
}

function fakeClient() {
  const calls = [];
  return {
    calls,
    capabilities() {
      return { provider: "local" };
    },
    async start_session(input) {
      calls.push(["start_session", input]);
      return successReceipt("start_session");
    },
    async run_action(input) {
      calls.push(["run_action", input]);
      return successReceipt("run_action", {
        current_url: input.action.url,
        action: { proof: { passed: true, items: [] } },
      });
    },
    async page_map(input) {
      calls.push(["page_map", input]);
      throw new Error("This fixture does not extract page data.");
    },
    async run_command(input) {
      calls.push(["run_command", input]);
      return successReceipt("run_command");
    },
    async stop_session(input) {
      calls.push(["stop_session", input]);
      return successReceipt("stop_session");
    },
  };
}

function fakeCaptureStore() {
  const capture = {
    schema_version: 1,
    capture_id: "bcp_capture1",
    state: "open",
    created_at: "2026-07-27T00:00:00.000Z",
    updated_at: "2026-07-27T00:00:00.000Z",
    finalized_at: null,
    final_digest: null,
    operation_count: 0,
    next_sequence: 1,
    binding: { provider: null, session_id: null },
    records: [],
  };
  return {
    calls: [],
    async create() {
      this.calls.push(["create"]);
      return structuredClone(capture);
    },
    async read(captureId) {
      this.calls.push(["read", captureId]);
      return structuredClone(capture);
    },
    async finalize(captureId) {
      this.calls.push(["finalize", captureId]);
      return {
        ...structuredClone(capture),
        state: "finalized",
        finalized_at: "2026-07-27T00:01:00.000Z",
        final_digest: `sha256:${"a".repeat(64)}`,
      };
    },
    async delete(captureId, options) {
      this.calls.push(["delete", captureId, options]);
      return { ok: true, capture_id: captureId, abandoned: options.abandon };
    },
  };
}

function fakeRecipeStore(value = recipe()) {
  const calls = [];
  return {
    calls,
    async createCandidate(draft) {
      calls.push(["createCandidate", draft]);
      return value;
    },
    async inspect(recipeId, options) {
      calls.push(["inspect", recipeId, options]);
      return {
        recipe: structuredClone(value),
        lifecycle: options ? "candidate" : "active",
        active_version: options ? null : 1,
        last_validation_id: null,
      };
    },
    async list() {
      calls.push(["list"]);
      return [{
        recipe_id: value.recipe_id,
        active_version: 1,
        versions: [1],
        updated_at: "2026-07-27T00:02:00.000Z",
      }];
    },
    async recordValidation(input) {
      calls.push(["recordValidation", input]);
      return {
        schema_version: 1,
        validation_id: "val_service",
        recipe_id: input.recipe_id,
        recipe_version: input.recipe_version,
        recipe_digest: input.recipe_digest,
        provider: input.provider,
        active_version_at_validation: input.active_version_at_validation,
        run_id: input.receipt.run_id,
        receipt_digest: `sha256:${"b".repeat(64)}`,
        success: input.receipt.ok === true,
        validated_at: "2026-07-27T00:03:00.000Z",
      };
    },
    async activate(input) {
      calls.push(["activate", input]);
      return { active_version: input.recipe_version };
    },
    async rollback(input) {
      calls.push(["rollback", input]);
      return { active_version: input.recipe_version };
    },
    async retire(input) {
      calls.push(["retire", input]);
      return { active_version: null };
    },
  };
}

test("capture methods return closed status objects without exposing store paths", async () => {
  const captureStore = fakeCaptureStore();
  const service = createRecipeService({
    client: fakeClient(),
    captureStore,
    recipeStore: fakeRecipeStore(),
  });

  assert.equal(Object.isFrozen(service), true);
  assert.deepEqual(await service.startCapture(), {
    ok: true,
    status: "capture_open",
    capture_id: "bcp_capture1",
    state: "open",
    created_at: "2026-07-27T00:00:00.000Z",
  });
  assert.deepEqual(Object.keys(await service.getCapture({
    capture_id: "bcp_capture1",
  })), ["ok", "status", "capture"]);
  assert.deepEqual(await service.finishCapture({ capture_id: "bcp_capture1" }), {
    ok: true,
    status: "capture_finalized",
    capture_id: "bcp_capture1",
    state: "finalized",
    final_digest: `sha256:${"a".repeat(64)}`,
    operation_count: 0,
    finalized_at: "2026-07-27T00:01:00.000Z",
  });
  assert.deepEqual(await service.deleteCapture({
    capture_id: "bcp_capture1",
    abandon: true,
  }), {
    ok: true,
    status: "capture_deleted",
    capture_id: "bcp_capture1",
    abandoned: true,
  });
  assert.deepEqual(captureStore.calls.at(-1), [
    "delete",
    "bcp_capture1",
    { abandon: true },
  ]);
});

test("capture reads project old evidence through the safe public egress boundary", async () => {
  const captureStore = fakeCaptureStore();
  const read = captureStore.read.bind(captureStore);
  captureStore.read = async (captureId) => {
    const capture = await read(captureId);
    capture.records = [{
      evidence_refs: [
        {
          kind: "screenshot",
          evidence_id: "evd_local",
          trace_id: "trc_fixture",
          content_type: "image/png",
          ref: { kind: "file", path: "/private/evidence.png" },
          provider_handle: "raw-provider-handle",
        },
        {
          kind: "cdp",
          ref: "wss://cdp.provider.test/session",
        },
        {
          kind: "screenshot",
          evidence_id: "evd_safe",
          trace_id: "trc_fixture",
          content_type: "image/png",
          ref: "opaque://evd_safe",
        },
      ],
    }];
    return capture;
  };
  const service = createRecipeService({
    client: fakeClient(),
    captureStore,
    recipeStore: fakeRecipeStore(),
  });

  const result = await service.getCapture({ capture_id: "bcp_capture1" });
  assert.deepEqual(result.capture.records[0].evidence_refs, [
    {
      evidence_id: "evd_local",
      trace_id: "trc_fixture",
      kind: "screenshot",
      content_type: "image/png",
      ref: "evidence:evd_local",
    },
    {
      evidence_id: "evd_safe",
      trace_id: "trc_fixture",
      kind: "screenshot",
      content_type: "image/png",
      ref: "opaque://evd_safe",
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(result.capture.records[0].evidence_refs),
    /private|provider|cdp/i,
  );
});

test("validation replays the exact requested version and records its receipt", async () => {
  const client = fakeClient();
  const recipeStore = fakeRecipeStore();
  const service = createRecipeService({
    client,
    captureStore: fakeCaptureStore(),
    recipeStore,
  });

  const result = await service.validateRecipeVersion({
    recipe_id: "golf-friday",
    version: 1,
    inputs: {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "validation_passed");
  assert.equal(result.validation_id, "val_service");
  assert.equal(result.receipt.status, "acquisition_complete");
  assert.deepEqual(recipeStore.calls[0], [
    "inspect",
    "golf-friday",
    { version: 1 },
  ]);
  const recorded = recipeStore.calls.find(([kind]) => kind === "recordValidation")[1];
  assert.equal(recorded.recipe_digest, recipe().digest);
  assert.equal(recorded.active_version_at_validation, null);
  assert.equal(recorded.provider, "local");
  assert.deepEqual(recorded.receipt, result.receipt);
  assert.deepEqual(client.calls.map(([kind]) => kind), [
    "start_session",
    "run_action",
    "stop_session",
  ]);
});

test("validation latches the active version before browser replay begins", async () => {
  let activeVersion = 1;
  let recorded;
  const client = fakeClient();
  const originalStart = client.start_session.bind(client);
  client.start_session = async (input) => {
    activeVersion = 2;
    return originalStart(input);
  };
  const recipeStore = fakeRecipeStore();
  recipeStore.inspect = async () => ({
    recipe: recipe(),
    lifecycle: "candidate",
    active_version: activeVersion,
    last_validation_id: null,
  });
  recipeStore.recordValidation = async (input) => {
    recorded = input;
    return {
      schema_version: 1,
      validation_id: "val_latched",
      recipe_id: input.recipe_id,
      recipe_version: input.recipe_version,
      recipe_digest: input.recipe_digest,
      provider: input.provider,
      active_version_at_validation: input.active_version_at_validation,
      run_id: input.receipt.run_id,
      receipt_digest: `sha256:${"b".repeat(64)}`,
      success: true,
      validated_at: "2026-07-27T00:03:00.000Z",
    };
  };
  const service = createRecipeService({
    client,
    captureStore: fakeCaptureStore(),
    recipeStore,
  });

  await service.validateRecipeVersion({
    recipe_id: "golf-friday",
    version: 1,
    inputs: {},
  });

  assert.equal(activeVersion, 2);
  assert.equal(recorded.active_version_at_validation, 1);
});

test("normal replay resolves only the active pointer", async () => {
  const recipeStore = fakeRecipeStore();
  const service = createRecipeService({
    client: fakeClient(),
    captureStore: fakeCaptureStore(),
    recipeStore,
  });

  const receipt = await service.replayActive({
    recipe_id: "golf-friday",
    inputs: {},
  });

  assert.equal(receipt.status, "acquisition_complete");
  assert.deepEqual(recipeStore.calls[0], ["inspect", "golf-friday", undefined]);
});

test("inactive and unavailable active replay resolve to closed failed receipts", async () => {
  for (const fixture of [
    {
      message: "Recipe golf-friday has no active recipe version.",
      label: "recipe_inactive",
    },
    {
      message: "Registry could not be read at /private/provider/path.",
      label: "recipe_unavailable",
    },
  ]) {
    const recipeStore = fakeRecipeStore();
    recipeStore.inspect = async () => {
      throw new Error(fixture.message);
    };
    const client = fakeClient();
    const service = createRecipeService({
      client,
      captureStore: fakeCaptureStore(),
      recipeStore,
    });

    const receipt = await service.replayActive({
      recipe_id: "golf-friday",
      inputs: {},
    });

    assert.equal(receipt.ok, false);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.failure.label, fixture.label);
    assert.deepEqual(receipt.recipe, { id: null, version: null, digest: null });
    assert.deepEqual(client.calls, []);
    assert.doesNotMatch(JSON.stringify(receipt), /private|provider\/path/i);
  }
});

test("promotion reads the named capture and returns the compiler result", async () => {
  const captureStore = fakeCaptureStore();
  const service = createRecipeService({
    client: fakeClient(),
    captureStore,
    recipeStore: fakeRecipeStore(),
  });

  const result = await service.promote({
    capture_id: "bcp_capture1",
    spec: {
      recipe_id: "golf-friday",
      extractions: [],
      output_contract: {
        schema_id: "golf",
        schema_version: 1,
        json_schema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, "not_compilable");
  assert.equal(result.capture_id, "bcp_capture1");
  assert.ok(result.reasons.some(({ code }) => code === "incomplete_capture"));
  assert.deepEqual(captureStore.calls.at(-1), ["read", "bcp_capture1"]);
});

test("inspection, listing, and lifecycle methods expose stable summaries", async () => {
  const recipeStore = fakeRecipeStore();
  const service = createRecipeService({
    client: fakeClient(),
    captureStore: fakeCaptureStore(),
    recipeStore,
  });

  const listed = await service.listRecipes();
  assert.equal(listed.status, "recipes_listed");
  assert.deepEqual(listed.recipes[0].versions, [1]);

  const inspected = await service.inspectRecipe({
    recipe_id: "golf-friday",
    version: 1,
  });
  assert.deepEqual(
    Object.keys(inspected),
    [
      "ok",
      "status",
      "recipe_id",
      "recipe_version",
      "lifecycle",
      "active_version",
      "last_validation_id",
      "recipe",
    ],
  );

  assert.deepEqual(await service.activateRecipe({
    recipe_id: "golf-friday",
    version: 1,
    validation_id: "val_service",
    expected_active_version: null,
  }), {
    ok: true,
    status: "recipe_activated",
    recipe_id: "golf-friday",
    recipe_version: 1,
    active_version: 1,
  });

  assert.deepEqual(await service.rollbackRecipe({
    recipe_id: "golf-friday",
    version: 1,
    validation_id: "val_service",
    expected_active_version: 2,
  }), {
    ok: true,
    status: "recipe_rolled_back",
    recipe_id: "golf-friday",
    recipe_version: 1,
    active_version: 1,
  });

  assert.deepEqual(await service.retireRecipe({
    recipe_id: "golf-friday",
    expected_active_version: 1,
  }), {
    ok: true,
    status: "recipe_retired",
    recipe_id: "golf-friday",
    active_version: null,
  });
});

test("service exposes eligible slots, explicit derivation, and one transport-neutral tool", async () => {
  const source = recipe();
  source.schema_version = 2;
  source.entry_guards = [];
  source.nodes[0].url.literal =
    "https://golf.example/search?date=2026-08-01";
  source.digest = computeRecipeDigest(source);
  let current = structuredClone(source);
  const store = fakeRecipeStore(source);
  store.inspect = async (recipeId, options) => {
    store.calls.push(["inspect", recipeId, options]);
    return {
      recipe: structuredClone(current),
      lifecycle: current.schema_version === 3 ? "candidate" : "active",
      active_version: current.schema_version === 3 ? null : 1,
      last_validation_id: null,
    };
  };
  store.createCandidate = async (draft, metadata) => {
    store.calls.push(["createCandidate", draft, metadata]);
    current = {
      ...structuredClone(draft),
      recipe_version: 2,
      digest: "sha256:placeholder",
    };
    current.digest = computeRecipeDigest(current);
    return structuredClone(current);
  };
  const service = createRecipeService({
    client: fakeClient(),
    captureStore: fakeCaptureStore(),
    recipeStore: store,
  });

  const inspected = await service.inspectRecipe({
    recipe_id: source.recipe_id,
    version: 1,
    eligible_inputs: true,
  });
  const dateSlot = inspected.eligible_inputs.find((slot) => (
    slot.component === "query" && slot.name === "date"
  ));
  assert.ok(dateSlot);
  assert.doesNotMatch(JSON.stringify(inspected.eligible_inputs), /2026-08-01/);

  const derived = await service.deriveRecipe({
    recipe_id: source.recipe_id,
    version: 1,
    spec: {
      tool: {
        name: "golf_daily",
        title: "Golf availability",
        description: "Collect golf availability for one date.",
      },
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
  assert.equal(derived.status, "recipe_derived");
  assert.equal(derived.candidate_version, 2);
  assert.deepEqual(derived.validation, {
    status: "required",
    reason: "alternate_input",
  });

  const tool = await service.recipeTool({
    recipe_id: source.recipe_id,
    version: 2,
  });
  assert.equal(tool.status, "recipe_tool_generated");
  assert.equal(tool.tool.name, "golf_daily");
  assert.equal(tool.tool.input_schema.properties.play_date.title, "Play date");
  assert.doesNotMatch(JSON.stringify(tool), /2026-08-01/);

  const createCall = store.calls.find(([kind]) => kind === "createCandidate");
  assert.ok(createCall[2].baseline_values.length > 0);
});

test("construction fails fast when a required dependency is incomplete", () => {
  assert.throws(
    () => createRecipeService({
      client: {},
      captureStore: fakeCaptureStore(),
      recipeStore: fakeRecipeStore(),
    }),
    /client\.capabilities/,
  );
});
