import sharp from "sharp";

import { SCREENSHOT_PIXEL_BUDGETS } from "./schema.mjs";

export const MAX_SCREENSHOT_INPUT_BYTES = 32 * 1024 * 1024;
export const MAX_SCREENSHOT_OUTPUT_BYTES = 20 * 1024 * 1024;
export const MAX_SCREENSHOT_DECODED_PIXELS = 100_000_000;
export const DEFAULT_JPEG_QUALITY = 70;

export async function transformScreenshot(data, options) {
  const bytes = asBuffer(data);
  if (bytes.byteLength === 0) throw new Error("Screenshot bytes were empty.");
  if (bytes.byteLength > MAX_SCREENSHOT_INPUT_BYTES) {
    throw new Error("Screenshot bytes exceeded the input limit.");
  }

  // The no-option path is deliberately identity-preserving. V1.1 callers keep
  // the exact bytes they received from Agent Browser. Read the fixed-width
  // PNG header only. A legacy opaque payload has no attested dimensions.
  if (options === null || options === undefined) {
    const png = bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      && bytes.readUInt32BE(8) === 13 && bytes.toString("ascii", 12, 16) === "IHDR";
    return {
      data: bytes,
      content_type: "image/png",
      metadata: png ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), format: "png" } : {},
    };
  }

  const decoded = sharp(bytes, {
    failOn: "error",
    limitInputPixels: MAX_SCREENSHOT_DECODED_PIXELS,
  });
  const source = await decoded.metadata();
  const sourceWidth = positiveDimension(source.width, "width");
  const sourceHeight = positiveDimension(source.height, "height");
  if (sourceWidth * sourceHeight > MAX_SCREENSHOT_DECODED_PIXELS) {
    throw new Error("Screenshot exceeded the decoded pixel limit.");
  }

  const region = options.region;
  let width = region?.width ?? sourceWidth;
  let height = region?.height ?? sourceHeight;
  if (
    region &&
    (
      region.x + region.width > sourceWidth ||
      region.y + region.height > sourceHeight
    )
  ) {
    throw new Error("Screenshot region falls outside the captured image.");
  }

  const budget = options.detail === null
    ? null
    : SCREENSHOT_PIXEL_BUDGETS[options.detail];
  const scale = budget !== null && width * height > budget
    ? Math.sqrt(budget / (width * height))
    : 1;
  const outputWidth = Math.max(1, Math.floor(width * scale));
  const outputHeight = Math.max(1, Math.floor(height * scale));
  const needsCrop = region !== null;
  const needsResize = outputWidth !== width || outputHeight !== height;
  /** @type {string} */
  const inputFormat = source.format;
  const sourceFormat = inputFormat === "jpg" ? "jpeg" : inputFormat;
  const needsEncode = sourceFormat !== options.format;

  let output = bytes;
  if (needsCrop || needsResize || needsEncode || options.format === "jpeg") {
    let pipeline = sharp(bytes, {
      failOn: "error",
      limitInputPixels: MAX_SCREENSHOT_DECODED_PIXELS,
    });
    if (region) {
      pipeline = pipeline.extract({
        left: region.x,
        top: region.y,
        width: region.width,
        height: region.height,
      });
    }
    if (needsResize) {
      pipeline = pipeline.resize(outputWidth, outputHeight, {
        fit: "fill",
        withoutEnlargement: true,
      });
    }
    pipeline = options.format === "jpeg"
      ? pipeline.jpeg({ quality: options.quality ?? DEFAULT_JPEG_QUALITY })
      : pipeline.png();
    output = await pipeline.toBuffer();
  }

  if (output.byteLength > MAX_SCREENSHOT_OUTPUT_BYTES) {
    throw new Error("Screenshot exceeded the output byte limit.");
  }
  const format = options.format;
  const contentType = format === "jpeg" ? "image/jpeg" : "image/png";
  return {
    data: output,
    content_type: contentType,
    width: outputWidth,
    height: outputHeight,
    format,
    detail: options.detail,
    metadata: {
      width: outputWidth,
      height: outputHeight,
      format,
      detail: options.detail,
      annotated: options.annotate,
    },
  };
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError("Screenshot data must be bytes.");
}

function positiveDimension(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Screenshot ${name} could not be determined.`);
  }
  return value;
}

