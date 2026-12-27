import { randomUUID } from "node:crypto";

const NON_ID_CHARS = /[^a-z0-9]/gi;

/**
 * @param {string} prefix
 * @param {() => string} [idFactory]
 */
export function createId(prefix, idFactory = randomUUID) {
  const token = String(idFactory()).replace(NON_ID_CHARS, "").toLowerCase();
  return `${prefix}_${token}`;
}

export function createSessionId(idFactory) {
  return createId("bsn", idFactory);
}

export function createActionId(idFactory) {
  return createId("act", idFactory);
}

export function createTraceId(idFactory) {
  return createId("trc", idFactory);
}

export function createEvidenceId(idFactory) {
  return createId("evd", idFactory);
}

export function createCaptureId(idFactory) {
  return createId("bcp", idFactory);
}

export function createCaptureRecordId(idFactory) {
  return createId("bcr", idFactory);
}

export function createRecipeRunId(idFactory) {
  return createId("bsy_run", idFactory);
}

export function createValidationId(idFactory) {
  return createId("val", idFactory);
}
