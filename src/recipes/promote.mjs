import {
  CAPTURE_REASON,
  CAPTURE_STATE,
  normalizeCaptureDocument,
  verifyCaptureDigest,
} from "../capture/schema.mjs";
import {
  computeRecipeDigest,
  validatePromotionInput,
  validateRecipe,
} from "./schema.mjs";

const MAX_REASONS = 50;
const MAX_REASON_MESSAGE_LENGTH = 500;
const CLOSED_REASON_CODES = new Set([
  "incomplete_capture",
  "failed_operation",
  "unsupported_operation",
  "unsupported_action",
  "unproved_operation",
  "redacted_required_input",
  "missing_extraction_declaration",
  "incomplete_observation",
  "invalid_recipe",
]);

/**
 * Compile one finalized capture into the restricted Recipe v1 vocabulary.
 *
 * Promotion is deliberately fail-closed: recipeStore is not touched until the
 * complete capture, promotion declaration, and generated Recipe have passed
 * validation.
 */
export async function promoteCapture({ capture, spec, recipeStore } = {}) {
  const captureId = captureIdFrom(capture);
  const reasons = [];

  const promotion = validatePromotionInput(spec);
  if (!promotion.ok) {
    addReason(reasons, {
      sequence: 0,
      code: "invalid_recipe",
      operation: "promote",
      message:
        promotion.errors[0]?.message ??
        "The promotion declaration is invalid.",
    });
  }

  let normalizedCapture = null;
  try {
    normalizedCapture = normalizeCaptureDocument(capture);
  } catch (error) {
    addReason(reasons, {
      sequence: 0,
      code: "incomplete_capture",
      operation: "capture",
      message: error?.message ?? "The capture is invalid.",
    });
  }

  if (
    normalizedCapture &&
    (
      normalizedCapture.state !== CAPTURE_STATE.FINALIZED ||
      !verifyCaptureDigest(normalizedCapture)
    )
  ) {
    addReason(reasons, {
      sequence: 0,
      code: "incomplete_capture",
      operation: "capture",
      message: "Promotion requires a finalized capture with a valid digest.",
    });
  }

  if (reasons.length > 0 || !normalizedCapture || !promotion.ok) {
    return notCompilable(captureId, reasons);
  }

  const extractionBySequence = new Map(
    promotion.value.extractions.map((extraction) => [
      extraction.page_map_sequence,
      extraction,
    ]),
  );
  const recordsBySequence = new Map(
    normalizedCapture.records.map((record) => [record.sequence, record]),
  );
  const startRecords = normalizedCapture.records.filter(
    (record) => record.operation === "start_session",
  );
  const stopRecords = normalizedCapture.records.filter(
    (record) => record.operation === "stop_session",
  );

  validateSessionBoundary(
    normalizedCapture.records,
    startRecords,
    stopRecords,
    reasons,
  );

  for (const extraction of promotion.value.extractions) {
    const selected = recordsBySequence.get(extraction.page_map_sequence);
    if (!selected || selected.operation !== "page_map") {
      addReason(reasons, {
        sequence: extraction.page_map_sequence,
        code: "missing_extraction_declaration",
        operation: "page_map",
        message:
          "The extraction declaration does not reference a captured page-map observation.",
      });
    }
  }

  const nodes = [];
  let profileRequired = false;

  for (const record of normalizedCapture.records) {
    if (record.ok !== true) {
      addReason(reasons, {
        sequence: record.sequence,
        code: "failed_operation",
        operation: record.operation,
        message:
          record.failure?.message ??
          "The captured operation did not complete successfully.",
      });
      continue;
    }

    // Page maps are observations, not workflow mutations. An observation that
    // was incomplete is fatal only when the promotion declaration selects it
    // as Recipe output. Unselected page maps remain elidable discovery, while
    // a failed page_map operation still fails above like every other failure.
    if (
      record.operation === "page_map" &&
      !extractionBySequence.has(record.sequence)
    ) {
      continue;
    }

    if (record.representability?.status === "unrepresentable") {
      const reason = record.representability.reason;
      addReason(reasons, {
        sequence: record.sequence,
        code: normalizeReasonCode(reason?.code, record.operation),
        operation: record.operation,
        message:
          reason?.message ??
          "The captured operation cannot be represented by Recipe v1.",
      });
      continue;
    }

    if (
      record.representability?.status === "discovery_only" ||
      record.discovery_only === true
    ) {
      if (extractionBySequence.has(record.sequence)) {
        addReason(reasons, {
          sequence: record.sequence,
          code: "missing_extraction_declaration",
          operation: record.operation,
          message:
            "An extraction declaration must reference a complete page-map observation.",
        });
      }
      continue;
    }

    const candidate = record.candidate;
    if (!candidate || typeof candidate !== "object") {
      addReason(reasons, {
        sequence: record.sequence,
        code: "unsupported_operation",
        operation: record.operation,
        message: "The captured operation has no compile-safe Recipe candidate.",
      });
      continue;
    }
    if (!candidateMatchesOperation(record.operation, candidate.kind)) {
      addReason(reasons, {
        sequence: record.sequence,
        code:
          record.operation === "run_action"
            ? "unsupported_action"
            : "unsupported_operation",
        operation: record.operation,
        message:
          "The captured operation does not have a valid Recipe v1 candidate.",
      });
      continue;
    }

    switch (candidate.kind) {
      case "start_session":
        profileRequired ||= candidate.profile_required === true;
        if (candidate.url !== null) {
          nodes.push({
            id: nodeId("navigate", record.sequence),
            kind: "navigate",
            url: { literal: candidate.url },
            proof: { kind: "url_contains", text: candidate.url },
          });
        }
        break;

      case "navigate":
        nodes.push({
          id: nodeId("navigate", record.sequence),
          kind: "navigate",
          url: { literal: candidate.url },
          proof: candidate.proof,
        });
        break;

      case "follow_link":
        nodes.push({
          id: nodeId("follow_link", record.sequence),
          kind: "follow_link",
          target: candidate.target,
          proof: candidate.proof,
        });
        break;

      case "page_map": {
        const extraction = extractionBySequence.get(record.sequence);
        if (!extraction) break;
        if (candidate.page_map?.content_complete !== true) {
          addReason(reasons, {
            sequence: record.sequence,
            code: "incomplete_observation",
            operation: record.operation,
            message:
              "The selected page-map observation was incomplete or truncated.",
          });
          break;
        }
        nodes.push({
          id: nodeId("extract", record.sequence),
          kind: "extract_page_map",
          collection: extraction.collection,
          match: extraction.match,
          project: extraction.project,
          output_path: extraction.output_path,
          proof: extraction.proof,
        });
        break;
      }

      case "stop_session":
        break;

      default:
        addReason(reasons, {
          sequence: record.sequence,
          code: reasonForCandidate(candidate.kind),
          operation: record.operation,
          message: "The captured operation is outside the Recipe v1 vocabulary.",
        });
    }
  }

  if (reasons.length > 0) {
    return notCompilable(normalizedCapture.capture_id, reasons);
  }

  const draft = {
    schema_version: promotion.value.entry_guards ? 2 : 1,
    recipe_id: promotion.value.recipe_id,
    source_capture_id: normalizedCapture.capture_id,
    input_schema: profileRequired
      ? {
          type: "object",
          properties: {
            profile_key: { type: "string", minLength: 1 },
          },
          required: ["profile_key"],
          additionalProperties: false,
        }
      : {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
    session: {
      profile_key_input: profileRequired ? "profile_key" : null,
    },
    ...(promotion.value.entry_guards
      ? { entry_guards: promotion.value.entry_guards }
      : {}),
    nodes,
    output_contract: promotion.value.output_contract,
  };

  const validationCandidate = {
    ...draft,
    recipe_version: 1,
  };
  validationCandidate.digest = computeRecipeDigest(validationCandidate);
  const recipeValidation = validateRecipe(validationCandidate);
  if (!recipeValidation.ok) {
    addReason(reasons, {
      sequence: 0,
      code: "invalid_recipe",
      operation: "promote",
      message:
        recipeValidation.errors[0]?.message ??
        "The generated Recipe is invalid.",
    });
    return notCompilable(normalizedCapture.capture_id, reasons);
  }

  if (!recipeStore || typeof recipeStore.createCandidate !== "function") {
    throw new TypeError("recipeStore.createCandidate is required.");
  }
  const recipe = await recipeStore.createCandidate(draft);
  return {
    ok: true,
    status: "candidate_created",
    capture_id: normalizedCapture.capture_id,
    recipe,
  };
}

function validateSessionBoundary(records, starts, stops, reasons) {
  if (starts.length !== 1) {
    addReason(reasons, {
      sequence: starts[1]?.sequence ?? 0,
      code: "incomplete_capture",
      operation: "start_session",
      message: "Promotion requires exactly one successful session start.",
    });
  }
  if (stops.length !== 1) {
    addReason(reasons, {
      sequence: stops[1]?.sequence ?? 0,
      code: "incomplete_capture",
      operation: "stop_session",
      message: "Promotion requires exactly one successful session stop.",
    });
  }
  if (
    starts.length === 1 &&
    stops.length === 1 &&
    (
      records[0]?.sequence !== starts[0].sequence ||
      records.at(-1)?.sequence !== stops[0].sequence ||
      starts[0].sequence >= stops[0].sequence
    )
  ) {
    addReason(reasons, {
      sequence: Math.min(starts[0].sequence, stops[0].sequence),
      code: "incomplete_capture",
      operation: "capture",
      message:
        "The capture must be bounded by its session start and session stop.",
    });
  }
}

function normalizeReasonCode(value, operation) {
  if (CLOSED_REASON_CODES.has(value)) return value;
  if (operation === "run_action") return "unsupported_action";
  if (value === CAPTURE_REASON.INCOMPLETE_OBSERVATION) {
    return "incomplete_observation";
  }
  return "unsupported_operation";
}

function reasonForCandidate(kind) {
  return kind === "navigate" || kind === "follow_link"
    ? "unsupported_action"
    : "unsupported_operation";
}

function candidateMatchesOperation(operation, kind) {
  switch (operation) {
    case "start_session":
      return kind === "start_session";
    case "run_action":
      return kind === "navigate" || kind === "follow_link";
    case "page_map":
      return kind === "page_map";
    case "stop_session":
      return kind === "stop_session";
    default:
      return false;
  }
}

function nodeId(prefix, sequence) {
  return `${prefix}_${String(sequence).padStart(3, "0")}`;
}

function captureIdFrom(capture) {
  return typeof capture?.capture_id === "string" ? capture.capture_id : null;
}

function addReason(reasons, input) {
  if (reasons.length >= MAX_REASONS) return;
  const message =
    typeof input.message === "string" && input.message.trim() !== ""
      ? input.message.trim().slice(0, MAX_REASON_MESSAGE_LENGTH)
      : "The capture cannot be promoted.";
  reasons.push({
    sequence:
      Number.isInteger(input.sequence) && input.sequence >= 0
        ? input.sequence
        : 0,
    code: CLOSED_REASON_CODES.has(input.code)
      ? input.code
      : "invalid_recipe",
    operation:
      typeof input.operation === "string" && input.operation.trim() !== ""
        ? input.operation.trim().slice(0, 128)
        : "promote",
    message,
  });
}

function notCompilable(captureId, reasons) {
  return {
    ok: false,
    status: "not_compilable",
    capture_id: captureId,
    reasons: reasons
      .slice()
      .sort((left, right) => left.sequence - right.sequence)
      .slice(0, MAX_REASONS),
  };
}
