import { sanitizePublicEvidenceRef } from "../core/evidence.mjs";

const RECEIPT_FIELDS = new Set([
  "receipt_version",
  "operation",
  "ok",
  "status",
  "recipe",
  "provider",
  "run_id",
  "trace_id",
  "observed_at",
  "collected_at",
  "output",
  "proofs",
  "evidence_refs",
  "execution",
  "failure",
  "challenge",
  "human_required",
]);
const STATUSES = new Set([
  "acquisition_complete",
  "repair_required",
  "acquisition_partial",
  "failed",
]);
const PROOF_KINDS = new Set([
  "entry_guard",
  "navigation",
  "postcondition",
  "page_map_complete",
  "cardinality",
  "uniqueness",
  "json_schema",
  "cleanup",
  "control_precondition",
  "control_state",
  "get_form",
  "click_button",
  "click_progress",
  "click_terminal",
  "interactive_node",
  "url_query_equals_input",
  "semantic_visible",
  "semantic_gone",
  "protocol_read_only",
]);

export function validateAcquisitionReceipt(value) {
  const errors = [];
  if (!closedObject(value, RECEIPT_FIELDS)) {
    return invalid("Receipt must be a closed plain object.");
  }
  if (value.receipt_version !== 1 || value.operation !== "recipe_replay") {
    errors.push("Receipt version or operation is unsupported.");
  }
  if (typeof value.ok !== "boolean" || !STATUSES.has(value.status)) {
    errors.push("Receipt status is invalid.");
  }
  if (
    (value.status === "acquisition_complete") !== value.ok ||
    (value.ok ? value.output === null : value.output !== null) ||
    (value.ok ? value.failure !== null : value.failure === null)
  ) {
    errors.push("Receipt status, output, and failure disagree.");
  }
  if (!validRecipeIdentity(value.recipe, value)) errors.push("Recipe identity is invalid.");
  for (const key of ["provider", "run_id", "trace_id", "collected_at"]) {
    if (typeof value[key] !== "string" || value[key] === "") {
      errors.push(`${key} must be a non-empty string.`);
    }
  }
  if (!(value.observed_at === null || validTimestamp(value.observed_at))) {
    errors.push("observed_at must be null or an ISO timestamp.");
  }
  if (!validTimestamp(value.collected_at)) {
    errors.push("collected_at must be an ISO timestamp.");
  }
  if (!Array.isArray(value.proofs) || !value.proofs.every(validProof)) {
    errors.push("Proof records are invalid.");
  }
  if (
    !Array.isArray(value.evidence_refs) ||
    !value.evidence_refs.every(validEvidenceReference)
  ) {
    errors.push("Evidence references are invalid.");
  }
  if (!validExecution(value.execution)) errors.push("Execution metrics are invalid.");
  if (value.failure !== null && !validFailure(value.failure)) {
    errors.push("Failure is invalid.");
  }
  if (value.challenge !== null && !validChallenge(value.challenge)) {
    errors.push("Challenge is invalid.");
  }
  if (
    typeof value.human_required !== "boolean" ||
    (value.challenge !== null && value.human_required !== true)
  ) {
    errors.push("Human-required state is invalid.");
  }
  return errors.length === 0 ? { ok: true, value } : { ok: false, errors };
}

export function assertValidAcquisitionReceipt(value) {
  const result = validateAcquisitionReceipt(value);
  if (result.ok) return value;
  /** @type {TypeError & { code?: string, errors?: unknown[] }} */
  const error = new TypeError(result.errors[0]);
  error.code = "INVALID_ACQUISITION_RECEIPT";
  error.errors = result.errors;
  throw error;
}

function validRecipeIdentity(value, receipt) {
  if (!closedObject(value, new Set(["id", "version", "digest"]))) return false;
  const unresolved = value.id === null && value.version === null && value.digest === null;
  if (unresolved) return receipt.ok === false && receipt.status === "failed";
  return typeof value.id === "string" &&
    value.id !== "" &&
    Number.isInteger(value.version) &&
    value.version > 0 &&
    /^sha256:[a-f0-9]{64}$/.test(value.digest);
}

function validProof(value) {
  return closedObject(value, new Set(["node_id", "kind", "ok", "trace_id", "details"])) &&
    (value.node_id === null || typeof value.node_id === "string") &&
    PROOF_KINDS.has(value.kind) &&
    typeof value.ok === "boolean" &&
    typeof value.trace_id === "string" &&
    (!Object.hasOwn(value, "details") || jsonOnly(value.details));
}

function validEvidenceReference(value) {
  return closedObject(
    value,
    new Set(["kind", "evidence_id", "trace_id", "content_type", "ref"]),
  ) &&
    typeof value.kind === "string" &&
    /^[a-z][a-z0-9_-]{0,127}$/.test(value.kind) &&
    sanitizePublicEvidenceRef(value.kind) === value.kind &&
    ["evidence_id", "trace_id", "content_type", "ref"].every(
      (key) => value[key] === null || typeof value[key] === "string",
    ) &&
    (value.ref === null || sanitizePublicEvidenceRef(value.ref) === value.ref) &&
    ["evidence_id", "trace_id"].every(
      (key) => value[key] === null || (
        sanitizePublicEvidenceRef(value[key]) === value[key] &&
        !value[key].includes("/")
      ),
    );
}

function validExecution(value) {
  return closedObject(
    value,
    new Set([
      "browsey_model_calls",
      "browsey_model_tokens",
      "browser_ms",
      "proxy_bytes",
    ]),
  ) &&
    value.browsey_model_calls === 0 &&
    value.browsey_model_tokens === 0 &&
    Number.isFinite(value.browser_ms) &&
    value.browser_ms >= 0 &&
    (value.proxy_bytes === null ||
      (Number.isFinite(value.proxy_bytes) && value.proxy_bytes >= 0));
}

function validFailure(value) {
  return closedObject(
    value,
    new Set(["node_id", "node_index", "label", "message", "retry_hint", "details"]),
  ) &&
    (value.node_id === null || typeof value.node_id === "string") &&
    Number.isInteger(value.node_index) &&
    typeof value.label === "string" &&
    typeof value.message === "string" &&
    (value.retry_hint === null || typeof value.retry_hint === "string") &&
    Object.hasOwn(value, "details") &&
    jsonOnly(value.details);
}

function validChallenge(value) {
  return closedObject(value, new Set(["label", "description"])) &&
    typeof value.label === "string" &&
    typeof value.description === "string";
}

function closedObject(value, fields) {
  return Boolean(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every((key) => fields.has(key));
}

function validTimestamp(value) {
  return typeof value === "string" &&
    Number.isFinite(new Date(value).getTime());
}

function jsonOnly(value, seen = new Set(), depth = 0) {
  if (depth > 16) return false;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.length <= 100 && value.every((item) => jsonOnly(item, seen, depth + 1))
    : Object.getPrototypeOf(value) === Object.prototype &&
      Object.keys(value).length <= 100 &&
      Object.values(value).every((item) => jsonOnly(item, seen, depth + 1));
  seen.delete(value);
  return valid;
}

function invalid(message) {
  return { ok: false, errors: [message] };
}
