import assert from "node:assert/strict";
import test from "node:test";

import { runRecipeBenchmark } from "../../src/recipes/benchmark.mjs";

const GROUND_TRUTH = {
  slots: [{ name: "Tee time 07:30" }],
};

test("benchmark runs all four lanes and ingests real external usage without inventing metrics", async () => {
  const calls = [];
  let tick = 0;
  const result = await runRecipeBenchmark({
    ground_truth: GROUND_TRUTH,
    now: () => tick++ * 10,
    usage: {
      full_agent: {
        model_calls: 4,
        input_tokens: 1200,
        output_tokens: 300,
        cost: 0.12,
      },
      discovery: {
        model_calls: 2,
        input_tokens: 600,
        output_tokens: 140,
        cost: 0.05,
      },
    },
    lanes: {
      async full_agent() {
        calls.push("full_agent");
        return { ok: true, output: GROUND_TRUTH, evidence_complete: true };
      },
      async discovery() {
        calls.push("discovery");
        return { ok: true, output: null, evidence_complete: true };
      },
      async healthy_replay() {
        calls.push("healthy_replay");
        return {
          receipt: {
            ok: true,
            output: GROUND_TRUTH,
            execution: {
              browsey_model_calls: 0,
              browser_ms: 80,
              proxy_bytes: null,
            },
          },
          evidence_complete: true,
        };
      },
      async drift_repair() {
        calls.push("drift_repair");
        return {
          drift_receipt: {
            ok: false,
            status: "repair_required",
            output: null,
          },
          replay_receipt: {
            ok: true,
            output: GROUND_TRUTH,
            execution: {
              browsey_model_calls: 0,
              browser_ms: 90,
              proxy_bytes: null,
            },
          },
          repair_usage: {
            model_calls: 1,
            input_tokens: 300,
            output_tokens: 80,
            cost: 0.02,
          },
        };
      },
    },
  });

  assert.deepEqual(calls, [
    "full_agent",
    "discovery",
    "healthy_replay",
    "drift_repair",
  ]);
  assert.equal(result.lanes.full_agent.input_tokens, 1200);
  assert.equal(result.lanes.healthy_replay.model_calls, 0);
  assert.equal(result.lanes.healthy_replay.input_tokens, null);
  assert.equal(result.lanes.discovery.false_success_count, 1);
  assert.equal(result.comparison.token_savings, null);
  assert.equal(result.comparison.drift_detected, true);
  assert.equal(result.comparison.repair_recovered, true);
  assert.deepEqual(result.lanes.drift_repair.repair_cost, {
    model_calls: 1,
    input_tokens: 300,
    output_tokens: 80,
    cost: 0.02,
  });
});

test("benchmark computes token savings only when both compared lanes have token metadata", async () => {
  const lane = async () => ({ ok: true, output: GROUND_TRUTH });
  const result = await runRecipeBenchmark({
    ground_truth: GROUND_TRUTH,
    usage: {
      full_agent: { input_tokens: 100, output_tokens: 20 },
      healthy_replay: { input_tokens: 5, output_tokens: 2 },
    },
    lanes: {
      full_agent: lane,
      discovery: lane,
      healthy_replay: lane,
      drift_repair: lane,
    },
  });

  assert.equal(result.comparison.token_savings, 113);
});

test("benchmark ground-truth comparison ignores JSON object key order", async () => {
  const groundTruth = {
    metadata: {
      course: "Pine Valley",
      day: "Friday",
    },
    slots: [
      {
        name: "Tee time 07:30",
        price: 40,
      },
    ],
  };
  const samePayloadDifferentKeyOrder = {
    slots: [
      {
        price: 40,
        name: "Tee time 07:30",
      },
    ],
    metadata: {
      day: "Friday",
      course: "Pine Valley",
    },
  };
  const lane = async () => ({
    ok: true,
    output: samePayloadDifferentKeyOrder,
  });

  const result = await runRecipeBenchmark({
    ground_truth: groundTruth,
    lanes: {
      full_agent: lane,
      discovery: lane,
      healthy_replay: lane,
      drift_repair: lane,
    },
  });

  for (const summary of Object.values(result.lanes)) {
    assert.equal(summary.ground_truth_correct, true);
    assert.equal(summary.false_success_count, 0);
  }
  assert.equal(result.comparison.healthy_replay_correct, true);
  assert.equal(result.comparison.repair_recovered, true);
});
