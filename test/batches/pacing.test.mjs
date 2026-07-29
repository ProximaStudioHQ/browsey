import assert from "node:assert/strict";
import test from "node:test";

import {
  chooseInterItemDelay,
  paceBetweenItems,
} from "../../src/batches/pacing.mjs";

const policy = {
  between_items_ms: { min: 500, max: 1500 },
};

test("chooses a bounded inclusive delay from injected randomness", () => {
  assert.equal(chooseInterItemDelay(policy, () => 0), 500);
  assert.equal(chooseInterItemDelay(policy, () => 0.5), 1000);
  assert.equal(chooseInterItemDelay(policy, () => 0.999999), 1500);
});

test("pacing invokes the injected delay exactly once", async () => {
  const calls = [];
  const waited = await paceBetweenItems({
    policy,
    random: () => 0.25,
    delay: async (ms) => calls.push(ms),
  });

  assert.equal(waited, 750);
  assert.deepEqual(calls, [750]);
});

test("invalid random sources fail instead of escaping policy bounds", () => {
  for (const value of [-0.1, 1, Number.NaN, Infinity]) {
    assert.throws(() => chooseInterItemDelay(policy, () => value));
  }
});
