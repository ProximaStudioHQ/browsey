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

// Canonical evidence redactor. Recursively walks data/metadata, replacing any
// value under a sensitive key NAME with `[redacted]` and scrubbing secret-shaped
// substrings out of every string. Exported so non-artifact surfaces (e.g. the
// local adapter's inline console/network receipt summary) redact with the SAME
// rules instead of hand-rolling a weaker subset.
export function redactEvidenceData(value, key = "") {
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

// Values submitted through mutating browser commands are sensitive by
// provenance, even when they do not look like passwords or tokens. A page can
// echo one of them into console/network evidence under an innocuous key such
// as `text`, so shape-based redaction alone is insufficient. Redact the entire
// string leaf when it contains a known submitted value; this avoids retaining
// revealing prefixes/suffixes such as "field changed to <value>".
export function redactKnownValues(value, sensitiveValues = [], key = "") {
  const values = sensitiveValues.filter(
    (candidate) => typeof candidate === "string" && candidate !== "",
  );
  if (values.length === 0) return value;

  if (typeof value === "string") {
    if (isUrlKey(key)) return redactKnownValuesFromUrl(value, values);
    return decodedStringContainsKnownValue(value, values)
      ? "[redacted-command-value]"
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactKnownValues(item, values, key));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        redactKnownValues(childValue, values, childKey),
      ]),
    );
  }
  return value;
}

function redactKnownValuesFromUrl(value, sensitiveValues) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return decodedStringContainsKnownValue(value, sensitiveValues)
      ? "[redacted-command-value]"
      : value;
  }

  const containsKnownValue = (candidate) => sensitiveValues.some(
    (sensitive) => decodedStringContainsKnownValue(candidate, [sensitive]),
  );
  const hostnameLabels = url.hostname.split(".");
  const hostnameContainsKnownValue = sensitiveValues.some((sensitive) => (
    hostnameLabels.some((label) => (
      label.toLowerCase() === sensitive.toLowerCase() ||
      (sensitive.length >= 3 && label.toLowerCase().includes(sensitive.toLowerCase()))
    ))
  ));
  if (hostnameContainsKnownValue) {
    return `${url.protocol}//[redacted-command-value]`;
  }
  if (containsKnownValue(url.username)) url.username = "[redacted-command-value]";
  if (containsKnownValue(url.password)) url.password = "[redacted-command-value]";
  if (containsKnownValue(decodePercentBytes(url.pathname))) {
    url.pathname = "/[redacted-command-value]";
  }
  for (const [name, parameter] of [...url.searchParams.entries()]) {
    if (containsKnownValue(parameter)) {
      url.searchParams.set(name, "[redacted-command-value]");
    }
  }
  if (containsKnownValue(decodePercentBytes(url.hash))) {
    url.hash = "#[redacted-command-value]";
  }
  return url.href;
}

function decodedStringContainsKnownValue(value, sensitiveValues) {
  const candidates = [String(value)];
  let decoded = candidates[0];
  for (let count = 0; count < 3; count += 1) {
    const next = decodePercentBytes(decoded.replaceAll("+", " "));
    if (next === decoded) break;
    candidates.push(next);
    decoded = next;
  }
  return sensitiveValues.some((sensitive) => candidates.some(
    (candidate) => candidate.includes(sensitive),
  ));
}

function decodePercentBytes(value) {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    const hex = encoded.replaceAll("%", "");
    return Buffer.from(hex, "hex").toString("utf8");
  });
}

function isUrlKey(key) {
  const normalized = String(key).toLowerCase();
  return normalized === "url" || normalized.endsWith("_url");
}

// Sensitive key names that, when they appear inline in a string as a query
// param (`token=...`) or a JSON pair (`"token":"..."`), mark the following value
// as secret. Mirrors SENSITIVE_KEY_FRAGMENTS (the structural object-key set),
// including `value` so a serialized cookie/value pair logged into free-form
// console text is scrubbed the same way the structural `value` key is.
const SENSITIVE_INLINE_KEYS = Object.freeze([
  "apikey",
  "api_key",
  "authorization",
  "auth",
  "cookie",
  "password",
  "passwd",
  "secret",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "session",
  "sessionid",
  "value",
]);

const SENSITIVE_INLINE_KEY_PATTERN = SENSITIVE_INLINE_KEYS.join("|");

// `key=value` (query strings / form bodies). Stops at &, whitespace, quotes.
const SENSITIVE_PAIR_QUERY = new RegExp(
  `((?:${SENSITIVE_INLINE_KEY_PATTERN})\\s*=\\s*)[^&\\s"'\`]+`,
  "gi",
);
// `"key":"value"` / `"key": "value"` (JSON.stringify'd objects logged to console).
const SENSITIVE_PAIR_JSON = new RegExp(
  `("(?:${SENSITIVE_INLINE_KEY_PATTERN})"\\s*:\\s*")[^"]*(")`,
  "gi",
);
// JWT-shaped tokens: header.payload.signature, each base64url. Catches a logged
// auth token even when it is not behind a recognizable key.
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
// Basic-auth credentials embedded in a URL: scheme://user:pass@host
const BASIC_AUTH_URL = /(\/\/)[^/\s:@]+:[^/\s:@]+@/g;

export function redactEvidenceString(value) {
  return value
    .replace(/Bearer\s+[^\s"'`]+/g, "[redacted-bearer-token]")
    .replace(/fc[-_][A-Za-z0-9_=-]+/g, "[redacted-firecrawl-key]")
    .replace(JWT_PATTERN, "[redacted-token]")
    .replace(SENSITIVE_PAIR_QUERY, "$1[redacted]")
    .replace(SENSITIVE_PAIR_JSON, "$1[redacted]$2")
    .replace(BASIC_AUTH_URL, "$1[redacted]@");
}

export function redactPublicUrl(value) {
  if (typeof value !== "string") return value;

  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) {
      return redactEvidenceString(value);
    }

    url.username = "";
    url.password = "";
    for (const key of new Set(url.searchParams.keys())) {
      if (isSensitiveUrlParam(key)) {
        url.searchParams.set(key, "[redacted]");
      }
    }
    return redactEvidenceString(url.href);
  } catch {
    return redactEvidenceString(value);
  }
}

function isSensitiveUrlParam(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_INLINE_KEYS.some(
    (candidate) => normalized === candidate.replace(/[^a-z0-9]/g, ""),
  );
}

function isSensitiveKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}
