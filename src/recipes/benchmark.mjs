const LANE_NAMES = Object.freeze([
  "full_agent",
  "discovery",
  "healthy_replay",
  "drift_repair",
]);

/**
 * @param {{
 *   ground_truth?: unknown, lanes?: Record<string, Function>, usage?: object, now?: () => number,
 * }} [options]
 */
export async function runRecipeBenchmark({
  ground_truth: groundTruth,
  lanes,
  usage = {},
  now = performanceNow,
} = {}) {
  if (!jsonValue(groundTruth)) {
    throw new TypeError("ground_truth must be a bounded JSON value.");
  }
  if (!isPlainObject(lanes)) throw new TypeError("lanes must be an object.");

  const results = {};
  for (const laneName of LANE_NAMES) {
    const callback = lanes[laneName];
    if (typeof callback !== "function") {
      throw new TypeError(`lanes.${laneName} must be a function.`);
    }
    const started = finiteNow(now);
    const value = await callback();
    const finished = finiteNow(now);
    results[laneName] = summarizeLane({
      laneName,
      value,
      groundTruth,
      wallMs: Math.max(0, finished - started),
      externalUsage: normalizeUsage(usage[laneName]),
    });
  }

  return {
    schema_version: 1,
    benchmark: "recipe_acquisition",
    ground_truth: clone(groundTruth),
    lanes: results,
    comparison: {
      healthy_replay_correct:
        results.healthy_replay.ground_truth_correct === true,
      drift_detected:
        results.drift_repair.drift_detected === true,
      repair_recovered:
        results.drift_repair.ground_truth_correct === true,
      token_savings: comparableTokenSavings(results),
    },
  };
}

function summarizeLane({
  laneName,
  value,
  groundTruth,
  wallMs,
  externalUsage,
}) {
  const lane = isPlainObject(value) ? value : {};
  const receipt = isPlainObject(lane.receipt) ? lane.receipt : null;
  const replayReceipt = isPlainObject(lane.replay_receipt)
    ? lane.replay_receipt
    : receipt;
  const output = Object.hasOwn(lane, "output")
    ? lane.output
    : replayReceipt?.output ?? null;
  const succeeded = lane.ok === true || replayReceipt?.ok === true;
  const correct = sameJson(output, groundTruth);
  const execution = replayReceipt?.execution;
  const measuredUsage = normalizeUsage(lane.usage);
  const resolvedUsage = mergeUsage(externalUsage, measuredUsage, execution);

  return {
    wall_ms: wallMs,
    browser_ms: finiteOrNull(lane.browser_ms ?? execution?.browser_ms),
    proxy_bytes: finiteOrNull(lane.proxy_bytes ?? execution?.proxy_bytes),
    model_calls: resolvedUsage.model_calls,
    input_tokens: resolvedUsage.input_tokens,
    output_tokens: resolvedUsage.output_tokens,
    cost: resolvedUsage.cost,
    ground_truth_correct: correct,
    false_success_count: succeeded && !correct ? 1 : 0,
    evidence_complete: booleanOrNull(lane.evidence_complete),
    repair_cost: laneName === "drift_repair"
      ? normalizeUsage(lane.repair_usage)
      : null,
    drift_detected: laneName === "drift_repair"
      ? lane.drift_receipt?.status === "repair_required" &&
        lane.drift_receipt?.output === null
      : null,
  };
}

function mergeUsage(external, measured, execution) {
  return {
    model_calls:
      measured.model_calls ??
      external.model_calls ??
      finiteOrNull(execution?.browsey_model_calls),
    input_tokens: measured.input_tokens ?? external.input_tokens,
    output_tokens: measured.output_tokens ?? external.output_tokens,
    cost: measured.cost ?? external.cost,
  };
}

function normalizeUsage(value) {
  const source = isPlainObject(value) ? value : {};
  return {
    model_calls: nonNegativeOrNull(source.model_calls),
    input_tokens: nonNegativeOrNull(source.input_tokens),
    output_tokens: nonNegativeOrNull(source.output_tokens),
    cost: nonNegativeOrNull(source.cost),
  };
}

function comparableTokenSavings(results) {
  const full = totalTokens(results.full_agent);
  const replay = totalTokens(results.healthy_replay);
  if (full === null || replay === null) return null;
  return full - replay;
}

function totalTokens(lane) {
  if (lane.input_tokens === null || lane.output_tokens === null) return null;
  return lane.input_tokens + lane.output_tokens;
}

function sameJson(left, right) {
  try {
    return canonicalJson(left) === canonicalJson(right);
  } catch {
    return false;
  }
}

function canonicalJson(value) {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON-serializable.");
  }
  return JSON.stringify(sortJsonKeys(JSON.parse(serialized)));
}

function sortJsonKeys(value) {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  if (value === null || typeof value !== "object") return value;
  const sorted = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortJsonKeys(value[key]);
  }
  return sorted;
}

function jsonValue(value) {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && serialized.length <= 1_000_000;
  } catch {
    return false;
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function finiteNow(now) {
  const value = Number(now());
  if (!Number.isFinite(value)) throw new TypeError("Benchmark clock must be finite.");
  return value;
}

function performanceNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function nonNegativeOrNull(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function booleanOrNull(value) {
  return typeof value === "boolean" ? value : null;
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
