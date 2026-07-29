export const SCREENSHOT_DETAILS = Object.freeze(["low", "standard", "high"]);
export const SCREENSHOT_FORMATS = Object.freeze(["png", "jpeg"]);
export const SCREENSHOT_PIXEL_BUDGETS = Object.freeze({
  low: 500_000,
  standard: 2_000_000,
  high: 8_000_000,
});

const OPTION_KEYS = new Set([
  "detail",
  "target",
  "region",
  "full_page",
  "format",
  "quality",
  "annotate",
]);
const MAX_TARGET_LENGTH = 2_048;
const MAX_REGION_COORDINATE = 1_000_000;

export function normalizeScreenshotOptions(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (!isPlainObject(value)) {
    return invalid("screenshot options must be an object.");
  }

  const unknown = Object.keys(value).find((key) => !OPTION_KEYS.has(key));
  if (unknown) return invalid(`Unknown screenshot option: ${unknown}`);

  const detail = value.detail ?? null;
  if (detail !== null && !SCREENSHOT_DETAILS.includes(detail)) {
    return invalid("detail must be low, standard, or high.");
  }

  const target = value.target ?? null;
  if (
    target !== null &&
    (
      typeof target !== "string" ||
      target.trim() === "" ||
      target.length > MAX_TARGET_LENGTH ||
      target.includes("\0")
    )
  ) {
    return invalid(`target must be a non-empty string up to ${MAX_TARGET_LENGTH} characters.`);
  }

  const region = normalizeRegion(value.region);
  if (!region.ok) return region;

  const fullPage = value.full_page ?? false;
  if (typeof fullPage !== "boolean") {
    return invalid("full_page must be a boolean.");
  }

  const targetModes = Number(target !== null) + Number(region.value !== null) + Number(fullPage);
  if (targetModes > 1) {
    return invalid("target, region, and full_page are mutually exclusive.");
  }

  const format = value.format ?? "png";
  if (!SCREENSHOT_FORMATS.includes(format)) {
    return invalid("format must be png or jpeg.");
  }

  const quality = value.quality ?? null;
  if (
    quality !== null &&
    (!Number.isInteger(quality) || quality < 1 || quality > 100)
  ) {
    return invalid("quality must be an integer from 1 to 100.");
  }
  if (quality !== null && format !== "jpeg") {
    return invalid("quality is supported only when format is jpeg.");
  }

  const annotate = value.annotate ?? false;
  if (typeof annotate !== "boolean") {
    return invalid("annotate must be a boolean.");
  }

  return {
    ok: true,
    value: {
      detail,
      target: target === null ? null : target.trim(),
      region: region.value,
      full_page: fullPage,
      format,
      quality,
      annotate,
    },
  };
}

function normalizeRegion(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (!isPlainObject(value)) {
    return invalid("region must be an object.");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    !["x", "y", "width", "height"].every((key) => Object.hasOwn(value, key))
  ) {
    return invalid("region must contain exactly x, y, width, and height.");
  }
  for (const field of ["x", "y", "width", "height"]) {
    if (
      !Number.isInteger(value[field]) ||
      value[field] < (field === "width" || field === "height" ? 1 : 0) ||
      value[field] > MAX_REGION_COORDINATE
    ) {
      return invalid(
        `region.${field} must be an integer from ${
          field === "width" || field === "height" ? 1 : 0
        } to ${MAX_REGION_COORDINATE}.`,
      );
    }
  }
  return {
    ok: true,
    value: {
      x: value.x,
      y: value.y,
      width: value.width,
      height: value.height,
    },
  };
}

function invalid(message) {
  return { ok: false, message };
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

