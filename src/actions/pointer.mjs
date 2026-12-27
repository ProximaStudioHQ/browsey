const MIN_STEPS = 4;
const MAX_STEPS = 16;

/** @typedef {{ x: number, y: number, width: number, height: number }} Bounds */

/**
 * @param {{
 *   start_bounds?: Bounds, end_bounds?: Bounds, steps?: number, random?: () => number,
 *   viewport?: { width: number, height: number },
 * }} [options]
 */
export function createCubicPointerPath({
  start_bounds: startBounds,
  end_bounds: endBounds,
  steps = 8,
  random = Math.random,
  viewport = null,
} = {}) {
  const checkedStartBounds = readBounds(startBounds, "start_bounds");
  const checkedEndBounds = readBounds(endBounds, "end_bounds");
  const dimensions = viewport === null ? null : readViewport(viewport);
  if (dimensions) {
    assertBoundsInViewport(checkedStartBounds, dimensions);
    assertBoundsInViewport(checkedEndBounds, dimensions);
  }
  const start = centerOf(checkedStartBounds);
  const end = centerOf(checkedEndBounds);
  if (!Number.isInteger(steps) || steps < MIN_STEPS || steps > MAX_STEPS) {
    throw new TypeError(`Pointer steps must be an integer from ${MIN_STEPS} to ${MAX_STEPS}.`);
  }
  const sample = readRandom(random);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.hypot(dx, dy);
  const normal = distance === 0
    ? { x: 0, y: 0 }
    : { x: -dy / distance, y: dx / distance };
  const bend = (sample - 0.5) * Math.min(120, distance * 0.35);
  const first = {
    x: start.x + dx / 3 + normal.x * bend,
    y: start.y + dy / 3 + normal.y * bend,
  };
  const second = {
    x: start.x + (2 * dx) / 3 + normal.x * bend,
    y: start.y + (2 * dy) / 3 + normal.y * bend,
  };
  if (dimensions) {
    assertPointInViewport(start, dimensions);
    assertPointInViewport(end, dimensions);
  }
  const points = [];
  for (let index = 1; index <= steps; index += 1) {
    const t = index / steps;
    const inverse = 1 - t;
    const point = {
      x:
        inverse ** 3 * start.x +
        3 * inverse ** 2 * t * first.x +
        3 * inverse * t ** 2 * second.x +
        t ** 3 * end.x,
      y:
        inverse ** 3 * start.y +
        3 * inverse ** 2 * t * first.y +
        3 * inverse * t ** 2 * second.y +
        t ** 3 * end.y,
    };
    const normalized = {
      x: roundCoordinate(point.x),
      y: roundCoordinate(point.y),
    };
    if (
      dimensions &&
      (
        normalized.x < 0 ||
        normalized.y < 0 ||
        normalized.x >= dimensions.width ||
        normalized.y >= dimensions.height
      )
    ) {
      throw new TypeError("Pointer path leaves the declared viewport.");
    }
    points.push(normalized);
  }
  points[points.length - 1] = {
    x: roundCoordinate(end.x),
    y: roundCoordinate(end.y),
  };
  return points;
}

/**
 * @param {{
 *   start_bounds?: Bounds, target_bounds?: Bounds, steps?: number, random?: () => number,
 *   viewport?: { width: number, height: number }, move?: Function, recheck?: Function,
 *   down?: Function, up?: Function,
 * }} [options]
 */
export async function dispatchPacedPointerClick({
  start_bounds: startBounds,
  target_bounds: targetBounds,
  steps = 8,
  random = Math.random,
  viewport = null,
  move,
  recheck,
  down,
  up,
} = {}) {
  for (const [name, callback] of Object.entries({ move, recheck, down, up })) {
    if (typeof callback !== "function") {
      throw new TypeError(`Pointer ${name} callback is required.`);
    }
  }

  const path = createCubicPointerPath({
    start_bounds: startBounds,
    end_bounds: targetBounds,
    steps,
    random,
    viewport,
  });
  for (const point of path) {
    const result = await safeCall(move, point);
    if (result.ok !== true) {
      return failed(false, "move", result.label);
    }
  }

  const refreshed = await safeCall(recheck);
  let refreshedBounds;
  try {
    refreshedBounds = readBounds(refreshed.ok === true && refreshed.bounds
      ? refreshed.bounds
      : refreshed, "rechecked_bounds");
  } catch {
    return failed(false, "recheck", refreshed.label ?? "page_drifted");
  }

  const current = path[path.length - 1];
  if (!containsPoint(refreshedBounds, current)) {
    const refreshedCenter = centerOf(refreshedBounds);
    try {
      assertPointInViewport(refreshedCenter, viewport);
    } catch {
      return failed(false, "recheck", "page_drifted");
    }
    const repositioned = await safeCall(move, {
      x: roundCoordinate(refreshedCenter.x),
      y: roundCoordinate(refreshedCenter.y),
    });
    if (repositioned.ok !== true) {
      return failed(false, "move", repositioned.label);
    }
  }

  // Certainty changes before invoking down: a transport failure can happen
  // after the browser received the event but before Browsey received its ack.
  const pressed = await safeCall(down, "left");
  if (pressed.ok !== true) return failed(true, "down", pressed.label);

  const released = await safeCall(up, "left");
  if (released.ok !== true) return failed(true, "up", released.label);
  return { ok: true, dispatched: true, phase: "complete", label: null };
}

async function safeCall(callback, value) {
  try {
    const result = value === undefined ? await callback() : await callback(value);
    if (result && Object.getPrototypeOf(result) === Object.prototype) {
      return result;
    }
    // A bounds object returned by recheck is also a successful callback value.
    return result;
  } catch {
    return { ok: false, label: "provider_failed" };
  }
}

function failed(dispatched, phase, label) {
  return {
    ok: false,
    dispatched,
    phase,
    label: safeLabel(label),
  };
}

function safeLabel(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
    ? value
    : "provider_failed";
}

function readBounds(value, field) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(`${field} must be a bounds object.`);
  }
  const keys = ["x", "y", "width", "height"];
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Number.isFinite(value[key])) ||
    value.width <= 0 ||
    value.height <= 0
  ) {
    throw new TypeError(`${field} must contain finite positive dimensions.`);
  }
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}

function readViewport(value) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== 2 ||
    !Number.isFinite(value.width) ||
    !Number.isFinite(value.height) ||
    value.width <= 0 ||
    value.height <= 0
  ) {
    throw new TypeError("viewport must contain positive finite width and height.");
  }
  return { width: value.width, height: value.height };
}

function centerOf(bounds) {
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
}

function containsPoint(bounds, point) {
  return (
    point.x >= bounds.x &&
    point.y >= bounds.y &&
    point.x <= bounds.x + bounds.width &&
    point.y <= bounds.y + bounds.height
  );
}

function assertPointInViewport(point, viewport) {
  if (viewport === null) return;
  const dimensions = readViewport(viewport);
  if (
    point.x < 0 ||
    point.y < 0 ||
    point.x >= dimensions.width ||
    point.y >= dimensions.height
  ) {
    throw new TypeError("Pointer target leaves the declared viewport.");
  }
}

function assertBoundsInViewport(bounds, viewport) {
  if (
    bounds.x < 0 ||
    bounds.y < 0 ||
    bounds.x + bounds.width > viewport.width ||
    bounds.y + bounds.height > viewport.height
  ) {
    throw new TypeError("Pointer bounds leave the declared viewport.");
  }
}

function readRandom(random) {
  if (typeof random !== "function") throw new TypeError("random must be a function.");
  const value = random();
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw new TypeError("random must return a number in [0, 1).");
  }
  return value;
}

function roundCoordinate(value) {
  return Math.round(value * 100) / 100;
}
