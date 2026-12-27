import { createHash } from "node:crypto";

import {
  containsKnownValueInAnyCase,
  redactPublicUrl,
  sanitizePublicEvidenceRef,
} from "../core/evidence.mjs";
import { createCaptureRecordId } from "../core/ids.mjs";

export const CAPTURE_SCHEMA_VERSION = 1;

export const CAPTURE_STATE = Object.freeze({
  OPEN: "open",
  FINALIZED: "finalized",
});

export const CAPTURE_REASON = Object.freeze({
  FAILED_OPERATION: "failed_operation",
  UNSUPPORTED_OPERATION: "unsupported_operation",
  UNSUPPORTED_ACTION: "unsupported_action",
  UNPROVED_OPERATION: "unproved_operation",
  REDACTED_REQUIRED_INPUT: "redacted_required_input",
  INCOMPLETE_OBSERVATION: "incomplete_observation",
});

export const CAPTURE_LIMITS = Object.freeze({
  MAX_OPERATIONS: 512,
  MAX_CAPTURE_BYTES: 4 * 1024 * 1024,
  MAX_PAGE_MAP_BYTES: 512 * 1024,
  MAX_PAGE_MAP_ITEMS: 500,
  MAX_EVIDENCE_REFS: 64,
  MAX_STRING_LENGTH: 8192,
  MAX_ITEM_STRING_LENGTH: 1000,
  MAX_NESTING: 10,
  MAX_KEYS: 128,
});

const CAPTURE_ID_PATTERN = /^bcp_[a-z0-9]{8,64}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const PROOF_KINDS = new Set(["url_contains", "url_changed"]);
const RECORD_FIELDS = new Set([
  "schema_version",
  "capture_id",
  "sequence",
  "record_id",
  "state",
  "reserved_at",
  "occurred_at",
  "operation",
  "provider",
  "session_id",
  "trace_id",
  "action_id",
  "ok",
  "status",
  "label",
  "current_url",
  "proof",
  "candidate",
  "evidence_refs",
  "discovery_only",
  "failure",
  "representability",
]);
const DOCUMENT_FIELDS = new Set([
  "schema_version",
  "capture_id",
  "state",
  "created_at",
  "updated_at",
  "finalized_at",
  "operation_count",
  "next_sequence",
  "binding",
  "records",
  "final_digest",
]);

export class CaptureValidationError extends Error {
  constructor(message, code = "invalid_capture") {
    super(message);
    this.name = "CaptureValidationError";
    this.code = code;
  }
}

export function validateCaptureId(value) {
  if (typeof value !== "string" || !CAPTURE_ID_PATTERN.test(value)) {
    throw new CaptureValidationError(
      "capture_id must be an opaque bcp_ identifier.",
    );
  }
  return value;
}

export function createCaptureDocument(input = {}) {
  const captureId = validateCaptureId(input.capture_id);
  const timestamp = timestampFrom(input.now);
  return {
    schema_version: CAPTURE_SCHEMA_VERSION,
    capture_id: captureId,
    state: CAPTURE_STATE.OPEN,
    created_at: timestamp,
    updated_at: timestamp,
    finalized_at: null,
    operation_count: 0,
    next_sequence: 1,
    binding: { provider: null, session_id: null },
    records: [],
    final_digest: null,
  };
}

/**
 * @param {{
 *   capture_id?: string, sequence?: number, operation?: string, provider?: string,
 *   session_id?: string, idFactory?: () => string, now?: () => Date | string | number,
 * }} [options]
 */
export function createCaptureReservation({
  capture_id: captureId,
  sequence,
  operation,
  provider,
  session_id: sessionId,
  idFactory,
  now,
} = {}) {
  validateCaptureId(captureId);
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new CaptureValidationError(
      "Capture reservation sequence must be positive.",
    );
  }
  const timestamp = timestampFrom(now);
  return {
    schema_version: CAPTURE_SCHEMA_VERSION,
    capture_id: captureId,
    sequence,
    record_id: createCaptureRecordId(idFactory),
    state: "pending",
    reserved_at: timestamp,
    occurred_at: null,
    operation: boundedString(operation, "operation", 128),
    provider: boundedNullableString(provider, 128),
    session_id: boundedNullableString(sessionId, 256),
    trace_id: null,
    action_id: null,
    ok: null,
    status: null,
    label: null,
    current_url: null,
    proof: null,
    candidate: null,
    evidence_refs: [],
    discovery_only: false,
    failure: null,
    representability: null,
  };
}

/**
 * @typedef {{
 *   provider?: string, ok?: boolean, session_id?: string, trace_id?: string, action_id?: string,
 *   status?: string, label?: string, current_url?: string, action?: { proof?: object }, evidence?: unknown,
 * }} CaptureReceipt
 */

/**
 * @param {{
 *   capture_id?: string, operation?: string, input?: { session_id?: string },
 *   receipt?: CaptureReceipt, provider?: string, capture_metadata?: object,
 *   typed_values?: string[], now?: () => Date | string | number,
 * }} [options]
 */
export function createCaptureRecord({
  capture_id: captureId,
  operation,
  input = {},
  receipt = {},
  provider,
  capture_metadata: captureMetadata = null,
  typed_values: typedValues = [],
  now,
} = {}) {
  validateCaptureId(captureId);
  const operationName = boundedString(operation, "operation", 128);
  const publicReceipt = isPlainObject(receipt) ? receipt : {};
  const resolvedProvider = boundedNullableString(
    provider ?? publicReceipt.provider,
    128,
  );
  const ok = publicReceipt.ok === true;
  const shaped = withoutTypedValues(shapeOperation(
    operationName,
    input,
    publicReceipt,
    ok,
    captureMetadata,
  ), typedValues);
  const record = {
    schema_version: CAPTURE_SCHEMA_VERSION,
    capture_id: captureId,
    occurred_at: timestampFrom(now),
    operation: operationName,
    provider: resolvedProvider,
    session_id: boundedNullableString(publicReceipt.session_id ?? input?.session_id, 256),
    trace_id: boundedNullableString(publicReceipt.trace_id, 256),
    action_id: boundedNullableString(publicReceipt.action_id, 256),
    ok,
    status: boundedNullableString(publicReceipt.status, 128),
    label: boundedNullableString(publicReceipt.label, 128),
    current_url: normalizePublicUrl(publicReceipt.current_url),
    proof: normalizeProofSummary(publicReceipt.action?.proof),
    candidate: shaped.candidate,
    evidence_refs: collectEvidenceReferences(publicReceipt.evidence),
    discovery_only: shaped.discoveryOnly,
    failure: ok ? null : normalizeFailure(publicReceipt),
    representability: shaped.representability,
  };

  validateJsonGraph(record);
  return record;
}

export function normalizeCaptureRecord(
  value,
  { require_sequence: requireSequence = false } = {},
) {
  requirePlainObject(value, "capture record");
  rejectUnknownFields(value, RECORD_FIELDS, "capture record");
  if (value.schema_version !== CAPTURE_SCHEMA_VERSION) {
    throw new CaptureValidationError("Unsupported capture record schema_version.");
  }
  validateCaptureId(value.capture_id);
  const persisted = requireSequence || value.sequence !== undefined;
  if (requireSequence && (!Number.isInteger(value.sequence) || value.sequence < 1)) {
    throw new CaptureValidationError("Capture record sequence must be positive.");
  }
  if (!requireSequence && value.sequence !== undefined) {
    if (!Number.isInteger(value.sequence) || value.sequence < 1) {
      throw new CaptureValidationError("Capture record sequence must be positive.");
    }
  }
  if (persisted) {
    if (
      typeof value.record_id !== "string" ||
      !/^bcr_[a-z0-9]{8,64}$/.test(value.record_id)
    ) {
      throw new CaptureValidationError(
        "Capture record_id must be an opaque bcr_ identifier.",
      );
    }
    if (!["pending", "completed"].includes(value.state)) {
      throw new CaptureValidationError(
        "Capture record state must be pending or completed.",
      );
    }
    validateTimestamp(value.reserved_at, "reserved_at");
  } else if (
    value.record_id !== undefined ||
    value.state !== undefined ||
    value.reserved_at !== undefined
  ) {
    throw new CaptureValidationError(
      "Unpersisted capture records cannot have reservation fields.",
    );
  }
  boundedString(value.operation, "operation", 128);
  if (value.state === "pending") {
    if (value.occurred_at !== null || value.ok !== null) {
      throw new CaptureValidationError(
        "Pending capture records cannot contain an operation result.",
      );
    }
    if (value.representability !== null) {
      throw new CaptureValidationError(
        "Pending capture records cannot be representable.",
      );
    }
  } else {
    validateTimestamp(value.occurred_at, "occurred_at");
    if (typeof value.ok !== "boolean") {
      throw new CaptureValidationError("Capture record ok must be a boolean.");
    }
  }
  if (typeof value.discovery_only !== "boolean") {
    throw new CaptureValidationError(
      "Capture record discovery_only must be a boolean.",
    );
  }
  if (value.state !== "pending") {
    requirePlainObject(value.representability, "capture record representability");
    if (
      !["representable", "discovery_only", "unrepresentable"].includes(
        value.representability.status,
      )
    ) {
      throw new CaptureValidationError(
        "Capture record representability status is invalid.",
      );
    }
  }
  validateJsonGraph(value);
  return jsonClone(value);
}

export function normalizeCaptureDocument(value, limits = CAPTURE_LIMITS) {
  requirePlainObject(value, "capture document");
  rejectUnknownFields(value, DOCUMENT_FIELDS, "capture document");
  if (value.schema_version !== CAPTURE_SCHEMA_VERSION) {
    throw new CaptureValidationError("Unsupported capture schema_version.");
  }
  validateCaptureId(value.capture_id);
  if (!Object.values(CAPTURE_STATE).includes(value.state)) {
    throw new CaptureValidationError("Capture state must be open or finalized.");
  }
  validateTimestamp(value.created_at, "created_at");
  validateTimestamp(value.updated_at, "updated_at");
  if (value.finalized_at !== null) {
    validateTimestamp(value.finalized_at, "finalized_at");
  }
  if (!Array.isArray(value.records)) {
    throw new CaptureValidationError("Capture records must be an array.");
  }
  if (value.records.length > limits.MAX_OPERATIONS) {
    throw new CaptureValidationError(
      "Capture exceeds the maximum operation count.",
      "capture_limit_exceeded",
    );
  }
  if (
    value.operation_count !== value.records.length ||
    value.next_sequence !== value.records.length + 1
  ) {
    throw new CaptureValidationError("Capture counters are inconsistent.");
  }
  requirePlainObject(value.binding, "capture binding");
  rejectUnknownFields(
    value.binding,
    new Set(["provider", "session_id"]),
    "capture binding",
  );
  for (const field of ["provider", "session_id"]) {
    if (value.binding[field] !== null && typeof value.binding[field] !== "string") {
      throw new CaptureValidationError(`Capture binding ${field} is invalid.`);
    }
  }
  if (
    (value.binding.provider === null) !==
    (value.binding.session_id === null)
  ) {
    throw new CaptureValidationError(
      "Capture binding provider and session_id must be set together.",
    );
  }

  const records = value.records.map((record, index) => {
    const normalized = normalizeCaptureRecord(record, { require_sequence: true });
    if (normalized.capture_id !== value.capture_id) {
      throw new CaptureValidationError(
        "Capture record belongs to a different capture.",
      );
    }
    if (normalized.sequence !== index + 1) {
      throw new CaptureValidationError(
        "Capture record sequences must be contiguous and ordered.",
      );
    }
    return normalized;
  });
  if (value.binding.provider !== null) {
    for (const record of records) {
      if (
        record.provider !== null &&
        record.provider !== value.binding.provider
      ) {
        throw new CaptureValidationError(
          "Capture record provider conflicts with the capture binding.",
        );
      }
      if (
        record.session_id !== null &&
        record.session_id !== value.binding.session_id
      ) {
        throw new CaptureValidationError(
          "Capture record session conflicts with the capture binding.",
        );
      }
    }
  }

  if (value.state === CAPTURE_STATE.OPEN) {
    if (value.finalized_at !== null || value.final_digest !== null) {
      throw new CaptureValidationError(
        "Open captures cannot have finalization fields.",
      );
    }
  } else {
    if (value.finalized_at === null || !DIGEST_PATTERN.test(value.final_digest ?? "")) {
      throw new CaptureValidationError(
        "Finalized captures require a valid timestamp and digest.",
      );
    }
    if (records.some((record) => record.state !== "completed")) {
      throw new CaptureValidationError(
        "Finalized captures cannot contain pending records.",
      );
    }
  }

  const normalized = { ...jsonClone(value), records };
  validateJsonGraph(normalized, limits);
  return normalized;
}

export function computeCaptureDigest(document) {
  requirePlainObject(document, "capture digest input");
  if (document.schema_version !== CAPTURE_SCHEMA_VERSION) {
    throw new CaptureValidationError(
      "Capture digest input has an unsupported schema_version.",
    );
  }
  const captureId = validateCaptureId(document.capture_id);
  const binding = normalizeDigestBinding(document.binding);
  if (!Array.isArray(document.records)) {
    throw new CaptureValidationError(
      "Capture digest input must contain records.",
    );
  }
  const records = document.records.map((record, index) => {
    const normalized = normalizeCaptureRecord(record, { require_sequence: true });
    if (normalized.state !== "completed") {
      throw new CaptureValidationError(
        "Capture digest cannot include pending records.",
      );
    }
    if (
      normalized.capture_id !== captureId ||
      normalized.sequence !== index + 1
    ) {
      throw new CaptureValidationError(
        "Capture digest records must match the capture in sequence order.",
      );
    }
    return normalized;
  });
  const preimage = {
    schema_version: CAPTURE_SCHEMA_VERSION,
    capture_id: captureId,
    binding,
    records,
  };
  const hash = createHash("sha256")
    .update(canonicalStringify(preimage))
    .digest("hex");
  return `sha256:${hash}`;
}

export function verifyCaptureDigest(document) {
  try {
    return (
      document?.state === CAPTURE_STATE.FINALIZED &&
      DIGEST_PATTERN.test(document?.final_digest ?? "") &&
      computeCaptureDigest(document) === document.final_digest
    );
  } catch {
    return false;
  }
}

function normalizeDigestBinding(value) {
  requirePlainObject(value, "capture digest binding");
  rejectUnknownFields(
    value,
    new Set(["provider", "session_id"]),
    "capture digest binding",
  );
  const provider = value.provider === null
    ? null
    : boundedString(value.provider, "binding.provider", 128);
  const sessionId = value.session_id === null
    ? null
    : boundedString(value.session_id, "binding.session_id", 256);
  if ((provider === null) !== (sessionId === null)) {
    throw new CaptureValidationError(
      "Capture digest binding fields must be set together.",
    );
  }
  return { provider, session_id: sessionId };
}

export function canonicalStringify(value) {
  validateJsonGraph(value);
  return JSON.stringify(canonicalize(value));
}

// A later step can name what was typed before. A capture is saved for good, so
// such a step can't become part of a Recipe.
function withoutTypedValues(shaped, typedValues) {
  const { candidate } = shaped;
  const values = typedValues.filter((value) => value.length >= 3);
  const named = [candidate?.url, candidate?.target?.name, candidate?.proof?.text];
  return named.some((text) => typeof text === "string" && containsKnownValueInAnyCase(text, values))
    ? unrepresentable(
        CAPTURE_REASON.REDACTED_REQUIRED_INPUT,
        "The step names a value that was typed in this session.",
      )
    : shaped;
}

function shapeOperation(operation, input, receipt, ok, captureMetadata) {
  if (!ok) {
    return unrepresentable(
      CAPTURE_REASON.FAILED_OPERATION,
      "The operation did not complete successfully.",
    );
  }

  switch (operation) {
    case "start_session":
      return shapeStart(input);
    case "run_action":
      return shapeAction(input, receipt, captureMetadata);
    case "page_map":
      return shapePageMap(receipt.page_map);
    case "screenshot":
      return {
        candidate: null,
        discoveryOnly: true,
        representability: { status: "discovery_only", reason: null },
      };
    case "stop_session":
      return shapeStop(receipt);
    default:
      return unrepresentable(
        CAPTURE_REASON.UNSUPPORTED_OPERATION,
        `The ${operation} operation is not part of Recipe v1.`,
      );
  }
}

function shapeStart(input) {
  const url = input?.url;
  if (url !== undefined && url !== null) {
    const normalizedUrl = executableUrl(url);
    if (!normalizedUrl.ok) {
      return unrepresentable(
        CAPTURE_REASON.REDACTED_REQUIRED_INPUT,
        "The operation URL was redacted and cannot be compiled into Recipe v1.",
      );
    }
    return representable({
      kind: "start_session",
      url: normalizedUrl.value,
      profile_required: Boolean(input?.profile_key || input?.storage_state),
      ...(input?.network_policy?.mode === "protocol_read_only_v1"
        ? { protocol_read_only: true, profile_writeback: input?.profile_writeback !== false }
        : {}),
    });
  }
  return representable({
    kind: "start_session",
    url: null,
    profile_required: Boolean(input?.profile_key || input?.storage_state),
    ...(input?.network_policy?.mode === "protocol_read_only_v1"
      ? { protocol_read_only: true, profile_writeback: input?.profile_writeback !== false }
      : {}),
  });
}

function shapeAction(input, receipt, captureMetadata) {
  const action = isPlainObject(input?.action) ? input.action : {};
  if (action.type === "navigate") {
    const normalizedUrl = executableUrl(action.url);
    if (!normalizedUrl.ok) {
      return unrepresentable(
        CAPTURE_REASON.REDACTED_REQUIRED_INPUT,
        "The operation URL was redacted and cannot be compiled into Recipe v1.",
      );
    }
    const proof = normalizeUrlProof(input?.postcondition);
    if (!proof || receipt.action?.proof?.passed !== true) {
      return unrepresentable(
        CAPTURE_REASON.UNPROVED_OPERATION,
        "Typed navigation requires a passed URL proof.",
      );
    }
    return representable({
      kind: "navigate",
      url: normalizedUrl.value,
      proof,
    });
  }

  if (action.type === "click") {
    const target = action.target;
    const proof = normalizeUrlProof(input?.postcondition);
    const exactSemanticLink = isPlainObject(target) &&
      target.role === "link" &&
      typeof target.name === "string" &&
      target.name.trim() !== "" &&
      target.exact !== false;
    if (!exactSemanticLink || !proof) {
      const exactSemanticButton = isPlainObject(target) &&
        target.role === "button" &&
        typeof target.name === "string" &&
        target.name.trim() !== "" &&
        target.exact !== false;
      if (exactSemanticButton && receipt.action?.proof?.passed === true) {
        return {
          candidate: {
            kind: "interactive_click",
            button_kind: capturedButtonKind(captureMetadata),
            target: {
              role: "button",
              name: boundedString(target.name.trim(), "action.target.name", CAPTURE_LIMITS.MAX_ITEM_STRING_LENGTH),
              exact: true,
            },
          },
          discoveryOnly: false,
          representability: {
            status: "unrepresentable",
            reason: {
              code: CAPTURE_REASON.UNSUPPORTED_ACTION,
              message: "The exact button click requires an explicit Recipe v4 GET-form or Recipe v5 proved-click declaration.",
            },
          },
        };
      }
      return unrepresentable(
        CAPTURE_REASON.UNSUPPORTED_ACTION,
        "Recipe v1 supports only exact semantic link clicks with URL proofs.",
      );
    }
    if (receipt.action?.proof?.passed !== true) {
      return unrepresentable(
        CAPTURE_REASON.UNPROVED_OPERATION,
        "The link click did not produce a passed URL proof.",
      );
    }
    return representable({
      kind: "follow_link",
      target: {
        role: "link",
        name: boundedString(
          target.name.trim(),
          "action.target.name",
          CAPTURE_LIMITS.MAX_ITEM_STRING_LENGTH,
        ),
        exact: true,
      },
      proof,
    });
  }

  if (["fill", "select", "check", "uncheck"].includes(action.type)) {
    const target = action.target;
    if (
      isPlainObject(target) &&
      typeof target.role === "string" &&
      typeof target.name === "string" &&
      target.name.trim() !== "" &&
      target.exact !== false &&
      receipt.action?.proof?.passed === true
    ) {
      return {
        candidate: {
          kind: "interactive_action",
          action_type: action.type,
          target: {
            role: boundedString(target.role, "action.target.role", 64),
            name: boundedString(target.name.trim(), "action.target.name", CAPTURE_LIMITS.MAX_ITEM_STRING_LENGTH),
            exact: true,
          },
        },
        discoveryOnly: false,
        representability: {
          status: "unrepresentable",
          reason: {
            code: CAPTURE_REASON.UNSUPPORTED_ACTION,
            message: "The typed action requires an explicit Recipe v4 input binding.",
          },
        },
      };
    }
  }

  return unrepresentable(
    CAPTURE_REASON.UNSUPPORTED_ACTION,
    "The typed action is not part of Recipe v1.",
  );
}

function capturedButtonKind(value) {
  return ["plain_button", "native_get_form_submitter", "unsupported_button"]
    .includes(value?.button_kind)
    ? value.button_kind
    : "unobserved";
}

function shapeStop(receipt) {
  const attestation = receipt?.output?.protocol_read_only;
  return representable({
    kind: "stop_session",
    ...(isPlainObject(attestation)
      ? { protocol_read_only: {
          complete: attestation.complete === true,
          active: attestation.active === true,
          violated: attestation.violated === true,
          dispatch_observed: attestation.dispatch_observed === true,
        } }
      : {}),
  });
}

function shapePageMap(pageMap) {
  if (!isPlainObject(pageMap)) {
    return unrepresentable(
      CAPTURE_REASON.INCOMPLETE_OBSERVATION,
      "The page-map observation is missing.",
    );
  }

  const normalized = normalizePageMap(pageMap);
  const candidate = { kind: "page_map", page_map: normalized };
  if (!normalized.content_complete) {
    return {
      candidate,
      discoveryOnly: false,
      representability: {
        status: "unrepresentable",
        reason: {
          code: CAPTURE_REASON.INCOMPLETE_OBSERVATION,
          message: "The page-map observation was incomplete.",
        },
      },
    };
  }
  return representable(candidate);
}

function normalizePageMap(pageMap) {
  const rawElements = Array.isArray(pageMap.elements) ? pageMap.elements : [];
  const rawContent = Array.isArray(pageMap.content) ? pageMap.content : [];
  let captureTruncated =
    rawElements.length > CAPTURE_LIMITS.MAX_PAGE_MAP_ITEMS ||
    rawContent.length > CAPTURE_LIMITS.MAX_PAGE_MAP_ITEMS;
  const elements = rawElements
    .slice(0, CAPTURE_LIMITS.MAX_PAGE_MAP_ITEMS)
    .map(normalizePageMapElement)
    .filter(Boolean);
  const content = rawContent
    .slice(0, CAPTURE_LIMITS.MAX_PAGE_MAP_ITEMS)
    .map(normalizePageMapContent)
    .filter(Boolean);
  let text = boundedNullableString(
    pageMap.text,
    Math.min(CAPTURE_LIMITS.MAX_STRING_LENGTH, 32768),
  );

  const normalized = {
    url: normalizePublicUrl(pageMap.url),
    text,
    content_complete: pageMap.content_complete === true &&
      pageMap.truncated !== true &&
      pageMap.content_truncated !== true &&
      pageMap.text_truncated !== true &&
      !captureTruncated,
    elements,
    content,
  };

  while (
    Buffer.byteLength(canonicalStringify(normalized), "utf8") >
    CAPTURE_LIMITS.MAX_PAGE_MAP_BYTES
  ) {
    captureTruncated = true;
    if (normalized.content.length > 0) {
      normalized.content.pop();
    } else if (normalized.elements.length > 0) {
      normalized.elements.pop();
    } else if (typeof text === "string" && text.length > 0) {
      text = text.slice(0, Math.floor(text.length / 2));
      normalized.text = text || null;
    } else {
      break;
    }
  }
  if (captureTruncated) normalized.content_complete = false;
  return normalized;
}

function normalizePageMapElement(value) {
  if (!isPlainObject(value)) return null;
  const role = boundedNullableString(value.role, 128);
  const name = boundedNullableString(
    value.name ?? value.label ?? value.accessible_name,
    CAPTURE_LIMITS.MAX_ITEM_STRING_LENGTH,
  );
  const text = boundedNullableString(
    value.text,
    CAPTURE_LIMITS.MAX_ITEM_STRING_LENGTH,
  );
  if (!role && !name && !text) return null;
  return withoutNulls({ role, name, text });
}

function normalizePageMapContent(value) {
  if (!isPlainObject(value)) return null;
  const role = boundedNullableString(value.role, 128);
  const text = boundedNullableString(
    value.text,
    CAPTURE_LIMITS.MAX_ITEM_STRING_LENGTH,
  );
  if (!role && !text) return null;
  return withoutNulls({ role, text });
}

function normalizeUrlProof(value) {
  if (!isPlainObject(value) || !PROOF_KINDS.has(value.kind)) return null;
  if (value.kind === "url_changed") return { kind: "url_changed" };
  if (typeof value.text !== "string" || value.text.trim() === "") return null;
  return {
    kind: "url_contains",
    text: boundedString(
      value.text.trim(),
      "postcondition.text",
      CAPTURE_LIMITS.MAX_ITEM_STRING_LENGTH,
    ),
  };
}

function normalizeProofSummary(value) {
  if (!isPlainObject(value)) return null;
  const items = Array.isArray(value.items)
    ? value.items.slice(0, 16).map((item) => {
        if (!isPlainObject(item)) return null;
        const source = ["intrinsic", "caller"].includes(item.source)
          ? item.source
          : null;
        const kind = boundedNullableString(item.kind, 128);
        const passed = [true, false, null].includes(item.passed)
          ? item.passed
          : null;
        return source && kind ? { source, kind, passed } : null;
      }).filter(Boolean)
    : [];
  return {
    passed: [true, false, null].includes(value.passed) ? value.passed : null,
    items,
  };
}

function normalizeFailure(receipt) {
  return {
    status: boundedNullableString(receipt.status, 128),
    label: boundedNullableString(receipt.label, 128),
    human_required: receipt.human_required === true,
    challenge: Boolean(receipt.challenge),
  };
}

function collectEvidenceReferences(value) {
  const references = [];
  const seenObjects = new Set();
  const seenRefs = new Set();

  const visit = (candidate, depth) => {
    if (
      depth > CAPTURE_LIMITS.MAX_NESTING ||
      references.length >= CAPTURE_LIMITS.MAX_EVIDENCE_REFS ||
      !candidate ||
      typeof candidate !== "object"
    ) {
      return;
    }
    if (seenObjects.has(candidate)) return;
    seenObjects.add(candidate);
    if (isPlainObject(candidate)) {
      const normalized = normalizeEvidenceReference(candidate);
      if (normalized) {
        const identity = canonicalStringify(normalized);
        if (!seenRefs.has(identity)) {
          seenRefs.add(identity);
          references.push(normalized);
        }
      }
      for (const [key, child] of Object.entries(candidate)) {
        if (normalized && (key === "ref" || key === "path")) continue;
        visit(child, depth + 1);
      }
    } else if (Array.isArray(candidate)) {
      for (const child of candidate) visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return references;
}

function normalizeEvidenceReference(value) {
  const ref = normalizeOpaqueReference(value.ref, value.path);
  const evidenceId = boundedNullableString(value.evidence_id, 256);
  if (evidenceId === null && ref === null) return null;
  const normalized = withoutNulls({
    evidence_id: evidenceId,
    trace_id: boundedNullableString(value.trace_id, 256),
    action_id: boundedNullableString(value.action_id, 256),
    session_id: boundedNullableString(value.session_id, 256),
    kind: normalizeEvidenceKind(value.kind),
    content_type: boundedNullableString(value.content_type, 256),
    ref,
  });
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function normalizeOpaqueReference(ref, path) {
  if (typeof ref === "string") {
    return sanitizeBoundedEvidenceRef(ref);
  }
  if (isPlainObject(ref)) {
    return sanitizeBoundedEvidenceRef(ref.ref ?? ref.path);
  }
  return sanitizeBoundedEvidenceRef(path);
}

function sanitizeBoundedEvidenceRef(value) {
  const bounded = boundedNullableString(value, CAPTURE_LIMITS.MAX_STRING_LENGTH);
  return bounded === null ? null : sanitizePublicEvidenceRef(bounded);
}

function normalizeEvidenceKind(value) {
  const bounded = boundedNullableString(value, 128);
  if (
    bounded === null ||
    !/^[a-z][a-z0-9_-]{0,127}$/.test(bounded) ||
    sanitizePublicEvidenceRef(bounded) !== bounded
  ) {
    return null;
  }
  return bounded;
}

function executableUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return { ok: false };
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)) return { ok: false };
    if (parsed.username || parsed.password) return { ok: false };
    const canonical = parsed.href;
    return redactPublicUrl(canonical) === canonical
      ? { ok: true, value: canonical }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

function normalizePublicUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  return boundedNullableString(redactPublicUrl(value), CAPTURE_LIMITS.MAX_STRING_LENGTH);
}

function representable(candidate) {
  return {
    candidate,
    discoveryOnly: false,
    representability: { status: "representable", reason: null },
  };
}

function unrepresentable(code, message) {
  return {
    candidate: null,
    discoveryOnly: false,
    representability: {
      status: "unrepresentable",
      reason: { code, message },
    },
  };
}

function validateJsonGraph(value, limits = CAPTURE_LIMITS) {
  const active = new Set();
  const walk = (candidate, depth) => {
    if (depth > limits.MAX_NESTING) {
      throw new CaptureValidationError(
        "Capture data exceeds the maximum nesting depth.",
        "capture_limit_exceeded",
      );
    }
    if (
      candidate === null ||
      typeof candidate === "boolean" ||
      typeof candidate === "string"
    ) {
      if (
        typeof candidate === "string" &&
        candidate.length > limits.MAX_STRING_LENGTH
      ) {
        throw new CaptureValidationError(
          "Capture data exceeds the maximum string length.",
          "capture_limit_exceeded",
        );
      }
      return;
    }
    if (typeof candidate === "number") {
      if (!Number.isFinite(candidate)) {
        throw new CaptureValidationError("Capture numbers must be finite.");
      }
      return;
    }
    if (typeof candidate !== "object") {
      throw new CaptureValidationError("Capture data must be JSON-only.");
    }
    if (active.has(candidate)) {
      throw new CaptureValidationError("Capture data cannot contain cycles.");
    }
    active.add(candidate);
    if (Array.isArray(candidate)) {
      for (const child of candidate) walk(child, depth + 1);
    } else {
      if (!isPlainObject(candidate)) {
        throw new CaptureValidationError(
          "Capture objects must have plain prototypes.",
        );
      }
      const keys = Object.keys(candidate);
      if (keys.length > limits.MAX_KEYS) {
        throw new CaptureValidationError(
          "Capture object exceeds the maximum key count.",
          "capture_limit_exceeded",
        );
      }
      for (const key of keys) {
        if (
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        ) {
          throw new CaptureValidationError("Capture object key is unsafe.");
        }
        walk(candidate[key], depth + 1);
      }
    }
    active.delete(candidate);
  };
  walk(value, 0);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

function timestampFrom(now) {
  const value = typeof now === "function" ? now() : new Date().toISOString();
  if (typeof value === "string") {
    validateTimestamp(value, "timestamp");
    return value;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new CaptureValidationError("Capture timestamp is invalid.");
  }
  return date.toISOString();
}

function validateTimestamp(value, field) {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new CaptureValidationError(`Capture ${field} is invalid.`);
  }
}

function boundedString(value, field, maxLength) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CaptureValidationError(`Capture ${field} must be a string.`);
  }
  if (value.length > maxLength) {
    throw new CaptureValidationError(
      `Capture ${field} exceeds its maximum length.`,
      "capture_limit_exceeded",
    );
  }
  return value;
}

function boundedNullableString(value, maxLength) {
  if (typeof value !== "string" || value === "") return null;
  return value.slice(0, maxLength);
}

function withoutNulls(value) {
  return Object.fromEntries(
    Object.entries(value).filter(([, child]) => child !== null),
  );
}

function rejectUnknownFields(value, allowed, label) {
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new CaptureValidationError(`${label} contains unsupported fields.`);
  }
}

function requirePlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new CaptureValidationError(`${label} must be an object.`);
  }
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function jsonClone(value) {
  return JSON.parse(JSON.stringify(value));
}
