import { createHash } from "node:crypto";

const BATCH_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SAFE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9_.:-]{0,63}$/;
const SAFE_KEY_ATTRIBUTES = /^(?:id|name|href|aria-[a-z0-9_.:-]+|data-[a-z0-9_.:-]+)$/i;
const GUARD_KINDS = new Set([
  "url_contains",
  "text_visible",
  "visible",
  "gone",
  "checked",
  "unchecked",
]);
const TARGET_PROOF_KINDS = new Set([
  "visible",
  "gone",
  "checked",
  "unchecked",
]);
const GRAPH_LIMITS = Object.freeze({
  maxDepth: 24,
  maxNodes: 2_000,
  maxKeys: 2_000,
  maxStringChars: 100_000,
  maxArrayLength: 200,
});
const MAX_GUARDS = 16;
const MAX_STEPS = 8;
const MAX_ITEMS = 100;
const MAX_SELECTOR = 2_048;
const MAX_PROOF_TEXT = 2_048;
const MAX_DELAY_MS = 60_000;
const MAX_SETTLE_MS = 10_000;
const MAX_ERRORS = 50;

export const BATCH_PLAN_SCHEMA_VERSION = 1;
export const BATCH_CLICK_STRATEGIES = Object.freeze([
  "direct",
  "paced_pointer",
]);
export const ENTRY_GUARD_KINDS = Object.freeze([...GUARD_KINDS]);

export function validateBatchPlan(value) {
  const graph = cloneJsonGraph(value);
  if (!graph.ok) return invalid([graph.error]);

  const plan = graph.value;
  const errors = [];
  if (!closedObject(
    plan,
    [
      "schema_version",
      "batch_id",
      "run_key",
      "entry_guards",
      "collection",
      "steps",
      "policy",
    ],
    "$",
    errors,
  )) {
    return invalid(errors);
  }

  if (plan.schema_version !== BATCH_PLAN_SCHEMA_VERSION) {
    addError(
      errors,
      "$.schema_version",
      "unsupported_schema_version",
      "Batch Plan schema_version must be 1.",
    );
  }
  requirePattern(
    plan.batch_id,
    BATCH_ID,
    "$.batch_id",
    "invalid_batch_id",
    "batch_id must be a path-safe lowercase identifier.",
    errors,
  );
  requirePattern(
    plan.run_key,
    RUN_KEY,
    "$.run_key",
    "invalid_run_key",
    "run_key must be a bounded caller idempotency key.",
    errors,
  );

  validateEntryGuards(plan.entry_guards, "$.entry_guards", errors);
  validateCollection(plan.collection, "$.collection", errors);
  validateSteps(plan.steps, "$.steps", errors);
  validatePolicy(plan.policy, "$.policy", errors);

  return errors.length > 0 ? invalid(errors) : { ok: true, value: plan };
}

export function assertValidBatchPlan(value) {
  const result = validateBatchPlan(value);
  if (result.ok) return result.value;
  /** @type {TypeError & { code?: string, errors?: unknown[] }} */
  const error = new TypeError(
    result.errors[0]?.message ?? "Batch Plan validation failed.",
  );
  error.code = "INVALID_BATCH_PLAN";
  error.errors = result.errors;
  throw error;
}

export function computeBatchPlanDigest(value) {
  const plan = assertValidBatchPlan(value);
  const preimage = cloneJsonGraph(plan).value;
  delete preimage.run_key;
  return `sha256:${createHash("sha256")
    .update(canonicalJson(preimage))
    .digest("hex")}`;
}

export function validateEntryGuards(value, path = "$", errors = []) {
  if (!Array.isArray(value) || value.length > MAX_GUARDS) {
    addError(
      errors,
      path,
      "invalid_guards",
      `entry_guards must be an array with at most ${MAX_GUARDS} entries.`,
    );
    return errors;
  }

  const ids = new Set();
  value.forEach((guard, index) => {
    const itemPath = `${path}[${index}]`;
    if (!closedObject(
      guard,
      ["id", "proof", "failure_label"],
      itemPath,
      errors,
    )) return;
    requirePattern(
      guard.id,
      SAFE_ID,
      `${itemPath}.id`,
      "invalid_guard",
      "Guard id must be a safe identifier.",
      errors,
    );
    if (ids.has(guard.id)) {
      addError(
        errors,
        `${itemPath}.id`,
        "invalid_guard",
        "Guard ids must be unique.",
      );
    }
    ids.add(guard.id);
    validateGuardProof(guard.proof, `${itemPath}.proof`, errors);
    if (!["auth_required", "page_drifted"].includes(guard.failure_label)) {
      addError(
        errors,
        `${itemPath}.failure_label`,
        "invalid_guard",
        "Guard failure_label must be auth_required or page_drifted.",
      );
    }
  });
  return errors;
}

function validateGuardProof(proof, path, errors) {
  if (!isPlainObject(proof) || !GUARD_KINDS.has(proof.kind)) {
    addError(
      errors,
      path,
      "invalid_guard",
      "Entry guards require a supported current-state proof.",
    );
    return;
  }

  if (proof.kind === "url_contains" || proof.kind === "text_visible") {
    if (!closedObject(proof, ["kind", "text"], path, errors)) return;
    requireBoundedText(proof.text, `${path}.text`, MAX_PROOF_TEXT, errors);
    return;
  }

  if (!closedObject(proof, ["kind", "target"], path, errors)) return;
  requireBoundedText(proof.target, `${path}.target`, MAX_SELECTOR, errors);
}

function validateCollection(collection, path, errors) {
  if (!closedObject(
    collection,
    ["container_selector", "key"],
    path,
    errors,
  )) return;
  requireSelector(
    collection.container_selector,
    `${path}.container_selector`,
    errors,
  );

  const key = collection.key;
  if (!isPlainObject(key)) {
    addError(errors, `${path}.key`, "invalid_collection", "key must be an object.");
    return;
  }
  if (key.source === "text") {
    if (!closedObject(key, ["selector", "source"], `${path}.key`, errors)) return;
  } else if (key.source === "attribute") {
    if (!closedObject(
      key,
      ["selector", "source", "attribute"],
      `${path}.key`,
      errors,
    )) return;
    if (
      typeof key.attribute !== "string" ||
      !ATTRIBUTE_NAME.test(key.attribute) ||
      !SAFE_KEY_ATTRIBUTES.test(key.attribute) ||
      /^value$/i.test(key.attribute)
    ) {
      addError(
        errors,
        `${path}.key.attribute`,
        "unsafe_key_attribute",
        "Stable keys may use id, name, href, data-*, or aria-* attributes; value is forbidden.",
      );
    }
  } else {
    addError(
      errors,
      `${path}.key.source`,
      "invalid_collection",
      "key.source must be attribute or text.",
    );
  }
  requireSelector(key.selector, `${path}.key.selector`, errors);
}

function validateSteps(steps, path, errors) {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) {
    addError(
      errors,
      path,
      "invalid_steps",
      `steps must contain from 1 to ${MAX_STEPS} click steps.`,
    );
    return;
  }

  const ids = new Set();
  steps.forEach((step, index) => {
    const itemPath = `${path}[${index}]`;
    if (!closedObject(
      step,
      ["id", "action", "target", "proof"],
      itemPath,
      errors,
    )) return;
    requirePattern(
      step.id,
      SAFE_ID,
      `${itemPath}.id`,
      "invalid_step",
      "Step id must be a safe identifier.",
      errors,
    );
    if (ids.has(step.id)) {
      addError(
        errors,
        `${itemPath}.id`,
        "invalid_step",
        "Step ids must be unique.",
      );
    }
    ids.add(step.id);
    if (step.action !== "click") {
      addError(
        errors,
        `${itemPath}.action`,
        "unsupported_action",
        "Batch Plan v1 supports click steps only.",
      );
    }
    validateScopedSelector(step.target, `${itemPath}.target`, errors);
    if (step.proof === null) {
      addError(
        errors,
        `${itemPath}.proof`,
        "missing_proof",
        "Every Batch Plan click requires a deterministic postcondition.",
      );
    } else {
      validateStepProof(step.proof, `${itemPath}.proof`, errors);
    }
  });
}

function validateStepProof(proof, path, errors) {
  if (!isPlainObject(proof) || !GUARD_KINDS.has(proof.kind)) {
    addError(
      errors,
      path,
      "invalid_proof",
      "Step proof uses an unsupported current-state proof.",
    );
    return;
  }
  if (proof.kind === "url_contains" || proof.kind === "text_visible") {
    if (!closedObject(proof, ["kind", "text"], path, errors)) return;
    requireBoundedText(proof.text, `${path}.text`, MAX_PROOF_TEXT, errors);
    return;
  }
  if (!TARGET_PROOF_KINDS.has(proof.kind)) {
    addError(errors, path, "invalid_proof", "Step proof is unsupported.");
    return;
  }
  if (!closedObject(proof, ["kind", "target"], path, errors)) return;
  validateScopedSelector(proof.target, `${path}.target`, errors);
}

function validateScopedSelector(value, path, errors) {
  if (!closedObject(value, ["scope", "selector"], path, errors)) return;
  if (!["item", "page"].includes(value.scope)) {
    addError(
      errors,
      `${path}.scope`,
      "invalid_selector_scope",
      "Selector scope must be item or page.",
    );
  }
  requireSelector(value.selector, `${path}.selector`, errors);
}

function validatePolicy(policy, path, errors) {
  if (!closedObject(
    policy,
    [
      "max_items",
      "max_failures",
      "between_items_ms",
      "settle_ms",
      "click_strategy",
    ],
    path,
    errors,
  )) return;
  requireInteger(policy.max_items, 1, MAX_ITEMS, `${path}.max_items`, errors);
  requireInteger(
    policy.max_failures,
    1,
    MAX_ITEMS,
    `${path}.max_failures`,
    errors,
  );
  if (
    Number.isInteger(policy.max_items) &&
    Number.isInteger(policy.max_failures) &&
    policy.max_failures > policy.max_items
  ) {
    addError(
      errors,
      `${path}.max_failures`,
      "invalid_bound",
      "max_failures must not exceed max_items.",
    );
  }

  const pacing = policy.between_items_ms;
  if (!closedObject(pacing, ["min", "max"], `${path}.between_items_ms`, errors)) {
    return;
  }
  requireInteger(
    pacing.min,
    0,
    MAX_DELAY_MS,
    `${path}.between_items_ms.min`,
    errors,
  );
  requireInteger(
    pacing.max,
    0,
    MAX_DELAY_MS,
    `${path}.between_items_ms.max`,
    errors,
  );
  if (
    Number.isInteger(pacing.min) &&
    Number.isInteger(pacing.max) &&
    pacing.min > pacing.max
  ) {
    addError(
      errors,
      `${path}.between_items_ms`,
      "invalid_bound",
      "between_items_ms.min must be less than or equal to max.",
    );
  }
  requireInteger(
    policy.settle_ms,
    0,
    MAX_SETTLE_MS,
    `${path}.settle_ms`,
    errors,
  );
  if (!BATCH_CLICK_STRATEGIES.includes(policy.click_strategy)) {
    addError(
      errors,
      `${path}.click_strategy`,
      "invalid_click_strategy",
      "click_strategy must be direct or paced_pointer.",
    );
  }
}

function requireSelector(value, path, errors) {
  requireBoundedText(value, path, MAX_SELECTOR, errors);
  if (typeof value === "string" && value.includes("\0")) {
    addError(errors, path, "invalid_selector", "Selectors cannot contain NUL.");
  }
}

function requireBoundedText(value, path, limit, errors) {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > limit
  ) {
    addError(
      errors,
      path,
      "invalid_string",
      `Value must be a non-empty string of at most ${limit} characters.`,
    );
  }
}

function requireInteger(value, min, max, path, errors) {
  if (!Number.isInteger(value) || value < min || value > max) {
    addError(
      errors,
      path,
      "invalid_bound",
      `Value must be an integer from ${min} to ${max}.`,
    );
  }
}

function requirePattern(value, pattern, path, code, message, errors) {
  if (typeof value !== "string" || !pattern.test(value)) {
    addError(errors, path, code, message);
  }
}

function closedObject(value, required, path, errors) {
  if (!isPlainObject(value)) {
    addError(errors, path, "invalid_type", "Value must be a plain object.");
    return false;
  }
  const expected = new Set(required);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) {
      addError(
        errors,
        `${path}.${key}`,
        "unknown_field",
        `Unsupported field: ${key}`,
      );
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      addError(
        errors,
        `${path}.${key}`,
        "missing_field",
        `Required field is missing: ${key}`,
      );
    }
  }
  return true;
}

function cloneJsonGraph(value) {
  const seen = new Set();
  const budget = { nodes: 0, keys: 0, chars: 0 };
  try {
    return { ok: true, value: cloneNode(value, "$", 0, seen, budget) };
  } catch (error) {
    return {
      ok: false,
      error: {
        path: error.path ?? "$",
        code: "invalid_json_graph",
        message: "Batch Plan must be a bounded plain JSON graph.",
      },
    };
  }
}

function cloneNode(value, path, depth, seen, budget) {
  budget.nodes += 1;
  if (budget.nodes > GRAPH_LIMITS.maxNodes || depth > GRAPH_LIMITS.maxDepth) {
    throw graphError(path);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw graphError(path);
    return value;
  }
  if (typeof value === "string") {
    budget.chars += value.length;
    if (budget.chars > GRAPH_LIMITS.maxStringChars) throw graphError(path);
    return value;
  }
  if (!value || typeof value !== "object" || seen.has(value)) {
    throw graphError(path);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > GRAPH_LIMITS.maxArrayLength) throw graphError(path);
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const keys = Reflect.ownKeys(descriptors).filter((key) => key !== "length");
      if (keys.length !== value.length) throw graphError(path);
      return Array.from({ length: value.length }, (_, index) => {
        const descriptor = descriptors[String(index)];
        if (!dataDescriptor(descriptor) || descriptor.enumerable !== true) {
          throw graphError(`${path}[${index}]`);
        }
        return cloneNode(
          descriptor.value,
          `${path}[${index}]`,
          depth + 1,
          seen,
          budget,
        );
      });
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) throw graphError(path);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    budget.keys += keys.length;
    if (budget.keys > GRAPH_LIMITS.maxKeys) {
      throw graphError(path);
    }
    const output = {};
    for (const key of keys) {
      if (typeof key !== "string") throw graphError(path);
      const descriptor = descriptors[key];
      if (!dataDescriptor(descriptor) || descriptor.enumerable !== true) {
        throw graphError(`${path}.${String(key)}`);
      }
      output[key] = cloneNode(
        descriptor.value,
        `${path}.${key}`,
        depth + 1,
        seen,
        budget,
      );
    }
    return output;
  } finally {
    seen.delete(value);
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function graphError(path) {
  /** @type {TypeError & { path?: string }} */
  const error = new TypeError("invalid graph");
  error.path = path;
  return error;
}

function dataDescriptor(value) {
  return Boolean(value) && Object.hasOwn(value, "value");
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function addError(errors, path, code, message) {
  if (errors.length < MAX_ERRORS) errors.push({ path, code, message });
}

function invalid(errors) {
  return { ok: false, errors };
}
