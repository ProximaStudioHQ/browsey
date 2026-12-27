export function chooseInterItemDelay(policy, random = Math.random) {
  const min = policy?.between_items_ms?.min;
  const max = policy?.between_items_ms?.max;
  if (
    !Number.isInteger(min) ||
    !Number.isInteger(max) ||
    min < 0 ||
    min > max
  ) {
    throw new TypeError("Pacing policy requires bounded integer min/max delays.");
  }
  if (typeof random !== "function") {
    throw new TypeError("Pacing random source must be a function.");
  }
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
    throw new TypeError("Pacing random source must return a number in [0, 1).");
  }
  return min + Math.min(max - min, Math.floor(sample * (max - min + 1)));
}

/**
 * @param {{
 *   policy?: object, delay?: (ms: number) => Promise<void>, random?: () => number,
 *   deadline_at?: number, clock?: () => number,
 * }} [options]
 */
export async function paceBetweenItems({
  policy,
  delay = defaultDelay,
  random = Math.random,
  deadline_at: deadlineAt = null,
  clock = Date.now,
} = {}) {
  if (typeof delay !== "function") {
    throw new TypeError("Pacing delay must be a function.");
  }
  if (typeof clock !== "function") {
    throw new TypeError("Pacing clock must be a function.");
  }
  const waitMs = chooseInterItemDelay(policy, random);
  assertPacingDeadline(deadlineAt, clock, waitMs);
  if (waitMs > 0) await delay(waitMs);
  assertPacingDeadline(deadlineAt, clock, 0);
  return waitMs;
}

function assertPacingDeadline(deadlineAt, clock, requiredMs) {
  if (deadlineAt === null) return;
  const now = clock();
  if (
    !Number.isFinite(deadlineAt) ||
    !Number.isFinite(now) ||
    now >= deadlineAt ||
    requiredMs > deadlineAt - now
  ) {
    /** @type {Error & { code?: string }} */
    const error = new Error("The batch deadline expired during inter-item pacing.");
    error.code = "BATCH_DEADLINE_EXCEEDED";
    throw error;
  }
}

function defaultDelay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
