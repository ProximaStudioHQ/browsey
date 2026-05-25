import { persistEvidenceArtifact } from "./artifacts.mjs";
import { createEvidenceId } from "./ids.mjs";

const SENSITIVE_KEY_FRAGMENTS = Object.freeze([
  "apikey",
  "authorization",
  "cookie",
  "password",
  "secret",
  "token",
  "value",
]);

export async function writeEvidenceArtifact(context = {}, input = {}) {
  const artifact = createEvidenceArtifact(input, context);
  const ref = await persistEvidenceArtifact(context, artifact);

  return {
    evidence_id: artifact.evidence_id,
    trace_id: artifact.trace_id,
    action_id: artifact.action_id,
    session_id: artifact.session_id,
    kind: artifact.kind,
    name: artifact.name,
    content_type: artifact.content_type,
    ref: ref ?? null,
  };
}

export function createEvidenceArtifact(input = {}, context = {}) {
  if (!input || typeof input !== "object") {
    throw new TypeError("Browsey evidence artifact input must be an object.");
  }

  const data = Object.hasOwn(input, "data") ? input.data : null;

  return {
    evidence_id: input.evidence_id ?? createEvidenceId(context.idFactory),
    trace_id: input.trace_id ?? context.trace_id ?? null,
    action_id: input.action_id ?? context.action_id ?? null,
    session_id: input.session_id ?? context.session_id ?? null,
    kind: normalizeText(input.kind, "artifact"),
    name: normalizeText(input.name, input.kind ?? "artifact"),
    content_type: input.content_type ?? inferContentType(data),
    data: redactEvidenceData(data),
    metadata: redactEvidenceData(input.metadata ?? {}),
  };
}

function inferContentType(data) {
  if (data instanceof Uint8Array) return "application/octet-stream";
  if (typeof data === "string") return "text/plain";
  return "application/json";
}

function normalizeText(value, fallback) {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return String(fallback);
}

function redactEvidenceData(value, key = "") {
  if (typeof value === "string") {
    if (isSensitiveKey(key)) return "[redacted]";
    return redactEvidenceString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactEvidenceData(item, key));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        redactEvidenceData(childValue, childKey),
      ]),
    );
  }
  return value;
}

function redactEvidenceString(value) {
  return value
    .replace(/Bearer\s+[^\s"'`]+/g, "[redacted-bearer-token]")
    .replace(/fc[-_][A-Za-z0-9_=-]+/g, "[redacted-firecrawl-key]");
}

function isSensitiveKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}
