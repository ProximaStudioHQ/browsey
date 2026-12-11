import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import sharp from "sharp";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 16 * 1024 * 1024;

async function baselineBytes(root, filename) {
  const base = await realpath(root);
  const target = await realpath(path.resolve(base, filename));
  const relative = path.relative(base, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Baseline outside suite directory.");
  }
  const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 8 || stat.size > MAX_BYTES) throw new Error("Invalid baseline size.");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Incomplete baseline file.");
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}

async function pixels(bytes) {
  if (bytes.length > MAX_BYTES) throw new Error("Image exceeded byte budget.");
  const decoder = sharp(bytes, { limitInputPixels: MAX_PIXELS });
  if ((await decoder.metadata()).format !== "png") throw new Error("Expected a PNG.");
  return decoder.toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

export async function compareScreenshot(page, check, root) {
  let expected;
  try { expected = await pixels(await baselineBytes(root, check.baseline)); }
  catch { return { ok: false, message: "Missing, invalid, or out-of-bounds PNG baseline.", details: { baseline: check.baseline } }; }
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const dimensions = { width: expected.info.width, height: expected.info.height };
  if (size.width !== dimensions.width || size.height !== dimensions.height || size.width * size.height > MAX_PIXELS) {
    return { ok: false, message: "Screenshot dimensions differ.", details: { expected: dimensions, observed: size } };
  }
  const actual = await pixels(await page.screenshot({ type: "png", scale: "css", animations: "disabled", caret: "hide", timeout: 5000 }));
  if (actual.info.width !== size.width || actual.info.height !== size.height) {
    return { ok: false, message: "Viewport changed during capture.", details: { expected: dimensions, observed: { width: actual.info.width, height: actual.info.height } } };
  }
  const threshold = (check.threshold ?? 0) * 255;
  let different = 0;
  for (let i = 0; i < expected.data.length; i += 4) {
    for (let c = i; c < i + 4; c++) {
      if (Math.abs(expected.data[c] - actual.data[c]) > threshold) { different++; break; }
    }
  }
  const ratio = different / (size.width * size.height);
  return { ok: ratio <= (check.max_diff_ratio ?? 0), message: "Screenshot differs from the reviewed baseline.",
    details: { expected_max_ratio: check.max_diff_ratio ?? 0, observed_ratio: ratio, different_pixels: different } };
}
