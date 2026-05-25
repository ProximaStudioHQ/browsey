import { mkdir, appendFile } from "node:fs/promises";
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
      await mkdir(path.dirname(filePath), { recursive: true });
      await appendFile(filePath, `${JSON.stringify(event)}\n`, "utf8");
      return { kind: "file", path: filePath, trace_id: traceId };
    },
  };
}

export async function writeTraceEvent(context = {}, traceId, event = {}) {
  const store = resolveArtifactStore(context);
  return store.writeTraceEvent(traceId, event, context);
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

export function traceRoot(context = {}) {
  return path.join(browseyRoot(context), "traces");
}

export function evidenceRoot(context = {}) {
  return path.join(browseyRoot(context), "evidence");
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
    };
  }

  if (!store || typeof store !== "object") {
    throw new TypeError("Browsey artifact store must be an object or function.");
  }

  if (typeof store.writeTraceEvent === "function") return store;

  if (typeof store.appendTraceEvent === "function") {
    return {
      ...store,
      writeTraceEvent(traceId, event, context) {
        return store.appendTraceEvent(traceId, event, context);
      },
    };
  }

  throw new TypeError("Browsey artifact store must implement writeTraceEvent.");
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
