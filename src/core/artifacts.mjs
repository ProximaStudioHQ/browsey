import {
  appendFile,
  chmod,
  link,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

const DEFAULT_BROWSEY_HOME = ".browsey";
const EVIDENCE_ID = /^evd_[a-z0-9]+$/;
const EVIDENCE_INDEX_SCHEMA_VERSION = 1;
const MAX_READABLE_EVIDENCE_BYTES = 32 * 1024 * 1024;

export function createFileArtifactStore(options = {}) {
  const root = options.root ?? browseyRoot(options.context ?? {});
  const owned = options.register && new Set();

  return {
    kind: "file",
    ...(owned && { rolling: true }),
    root,
    async writeTraceEvent(traceId, event) {
      const filePath = path.join(
        traceRoot({ artifact_root: root }),
        `${safeFileName(traceId)}.jsonl`,
      );
      await ensurePrivateDirectory(path.dirname(filePath));
      await appendFile(filePath, `${JSON.stringify(event)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        ...(owned && !owned.has(traceId) && { flag: "ax" }),
      });
      owned?.add(traceId);
      await chmod(filePath, 0o600);
      if (owned && (event.type === "challenge.detected" ||
          (!event.challenge && /^(session\.(start|stop)|page_map|.*\.end)$/.test(event.type)))) {
        await options.register([filePath], event.session_id, traceId);
      }
      return { kind: "file", path: filePath, trace_id: traceId };
    },
    async writeEvidenceArtifact(artifact) {
      const filePath = evidenceFilePath({ artifact_root: root }, artifact);
      const serialized = serializeEvidenceData(artifact);
      await ensurePrivateDirectory(path.dirname(filePath));
      await writeFile(filePath, serialized, {
        encoding: writeFileEncoding(artifact),
        mode: 0o600,
        ...(owned && { flag: "wx" }),
      });
      await chmod(filePath, 0o600);
      const index = await writeEvidenceIndex(root, artifact, filePath, serialized, Boolean(owned));
      const expiry = await options.register?.([filePath, index], artifact.session_id, artifact.trace_id);
      return {
        kind: "file",
        ...(expiry && artifact.kind === "screenshot" && { expires_by: expiry }),
        path: filePath,
        evidence_id: artifact.evidence_id,
        trace_id: artifact.trace_id ?? null,
        content_type: artifact.content_type,
      };
    },
    async readEvidenceArtifact(evidenceId) {
      return readIndexedEvidence(root, evidenceId);
    },
    async writeProfile(profileKey, state) {
      const filePath = profileFilePath({ artifact_root: root }, profileKey);
      await ensurePrivateDirectory(path.dirname(filePath));
      await writeFile(filePath, `${JSON.stringify(state ?? {}, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await chmod(filePath, 0o600);
      return { kind: "file", path: filePath, profile_key: profileKey };
    },
    async readProfile(profileKey) {
      const filePath = profileFilePath({ artifact_root: root }, profileKey);
      try {
        return JSON.parse(await readFile(filePath, "utf8"));
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw error;
      }
    },
  };
}

export async function writeTraceEvent(context = {}, traceId, event = {}) {
  const store = resolveArtifactStore(context);
  if (typeof store.writeTraceEvent !== "function") {
    throw new TypeError("Browsey artifact store must implement writeTraceEvent.");
  }
  return store.writeTraceEvent(traceId, event, context);
}

export async function persistEvidenceArtifact(context = {}, artifact = {}) {
  const store = resolveArtifactStore(context);
  if (typeof store.writeEvidenceArtifact !== "function") {
    throw new TypeError("Browsey artifact store must implement writeEvidenceArtifact.");
  }
  return store.writeEvidenceArtifact(artifact, context);
}

export async function readEvidenceArtifact(context = {}, evidenceId) {
  const store = resolveArtifactStore(context);
  if (typeof store.readEvidenceArtifact !== "function") {
    return null;
  }
  return store.readEvidenceArtifact(validateEvidenceId(evidenceId), context);
}

export function resolveArtifactStore(context = {}) {
  const store = context.artifact_store ?? context.artifactStore ?? context.artifacts?.store;
  if (store) return normalizeArtifactStore(store);

  const traceSink = context.trace?.sink;
  if (traceSink) return normalizeTraceSink(traceSink);

  return createFileArtifactStore({ root: browseyRoot(context) });
}

export function traceFilePath(context = {}, traceId) {
  return path.join(traceRoot(context), `${safeFileName(traceId)}.jsonl`);
}

export function evidenceFilePath(context = {}, artifact = {}) {
  const traceDir = safeFileName(artifact.trace_id ?? "untraced");
  const evidenceId = safeFileName(artifact.evidence_id ?? "evidence");
  const name = safeFileName(artifact.name ?? artifact.kind ?? "artifact");
  const extension = extensionForContentType(artifact.content_type);
  // A hyphen after a random ID ending in "fc" creates a token-shaped
  // substring. Keep references readable without weakening secret filtering.
  return path.join(evidenceRoot(context), traceDir, `${evidenceId}.${name}${extension}`);
}

export function traceRoot(context = {}) {
  return path.join(browseyRoot(context), "traces");
}

export function evidenceRoot(context = {}) {
  return path.join(browseyRoot(context), "evidence");
}

export function profileRoot(context = {}) {
  return path.join(browseyRoot(context), "profiles");
}

export function profileFilePath(context = {}, profileKey) {
  return path.join(profileRoot(context), `${safeFileName(profileKey)}.json`);
}

export function browseyRoot(context = {}) {
  return (
    context.artifact_root ??
    context.trace?.artifact_root ??
    (process.env.BROWSEY_ARTIFACT_ROOT?.trim() || undefined) ??
    configuredBrowseyHome() ??
    path.join(homedir(), DEFAULT_BROWSEY_HOME)
  );
}

// Runtime files already follow BROWSEY_HOME. Evidence from an isolated home
// must not land in the shared ~/.browsey.
function configuredBrowseyHome() {
  const configured = process.env.BROWSEY_HOME?.trim();
  if (configured && !path.isAbsolute(configured)) throw new TypeError("BROWSEY_HOME must be an absolute path.");
  return configured || undefined;
}

function normalizeArtifactStore(store) {
  if (typeof store === "function") {
    return {
      writeTraceEvent(traceId, event, context) {
        return store({ type: "trace", trace_id: traceId, event }, context);
      },
      writeEvidenceArtifact(artifact, context) {
        return store({ type: "evidence", artifact }, context);
      },
    };
  }

  if (!store || typeof store !== "object") {
    throw new TypeError("Browsey artifact store must be an object or function.");
  }

  const normalized = { ...store };

  if (typeof store.writeTraceEvent === "function") {
    normalized.writeTraceEvent = store.writeTraceEvent.bind(store);
  }
  if (typeof store.writeEvidenceArtifact === "function") {
    normalized.writeEvidenceArtifact = store.writeEvidenceArtifact.bind(store);
  }
  if (typeof store.readEvidenceArtifact === "function") {
    normalized.readEvidenceArtifact = store.readEvidenceArtifact.bind(store);
  }

  if (typeof store.appendTraceEvent === "function") {
    normalized.writeTraceEvent = function writeTraceEvent(traceId, event, context) {
      return store.appendTraceEvent(traceId, event, context);
    };
  }

  if (typeof store.writeEvidence === "function") {
    normalized.writeEvidenceArtifact = function writeEvidenceArtifact(artifact, context) {
      return store.writeEvidence(artifact, context);
    };
  }

  if (
    typeof normalized.writeTraceEvent !== "function" &&
    typeof normalized.writeEvidenceArtifact !== "function" &&
    typeof normalized.readEvidenceArtifact !== "function"
  ) {
    throw new TypeError(
      "Browsey artifact store must implement trace writing, evidence writing, or evidence reading.",
    );
  }

  return normalized;
}

function normalizeTraceSink(sink) {
  if (typeof sink === "function") {
    return {
      writeTraceEvent(traceId, event, context) {
        return sink(event, { ...context, trace_id: traceId });
      },
    };
  }

  if (!sink || typeof sink !== "object") {
    throw new TypeError("Browsey trace sink must be an object or function.");
  }

  if (typeof sink.write === "function") {
    return {
      writeTraceEvent(traceId, event, context) {
        return sink.write(event, { ...context, trace_id: traceId });
      },
    };
  }

  if (typeof sink.record === "function") {
    return {
      writeTraceEvent(traceId, event, context) {
        return sink.record(event, { ...context, trace_id: traceId });
      },
    };
  }

  throw new TypeError("Browsey trace sink must implement write or record.");
}

function safeFileName(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, "_");
}

function serializeEvidenceData(artifact) {
  if (artifact.data instanceof Uint8Array) return artifact.data;
  if (typeof artifact.data === "string") return artifact.data;
  return `${JSON.stringify(artifact.data ?? null, null, 2)}\n`;
}

/** @returns {BufferEncoding | undefined} */
function writeFileEncoding(artifact) {
  return artifact.data instanceof Uint8Array ? undefined : "utf8";
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function writeEvidenceIndex(root, artifact, filePath, serialized, exclusive) {
  const evidenceId = validateEvidenceId(artifact.evidence_id);
  const indexPath = evidenceIndexFilePath(root, evidenceId);
  const indexRoot = path.dirname(indexPath);
  const evidenceBase = evidenceRoot({ artifact_root: root });
  const relativePath = path.relative(evidenceBase, filePath);
  if (!safeRelativePath(relativePath)) {
    throw new Error("Browsey evidence path escaped its artifact root.");
  }
  await ensurePrivateDirectory(indexRoot);
  const record = {
    schema_version: EVIDENCE_INDEX_SCHEMA_VERSION,
    evidence_id: evidenceId,
    relative_path: relativePath,
    content_type: String(artifact.content_type ?? "application/octet-stream"),
    byte_length: byteLength(serialized),
  };
  const temporary = `${indexPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    if (exclusive) await link(temporary, indexPath);
    else await rename(temporary, indexPath);
    await chmod(indexPath, 0o600);
    return indexPath;
  } finally {
    await safeUnlink(temporary);
  }
}

// Resolve only files registered in the local evidence index. Never trust a
// provider-supplied path or add host paths to remote receipts.
export async function readLocalScreenshot(reference) {
  if (!/^evd_[a-z0-9]+$/.test(reference?.evidence_id) || !/^trc_[a-z0-9]+$/.test(reference?.trace_id) || !["image/png", "image/jpeg"].includes(reference.content_type)) return null;
  const root = browseyRoot();
  const expected = path.resolve(evidenceFilePath({ artifact_root: root }, { ...reference, name: "screenshot" }));
  const file = await readIndexedEvidence(root, reference.evidence_id, expected);
  if (!file || file.content_type !== reference.content_type) return null;
  if (reference.byte_length != null && file.data.length !== reference.byte_length) return null;
  return { path: expected, data: file.data };
}

async function readIndexedEvidence(root, evidenceId, expectedPath) {
  const validatedId = validateEvidenceId(evidenceId);
  const indexPath = evidenceIndexFilePath(root, validatedId);
  let record;
  try {
    const bytes = await readRegularFile(indexPath, 16 * 1024);
    record = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (
    !record ||
    Object.getPrototypeOf(record) !== Object.prototype ||
    record.schema_version !== EVIDENCE_INDEX_SCHEMA_VERSION ||
    record.evidence_id !== validatedId ||
    !safeRelativePath(record.relative_path) ||
    typeof record.content_type !== "string" ||
    !Number.isInteger(record.byte_length) ||
    record.byte_length < 0 ||
    record.byte_length > MAX_READABLE_EVIDENCE_BYTES
  ) {
    return null;
  }

  const base = evidenceRoot({ artifact_root: root });
  const filePath = path.resolve(base, record.relative_path);
  if (!withinDirectory(base, filePath) || (expectedPath && filePath !== expectedPath)) return null;
  let data;
  try {
    data = await readRegularFile(filePath, MAX_READABLE_EVIDENCE_BYTES);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (data.byteLength !== record.byte_length) return null;
  return {
    evidence_id: validatedId,
    content_type: record.content_type,
    byte_length: data.byteLength,
    data,
  };
}

function evidenceIndexFilePath(root, evidenceId) {
  return path.join(
    evidenceRoot({ artifact_root: root }),
    ".index",
    `${validateEvidenceId(evidenceId)}.json`,
  );
}

async function readRegularFile(filePath, maximumBytes) {
  const noFollow = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, noFollow);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maximumBytes) {
      /** @type {Error & { code?: string }} */
      const error = new Error("Browsey evidence artifact exceeded its read limit.");
      error.code = "evidence_unavailable";
      throw error;
    }
    return handle.readFile();
  } finally {
    await handle.close();
  }
}

function validateEvidenceId(value) {
  if (typeof value !== "string" || !EVIDENCE_ID.test(value)) {
    throw new TypeError("Browsey evidence ID is invalid.");
  }
  return value;
}

function safeRelativePath(value) {
  return (
    typeof value === "string" &&
    value !== "" &&
    !path.isAbsolute(value) &&
    value !== ".." &&
    !value.startsWith(`..${path.sep}`) &&
    !value.split(path.sep).includes("..")
  );
}

function withinDirectory(directory, candidate) {
  const base = path.resolve(directory);
  return candidate.startsWith(`${base}${path.sep}`);
}

function byteLength(value) {
  return typeof value === "string"
    ? Buffer.byteLength(value, "utf8")
    : value.byteLength;
}

async function safeUnlink(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function extensionForContentType(contentType) {
  const normalized = String(contentType ?? "").toLowerCase();
  if (normalized.includes("json")) return ".json";
  if (normalized.startsWith("text/")) return ".txt";
  if (normalized === "image/png") return ".png";
  if (normalized === "image/jpeg") return ".jpg";
  return ".bin";
}
