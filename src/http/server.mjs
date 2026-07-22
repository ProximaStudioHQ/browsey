// Browsey HTTP service — a hand-rolled JSON router over a single BrowseyClient.
//
// `createHttpServer({ client, apiKey, brain?, insecure?, log?, ...leases })` returns a
// `node:http` server (no express/fastify — the repo keeps its dependency surface
// minimal). Operation responses ARE the client's receipts, which are already
// boundary-redacted by `enforceProviderReceiptBoundary`; lifecycle status comes
// from the server's provider-neutral registry.
//
// Routes (all JSON):
//   GET    /health                     -> { ok:true, version }
//   GET    /capabilities               -> client.capabilities()
//   GET    /sessions                   -> tracked session lifecycle snapshots
//   GET    /sessions/:id               -> one tracked lifecycle snapshot
//   POST   /sessions                   -> start_session (body is the input)
//   POST   /sessions/:id/command       -> run_command  (body { command:[...] })
//   POST   /sessions/:id/action        -> run_action   (body { action, postcondition? })
//   POST   /sessions/:id/page_map      -> page_map
//   POST   /sessions/:id/prompt        -> run_prompt   (body { goal, max_steps? };
//                                          the server's configured brain is passed
//                                          via the call context)
//   DELETE /sessions/:id               -> stop_session
// The path `:id` becomes `session_id` on the input.
//
// Auth: `Authorization: Bearer <apiKey>` on EVERY route (health included), so a
// missing/wrong token can never even probe the surface. The server REFUSES to
// construct without an `apiKey` unless `insecure:true` is set explicitly (for a
// loopback-only dev listener) — it never silently serves a keyless public port.
//
// Logging: exactly one line per request to stderr (method, path, status, ms).
// Never headers, never bodies — bearer tokens and receipt contents never hit
// logs.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  createSessionLifecycle,
  DEFAULT_DRAIN_TIMEOUT_MS,
} from "./session-lifecycle.mjs";

const VERSION = readPackageVersion();
const SERVER_LIFECYCLES = new WeakMap();

export function createHttpServer({
  client,
  apiKey,
  brain,
  insecure = false,
  log,
  idleLeaseMs,
  hardLeaseMs,
  reapIntervalMs,
  stopTimeoutMs,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  runtimeProvider,
  runtimeBuildIdentity,
  runtimeConfigurationIdentity,
  runtimeOwnerToken,
} = {}) {
  if (!client || typeof client.capabilities !== "function") {
    throw new Error("createHttpServer requires a { client } (a BrowseyClient).");
  }
  if (!apiKey && !insecure) {
    throw new Error(
      "createHttpServer refuses to start without an apiKey. Set BROWSEY_API_KEY (Authorization: Bearer), " +
        "or pass { insecure: true } to bind a keyless, loopback-only dev listener.",
    );
  }

  // Auth is enforced whenever a key exists. It is skipped only in the explicit
  // keyless-insecure mode, where there is nothing to compare against.
  const requireAuth = Boolean(apiKey);
  const logLine = typeof log === "function" ? log : (line) => process.stderr.write(`${line}\n`);
  const health = {
    ok: true,
    version: VERSION,
    ...(runtimeProvider === undefined ? {} : { provider: runtimeProvider }),
    ...(runtimeBuildIdentity === undefined ? {} : { build_identity: runtimeBuildIdentity }),
    ...(runtimeConfigurationIdentity === undefined
      ? {}
      : { configuration_identity: runtimeConfigurationIdentity }),
    ...(runtimeOwnerToken === undefined ? {} : { owner_token: runtimeOwnerToken }),
  };
  const lifecycle = createSessionLifecycle({
    client,
    ...(idleLeaseMs === undefined ? {} : { idleLeaseMs }),
    ...(hardLeaseMs === undefined ? {} : { hardLeaseMs }),
    ...(reapIntervalMs === undefined ? {} : { reapIntervalMs }),
    ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs }),
  });

  const server = http.createServer((req, res) => {
    const caller = requestAbortSignal(req, res);
    lifecycle.runRequest((signal) =>
      handleRequest({
        req,
        res,
        client,
        brain,
        apiKey,
        requireAuth,
        logLine,
        lifecycle,
        signal,
        health,
      }), { signal: caller.signal }).catch((error) => {
      // Handlers are written not to throw; this is a last-resort guard so a
      // programming error becomes a clean 500 rather than a hung socket. The
      // error message is intentionally generic and never logged (it could echo
      // request material).
      if (!res.headersSent) {
        sendJson(res, 500, errorBody("internal_error", "Internal server error."));
      } else {
        res.end();
      }
    }).finally(caller.clear);
  });
  SERVER_LIFECYCLES.set(server, {
    lifecycle,
    drainTimeoutMs,
    drainPromise: null,
  });
  return server;
}

/**
 * Stop accepting requests, wait briefly for in-flight work, and release every
 * session successfully created by this server through `client.stop_session`.
 *
 * The hook is provider-neutral, bounded, and idempotent. Other transports
 * (including the planned local Unix-socket runtime) can reuse the underlying
 * session lifecycle rather than inventing provider-specific shutdown logic.
 */
export function drainHttpServer(server, options = {}) {
  const state = SERVER_LIFECYCLES.get(server);
  if (!state) {
    throw new TypeError("drainHttpServer requires a server created by createHttpServer.");
  }
  if (state.drainPromise) return state.drainPromise;

  const timeoutMs = options.timeout_ms ?? state.drainTimeoutMs;
  const reason = options.reason ?? "server_shutdown";
  state.drainPromise = drainServerAndSessions({
    server,
    lifecycle: state.lifecycle,
    timeoutMs,
    reason,
  });
  return state.drainPromise;
}

async function handleRequest({
  req,
  res,
  client,
  brain,
  apiKey,
  requireAuth,
  logLine,
  lifecycle,
  signal,
  health,
}) {
  const start = Date.now();
  const method = req.method ?? "GET";
  const pathname = safePathname(req.url);
  const finish = (status) => logLine(`${method} ${pathname} ${status} ${Date.now() - start}ms`);

  // Auth gate first: reject before any routing or body work.
  if (requireAuth && !isAuthorized(req, apiKey)) {
    sendJson(res, 401, errorBody("unauthorized", "Missing or invalid bearer token."));
    finish(401);
    return;
  }

  const segments = pathname.split("/").filter(Boolean);
  let pathMatched = false;
  for (const route of ROUTES) {
    const params = matchSegments(route.segments, segments);
    if (!params) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    const { status, body } = await route.handler({
      req,
      params,
      client,
      brain,
      lifecycle,
      signal,
      health,
    });
    sendJson(res, status, body);
    finish(status);
    return;
  }

  if (pathMatched) {
    sendJson(res, 405, errorBody("method_not_allowed", `Method ${method} is not allowed for ${pathname}.`));
    finish(405);
    return;
  }
  sendJson(res, 404, errorBody("not_found", `No route for ${method} ${pathname}.`));
  finish(404);
}

// --- routes ----------------------------------------------------------------

const ROUTES = [
  { method: "GET", segments: ["health"], handler: handleHealth },
  { method: "GET", segments: ["capabilities"], handler: handleCapabilities },
  { method: "GET", segments: ["sessions"], handler: handleListSessions },
  { method: "GET", segments: ["sessions", ":id"], handler: handleSessionStatus },
  { method: "POST", segments: ["sessions"], handler: handleStartSession },
  { method: "POST", segments: ["sessions", ":id", "command"], handler: handleCommand },
  { method: "POST", segments: ["sessions", ":id", "action"], handler: handleAction },
  { method: "POST", segments: ["sessions", ":id", "page_map"], handler: handlePageMap },
  { method: "POST", segments: ["sessions", ":id", "prompt"], handler: handlePrompt },
  { method: "DELETE", segments: ["sessions", ":id"], handler: handleStopSession },
];

async function handleHealth({ health, lifecycle }) {
  if (health.provider === undefined) return { status: 200, body: health };
  const status = lifecycle.runtimeHealthStatus();
  return {
    status: 200,
    body: {
      ...health,
      active_session_count: status.active_session_count,
      // The health request itself is included by the lifecycle wrapper.
      active_operation_count: Math.max(0, status.active_request_count - 1),
    },
  };
}

async function handleCapabilities({ client }) {
  return { status: 200, body: client.capabilities() };
}

async function handleListSessions({ lifecycle }) {
  return { status: 200, body: { ok: true, sessions: lifecycle.listSessionStatuses() } };
}

async function handleSessionStatus({ params, lifecycle }) {
  const status = lifecycle.getSessionStatus(params.id);
  if (!status) {
    return {
      status: 404,
      body: errorBody("session_not_found", "Session is not tracked by this Browsey server."),
    };
  }
  return { status: 200, body: status };
}

async function handleStartSession({ req, client, lifecycle, signal }) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  const receipt = await client.start_session(parsed.value, { signal });
  await lifecycle.trackStartedSession(receipt);
  return { status: 200, body: receipt };
}

async function handleCommand({ req, params, client, lifecycle, signal }) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.run_command({ ...parsed.value, session_id: params.id }, { signal })),
  };
}

async function handleAction({ req, params, client, lifecycle, signal }) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.run_action({ ...parsed.value, session_id: params.id }, { signal })),
  };
}

async function handlePageMap({ req, params, client, lifecycle, signal }) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.page_map({ ...parsed.value, session_id: params.id }, { signal })),
  };
}

async function handlePrompt({ req, params, client, brain, lifecycle, signal }) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  // The server's configured brain is injected via the call context; run_prompt
  // returns a clean brain_required receipt when it is absent.
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.run_prompt({ ...parsed.value, session_id: params.id }, { brain, signal })),
  };
}

async function handleStopSession({ params, lifecycle }) {
  return { status: 200, body: await lifecycle.stopSession(params.id) };
}

async function drainServerAndSessions({ server, lifecycle, timeoutMs, reason }) {
  const closePromise = closeHttpServer(server);
  const lifecyclePromise = lifecycle.drain({ timeout_ms: timeoutMs, reason });
  let deadlineTimer;
  const deadline = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => resolve("timeout"), timeoutMs);
    deadlineTimer.unref?.();
  });

  const result = await lifecyclePromise;
  server.closeIdleConnections?.();
  const closeResult = await Promise.race([closePromise.then(() => "closed"), deadline]);
  clearTimeout(deadlineTimer);
  if (closeResult === "timeout") server.closeAllConnections?.();
  return {
    ...result,
    ok: result.ok && closeResult === "closed",
    timed_out: result.timed_out || closeResult === "timeout",
    server_closed: closeResult === "closed",
  };
}

function closeHttpServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function requestAbortSignal(req, res) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("HTTP caller disconnected."));
  const abortOnPrematureClose = () => {
    if (!res.writableEnded) abort();
  };
  req.once("aborted", abort);
  res.once("close", abortOnPrematureClose);
  return {
    signal: controller.signal,
    clear() {
      req.removeListener("aborted", abort);
      res.removeListener("close", abortOnPrematureClose);
    },
  };
}

// --- auth ------------------------------------------------------------------

// Constant-time-ish compare: equal-length buffers go through timingSafeEqual; a
// length mismatch short-circuits (it leaks only the length, never the value).
function isAuthorized(req, apiKey) {
  const token = extractBearer(req.headers?.authorization);
  if (!token) return false;
  const provided = Buffer.from(token);
  const expected = Buffer.from(apiKey);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function extractBearer(header) {
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

// --- body + response helpers ----------------------------------------------

// Reads and JSON-parses a request body. An empty body is `{}` (so a no-arg POST
// like page_map needs no payload). A non-empty body must be a JSON object;
// invalid JSON or a non-object yields a 400 the handler returns as-is.
async function parseJsonBody(req) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error?.code === "body_too_large") {
      return { ok: false, error: { status: 413, body: errorBody("body_too_large", "Request body exceeds the size limit.") } };
    }
    return { ok: false, error: { status: 400, body: errorBody("malformed_body", "Could not read the request body.") } };
  }
  const text = raw.trim();
  if (text === "") return { ok: true, value: {} };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: { status: 400, body: errorBody("malformed_body", "Request body is not valid JSON.") } };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: { status: 400, body: errorBody("malformed_body", "Request body must be a JSON object.") } };
  }
  return { ok: true, value };
}

// Cap the buffered request body. Bodies here are small JSON (a command argv, a
// prompt goal) so 1 MiB is ample; the cap turns an unbounded-memory footgun into
// a clean 413. A lying/oversized content-length is rejected before reading; a
// body that streams past the cap is rejected mid-stream. Either way we stop
// buffering (memory stays bounded) and drain the rest so the socket can close.
const MAX_BODY_BYTES = 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const bodyTooLarge = () => {
      const error = new Error("Request body exceeds the size limit.");
      error.code = "body_too_large";
      return error;
    };
    const declared = Number(req.headers?.["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      reject(bodyTooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        reject(bodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

function errorBody(code, message) {
  return { ok: false, error: { code, message } };
}

// --- routing helpers -------------------------------------------------------

// Match a route's segment pattern against the request's path segments. `:name`
// captures one segment; a literal must equal. Returns the params object (empty
// when there are no captures) or null when the pattern does not match.
function matchSegments(pattern, actual) {
  if (pattern.length !== actual.length) return null;
  const params = {};
  for (let i = 0; i < pattern.length; i += 1) {
    const token = pattern[i];
    if (token.startsWith(":")) {
      params[token.slice(1)] = safeDecode(actual[i]);
    } else if (token !== actual[i]) {
      return null;
    }
  }
  return params;
}

function safePathname(url) {
  try {
    return new URL(url ?? "/", "http://localhost").pathname;
  } catch {
    return "/";
  }
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function readPackageVersion() {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    return JSON.parse(raw).version ?? "unknown";
  } catch {
    return "unknown";
  }
}
