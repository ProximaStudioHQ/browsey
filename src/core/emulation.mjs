/** @param {new (message: string) => Error} [ValidationError] */
export function parseEmulation(input, viewport, ValidationError = TypeError) {
  if (input === undefined) return null;
  const rules = {
    reducedMotion: value => ["reduce", "no-preference"].includes(value),
    deviceScaleFactor: value => Number.isFinite(value) && value >= 0.5 && value <= 4,
    isMobile: value => typeof value === "boolean",
    hasTouch: value => typeof value === "boolean",
    userAgent: value => typeof value === "string" && /^[ -~]{1,256}$/.test(value) && value.trim(),
  };
  if (!viewport || !input || Object.getPrototypeOf(input) !== Object.prototype || !Object.keys(input).length
    || Object.entries(input).some(([key, value]) => !Object.hasOwn(rules, key) || !rules[key](value))) {
    throw new ValidationError("emulation needs a viewport and valid reducedMotion, deviceScaleFactor, isMobile, hasTouch or userAgent settings.");
  }
  if (viewport.width * viewport.height * (input.deviceScaleFactor ?? 1) ** 2 > 32 * 1024 * 1024) {
    throw new ValidationError("Emulated device pixel count exceeds the rendering limit.");
  }
  return { ...input };
}
