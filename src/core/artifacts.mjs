import { mkdir, appendFile, writeFile, readFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const DEFAULT_BROWSEY_HOME = ".browsey";

export function createFileArtifactStore(options = {}) {
  const root = options.root ?? browseyRoot(options.context ?? {});

  return {
    kind: "file",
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
      });
      await chmod(filePath, 0o600);
      return { kind: "file", path: filePath, trace_id: traceId };
    },
    async writeEvidenceArtifact(artifact) {
      const filePath = evidenceFilePath({ artifact_root: root }, artifact);
      await ensurePrivateDirectory(path.dirname(filePath));
      await writeFile(filePath, serializeEvidenceData(artifact), {
        encoding: writeFileEncoding(artifact),
        mode: 0o600,
      });
      await chmod(filePath, 0o600);
      return {
        kind: "file",
        path: filePath,
        evidence_id: artifact.evidence_id,
        trace_id: artifact.trace_id ?? null,
        content_type: artifact.content_type,
      };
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
  return path.join(evidenceRoot(context), traceDir, `${evidenceId}-${name}${extension}`);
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
    process.env.BROWSEY_ARTIFACT_ROOT ??
    path.join(homedir(), DEFAULT_BROWSEY_HOME)
  );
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
    typeof normalized.writeEvidenceArtifact !== "function"
  ) {
    throw new TypeError(
      "Browsey artifact store must implement trace or evidence writing.",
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

function writeFileEncoding(artifact) {
  return artifact.data instanceof Uint8Array ? undefined : "utf8";
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

function extensionForContentType(contentType) {
  const normalized = String(contentType ?? "").toLowerCase();
  if (normalized.includes("json")) return ".json";
  if (normalized.startsWith("text/")) return ".txt";
  if (normalized === "image/png") return ".png";
  if (normalized === "image/jpeg") return ".jpg";
  return ".bin";
}
