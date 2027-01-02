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

// Shorter than this, a value is in nearly every text by accident.
const SHORT = 3;
const MAX_LAYERS = 6;
const MAX_READINGS = 40;
const BACKSLASH_CHARACTERS = Object.freeze({
  b: "\b", f: "\f", n: "\n", r: "\r", t: "\t",
});
const HTML_ENTITIES = Object.freeze({
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0",
});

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
    ...(ref?.expires_by && { expires_by: ref.expires_by }),
    ref: ref ?? null,
  };
}

/**
 * @param {{
 *   evidence_id?: string, trace_id?: string, action_id?: string, session_id?: string,
 *   kind?: string, name?: string, content_type?: string, data?: unknown, metadata?: object,
 * }} [input]
 */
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
// revealing prefixes/suffixes such as "field changed to <value>". An entry
// `{ typing: value }` stands for the value while it is being typed: "hun", "hunt"
// and so on.
export function redactKnownValues(value, sensitiveValues = [], key = "") {
  const values = sensitiveValues.filter((candidate) => (
    typeof candidate === "string" ? candidate !== "" : typeof candidate?.typing === "string"
  ));
  if (values.length === 0) return value;

  if (typeof value === "string") {
    if (isUrlKey(key)) return redactKnownValuesFromUrl(value, values);
    return containsKnownValue(value, values)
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
    return containsKnownValue(value, sensitiveValues)
      ? "[redacted-command-value]"
      : value;
  }

  const holdsValue = (candidate) => containsKnownValue(candidate, sensitiveValues);
  const hostnameLabels = url.hostname.split(".");
  const hostnameContainsKnownValue = sensitiveValues.some((sensitive) => (
    typeof sensitive === "string" && hostnameLabels.some((label) => (
      label.toLowerCase() === sensitive.toLowerCase() ||
      (sensitive.length >= 3 && label.toLowerCase().includes(sensitive.toLowerCase()))
    ))
  ));
  if (hostnameContainsKnownValue) {
    return `${url.protocol}//[redacted-command-value]`;
  }
  if (url.password !== "" && holdsValue(`${url.username}:${url.password}`)) {
    url.username = "[redacted-command-value]";
    url.password = "";
  }
  if (holdsValue(url.username)) url.username = "[redacted-command-value]";
  if (holdsValue(url.password)) url.password = "[redacted-command-value]";
  if (holdsValue(decodePercentBytes(url.pathname))) {
    url.pathname = "/[redacted-command-value]";
  }
  // Updating a repeated key can change the live iterator.
  for (const [name, parameter] of Array.from(url.searchParams)) {
    if (holdsValue(parameter)) {
      url.searchParams.set(name, "[redacted-command-value]");
    }
  }
  if (holdsValue(decodePercentBytes(url.hash))) {
    url.hash = "#[redacted-command-value]";
  }

  // Not every address has the parts above: the value can be a parameter's name,
  // run across an unescaped "&" or "#", or sit in a data: or mailto: address.
  const afterHost = url.href
    .slice(url.href.indexOf(url.host) + url.host.length)
    .replace(/(?:\[|%5B)redacted-command-value(?:\]|%5D)/gi, "");
  const remaining = sensitiveValues.filter((sensitive) => (
    typeof sensitive !== "string" || sensitive.length >= SHORT
  ));
  if (containsKnownValue(afterHost, remaining)) {
    return url.host
      ? `${url.protocol}//${url.host}/[redacted-command-value]`
      : `${url.protocol}[redacted-command-value]`;
  }
  return url.href;
}

export function containsKnownValue(value, sensitiveValues, normalize = (text) => text) {
  if (sensitiveValues.length === 0) return false;
  const readings = [...readingsOf(String(value))].map(normalize);
  const collapsed = readings.map(collapseSpaces);
  return sensitiveValues.some((sensitive) => {
    const typing = typeof sensitive !== "string";
    const holds = typing ? holdsBeginning : (text, part) => text.includes(part);
    const exact = normalize(typing ? sensitive.typing : sensitive);
    const shown = collapseSpaces(exact);
    return readings.some((reading) => holds(reading, exact)) ||
      (shown.length >= SHORT && collapsed.some((reading) => holds(reading, shown)));
  });
}

// For an address or a trace, where upper and lower case can change on the way.
export function containsKnownValueInAnyCase(value, sensitiveValues) {
  return containsKnownValue(value, sensitiveValues, (text) => text.toLowerCase());
}

// True for "hun" or "hunt" standing on its own, but not inside another word such
// as "hungry" or "shun". Every length counts, because a value with a space in it
// can stop halfway: "correct" in "correct is weak".
function holdsBeginning(text, value) {
  if (value.length <= SHORT) return false;
  const inWord = (character = "") => /[\p{L}\p{N}]/u.test(character);
  const start = value.slice(0, SHORT);
  for (let at = text.indexOf(start); at !== -1; at = text.indexOf(start, at + 1)) {
    if (inWord(text[at - 1])) continue;
    for (let length = SHORT; length <= value.length; length += 1) {
      if (!inWord(text[at + length])) return true;
      if (text[at + length] !== value[length]) break;
    }
  }
  return false;
}

// A page or a log rarely repeats a value letter for letter: addresses, JSON and
// HTML each write some characters in their own way, sometimes one inside the
// other. Undo all three until nothing changes. The plain ways come first, so the
// limit can only cut off odd mixtures.
function readingsOf(value) {
  const readings = new Set([value]);
  for (const start of [value, value.replaceAll("+", " ")]) {
    let reading = start;
    for (let layer = 0; layer < MAX_LAYERS; layer += 1) {
      const next = decodeHtmlEntities(decodeBackslashes(decodePercentBytes(reading)));
      if (next === reading) break;
      readings.add(next);
      reading = next;
    }
  }
  for (const reading of readings) {
    if (readings.size >= MAX_READINGS) break;
    readings.add(decodePercentBytes(reading.replaceAll("+", " ")));
    readings.add(decodePercentBytes(reading));
    readings.add(decodeBackslashes(reading));
    readings.add(decodeHtmlEntities(reading));
  }
  return readings;
}

function collapseSpaces(value) {
  return value.replace(/\s+/g, " ").trim();
}

function decodeBackslashes(value) {
  return value.replace(
    /\\(?:u([0-9a-f]{4})|x([0-9a-f]{2})|([^]))/gi,
    (_, unicode, hex, character) => {
      if (unicode ?? hex) return String.fromCharCode(Number.parseInt(unicode ?? hex, 16));
      return BACKSLASH_CHARACTERS[character] ?? character;
    },
  );
}

function decodeHtmlEntities(value) {
  return value.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi,
    (entity, decimal, hex, name) => {
      if (name) return HTML_ENTITIES[name.toLowerCase()];
      const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    },
  );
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
    .replace(/Bearer\s+[^\s"'`]+/gi, "[redacted-bearer-token]")
    .replace(/(\bauthorization\s*:\s*)(?:basic\s+)?[^\s"'`]+/gi, "$1[redacted]")
    .replace(/(\b(?:(?:set-)?cookie|x-api-key|password)\s*:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/fc[-_][A-Za-z0-9_=-]+/g, "[redacted-firecrawl-key]")
    .replace(JWT_PATTERN, "[redacted-token]")
    .replace(SENSITIVE_PAIR_QUERY, "$1[redacted]")
    .replace(SENSITIVE_PAIR_JSON, "$1[redacted]$2")
    .replace(BASIC_AUTH_URL, "$1[redacted]@");
}

const PUBLIC_EVIDENCE_SCHEMES = new Set([
  "artifact:",
  "evidence:",
  "opaque:",
  "urn:",
]);
const PRIVATE_EVIDENCE_MARKER =
  /(^|[/:._-])(?:cdp|devtools|websocket|provider(?:[_-](?:endpoint|handle|id))?)(?=$|[/:._-])/i;

// Evidence may leave the process through the SDK, CLI, or HTTP surfaces.
// Public references are deliberately opaque: local paths, provider endpoints,
// CDP/WebSocket URLs, and strings that require secret redaction are not refs.
export function sanitizePublicEvidenceRef(value) {
  if (typeof value !== "string") return null;
  const candidate = value.trim();
  if (
    candidate === "" ||
    candidate.includes("\0") ||
    candidate.startsWith("/") ||
    candidate.startsWith("~/") ||
    candidate === ".." ||
    candidate.startsWith("../") ||
    candidate.includes("/../") ||
    /^[A-Za-z]:[\\/]/.test(candidate) ||
    PRIVATE_EVIDENCE_MARKER.test(candidate)
  ) {
    return null;
  }

  const redacted = redactEvidenceString(candidate);
  if (redacted !== candidate || /\[redacted/i.test(redacted)) return null;

  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*:)/.exec(candidate)?.[1]?.toLowerCase();
  if (scheme && !PUBLIC_EVIDENCE_SCHEMES.has(scheme)) return null;
  if (candidate.includes("://") && !scheme) return null;
  return candidate;
}

export function sanitizePublicEvidenceOutput(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePublicEvidenceOutput(item));
  }
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === "evidence_refs" && Array.isArray(child)
        ? child
          .map(sanitizePublicEvidenceReference)
          .filter((reference) => reference !== null)
        : key === "evidence"
          ? sanitizePublicEvidenceTree(child)
        : sanitizePublicEvidenceOutput(child),
    ]),
  );
}

function sanitizePublicEvidenceTree(value) {
  if (Array.isArray(value)) {
    return value
      .map(sanitizePublicEvidenceTree)
      .filter((item) => item !== null);
  }
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  if (
    (
      Object.hasOwn(value, "ref") ||
      Object.hasOwn(value, "path") ||
      Object.hasOwn(value, "evidence_id")
    ) &&
    (
      typeof value.evidence_id === "string" ||
      typeof value.kind === "string"
    )
  ) {
    return sanitizePublicEvidenceReference(value);
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      const sanitized = sanitizePublicEvidenceTree(child);
      return sanitized === null ? [] : [[key, sanitized]];
    }),
  );
}

function sanitizePublicEvidenceReference(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return null;
  /** @type {{ evidence_id?: string }} */
  const evidenceId = nullablePublicEvidenceId("evidence_id", value.evidence_id);
  const candidate = typeof value.ref === "string"
    ? value.ref
    : value.ref && Object.getPrototypeOf(value.ref) === Object.prototype
      ? value.ref.ref ?? value.ref.path
      : value.path;
  const explicitRef = sanitizePublicEvidenceRef(candidate);
  const ref = explicitRef ?? (
    typeof evidenceId.evidence_id === "string"
      ? `evidence:${evidenceId.evidence_id}`
      : null
  );
  const kind = publicEvidenceKind(value.kind);
  const output = {
    ...evidenceId,
    ...(typeof value.expires_by === "string" && /^\d{4}-\d\d-\d\dT00:00:00\.000Z$/.test(value.expires_by)
      && { expires_by: value.expires_by }),
    ...nullablePublicEvidenceId("trace_id", value.trace_id),
    ...nullablePublicEvidenceId("action_id", value.action_id),
    ...nullablePublicEvidenceId("session_id", value.session_id),
    ...(kind === null ? {} : { kind }),
    ...(value.content_type === null
      ? { content_type: null }
      : typeof value.content_type === "string" && value.content_type.length <= 256
        ? { content_type: value.content_type }
        : {}),
    ...boundedPublicInteger("byte_length", value.byte_length, 0, 32 * 1024 * 1024),
    ...boundedPublicInteger("width", value.width, 1, 100_000),
    ...boundedPublicInteger("height", value.height, 1, 100_000),
    ...(value.format === "png" || value.format === "jpeg"
      ? { format: value.format }
      : {}),
    ...(value.detail === null
      ? { detail: null }
      : value.detail === "low" || value.detail === "standard" || value.detail === "high"
        ? { detail: value.detail }
        : {}),
    ...(typeof value.annotated === "boolean"
      ? { annotated: value.annotated }
      : {}),
    ...(Object.hasOwn(value, "ref") ||
      Object.hasOwn(value, "path") ||
      typeof evidenceId.evidence_id === "string"
      ? { ref }
      : {}),
  };
  return ref === null &&
    typeof output.evidence_id !== "string"
    ? null
    : {
      ...output,
      ...(Object.hasOwn(output, "kind") ? {} : { kind: "artifact" }),
    };
}

function boundedPublicInteger(key, value, minimum, maximum) {
  return Number.isInteger(value) && value >= minimum && value <= maximum
    ? { [key]: value }
    : {};
}

function nullablePublicEvidenceId(key, value) {
  if (value === null) return { [key]: null };
  if (
    typeof value === "string" &&
    value !== "" &&
    value.length <= 256 &&
    sanitizePublicEvidenceRef(value) === value &&
    !value.includes("/")
  ) {
    return { [key]: value };
  }
  return {};
}

function publicEvidenceKind(value) {
  if (
    typeof value !== "string" ||
    !/^[a-z][a-z0-9_-]{0,127}$/.test(value) ||
    PRIVATE_EVIDENCE_MARKER.test(value)
  ) {
    return null;
  }
  return value;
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
