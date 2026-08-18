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

function v5PromotionSpec(overrides = {}) {
  return {
    schema_version: 5,
    recipe_id: "news-show-more",
    tool: {
      name: "news_show_more",
      title: "News feed",
      description: "Collect the complete story list behind a Show more button.",
    },
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["news.example"],
      allow_private_networks: false,
    },
    input_schema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    session: { profile_key_input: null },
    nodes: [
      {
        capture_sequence: 1,
        id: "open_feed",
        kind: "navigate",
        url: {
          origin: "https://news.example",
          path: [{ literal: "feed" }],
          query: [],
          fragment: { path: "", query: [] },
        },
        proof: { kind: "url_matches_declared", ignore_query_order: true },
      },
      {
        capture_sequence: 2,
        id: "load_all",
        kind: "click_button",
        target: { role: "button", name: "Show more", exact: true },
        repeat: {
          max_clicks: 3,
          progress: {
            kind: "semantic_count_grows",
            match: { role: "link", name_prefix: "Story " },
          },
          terminal: { kind: "target_gone" },
        },
        result_proofs: [
          {
            kind: "semantic_gone",
            target: { role: "button", name: "Show more", exact: true },
          },
        ],
      },
      {
        capture_sequence: 4,
        id: "collect_stories",
        kind: "extract_page_map",
        collection: "elements",
        match: { role: "link", name_prefix: "Story " },
        project: ["name"],
        output_path: "stories",
        proof: { require_untruncated: true, min_items: 1, max_items: 20, unique_by: ["name"] },
      },
    ],
    output_contract: {
      schema_id: "news-stories",
      schema_version: 1,
      json_schema: {
        type: "object",
        properties: {
          stories: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
              additionalProperties: false,
            },
          },
        },
        required: ["stories"],
        additionalProperties: false,
      },
    },
    ...overrides,
  };
}

const guardedStart = {
  url: "https://news.example/feed",
  profile_writeback: false,
  network_policy: {
    mode: "protocol_read_only_v1",
    allowed_hosts: ["news.example"],
    allow_private_networks: false,
  },
};

function clickInput(name) {
  return {
    session_id: "bsn_fixture",
    action: { type: "click", target: { role: "button", name, exact: true } },
    postcondition: { kind: "none" },
  };
}

const attestedStop = receipt("stop_session", {
  output: {
    protocol_read_only: {
      complete: true,
      active: false,
      violated: false,
      dispatch_observed: true,
    },
  },
});

async function guardedClickCapture({ clicks = 2, stop = attestedStop } = {}) {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    guardedStart,
    receipt("start_session", { current_url: "https://news.example/feed" }),
  );
  for (let index = 0; index < clicks; index += 1) {
    await append(
      captureStore,
      captureId,
      "run_action",
      clickInput("Show more"),
      receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
    );
  }
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: pageMap() }),
  );
  await append(captureStore, captureId, "stop_session", { session_id: "bsn_fixture" }, stop);
  const capture = await captureStore.finalize(captureId);
  return { capture, recipeStore };
}

test("a guarded repeated proved click capture promotes to Recipe v5", async () => {
  const { capture, recipeStore } = await guardedClickCapture();
  const result = await promoteCapture({ capture, spec: v5PromotionSpec(), recipeStore });
  assert.equal(result.ok, true, JSON.stringify(result.reasons));
  assert.equal(result.recipe.schema_version, 5);
  assert.deepEqual(result.recipe.nodes.map((node) => node.kind), [
    "navigate",
    "click_button",
    "extract_page_map",
  ]);
  assert.equal(result.recipe.nodes[1].repeat.max_clicks, 3);
});

test("promotion rejects a repeated captured click that no repeat declaration covers", async () => {
  const { capture, recipeStore } = await guardedClickCapture();
  const spec = v5PromotionSpec();
  delete spec.nodes[1].repeat;
  spec.nodes[1].result_proofs = [
    { kind: "semantic_visible", target: { role: "region", name: "Details", exact: true } },
  ];
  const result = await promoteCapture({ capture, spec, recipeStore });
  assert.equal(result.ok, false);
  assert.equal(result.status, "not_compilable");
  assert.ok(result.reasons.some((reason) => (
    reason.code === "unsupported_operation" && reason.sequence === 3
  )));
});

test("repeat coverage never reaches a same-named click captured before the mapped click", async () => {
  const { capture, recipeStore } = await guardedClickCapture();
  const spec = v5PromotionSpec();
  spec.nodes[1].capture_sequence = 3;
  const result = await promoteCapture({ capture, spec, recipeStore });
  assert.equal(result.ok, false);
  assert.equal(result.status, "not_compilable");
  assert.ok(result.reasons.some((reason) => (
    reason.code === "unsupported_operation" && reason.sequence === 2
  )));
});

test("repeat coverage stops at the next explicitly mapped interaction", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    guardedStart,
    receipt("start_session", { current_url: "https://news.example/feed" }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    clickInput("Show more"),
    receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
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
    "run_action",
    clickInput("Show more"),
    receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
  );
  await append(captureStore, captureId, "stop_session", { session_id: "bsn_fixture" }, attestedStop);
  const capture = await captureStore.finalize(captureId);

  const spec = v5PromotionSpec();
  spec.nodes[2].capture_sequence = 3;
  const result = await promoteCapture({ capture, spec, recipeStore });
  assert.equal(result.ok, false);
  assert.equal(result.status, "not_compilable");
  assert.ok(result.reasons.some((reason) => (
    reason.code === "unsupported_operation" && reason.sequence === 4
  )));
});

test("a same-named click on a later captured page is never covered by an earlier repeat", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    guardedStart,
    receipt("start_session", { current_url: "https://news.example/feed" }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    clickInput("Show more"),
    receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    {
      session_id: "bsn_fixture",
      action: { type: "navigate", url: "https://news.example/page-2" },
      postcondition: { kind: "url_contains", text: "/page-2" },
    },
    receipt("run_action", {
      current_url: "https://news.example/page-2",
      action: { proof: { passed: true, items: [] } },
    }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    clickInput("Show more"),
    receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: pageMap() }),
  );
  await append(captureStore, captureId, "stop_session", { session_id: "bsn_fixture" }, attestedStop);
  const capture = await captureStore.finalize(captureId);

  const spec = v5PromotionSpec();
  spec.nodes.splice(2, 0, {
    capture_sequence: 3,
    id: "open_page_two",
    kind: "navigate",
    url: {
      origin: "https://news.example",
      path: [{ literal: "page-2" }],
      query: [],
      fragment: { path: "", query: [] },
    },
    proof: { kind: "url_matches_declared", ignore_query_order: true },
  });
  spec.nodes[3].capture_sequence = 5;
  const result = await promoteCapture({ capture, spec, recipeStore });
  assert.equal(result.ok, false);
  assert.equal(result.status, "not_compilable");
  assert.ok(result.reasons.some((reason) => (
    reason.code === "unsupported_operation" && reason.sequence === 4
  )));
});

test("promotion rejects a click declaration that mismatches the captured button", async () => {
  const { capture, recipeStore } = await guardedClickCapture({ clicks: 1 });
  const spec = v5PromotionSpec();
  spec.nodes[1].target = { role: "button", name: "Load more", exact: true };
  spec.nodes[1].result_proofs = [
    { kind: "semantic_gone", target: { role: "button", name: "Load more", exact: true } },
  ];
  const result = await promoteCapture({ capture, spec, recipeStore });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.code === "unsupported_action"));
});

test("Recipe v5 promotion rejects a captured native GET-form submitter", async () => {
  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    guardedStart,
    receipt("start_session", { current_url: "https://news.example/feed" }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    clickInput("Show more"),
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
  await append(captureStore, captureId, "stop_session", { session_id: "bsn_fixture" }, attestedStop);
  const capture = await captureStore.finalize(captureId);

  const result = await promoteCapture({ capture, spec: v5PromotionSpec(), recipeStore });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.code === "unsupported_action"));
});

test("Recipe v5 promotion requires guarded start and complete protocol attestation", async () => {
  const unattested = await guardedClickCapture({ stop: receipt("stop_session") });
  const result = await promoteCapture({
    capture: unattested.capture,
    spec: v5PromotionSpec(),
    recipeStore: unattested.recipeStore,
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.code === "incomplete_observation"));

  const { captureId, captureStore, recipeStore } = await fixture();
  await append(
    captureStore,
    captureId,
    "start_session",
    { url: "https://news.example/feed" },
    receipt("start_session", { current_url: "https://news.example/feed" }),
  );
  await append(
    captureStore,
    captureId,
    "run_action",
    clickInput("Show more"),
    receipt("run_action", { action: { proof: { passed: true, items: [] } } }),
  );
  await append(
    captureStore,
    captureId,
    "page_map",
    { session_id: "bsn_fixture" },
    receipt("page_map", { page_map: pageMap() }),
  );
  await append(captureStore, captureId, "stop_session", { session_id: "bsn_fixture" }, attestedStop);
  const capture = await captureStore.finalize(captureId);
  const unguarded = await promoteCapture({ capture, spec: v5PromotionSpec(), recipeStore });
  assert.equal(unguarded.ok, false);
  assert.ok(unguarded.reasons.some((reason) => (
    reason.code === "unsupported_operation" && reason.operation === "start_session"
  )));
});

test("Recipe v5 promotion input must satisfy the closed click schema", async () => {
  const { capture, recipeStore } = await guardedClickCapture();
  const spec = v5PromotionSpec();
  spec.nodes[1].repeat.max_clicks = 100;
  const result = await promoteCapture({ capture, spec, recipeStore });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.some((reason) => reason.code === "invalid_recipe"));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "browsey-click-promote-"));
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

async function append(store, captureId, operation, input, result, captureMetadata) {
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
    capture_metadata: captureMetadata ?? (
      operation === "run_action" &&
      input?.action?.type === "click" &&
      input.action.target?.role === "button"
        ? { button_kind: "plain_button" }
        : null
    ),
  });
  return store.complete(captureId, reservation.sequence, record);
}

function pageMap() {
  return {
    source: "agent-browser",
    scope: "viewport",
    url: "https://news.example/feed",
    text: "Feed",
    text_truncated: false,
    content: [],
    content_count: 0,
    max_content_items: 200,
    content_truncated: false,
    content_complete: true,
    elements: [
      { ref: "e0", role: "link", label: "Story 1", visible: true, enabled: true },
      { ref: "e1", role: "link", label: "Story 2", visible: true, enabled: true },
    ],
    element_count: 2,
    raw_element_count: 2,
    max_elements: 100,
    truncated: false,
  };
}
