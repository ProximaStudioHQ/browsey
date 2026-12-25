import assert from "node:assert/strict";
import test from "node:test";

import { PROTOCOL_GUARD_CONTROL } from "../../src/providers/local/protocol-guard.mjs";
import { replayRecipe } from "../../src/recipes/replay.mjs";
import { recipeV4 } from "./interactive-fixture.mjs";

function success(operation, fields = {}) {
  return {
    ok: true,
    operation,
    session_id: "bsn_fixture",
    trace_id: "trc_fixture",
    action_id: "act_fixture",
    provider: "local",
    status: operation === "stop_session" ? "stopped" : "succeeded",
    label: "task_succeeded",
    current_url: fields.current_url ?? null,
    challenge: null,
    retry_hint: null,
    human_required: false,
    error: null,
    ...fields,
  };
}

function clientFixture(options = {}) {
  const calls = [];
  const state = { submitted: false, values: new Map(), dispatch: false };
  const pageMap = () => ({
    source: "agent-browser",
    scope: "viewport",
    url: state.submitted
      ? "https://golf.example/search?date=2026-08-10&players=2"
      : "https://golf.example/search",
    text: state.submitted ? "Tee times\nTee time 07:30" : "Golf search",
    text_truncated: false,
    content: [],
    content_count: 0,
    max_content_items: 200,
    content_truncated: false,
    content_complete: true,
    elements: state.submitted
      ? [
          { ref: "r1", role: "region", label: "Tee times", visible: true, enabled: true },
          { ref: "e1", role: "link", label: "Tee time 07:30", visible: true, enabled: true },
        ]
      : [],
    element_count: state.submitted ? 2 : 0,
    raw_element_count: state.submitted ? 2 : 0,
    max_elements: 100,
    truncated: false,
  });
  return {
    calls,
    capabilities: () => ({
      provider: "local",
      protocol_read_only: { supported: true },
    }),
    async start_session(input) {
      calls.push(["start_session", input]);
      return success("start_session", { current_url: input.url });
    },
    async page_map(input) {
      calls.push(["page_map", input]);
      return success("page_map", { current_url: pageMap().url, page_map: pageMap() });
    },
    async run_action(input) {
      calls.push(["run_action", input]);
      if (["fill", "select"].includes(input.action.type)) {
        state.values.set(input.action.target.name, input.action.value);
      }
      if (["check", "uncheck"].includes(input.action.type)) {
        state.values.set(input.action.target.name, input.action.type === "check" ? "true" : "false");
      }
      if (input.action.type === "click") state.submitted = true;
      return success("run_action", {
        current_url: pageMap().url,
        action: { proof: { status: "passed", items: [] } },
      });
    },
    async run_command() {
      return success("run_command", { evidence: {} });
    },
    async stop_session() {
      const attestation = options.attestation ?? {
        mode: "protocol_read_only_v1",
        complete: true,
        active: false,
        violated: false,
        violation_kind: null,
        dispatch_observed: state.dispatch,
        allowed_requests: 4,
        blocked_requests: 0,
      };
      return success("stop_session", { output: { protocol_read_only: attestation } });
    },
    async [PROTOCOL_GUARD_CONTROL](input) {
      calls.push(["guard", input.operation]);
      if (input.operation === "inspect_control") {
        if (options.controlFailure) return { ok: false, label: "target_not_actionable" };
        return {
          ok: true,
          label: null,
          satisfied: state.values.get(input.target.name) === input.expected,
        };
      }
      if (input.operation === "inspect_get_form") {
        return options.formFailure
          ? { ok: false, label: "protocol_policy_violation" }
          : { ok: true, label: null };
      }
      if (input.operation === "inspect_result_proofs") {
        return {
          ok: true,
          results: input.proofs.map((proof) => ({ kind: proof.kind, ok: state.submitted })),
        };
      }
      if (input.operation === "mark_dispatch") {
        state.dispatch = true;
        return { complete: true, active: true, violated: false };
      }
      throw new Error("unexpected guard operation");
    },
  };
}

test("Recipe v4 fills typed controls, proves a native GET submit, extracts, and attests cleanup", async () => {
  const client = clientFixture();
  const result = await replayRecipe({
    client,
    recipe: recipeV4(),
    inputs: { play_date: "2026-08-10", players: 2 },
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, "acquisition_complete");
  assert.deepEqual(result.output, { slots: [{ name: "Tee time 07:30" }] });
  assert.equal(result.execution.browsey_model_calls, 0);
  assert.deepEqual(client.calls[0], ["start_session", {
    url: "https://golf.example/search",
    profile_writeback: false,
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["golf.example"],
      allow_private_networks: false,
    },
  }]);
  assert.deepEqual(
    client.calls.filter(([kind]) => kind === "run_action").map(([, input]) => input.action.type),
    ["fill", "fill", "click"],
  );
  assert.ok(client.calls
    .filter(([kind, input]) => kind === "run_action" && input.action.type === "fill")
    .every(([, input]) => input.action.secret === false));
  assert.deepEqual(
    client.calls.find(([kind, input]) => kind === "run_action" && input.action.type === "click")[1].postcondition,
    { kind: "url_changed" },
  );
  assert.ok(result.proofs.some((proof) => proof.kind === "protocol_read_only" && proof.ok));
});

test("Recipe v4 refuses an unproved GET form before dispatch and returns null output", async () => {
  const client = clientFixture({ formFailure: true });
  const result = await replayRecipe({
    client,
    recipe: recipeV4(),
    inputs: { play_date: "2026-08-10", players: 2 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "protocol_policy_violation");
  assert.equal(client.calls.some(([kind, operation]) => kind === "guard" && operation === "mark_dispatch"), false);
});

test("lost final attestation after dispatch is effect-uncertain with no automatic retry", async () => {
  const client = clientFixture({
    attestation: {
      mode: "protocol_read_only_v1",
      complete: false,
      active: false,
      violated: false,
      violation_kind: null,
      dispatch_observed: true,
      allowed_requests: 3,
      blocked_requests: 0,
    },
  });
  const result = await replayRecipe({
    client,
    recipe: recipeV4(),
    inputs: { play_date: "2026-08-10", players: 2 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "effect_uncertain");
  assert.equal(result.failure.retry_hint, null);
});

test("Recipe schema v5 preserves the complete v4 interactive machinery unchanged", async () => {
  const client = clientFixture();
  const result = await replayRecipe({
    client,
    recipe: recipeV4({ schema_version: 5 }),
    inputs: { play_date: "2026-08-10", players: 2 },
  });

  assert.equal(result.ok, true, JSON.stringify(result.failure));
  assert.equal(result.status, "acquisition_complete");
  assert.deepEqual(result.output, { slots: [{ name: "Tee time 07:30" }] });
  assert.deepEqual(
    client.calls.filter(([kind]) => kind === "run_action").map(([, input]) => input.action.type),
    ["fill", "fill", "click"],
  );
  assert.ok(result.proofs.some((proof) => proof.kind === "protocol_read_only" && proof.ok));
});

test("Recipe v4 rejects a provider without the guard before browser acquisition", async () => {
  let starts = 0;
  const client = clientFixture();
  client.capabilities = () => ({ provider: "other", protocol_read_only: { supported: false } });
  client.start_session = async () => { starts += 1; };
  const result = await replayRecipe({
    client,
    recipe: recipeV4(),
    inputs: { play_date: "2026-08-10", players: 2 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failure.label, "unsupported_capability");
  assert.equal(starts, 0);
});
