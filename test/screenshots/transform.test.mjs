import assert from "node:assert/strict";
import test from "node:test";

import sharp from "sharp";

import {
  MAX_SCREENSHOT_OUTPUT_BYTES,
  transformScreenshot,
} from "../../src/screenshots/transform.mjs";

async function png(width, height) {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 22, g: 91, b: 140 },
    },
  }).png().toBuffer();
}

test("legacy transform path returns the exact original bytes", async () => {
  const input = await png(32, 18);
  const result = await transformScreenshot(input, null);

  assert.equal(result.data, input);
  assert.deepEqual(result.metadata, { width: 32, height: 18, format: "png" });
  assert.equal(result.content_type, "image/png");
});

test("detail applies a pixel budget without upscaling", async () => {
  const input = await png(2000, 1000);
  const low = await transformScreenshot(input, {
    detail: "low",
    target: null,
    region: null,
    full_page: false,
    format: "png",
    quality: null,
    annotate: false,
  });

  assert.ok(low.width * low.height <= 500_000);
  assert.ok(low.width < 2000);
  assert.equal(low.height / low.width, 0.5);

  const small = await png(100, 50);
  const high = await transformScreenshot(small, {
    detail: "high",
    target: null,
    region: null,
    full_page: false,
    format: "png",
    quality: null,
    annotate: false,
  });
  assert.equal(high.width, 100);
  assert.equal(high.height, 50);
});

test("standard and high detail downscale oversized captures to their own budgets", async () => {
  const input = await png(4000, 2500);
  const base = {
    target: null,
    region: null,
    full_page: true,
    format: "png",
    quality: null,
    annotate: false,
  };
  const standard = await transformScreenshot(input, {
    ...base,
    detail: "standard",
  });
  const high = await transformScreenshot(input, {
    ...base,
    detail: "high",
  });

  assert.ok(standard.width * standard.height <= 2_000_000);
  assert.ok(high.width * high.height <= 8_000_000);
  assert.ok(high.width > standard.width);
  assert.ok(high.height > standard.height);
});

test("region crop happens before resize and JPEG quality is applied once", async () => {
  const input = await png(1200, 900);
  const result = await transformScreenshot(input, {
    detail: "standard",
    target: null,
    region: { x: 100, y: 80, width: 300, height: 200 },
    full_page: false,
    format: "jpeg",
    quality: 55,
    annotate: false,
  });

  assert.equal(result.width, 300);
  assert.equal(result.height, 200);
  assert.equal(result.format, "jpeg");
  assert.equal(result.content_type, "image/jpeg");
  assert.deepEqual([...result.data.subarray(0, 2)], [0xff, 0xd8]);
  assert.ok(result.data.byteLength < MAX_SCREENSHOT_OUTPUT_BYTES);
});

test("rejects a region outside the decoded screenshot", async () => {
  const input = await png(20, 10);
  await assert.rejects(
    transformScreenshot(input, {
      detail: null,
      target: null,
      region: { x: 19, y: 0, width: 2, height: 2 },
      full_page: false,
      format: "png",
      quality: null,
      annotate: false,
    }),
    /region/i,
  );
});
