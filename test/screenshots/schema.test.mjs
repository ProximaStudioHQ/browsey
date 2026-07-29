import assert from "node:assert/strict";
import test from "node:test";

import {
  SCREENSHOT_PIXEL_BUDGETS,
  normalizeScreenshotOptions,
} from "../../src/screenshots/schema.mjs";

test("omitted screenshot options preserve the legacy path", () => {
  assert.deepEqual(normalizeScreenshotOptions(undefined), {
    ok: true,
    value: null,
  });
});

test("normalizes the closed typed screenshot options", () => {
  assert.deepEqual(
    normalizeScreenshotOptions({
      detail: "low",
      target: "@e4",
      format: "jpeg",
      quality: 61,
      annotate: true,
    }),
    {
      ok: true,
      value: {
        detail: "low",
        target: "@e4",
        region: null,
        full_page: false,
        format: "jpeg",
        quality: 61,
        annotate: true,
      },
    },
  );
  assert.equal(SCREENSHOT_PIXEL_BUDGETS.low, 500_000);
  assert.equal(SCREENSHOT_PIXEL_BUDGETS.standard, 2_000_000);
  assert.equal(SCREENSHOT_PIXEL_BUDGETS.high, 8_000_000);
});

test("rejects unknown options, conflicting targets, and invalid JPEG quality", () => {
  const invalid = [
    { future: true },
    { detail: "tiny" },
    { target: "@e1", full_page: true },
    { target: "@e1", region: { x: 0, y: 0, width: 2, height: 2 } },
    { region: { x: -1, y: 0, width: 2, height: 2 } },
    { region: { x: 0, y: 0, width: 0, height: 2 } },
    { format: "webp" },
    { format: "png", quality: 50 },
    { format: "jpeg", quality: 0 },
    { target: "" },
  ];

  for (const input of invalid) {
    const result = normalizeScreenshotOptions(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(typeof result.message, "string");
  }
});

