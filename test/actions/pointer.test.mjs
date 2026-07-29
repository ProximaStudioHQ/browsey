import assert from "node:assert/strict";
import test from "node:test";

import {
  createCubicPointerPath,
  dispatchPacedPointerClick,
} from "../../src/actions/pointer.mjs";

const start = { x: 10, y: 10, width: 20, height: 20 };
const end = { x: 200, y: 100, width: 40, height: 30 };

test("creates a bounded cubic path ending at the target center", () => {
  const path = createCubicPointerPath({
    start_bounds: start,
    end_bounds: end,
    steps: 6,
    random: () => 0.5,
    viewport: { width: 800, height: 600 },
  });

  assert.equal(path.length, 6);
  assert.deepEqual(path.at(-1), { x: 220, y: 115 });
  assert.ok(path.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)));
});

test("rejects unbounded points and step counts", () => {
  assert.throws(() => createCubicPointerPath({
    start_bounds: start,
    end_bounds: end,
    steps: 3,
  }));
  assert.throws(() => createCubicPointerPath({
    start_bounds: start,
    end_bounds: { ...end, x: Number.NaN },
    steps: 4,
  }));
  assert.throws(() => createCubicPointerPath({
    start_bounds: start,
    end_bounds: { ...end, width: 0 },
    steps: 4,
  }));
  assert.throws(() => createCubicPointerPath({
    start_bounds: { x: -30, y: 10, width: 40, height: 20 },
    end_bounds: end,
    steps: 4,
    viewport: { width: 800, height: 600 },
  }), /viewport/);
  assert.throws(() => createCubicPointerPath({
    start_bounds: start,
    end_bounds: { x: 780, y: 100, width: 40, height: 20 },
    steps: 4,
    viewport: { width: 800, height: 600 },
  }), /viewport/);
  assert.throws(() => createCubicPointerPath({
    start_bounds: start,
    end_bounds: { x: 799, y: 100, width: 2, height: 20 },
    steps: 4,
    viewport: { width: 800, height: 600 },
  }), /viewport/);
});

test("failure before pointer down is retryable", async () => {
  const result = await dispatchPacedPointerClick({
    start_bounds: start,
    target_bounds: end,
    steps: 4,
    random: () => 0.5,
    move: async () => ({ ok: false, label: "provider_failed" }),
    recheck: async () => end,
    down: async () => ({ ok: true }),
    up: async () => ({ ok: true }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.dispatched, false);
  assert.equal(result.phase, "move");
});

test("failure after pointer down begins is uncertain", async () => {
  const phases = [];
  const result = await dispatchPacedPointerClick({
    start_bounds: start,
    target_bounds: end,
    steps: 4,
    random: () => 0.5,
    move: async () => {
      phases.push("move");
      return { ok: true };
    },
    recheck: async () => end,
    down: async () => {
      phases.push("down");
      return { ok: true };
    },
    up: async () => {
      phases.push("up");
      return { ok: false, label: "provider_failed" };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.dispatched, true);
  assert.equal(result.phase, "up");
  assert.ok(phases.includes("down"));
});

test("moves to a refreshed target center before pointer down when the target moved", async () => {
  const moved = { x: 320, y: 210, width: 40, height: 20 };
  const points = [];
  let cursorAtDown = null;
  const result = await dispatchPacedPointerClick({
    start_bounds: start,
    target_bounds: end,
    steps: 4,
    random: () => 0.5,
    viewport: { width: 800, height: 600 },
    move: async (point) => {
      points.push(point);
      return { ok: true };
    },
    recheck: async () => moved,
    down: async () => {
      cursorAtDown = points.at(-1);
      return { ok: true };
    },
    up: async () => ({ ok: true }),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(cursorAtDown, { x: 340, y: 220 });
});
