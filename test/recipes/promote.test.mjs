import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createCaptureId } from "../../src/core/ids.mjs";
import { createCaptureRecord } from "../../src/capture/schema.mjs";
import { createFileCaptureStore } from "../../src/capture/store.mjs";
import { promoteCapture } from "../../src/recipes/promote.mjs";
import { createFileRecipeStore } from "../../src/recipes/store.mjs";

function receipt(operation, fields = {}) {
  return {
    ok: fields.ok ?? true,
    operation,
    provider: "local",
    session_id: "bsn_fixture",
    trace_id: `trc_${operation.replaceAll("_", "")}`,
    action_id: `act_${operation.replaceAll("_", "")}`,
    status: fields.ok === false ? "failed" : operation === "stop_session" ? "stopped" : "succeeded",
    label: fields.label ?? (fields.ok === false ? "task_failed" : "task_succeeded"),
    current_url: fields.current_url ?? null,
    evidence: {},
    challenge: null,
    retry_hint: null,
    human_required: false,
    error: fields.error ?? null,
    ...(fields.action ? { action: fields.action } : {}),
    ...(fields.page_map ? { page_map: fields.page_map } : {}),
    ...(fields.output ? { output: fields.output } : {}),
  };
}

function v4PromotionSpec() {
  return {
    schema_version: 4,
    recipe_id: "golf-get-form",
    tool: {
      name: "golf_get_form",
      title: "Golf availability",
      description: "Collect availability through a native GET form.",
    },
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["example.test"],
      allow_private_networks: false,
    },
    input_schema: {
      type: "object",
      properties: {
        play_date: {
          type: "string",
          title: "Play date",
          description: "Calendar date to search.",
          minLength: 10,
          maxLength: 10,
        },
      },
      required: ["play_date"],
      additionalProperties: false,
    },
    session: { profile_key_input: null },
    nodes: [
      {
        capture_sequence: 1,
        id: "open_search",
        kind: "navigate",
        url: {
          origin: "https://example.test",
          path: [{ literal: "golf" }],
          query: [],
          fragment: { path: "", query: [] },
        },
        proof: { kind: "url_matches_declared", ignore_query_order: true },
      },
      {
        capture_sequence: 2,
        id: "set_date",
        kind: "set_field",
        target: { role: "textbox", name: "Date", exact: true, control_type: "date" },
        value: { input: "play_date", codec: "date_v1" },
      },
      {
        capture_sequence: 3,
        id: "load_slots",
        kind: "submit_get_form",
        target: { role: "button", name: "Search", exact: true, control_type: "submit" },
        control_nodes: ["set_date"],
        result_proofs: [{ kind: "url_query_equals_input", query_key: "date", input: "play_date" }],
      },
      {
        capture_sequence: 4,
        id: "collect_slots",
        kind: "extract_page_map",
        collection: "elements",
        match: { role: "link", name_prefix: "Tee time " },
        project: ["name"],
        output_path: "slots",
        proof: { require_untruncated: true, min_items: 1, max_items: 10, unique_by: ["name"] },
      },
    ],
    output_contract: promotionSpec().output_contract,
  };
}

test("a guarded explicit native GET capture promotes to Recipe v4", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  const networkPolicy = {
    mode: "protocol_read_only_v1",
    allowed_hosts: ["example.test"],
    allow_private_networks: false,
  };
  await append(
    captureStore,
    captureId,
    "start_session",
    { url: "https://example.test/golf", network_policy: networkPolicy, profile_writeback: false },
    receipt("start_session", { current_url: "https://example.test/golf" }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    {
      session_id: "bsn_fixture",
      action: { type: "fill", target: { role: "textbox", name: "Date", exact: true }, value: "2026-08-10" },
      postcondition: { kind: "none" },
    },
    receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    {
      session_id: "bsn_fixture",
      action: { type: "click", target: { role: "button", name: "Search", exact: true } },
      postcondition: { kind: "page_changed" },
    },
    receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
    { button_kind: "native_get_form_submitter" },
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: pageMap() }),
  );
  await append(
    captureStore,
    captureId,
    "stop_session",
    { session_id: "bsn_fixture" },
    receipt("stop_session", {
      output: {
        protocol_read_only: {
          complete: true,
          active: false,
          violated: false,
          dispatch_observed: true,
        },
      },
    }),
  );
  const capture = await captureStore.finalize(captureId);
  const result = await promoteCapture({ capture, spec: v4PromotionSpec(), recipeStore });
  assert.equal(result.ok, true);
  assert.equal(result.recipe.schema_version, 4);
  assert.deepEqual(result.recipe.nodes.map((node) => node.kind), [
    "navigate",
    "set_field",
    "submit_get_form",
    "extract_page_map",
  ]);
});

test("Recipe v4 promotion rejects capture without complete protocol attestation", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    {
      url: "https://example.test/golf",
      network_policy: v4PromotionSpec().network_policy,
      profile_writeback: false,
    },
    receipt("start_session"),
  );
  await append(
    captureStore,
    captureId,
    "stop_session",
    { session_id: "bsn_fixture" },
    receipt("stop_session"),
  );
  const capture = await captureStore.finalize(captureId);
  const result = await promoteCapture({ capture, spec: v4PromotionSpec(), recipeStore });
  assert.equal(result.ok, false);
  assert.equal(result.status, "not_compilable");
  assert.ok(result.reasons.some((reason) => reason.code === "incomplete_observation"));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "browsey-promote-"));
  let id = 0;
  const idFactory = () => `fixed-identifier-${++id}`;
  const captureStore = createFileCaptureStore({
    root: path.join(root, "captures"),
    idFactory,
  });
  const recipeStore = createFileRecipeStore({
    root: path.join(root, "recipes"),
    idFactory,
  });
  const captureId = createCaptureId(idFactory);
  await captureStore.create({ capture_id: captureId });
  return { captureId, captureStore, recipeStore };
}

async function append(store, captureId, operation, input, result, captureMetadata = null) {
  const reservation = await store.reserve(captureId, {
    operation,
    provider: "local",
    session_id: operation === "start_session" ? null : "bsn_fixture",
  });
  const record = createCaptureRecord({
    capture_id: captureId,
    operation,
    input,
    receipt: result,
    provider: "local",
    capture_metadata: captureMetadata,
  });
  return store.complete(captureId, reservation.sequence, record);
}

function pageMap() {
  return {
    source: "agent-browser",
    scope: "viewport",
    url: "https://example.test/availability",
    text: "Tee time 07:30\nTee time 08:10",
    text_truncated: false,
    content: [],
    content_count: 0,
    max_content_items: 200,
    content_truncated: false,
    content_complete: true,
    elements: [
      { ref: "e1", role: "link", label: "Tee time 07:30", visible: true, enabled: true },
      { ref: "e2", role: "link", label: "Tee time 08:10", visible: true, enabled: true },
    ],
    element_count: 2,
    raw_element_count: 2,
    max_elements: 100,
    truncated: false,
  };
}

function promotionSpec(pageMapSequence = 3) {
  return {
    recipe_id: "golf-friday",
    extractions: [
      {
        page_map_sequence: pageMapSequence,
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
  };
}

test("a finalized representable capture promotes atomically to a candidate", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    { url: "https://example.test/golf" },
    receipt("start_session", { current_url: "https://example.test/golf" }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    {
      session_id: "bsn_fixture",
      action: {
        type: "click",
        target: { role: "link", name: "Friday tee times", exact: true },
      },
      postcondition: { kind: "url_contains", text: "/availability" },
    },
    receipt("run_action", {
      current_url: "https://example.test/availability",
      action: { proof: { passed: true, items: [] } },
    }),
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: pageMap() }),
  );
  await append(
    captureStore,
    captureId,
    "stop_session",
    { session_id: "bsn_fixture" },
    receipt("stop_session"),
  );
  const capture = await captureStore.finalize(captureId);

  const result = await promoteCapture({
    capture,
    spec: promotionSpec(),
    recipeStore,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, "candidate_created");
  assert.equal(result.recipe.recipe_version, 1);
  assert.deepEqual(result.recipe.nodes.map((node) => node.kind), [
    "navigate",
    "follow_link",
    "extract_page_map",
  ]);
  assert.equal((await recipeStore.inspect("golf-friday", { version: 1 })).lifecycle, "candidate");
});

test("manual entry guards promote to Recipe schema v2 without changing the node vocabulary", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    { url: "https://example.test/golf" },
    receipt("start_session", { current_url: "https://example.test/golf" }),
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: pageMap() }),
  );
  await append(
    captureStore,
    captureId,
    "stop_session",
    { session_id: "bsn_fixture" },
    receipt("stop_session"),
  );
  const capture = await captureStore.finalize(captureId);
  const spec = {
    ...promotionSpec(2),
    entry_guards: [{
      id: "authenticated",
      proof: { kind: "text_visible", text: "Tee time" },
      failure_label: "auth_required",
    }],
  };

  const result = await promoteCapture({ capture, spec, recipeStore });

  assert.equal(result.ok, true);
  assert.equal(result.recipe.schema_version, 2);
  assert.deepEqual(result.recipe.entry_guards, spec.entry_guards);
  assert.deepEqual(result.recipe.nodes.map((node) => node.kind), [
    "navigate",
    "extract_page_map",
  ]);
});

test("unsupported captured work rejects the whole promotion without a candidate", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    { url: "https://example.test/golf" },
    receipt("start_session", { current_url: "https://example.test/golf" }),
  );
  await append(
    captureStore,
    captureId,
    "run_command",
    { session_id: "bsn_fixture", command: ["click", "@e1"] },
    receipt("run_command"),
  );
  await append(
    captureStore,
    captureId,
    "stop_session",
    { session_id: "bsn_fixture" },
    receipt("stop_session"),
  );
  const capture = await captureStore.finalize(captureId);
  const result = await promoteCapture({
    capture,
    spec: promotionSpec(99),
    recipeStore,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "not_compilable");
  assert.ok(result.reasons.some((reason) => reason.code === "unsupported_operation"));
  assert.deepEqual(await recipeStore.list(), []);
});

test("an unselected incomplete page map is elided when selected evidence is complete", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    { url: "https://example.test/golf" },
    receipt("start_session", { current_url: "https://example.test/golf" }),
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: { ...pageMap(), content_complete: false } }),
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: pageMap() }),
  );
  await append(
    captureStore,
    captureId,
    "stop_session",
    { session_id: "bsn_fixture" },
    receipt("stop_session"),
  );
  const capture = await captureStore.finalize(captureId);

  const result = await promoteCapture({
    capture,
    spec: promotionSpec(3),
    recipeStore,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.recipe.nodes.map((node) => node.kind), [
    "navigate",
    "extract_page_map",
  ]);
});

test("a selected incomplete page map fails closed", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    { url: "https://example.test/golf" },
    receipt("start_session", { current_url: "https://example.test/golf" }),
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: { ...pageMap(), content_complete: false } }),
  );
  await append(
    captureStore,
    captureId,
    "stop_session",
    { session_id: "bsn_fixture" },
    receipt("stop_session"),
  );
  const capture = await captureStore.finalize(captureId);

  const result = await promoteCapture({
    capture,
    spec: promotionSpec(2),
    recipeStore,
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.code === "incomplete_observation"));
});
