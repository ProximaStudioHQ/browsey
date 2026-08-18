import assert from "node:assert/strict";
import test from "node:test";

import { PROTOCOL_GUARD_CONTROL } from "../../src/providers/local/protocol-guard.mjs";
import { replayRecipe } from "../../src/recipes/replay.mjs";
import { oneClickRecipeV5, recipeV5 } from "./click-fixture.mjs";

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

// A deterministic Show-more page: two stories per click, the button disappears
// after `clicksUntilGone` proved clicks. Options inject the failure modes.
function clientFixture(options = {}) {
  const calls = [];
  const guardOps = [];
  const state = {
    stories: options.initialStories ?? 2,
    buttonPresent: options.buttonPresent ?? true,
    detailsVisible: false,
    clicks: 0,
    dispatch: false,
    transientDisabledInspections: 0,
  };
  const pageMap = () => ({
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
    elements: Array.from({ length: state.stories }, (_, index) => ({
      ref: `e${index}`,
      role: "link",
      label: `Story ${index + 1}`,
      visible: true,
      enabled: true,
    })),
    element_count: state.stories,
    raw_element_count: state.stories,
    max_elements: 100,
    truncated: false,
  });
  return {
    calls,
    guardOps,
    state,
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
      if (input.action.type === "click") {
        state.clicks += 1;
        if (options.clickReceiptFails) {
          return { ...success("run_action"), ok: false, label: "action_failed" };
        }
        if (options.clickHasNoEffect !== true) {
          state.stories += 2;
          state.detailsVisible = true;
          if (state.clicks >= (options.clicksUntilGone ?? 2)) {
            state.buttonPresent = false;
          } else {
            state.transientDisabledInspections =
              options.transientDisabledInspectionsAfterProgress ?? 0;
          }
        }
      }
      return success("run_action", {
        current_url: pageMap().url,
        action: { proof: { status: "passed", items: [] } },
      });
    },
    async run_command() {
      return success("run_command", { evidence: {} });
    },
    async stop_session() {
      if (options.stopFails) {
        return { ...success("stop_session"), ok: false, label: "cleanup_failed" };
      }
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
      guardOps.push(input.operation);
      if (options.uncertainAfterClicks !== undefined &&
        state.clicks >= options.uncertainAfterClicks &&
        input.operation !== "mark_dispatch") {
        const error = new Error("Protocol guard lost complete request interception.");
        error.code = "EFFECT_UNCERTAIN";
        throw error;
      }
      if (input.operation === "inspect_click_button") {
        if (options.clickInspection) return options.clickInspection;
        if (state.transientDisabledInspections > 0) {
          state.transientDisabledInspections -= 1;
          return { ok: false, label: "target_not_actionable" };
        }
        return state.buttonPresent
          ? { ok: true, label: null, resolution: "actionable" }
          : { ok: true, label: null, resolution: "gone" };
      }
      if (input.operation === "count_semantic") {
        return { ok: true, label: null, count: state.stories };
      }
      if (input.operation === "inspect_result_proofs") {
        return {
          ok: true,
          results: input.proofs.map((proof) => ({
            kind: proof.kind,
            ok: proof.kind === "semantic_gone"
              ? !state.buttonPresent
              : proof.kind === "semantic_visible"
                ? state.detailsVisible
                : false,
          })),
        };
      }
      if (input.operation === "mark_dispatch") {
        state.dispatch = true;
        return { complete: true, active: true, violated: false };
      }
      throw new Error(`unexpected guard operation: ${input.operation}`);
    },
  };
}

// A synthetic monotonic clock so no-progress polling never sleeps for real.
function fakeClock() {
  let elapsed = 0;
  return {
    monotonicNow: () => elapsed,
    delay: async (ms) => { elapsed += ms; },
  };
}

test("Recipe v5 repeats a proved Show-more click to the terminal state and extracts everything", async () => {
  const client = clientFixture();
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });

  assert.equal(result.ok, true, JSON.stringify(result.failure));
  assert.equal(result.status, "acquisition_complete");
  assert.equal(result.output.stories.length, 6);
  assert.equal(client.state.clicks, 2);
  assert.equal(client.guardOps.filter((op) => op === "mark_dispatch").length, 2);
  const clicks = client.calls.filter(
    ([kind, input]) => kind === "run_action" && input.action.type === "click",
  );
  assert.equal(clicks.length, 2);
  assert.deepEqual(clicks[0][1].action.target, { role: "button", name: "Show more", exact: true });
  assert.deepEqual(clicks[0][1].postcondition, { kind: "page_changed" });
  assert.equal(result.proofs.filter((proof) => proof.kind === "click_progress" && proof.ok).length, 2);
  assert.ok(result.proofs.some((proof) => proof.kind === "click_terminal" && proof.ok));
  assert.ok(result.proofs.some((proof) => proof.kind === "protocol_read_only" && proof.ok));
});

test("every repeat iteration re-resolves the target and marks dispatch before the one click", async () => {
  const client = clientFixture();
  await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  const clickOps = client.guardOps.filter((op) => (
    ["inspect_click_button", "mark_dispatch"].includes(op)
  ));
  assert.deepEqual(clickOps, [
    "inspect_click_button",
    "mark_dispatch",
    "inspect_click_button",
    "mark_dispatch",
    "inspect_click_button",
  ]);
});

test("a proved repeat briefly waits for the exact target to become actionable again", async () => {
  const client = clientFixture({ transientDisabledInspectionsAfterProgress: 3 });
  const result = await replayRecipe({
    client,
    recipe: recipeV5(),
    inputs: {},
    context: fakeClock(),
  });

  assert.equal(result.ok, true, JSON.stringify(result.failure));
  assert.equal(client.state.clicks, 2);
  assert.equal(
    client.guardOps.filter((operation) => operation === "inspect_click_button").length,
    6,
  );
});

test("repeat readiness stays bounded and fails closed when the target never re-enables", async () => {
  const client = clientFixture({ transientDisabledInspectionsAfterProgress: Infinity });
  const result = await replayRecipe({
    client,
    recipe: recipeV5(),
    inputs: {},
    context: fakeClock(),
  });

  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "target_not_actionable");
  assert.equal(client.state.clicks, 1);
  assert.equal(client.guardOps.includes("mark_dispatch"), true);
});

test("Recipe v5 one-click requires the click and proves the observable result", async () => {
  const client = clientFixture({
    clicksUntilGone: Number.MAX_SAFE_INTEGER,
  });
  const result = await replayRecipe({ client, recipe: oneClickRecipeV5(), inputs: {} });
  assert.equal(result.ok, true, JSON.stringify(result.failure));
  assert.equal(client.state.clicks, 1);
  assert.equal(client.guardOps.filter((op) => op === "mark_dispatch").length, 1);
  assert.ok(result.proofs.some((proof) => proof.kind === "click_button" && proof.ok));
  assert.ok(result.proofs.some((proof) => proof.kind === "semantic_visible" && proof.ok));
});

test("a repeat target gone before any proved click fails closed as target drift", async () => {
  const client = clientFixture({ buttonPresent: false });
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "target_not_found");
  assert.equal(result.status, "repair_required");
  assert.equal(client.state.clicks, 0);
  assert.equal(client.guardOps.includes("mark_dispatch"), false);
  assert.equal(result.proofs.some((proof) => proof.kind === "click_terminal"), false);
});

test("a terminal disappearance after one proved click still succeeds", async () => {
  const client = clientFixture({ clicksUntilGone: 1 });
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, true, JSON.stringify(result.failure));
  assert.equal(client.state.clicks, 1);
  assert.equal(result.output.stories.length, 4);
  assert.ok(result.proofs.some((proof) => proof.kind === "click_terminal" && proof.ok));
});

test("a one-click target that is gone fails closed instead of pretending terminal success", async () => {
  const client = clientFixture({ buttonPresent: false });
  const result = await replayRecipe({ client, recipe: oneClickRecipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "target_not_found");
  assert.equal(result.status, "repair_required");
  assert.equal(client.state.clicks, 0);
});

test("exhausting the strict click bound without the terminal state fails with null output", async () => {
  const client = clientFixture({ clicksUntilGone: Number.MAX_SAFE_INTEGER });
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "postcondition_failed");
  assert.equal(result.status, "repair_required");
  assert.equal(client.state.clicks, 3);
  assert.ok(result.proofs.some((proof) => proof.kind === "click_terminal" && !proof.ok));
});

test("a click that produces no monotonic progress fails without automatic retry", async () => {
  const client = clientFixture({ clickHasNoEffect: true });
  const result = await replayRecipe({
    client,
    recipe: recipeV5(),
    inputs: {},
    context: fakeClock(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "postcondition_failed");
  assert.equal(client.state.clicks, 1);
  assert.ok(result.proofs.some((proof) => proof.kind === "click_progress" && !proof.ok));
});

test("an ambiguous or submitting target is refused before any dispatch", async () => {
  for (const [inspection, label] of [
    [{ ok: false, label: "target_ambiguous" }, "target_ambiguous"],
    [{ ok: false, label: "protocol_policy_violation" }, "protocol_policy_violation"],
  ]) {
    const client = clientFixture({ clickInspection: inspection });
    const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
    assert.equal(result.ok, false);
    assert.equal(result.output, null);
    assert.equal(result.failure.label, label);
    assert.equal(result.status, "repair_required");
    assert.equal(client.state.clicks, 0);
    assert.equal(client.guardOps.includes("mark_dispatch"), false);
  }
});

test("a failed click receipt after dispatch fails closed with no further clicks", async () => {
  const client = clientFixture({ clickReceiptFails: true });
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "action_failed");
  assert.equal(client.state.clicks, 1);
});

test("guard-completeness loss after a click dispatch is effect-uncertain with no retry", async () => {
  const client = clientFixture({ uncertainAfterClicks: 1 });
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "effect_uncertain");
  assert.equal(result.failure.retry_hint, null);
  assert.equal(result.status, "failed");
  assert.equal(client.state.clicks, 1);
});

test("lost final attestation after clicks is effect-uncertain and withholds output", async () => {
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
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "effect_uncertain");
  assert.equal(result.failure.retry_hint, null);
});

test("unconfirmed cleanup withholds Recipe v5 output even after proved clicks", async () => {
  const client = clientFixture({ stopFails: true });
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.output, null);
  assert.equal(result.failure.label, "cleanup_failed");
});

test("Recipe v5 rejects a provider without the protocol guard before browser acquisition", async () => {
  let starts = 0;
  const client = clientFixture();
  client.capabilities = () => ({ provider: "other", protocol_read_only: { supported: false } });
  client.start_session = async () => { starts += 1; };
  const result = await replayRecipe({ client, recipe: recipeV5(), inputs: {} });
  assert.equal(result.ok, false);
  assert.equal(result.failure.label, "unsupported_capability");
  assert.equal(starts, 0);
});
