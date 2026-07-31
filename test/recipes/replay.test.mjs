import assert from "node:assert/strict";
import test from "node:test";

import { ENTRY_GUARD_INSPECTOR } from "../../src/batches/guards.mjs";
import {
  deriveParameterizedRecipe,
  enumerateEligibleRecipeSlots,
} from "../../src/recipes/parameterization.mjs";
import {
  getReplayParameterValues,
  replayRecipe,
} from "../../src/recipes/replay.mjs";
import { computeRecipeDigest } from "../../src/recipes/schema.mjs";

function recipe(overrides = {}) {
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
      {
        id: "open_friday",
        kind: "follow_link",
        target: { role: "link", name: "Friday tee times", exact: true },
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
          min_items: 1,
          max_items: 10,
          unique_by: ["name"],
        },
      },
    ],
    output_contract: {
      schema_id: "golf",
      schema_version: 1,
      json_schema: {
        type: "object",
        required: ["slots"],
        properties: {
          slots: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["name"],
              properties: { name: { type: "string" } },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
    ...overrides,
  };
  value.digest = computeRecipeDigest(value);
  return value;
}

function successReceipt(operation, fields = {}) {
  return {
    ok: true,
    operation,
    session_id: fields.session_id ?? "bsn_fixture",
    trace_id: fields.trace_id ?? "trc_fixture",
    action_id: "act_fixture",
    provider: fields.provider ?? "local",
    status: operation === "stop_session" ? "stopped" : "succeeded",
    label: "task_succeeded",
    current_url: fields.current_url ?? null,
    evidence: fields.evidence ?? {},
    challenge: null,
    retry_hint: null,
    human_required: false,
    error: null,
    ...(fields.action ? { action: fields.action } : {}),
    ...(fields.page_map ? { page_map: fields.page_map } : {}),
  };
}

function parameterizedRecipe() {
  const source = recipe({
    schema_version: 2,
    entry_guards: [],
    nodes: [
      {
        id: "open_source",
        kind: "navigate",
        url: {
          literal: "https://example.test/golf?date=2026-08-01",
        },
        proof: { kind: "url_contains", text: "/golf" },
      },
      recipe().nodes[2],
    ],
  });
  const dateSlot = enumerateEligibleRecipeSlots(source).find((slot) => (
    slot.component === "query" && slot.name === "date"
  ));
  const draft = deriveParameterizedRecipe({
    source,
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
  const value = {
    ...draft,
    recipe_version: 2,
    digest: "sha256:placeholder",
  };
  value.digest = computeRecipeDigest(value);
  return value;
}

function fakeClient(options = {}) {
  const calls = [];
  let actionIndex = 0;
  const succeeded = (operation, fields = {}) => successReceipt(operation, {
    provider: options.provider ?? "local",
    ...fields,
  });
  return {
    calls,
    capabilities() {
      return { provider: options.provider ?? "local" };
    },
    async start_session(input, context) {
      calls.push(["start_session", input, context]);
      return options.start ?? succeeded("start_session");
    },
    async run_action(input, context) {
      calls.push(["run_action", input, context]);
      const failure = options.actionFailures?.[actionIndex];
      actionIndex += 1;
      return failure ?? succeeded("run_action", {
        current_url: input.action.type === "navigate"
          ? "https://example.test/golf"
          : "https://example.test/availability?day=friday",
        action: { proof: { status: "passed", items: [] } },
      });
    },
    async page_map(_input, context) {
      calls.push(["page_map", context]);
      const elementLabels = options.elementLabels ?? [
        "Tee time 07:30",
        "Tee time 08:10",
      ];
      return options.pageMapReceipt ?? succeeded("page_map", {
        current_url: "https://example.test/availability?day=friday",
        page_map: options.pageMap ?? {
          source: "agent-browser",
          scope: "viewport",
          url: "https://example.test/availability?day=friday",
          text: elementLabels.join("\n"),
          text_truncated: false,
          content: [],
          content_count: 0,
          max_content_items: 200,
          content_truncated: false,
          content_complete: true,
          elements: elementLabels.map((label, index) => ({
            ref: `e${index + 1}`,
            role: "link",
            label,
            visible: true,
            enabled: true,
          })),
          element_count: elementLabels.length,
          raw_element_count: elementLabels.length,
          max_elements: 100,
          truncated: false,
        },
      });
    },
    async run_command(input, context) {
      calls.push(["run_command", input, context]);
      return succeeded("run_command", {
        evidence: {
          screenshot: {
            kind: "screenshot",
            evidence_id: "evd_failure",
            trace_id: context.trace_id,
            ref: "/private/screenshot.png",
            content_type: "image/png",
          },
        },
      });
    },
    async stop_session(_input, context) {
      calls.push(["stop_session", context]);
      return options.stop ?? succeeded("stop_session");
    },
  };
}

test("healthy replay returns proved output with no model calls and confirmed cleanup", async () => {
  const client = fakeClient();
  const result = await replayRecipe({
    client,
    recipe: recipe(),
    inputs: {},
    context: {
      idFactory: () => "fixed-id",
      now: (() => {
        let tick = 0;
        return () => new Date(Date.UTC(2026, 6, 27, 0, 0, tick++));
      })(),
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "acquisition_complete");
  assert.deepEqual(result.output, {
    slots: [{ name: "Tee time 07:30" }, { name: "Tee time 08:10" }],
  });
  assert.deepEqual(result.execution, {
    browsey_model_calls: 0,
    browsey_model_tokens: 0,
    browser_ms: 1000,
    proxy_bytes: null,
  });
  assert.equal(result.failure, null);
  assert.equal(client.calls.at(-1)[0], "stop_session");
  assert.equal(client.calls.some(([kind]) => kind === "run_command"), false);

  const traceIds = client.calls
    .flatMap((call) => call.filter((value) => value?.trace_id).map((value) => value.trace_id));
  assert.deepEqual([...new Set(traceIds)], [result.trace_id]);
});

test("the same healthy Recipe replay contract runs against a Steel-bound client", async () => {
  const result = await replayRecipe({
    client: fakeClient({ provider: "steel" }),
    recipe: recipe(),
    inputs: {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.provider, "steel");
  assert.equal(result.status, "acquisition_complete");
  assert.equal(result.execution.browsey_model_calls, 0);
});

test("Recipe v3 binds before acquisition, installs network policy, and keeps values private", async () => {
  const client = fakeClient({
    elementLabels: ["Tee time 2026-08-08"],
  });
  const value = parameterizedRecipe();
  const result = await replayRecipe({
    client,
    recipe: value,
    inputs: { play_date: "2026-08-08" },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(client.calls[0].slice(0, 2), [
    "start_session",
    {
      network_policy: {
        allowed_hosts: ["example.test"],
        allow_private_networks: false,
      },
    },
  ]);
  const navigation = client.calls.find(([kind]) => kind === "run_action")[1];
  assert.equal(
    navigation.action.url,
    "https://example.test/golf?date=2026-08-08",
  );
  assert.deepEqual(navigation.postcondition, {
    kind: "url_matches",
    url: "https://example.test/golf?date=2026-08-08",
    ignore_query_order: true,
  });
  assert.deepEqual(result.output, {
    slots: [{ name: "[redacted-command-value]" }],
  });
  assert.equal(JSON.stringify(result).includes("2026-08-08"), false);
  assert.deepEqual(
    getReplayParameterValues(result).map(({ input_name, canonical }) => ({
      input_name,
      canonical,
    })),
    [{ input_name: "play_date", canonical: "2026-08-08" }],
  );
});

test("Recipe v3 rejects invalid inputs before acquiring a browser", async () => {
  const client = fakeClient();
  const result = await replayRecipe({
    client,
    recipe: parameterizedRecipe(),
    inputs: { play_date: "tomorrow" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.failure.label, "validation_failed");
  assert.deepEqual(client.calls, []);
});

test("Recipe v2 entry guards fail before node zero, preserve the label, and still clean up", async () => {
  const guardedRecipe = recipe({
    schema_version: 2,
    entry_guards: [{
      id: "authenticated",
      proof: { kind: "text_visible", text: "Account Settings" },
      failure_label: "auth_required",
    }],
  });
  const client = fakeClient();

  const result = await replayRecipe({
    client,
    recipe: guardedRecipe,
    inputs: {},
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.failure.label, "auth_required");
  assert.equal(result.failure.node_id, "authenticated");
  assert.equal(result.failure.node_index, -1);
  assert.equal(result.human_required, true);
  assert.deepEqual(
    client.calls.map(([kind]) => kind),
    ["start_session", "page_map", "run_command", "stop_session"],
  );
  assert.ok(
    result.proofs.some((proof) => (
      proof.node_id === "authenticated" &&
      proof.kind === "entry_guard" &&
      proof.ok === false
    )),
  );
});

test("Recipe v2 evaluates passing entry guards once before ordinary nodes", async () => {
  const guardedRecipe = recipe({
    schema_version: 2,
    entry_guards: [{
      id: "authenticated",
      proof: { kind: "text_visible", text: "Tee time 07:30" },
      failure_label: "auth_required",
    }],
  });
  const client = fakeClient();

  const result = await replayRecipe({
    client,
    recipe: guardedRecipe,
    inputs: {},
  });

  assert.equal(result.ok, true);
  assert.equal(
    client.calls.filter(([kind]) => kind === "page_map").length,
    2,
  );
  assert.ok(
    result.proofs.some((proof) => (
      proof.node_id === "authenticated" &&
      proof.kind === "entry_guard" &&
      proof.ok === true
    )),
  );
});

test("Recipe v2 prefers the fixed direct-DOM guard inspector when available", async () => {
  const guardedRecipe = recipe({
    schema_version: 2,
    entry_guards: [{
      id: "spinner_gone",
      proof: { kind: "gone", target: ".spinner" },
      failure_label: "page_drifted",
    }],
  });
  const client = fakeClient();
  let inspections = 0;
  client[ENTRY_GUARD_INSPECTOR] = async ({ guards }) => {
    inspections += 1;
    assert.equal(guards[0].proof.target, ".spinner");
    return {
      ok: true,
      proofs: [{
        guard_id: "spinner_gone",
        kind: "gone",
        ok: true,
      }],
    };
  };

  const result = await replayRecipe({
    client,
    recipe: guardedRecipe,
    inputs: {},
  });

  assert.equal(result.ok, true);
  assert.equal(inspections, 1);
  assert.equal(
    client.calls.filter(([kind]) => kind === "page_map").length,
    1,
  );
});

test("deterministic target drift fails closed, captures evidence, and cleans up", async () => {
  const client = fakeClient({
    actionFailures: [
      null,
      {
        ...successReceipt("run_action"),
        ok: false,
        status: "failed",
        label: "target_not_found",
        retry_hint: "Re-observe the page.",
        error: { label: "target_not_found", message: "Target not found." },
      },
    ],
  });

  const result = await replayRecipe({ client, recipe: recipe(), inputs: {} });

  assert.equal(result.ok, false);
  assert.equal(result.status, "repair_required");
  assert.equal(result.output, null);
  assert.equal(result.failure.node_id, "open_friday");
  assert.equal(result.failure.label, "target_not_found");
  assert.ok(result.evidence_refs.some((entry) => entry.kind === "screenshot"));
  assert.deepEqual(
    client.calls.map(([kind]) => kind),
    ["start_session", "run_action", "run_action", "run_command", "stop_session"],
  );
});

test("provider failure is not mislabeled as drift", async () => {
  const client = fakeClient({
    actionFailures: [
      {
        ...successReceipt("run_action"),
        ok: false,
        status: "failed",
        label: "provider_failed",
        retry_hint: "Retry later.",
        error: { label: "provider_failed", message: "Provider unavailable." },
      },
    ],
  });
  const result = await replayRecipe({ client, recipe: recipe(), inputs: {} });
  assert.equal(result.status, "failed");
  assert.equal(result.failure.label, "provider_failed");
  assert.equal(result.output, null);
  assert.equal(client.calls.at(-1)[0], "stop_session");
});

test("every browser challenge fails even after useful acquisition", async () => {
  const baseRecipe = recipe();
  const extractionThenChallenge = recipe({
    nodes: [
      baseRecipe.nodes[2],
      baseRecipe.nodes[1],
    ],
  });

  for (const label of [
    "auth_required",
    "email_verification_required",
    "mfa_required",
    "captcha_required",
    "human_required",
  ]) {
    const client = fakeClient({
      actionFailures: [{
        ...successReceipt("run_action"),
        ok: false,
        status: "blocked",
        label,
        human_required: false,
        error: { label, message: "raw provider challenge" },
      }],
    });
    const result = await replayRecipe({
      client,
      recipe: extractionThenChallenge,
      inputs: {},
    });

    assert.equal(result.status, "failed", label);
    assert.equal(result.ok, false, label);
    assert.equal(result.output, null, label);
    assert.equal(result.human_required, true, label);
    assert.equal(result.failure.label, label);
  }
});

test("challenge truth survives cleanup failure without becoming partial", async () => {
  const baseRecipe = recipe();
  const client = fakeClient({
    actionFailures: [{
      ...successReceipt("run_action"),
      ok: false,
      status: "blocked",
      label: "captcha_required",
      human_required: true,
      challenge: {
        label: "captcha_required",
        description: "provider endpoint wss://cdp.provider.test/token=secret",
      },
      error: { label: "captcha_required", message: "raw provider challenge" },
    }],
    stop: {
      ...successReceipt("stop_session"),
      ok: false,
      status: "failed",
      label: "cleanup_failed",
      error: { label: "cleanup_failed", message: "wss://cdp.provider.test/raw" },
    },
  });

  const result = await replayRecipe({
    client,
    recipe: recipe({ nodes: [baseRecipe.nodes[2], baseRecipe.nodes[1]] }),
    inputs: {},
  });

  assert.equal(result.status, "failed");
  assert.equal(result.human_required, true);
  assert.deepEqual(result.challenge, {
    label: "captcha_required",
    description: "Browser interaction requires external intervention.",
  });
  assert.equal(result.failure.label, "cleanup_failed");
  assert.doesNotMatch(JSON.stringify(result), /cdp\.provider|token=secret/i);
});

test("cleanup failure after useful acquisition produces acquisition_partial", async () => {
  const client = fakeClient({
    stop: {
      ...successReceipt("stop_session"),
      ok: false,
      status: "failed",
      label: "cleanup_failed",
      retry_hint: "Retry cleanup.",
      error: { label: "cleanup_failed", message: "Cleanup unconfirmed." },
    },
  });
  const result = await replayRecipe({ client, recipe: recipe(), inputs: {} });
  assert.equal(result.status, "acquisition_partial");
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "cleanup_failed");
  assert.deepEqual(result.failure.details.cleanup_recovery, {
    operation: "stop_session",
    session_id: "bsn_fixture",
  });
  assert.match(result.failure.retry_hint, /stop_session/);
  assert.equal(
    client.calls.filter(([kind]) => kind === "stop_session").length,
    2,
  );
});

test("invalid and malformed Recipes return a closed failed receipt without browser calls", async () => {
  for (const value of [null, {}, { recipe_id: "partial" }]) {
    const client = fakeClient();
    const result = await replayRecipe({ client, recipe: value, inputs: {} });
    assert.equal(result.ok, false);
    assert.equal(result.status, "failed");
    assert.equal(result.failure.label, "invalid_recipe");
    assert.deepEqual(result.recipe, { id: null, version: null, digest: null });
    assert.deepEqual(client.calls, []);
  }
});

test("replay emits only opaque public evidence references", async () => {
  const client = fakeClient({
    start: successReceipt("start_session", {
      evidence: {
        local: {
          kind: "screenshot",
          evidence_id: "evd_local",
          trace_id: "trc_fixture",
          content_type: "image/png",
          ref: "/private/evidence.png",
        },
        cdp: {
          kind: "cdp",
          ref: "wss://cdp.provider.test/session",
        },
        provider: {
          kind: "artifact",
          ref: "https://provider.test/evidence/raw",
        },
        secret: {
          kind: "artifact",
          ref: "opaque://evd_secret?token=secret",
        },
        safe: {
          kind: "screenshot",
          evidence_id: "evd_safe",
          trace_id: "trc_fixture",
          content_type: "image/png",
          ref: "opaque://evd_safe",
        },
      },
    }),
  });

  const result = await replayRecipe({ client, recipe: recipe(), inputs: {} });
  assert.equal(result.ok, true);
  assert.ok(result.evidence_refs.some(({ ref }) => ref === "opaque://evd_safe"));
  const serialized = JSON.stringify(result.evidence_refs);
  assert.doesNotMatch(serialized, /private|cdp\.provider|provider\.test|token=secret/i);
});
