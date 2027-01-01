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
//   POST   /sessions/:id/screenshot    -> typed screenshot capture
//   POST   /sessions/:id/action        -> run_action   (body { action, postcondition? })
//   POST   /sessions/:id/page_map      -> page_map
//   POST   /sessions/:id/batches       -> run_batch    (body { plan, timeout_ms? })
//   POST   /sessions/:id/prompt        -> run_prompt   (body { goal, max_steps? };
//                                          the server's configured brain is passed
//                                          via the call context)
//   DELETE /sessions/:id               -> stop_session
//   GET    /batches/:id                -> batch_status
//   GET    /evidence/:id               -> authenticated binary evidence
// When `recipeService` is injected, authenticated `/captures` and `/recipes`
// routes mirror its capture, promotion, lifecycle, validation, and replay nouns.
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

import { validateCaptureId } from "../capture/schema.mjs";
import { createFileCaptureStore } from "../capture/store.mjs";
import {
  createFileArtifactStore,
  readEvidenceArtifact,
} from "../core/artifacts.mjs";
import { sanitizePublicEvidenceOutput } from "../core/evidence.mjs";
import { createSessionLeaseRuntimeContext } from "../core/provider-context.mjs";
import { createRecipeService } from "../recipes/service.mjs";
import { createFileRecipeStore } from "../recipes/store.mjs";
import {
  createSessionLifecycle,
  DEFAULT_DRAIN_TIMEOUT_MS,
} from "./session-lifecycle.mjs";

const VERSION = readPackageVersion();
const SERVER_LIFECYCLES = new WeakMap();

export function hasIdleRuntime(server) {
  const state = SERVER_LIFECYCLES.get(server);
  if (!state || state.drainPromise) return false;
  const status = state.lifecycle.runtimeHealthStatus();
  return status.active_session_count === 0 && status.active_request_count === 0;
}

/**
 * @param {{
 *   client?: import("../browsey.mjs").BrowseyClient,
 *   recipeService?: ReturnType<typeof import("../recipes/service.mjs").createRecipeService>,
 *   recipes?: boolean, apiKey?: string, brain?: Function, artifactStore?: object, requestStore?: Function,
 *   insecure?: boolean, log?: Function, idleLeaseMs?: number, hardLeaseMs?: number,
 *   maxIdleLeaseMs?: number, maxHardLeaseMs?: number, reapIntervalMs?: number,
 *   stopTimeoutMs?: number, drainTimeoutMs?: number, runtimeProvider?: string,
 *   runtimeBuildIdentity?: string, runtimeConfigurationIdentity?: string,
 *   runtimeOwnerToken?: string, onSessionOwned?: Function, onSessionReleased?: Function,
 * }} [options]
 */
export function createHttpServer({
  client,
  recipeService,
  recipes = false,
  apiKey,
  brain,
  artifactStore,
  requestStore,
  insecure = false,
  log,
  idleLeaseMs,
  hardLeaseMs,
  maxIdleLeaseMs,
  maxHardLeaseMs,
  reapIntervalMs,
  stopTimeoutMs,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  runtimeProvider,
  runtimeBuildIdentity,
  runtimeConfigurationIdentity,
  runtimeOwnerToken,
  onSessionOwned,
  onSessionReleased,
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
  const activeArtifactStore = artifactStore ?? createFileArtifactStore();
  const activeRecipeService = recipeService ?? (recipes
    ? createRecipeService({
        client,
        captureStore: createFileCaptureStore(),
        recipeStore: createFileRecipeStore(),
      })
    : undefined);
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
    ...(maxIdleLeaseMs === undefined ? {} : { maxIdleLeaseMs }),
    ...(maxHardLeaseMs === undefined ? {} : { maxHardLeaseMs }),
    ...(reapIntervalMs === undefined ? {} : { reapIntervalMs }),
    ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs }),
    ...(onSessionReleased === undefined ? {} : { onSessionReleased }),
  });

  const server = http.createServer((req, res) => {
    const caller = requestAbortSignal(req, res);
    lifecycle.runRequest(async (signal) =>
      handleRequest({
        req,
        res,
        client,
        recipeService: activeRecipeService,
        brain,
        apiKey,
        requireAuth,
        logLine,
        lifecycle,
        artifactStore: requestStore ? await requestStore() : activeArtifactStore,
        signal,
        health,
        onSessionOwned,
      }), { signal: caller.signal }).catch(() => {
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
  recipeService,
  brain,
  apiKey,
  requireAuth,
  logLine,
  lifecycle,
  artifactStore,
  signal,
  health,
  onSessionOwned,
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

  const capture = readCaptureHeader(req);
  if (!capture.ok) {
    sendJson(res, 400, errorBody(
      "invalid_capture_id",
      "X-Browsey-Capture-Id must contain one valid bcp_ capture ID.",
    ));
    finish(400);
    return;
  }

  const segments = pathname.split("/").filter(Boolean);
  let pathMatched = false;
  const routes = recipeService === undefined
    ? ROUTES
    : [...ROUTES, ...RECIPE_ROUTES];
  for (const route of routes) {
    const params = matchSegments(route.segments, segments);
    if (!params) continue;
    pathMatched = true;
    if (route.method !== method) continue;
    const request = {
      req,
      params,
      client,
      recipeService,
      brain,
      lifecycle,
      artifactStore,
      signal,
      health,
      captureId: capture.captureId,
      onSessionOwned,
    };
    const result = await route.handler(request);
    if (result.binary) {
      sendBinary(res, result.status, result.binary);
    } else {
      sendJson(res, result.status, result.body);
    }
    finish(result.status);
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
  { method: "POST", segments: ["sessions", ":id", "screenshot"], handler: handleScreenshot },
  { method: "POST", segments: ["sessions", ":id", "action"], handler: handleAction },
  { method: "POST", segments: ["sessions", ":id", "page_map"], handler: handlePageMap },
  { method: "POST", segments: ["sessions", ":id", "batches"], handler: handleBatch },
  { method: "POST", segments: ["sessions", ":id", "prompt"], handler: handlePrompt },
  { method: "DELETE", segments: ["sessions", ":id"], handler: handleStopSession },
  { method: "GET", segments: ["batches", ":id"], handler: handleBatchStatus },
  { method: "GET", segments: ["evidence", ":id"], handler: handleEvidence },
];

const RECIPE_ROUTES = [
  { method: "POST", segments: ["captures"], handler: handleStartCapture },
  { method: "GET", segments: ["captures", ":id"], handler: handleGetCapture },
  { method: "DELETE", segments: ["captures", ":id"], handler: handleDeleteCapture },
  { method: "POST", segments: ["captures", ":id", "finish"], handler: handleFinishCapture },
  { method: "POST", segments: ["recipes", "promote"], handler: handlePromoteRecipe },
  { method: "GET", segments: ["recipes"], handler: handleListRecipes },
  { method: "GET", segments: ["recipes", ":id"], handler: handleInspectActiveRecipe },
  {
    method: "GET",
    segments: ["recipes", ":id", "versions", ":version"],
    handler: handleInspectRecipeVersion,
  },
  {
    method: "GET",
    segments: ["recipes", ":id", "versions", ":version", "eligible-inputs"],
    handler: handleEligibleRecipeInputs,
  },
  {
    method: "POST",
    segments: ["recipes", ":id", "versions", ":version", "derive"],
    handler: handleDeriveRecipe,
  },
  {
    method: "GET",
    segments: ["recipes", ":id", "tool"],
    handler: handleActiveRecipeTool,
  },
  {
    method: "GET",
    segments: ["recipes", ":id", "versions", ":version", "tool"],
    handler: handleRecipeVersionTool,
  },
  {
    method: "POST",
    segments: ["recipes", ":id", "versions", ":version", "validate"],
    handler: handleValidateRecipeVersion,
  },
  {
    method: "POST",
    segments: ["recipes", ":id", "versions", ":version", "activate"],
    handler: handleActivateRecipeVersion,
  },
  { method: "POST", segments: ["recipes", ":id", "replay"], handler: handleReplayRecipe },
  {
    method: "POST",
    segments: ["recipes", ":id", "versions", ":version", "rollback"],
    handler: handleRollbackRecipeVersion,
  },
  { method: "POST", segments: ["recipes", ":id", "retire"], handler: handleRetireRecipe },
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

async function handleStartSession({
  req,
  client,
  lifecycle,
  signal,
  captureId,
  artifactStore,
  onSessionOwned,
}) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  let lease;
  try {
    lease = lifecycle.resolveSessionLease(parsed.value.lease);
  } catch {
    return {
      status: 400,
      body: errorBody(
        "invalid_session_lease",
        "Session lease must contain only bounded integer idle_ms and hard_ms values.",
      ),
    };
  }
  const input = { ...parsed.value };
  delete input.lease;
  const receipt = await client.start_session(
    input,
    createSessionLeaseRuntimeContext(
      browserContext(signal, captureId, {}, artifactStore),
      lease,
    ),
  );
  const sessionId = ownedSessionId(receipt);
  if (sessionId && typeof onSessionOwned === "function") {
    // Register in memory before publishing the external route. Session-list
    // reconciliation can then never mistake a newly published live route for
    // an expired session during this request.
    await lifecycle.trackStartedSession(receipt, lease, { registrationPending: true, startUrl: input.url });
  }
  if (sessionId && typeof onSessionOwned === "function") {
    try {
      await onSessionOwned(receipt);
    } catch (error) {
      await lifecycle.completeStartedSessionRegistration(sessionId);
      const cleanup = lifecycle.getSessionStatus(sessionId)
        ? await lifecycle.stopWithDeadline(sessionId, "route_persistence_failed")
        : {
            timedOut: false,
            receipt: { ok: true, operation: "stop_session", session_id: sessionId },
          };
      return {
        status: 200,
        body: sessionRegistrationFailure(receipt, cleanup, error),
      };
    }
  }
  let registration = null;
  if (sessionId && typeof onSessionOwned === "function") {
    registration = await lifecycle.completeStartedSessionRegistration(sessionId);
  } else {
    await lifecycle.trackStartedSession(receipt, lease, { startUrl: input.url });
  }
  if (sessionId && (signal.aborted || lifecycle.isDraining())) {
    const reason = lifecycle.isDraining() ? "server_draining" : "caller_disconnected";
    const cleanup = lifecycle.getSessionStatus(sessionId)
      ? await lifecycle.stopWithDeadline(sessionId, reason)
      : registration?.cleanup ?? {
          timedOut: false,
          receipt: { ok: true, operation: "stop_session", session_id: sessionId },
        };
    return {
      status: 200,
      body: cancelledStartFailure(receipt, cleanup, reason),
    };
  }
  return { status: 200, body: receipt };
}

async function handleCommand({
  req,
  params,
  client,
  lifecycle,
  signal,
  captureId,
  artifactStore,
}) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.run_command(
        { ...parsed.value, session_id: params.id },
        browserContext(signal, captureId, {}, artifactStore),
      )),
  };
}

async function handleScreenshot({
  req,
  params,
  client,
  lifecycle,
  signal,
  captureId,
  artifactStore,
}) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.screenshot(
        { ...parsed.value, session_id: params.id },
        browserContext(signal, captureId, {}, artifactStore),
      )),
  };
}

async function handleAction({
  req,
  params,
  client,
  lifecycle,
  signal,
  captureId,
  artifactStore,
}) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.run_action(
        { ...parsed.value, session_id: params.id },
        browserContext(signal, captureId, {}, artifactStore),
      )),
  };
}

async function handlePageMap({
  req,
  params,
  client,
  lifecycle,
  signal,
  captureId,
  artifactStore,
}) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.page_map(
        { ...parsed.value, session_id: params.id },
        browserContext(signal, captureId, {}, artifactStore),
      )),
  };
}

async function handleBatch({
  req,
  params,
  client,
  lifecycle,
  signal,
  captureId,
  artifactStore,
}) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.run_batch(
        { ...parsed.value, session_id: params.id },
        browserContext(signal, captureId, {}, artifactStore),
      )),
  };
}

async function handleBatchStatus({ params, client, signal, artifactStore }) {
  return {
    status: 200,
    body: await client.batch_status(
      { ledger_id: params.id },
      browserContext(signal, null, {}, artifactStore),
    ),
  };
}

async function handlePrompt({
  req,
  params,
  client,
  brain,
  lifecycle,
  signal,
  captureId,
  artifactStore,
}) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  // The server's configured brain is injected via the call context; run_prompt
  // returns a clean brain_required receipt when it is absent.
  return {
    status: 200,
    body: await lifecycle.runSessionOperation(params.id, () =>
      client.run_prompt(
        { ...parsed.value, session_id: params.id },
        browserContext(signal, captureId, { brain }, artifactStore),
      )),
  };
}

async function handleStopSession({ params, lifecycle, captureId, artifactStore }) {
  const stopped = await lifecycle.stopWithDeadline(params.id, "explicit_stop", undefined, {
    context: browserContext(undefined, captureId, {}, artifactStore),
  });
  return {
    status: 200,
    body: stopped.timedOut
      ? {
          ok: false,
          operation: "stop_session",
          session_id: params.id,
          label: "timeout",
          retry_hint: "Retry stop_session; Browsey retained cleanup ownership.",
          error: {
            code: "timeout",
            message: "Browser cleanup did not finish within the bounded stop window.",
          },
        }
      : stopped.error
        ? errorBody("provider_failed", "Browser cleanup failed.")
        : stopped.receipt,
  };
}

async function handleEvidence({ params, artifactStore }) {
  try {
    const artifact = await readEvidenceArtifact(
      { artifact_store: artifactStore },
      params.id,
    );
    const data = artifact?.data;
    if (
      !artifact ||
      !(data instanceof Uint8Array) ||
      !["image/png", "image/jpeg"].includes(artifact.content_type) ||
      data.byteLength > MAX_BINARY_EVIDENCE_BYTES
    ) {
      return evidenceNotFound();
    }
    return {
      status: 200,
      binary: {
        data: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
        content_type: artifact.content_type,
      },
    };
  } catch {
    return evidenceNotFound();
  }
}

async function handleStartCapture({ req, recipeService }) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "capture",
    () => recipeService.startCapture(),
  );
}

async function handleGetCapture({ params, recipeService }) {
  const captureId = captureIdFromPath(params.id);
  if (!captureId.ok) return captureId.error;
  return callRecipeService(
    "capture",
    () => recipeService.getCapture({ capture_id: captureId.value }),
  );
}

async function handleFinishCapture({ req, params, recipeService }) {
  const captureId = captureIdFromPath(params.id);
  if (!captureId.ok) return captureId.error;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "capture",
    () => recipeService.finishCapture({ capture_id: captureId.value }),
  );
}

async function handleDeleteCapture({ req, params, recipeService }) {
  const captureId = captureIdFromPath(params.id);
  if (!captureId.ok) return captureId.error;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "capture",
    () => recipeService.deleteCapture({
      ...parsed.value,
      capture_id: captureId.value,
    }),
  );
}

async function handlePromoteRecipe({ req, recipeService }) {
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "recipe",
    () => recipeService.promote(parsed.value),
  );
}

async function handleListRecipes({ recipeService }) {
  return callRecipeService(
    "recipe",
    () => recipeService.listRecipes(),
  );
}

async function handleInspectActiveRecipe({ params, recipeService }) {
  const recipeId = recipeIdFromPath(params.id);
  if (!recipeId.ok) return recipeId.error;
  return callRecipeService(
    "recipe",
    () => recipeService.inspectRecipe({ recipe_id: recipeId.value }),
  );
}

async function handleInspectRecipeVersion({ params, recipeService }) {
  const parsed = recipeVersionRequest(params);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "recipe",
    () => recipeService.inspectRecipe(parsed.value),
  );
}

async function handleEligibleRecipeInputs({ params, recipeService }) {
  const parsed = recipeVersionRequest(params);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "recipe",
    () => recipeService.inspectRecipe({
      ...parsed.value,
      eligible_inputs: true,
    }),
  );
}

async function handleDeriveRecipe({ req, params, recipeService }) {
  const pathInput = recipeVersionRequest(params);
  if (!pathInput.ok) return pathInput.error;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "recipe",
    () => recipeService.deriveRecipe({
      ...pathInput.value,
      spec: parsed.value,
    }),
  );
}

async function handleActiveRecipeTool({ params, recipeService }) {
  const recipeId = recipeIdFromPath(params.id);
  if (!recipeId.ok) return recipeId.error;
  return callRecipeService(
    "recipe",
    () => recipeService.recipeTool({ recipe_id: recipeId.value }),
  );
}

async function handleRecipeVersionTool({ params, recipeService }) {
  const parsed = recipeVersionRequest(params);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "recipe",
    () => recipeService.recipeTool(parsed.value),
  );
}

async function handleValidateRecipeVersion({ req, params, recipeService }) {
  return handleVersionedRecipeMutation({
    req,
    params,
    recipeService,
    method: "validateRecipeVersion",
  });
}

async function handleActivateRecipeVersion({ req, params, recipeService }) {
  return handleVersionedRecipeMutation({
    req,
    params,
    recipeService,
    method: "activateRecipe",
  });
}

async function handleRollbackRecipeVersion({ req, params, recipeService }) {
  return handleVersionedRecipeMutation({
    req,
    params,
    recipeService,
    method: "rollbackRecipe",
  });
}

async function handleVersionedRecipeMutation({
  req,
  params,
  recipeService,
  method,
}) {
  const pathInput = recipeVersionRequest(params);
  if (!pathInput.ok) return pathInput.error;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "recipe",
    () => recipeService[method]({
      ...parsed.value,
      ...pathInput.value,
    }),
  );
}

async function handleReplayRecipe({ req, params, recipeService }) {
  return handleRecipeMutation({
    req,
    params,
    recipeService,
    method: "replayActive",
  });
}

async function handleRetireRecipe({ req, params, recipeService }) {
  return handleRecipeMutation({
    req,
    params,
    recipeService,
    method: "retireRecipe",
  });
}

async function handleRecipeMutation({ req, params, recipeService, method }) {
  const recipeId = recipeIdFromPath(params.id);
  if (!recipeId.ok) return recipeId.error;
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.error;
  return callRecipeService(
    "recipe",
    () => recipeService[method]({
      ...parsed.value,
      recipe_id: recipeId.value,
    }),
  );
}

async function callRecipeService(noun, operation) {
  try {
    return { status: 200, body: await operation() };
  } catch {
    return {
      status: 500,
      body: errorBody(
        `${noun}_service_error`,
        `${noun === "capture" ? "Capture" : "Recipe"} service request failed.`,
      ),
    };
  }
}

function captureIdFromPath(value) {
  try {
    return { ok: true, value: validateCaptureId(value) };
  } catch {
    return {
      ok: false,
      error: {
        status: 400,
        body: errorBody("invalid_capture_id", "Capture ID is invalid."),
      },
    };
  }
}

function recipeIdFromPath(value) {
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) {
    return { ok: true, value };
  }
  return {
    ok: false,
    error: {
      status: 400,
      body: errorBody("invalid_recipe_id", "Recipe ID is invalid."),
    },
  };
}

function recipeVersionRequest(params) {
  const recipeId = recipeIdFromPath(params.id);
  if (!recipeId.ok) return recipeId;
  if (!/^[1-9]\d*$/.test(params.version)) {
    return invalidRecipeVersion();
  }
  const version = Number(params.version);
  if (!Number.isSafeInteger(version)) return invalidRecipeVersion();
  return {
    ok: true,
    value: {
      recipe_id: recipeId.value,
      version,
    },
  };
}

function invalidRecipeVersion() {
  return {
    ok: false,
    error: {
      status: 400,
      body: errorBody(
        "invalid_recipe_version",
        "Recipe version must be a positive integer.",
      ),
    },
  };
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

function readCaptureHeader(req) {
  const value = req.headers["x-browsey-capture-id"];
  if (value === undefined) return { ok: true, captureId: null };
  if (Array.isArray(value)) return { ok: false, captureId: null };
  try {
    return { ok: true, captureId: validateCaptureId(value) };
  } catch {
    return { ok: false, captureId: null };
  }
}

function browserContext(signal, captureId, extra = {}, artifactStore) {
  return {
    ...extra,
    ...(artifactStore === undefined ? {} : { artifact_store: artifactStore }),
    ...(signal === undefined ? {} : { signal }),
    ...(captureId === null || captureId === undefined
      ? {}
      : { capture_id: captureId }),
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
const MAX_BINARY_EVIDENCE_BYTES = 20 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const bodyTooLarge = () => {
      /** @type {Error & { code?: string }} */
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
  const payload = JSON.stringify(
    sanitizePublicEvidenceOutput(body ?? null),
  );
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

function sendBinary(res, status, binary) {
  const data = Buffer.from(binary.data);
  res.writeHead(status, {
    "content-type": binary.content_type,
    "content-length": String(data.byteLength),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

function errorBody(code, message) {
  return { ok: false, error: { code, message } };
}

function ownedSessionId(receipt) {
  const ownsCleanup = receipt?.ok === true || (
    receipt?.operation === "start_session" && receipt?.label === "cleanup_failed"
  );
  return ownsCleanup && typeof receipt?.session_id === "string"
    ? receipt.session_id
    : null;
}

function sessionRegistrationFailure(receipt, cleanupResult, error) {
  const cleanupReceipt = cleanupResult?.receipt ?? null;
  const cleanupOk = cleanupResult?.timedOut !== true && (
    cleanupReceipt?.ok === true || cleanupReceipt?.label === "session_expired"
  );
  const causeCode = ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS"].includes(
    error?.cause_code,
  ) ? error.cause_code : "UNKNOWN";
  const causeMessage = registrationCauseMessage(causeCode);
  return {
    ok: false,
    operation: "start_session",
    session_id: receipt.session_id,
    provider: receipt.provider ?? null,
    label: cleanupOk ? "task_failed" : "cleanup_failed",
    retry_hint: cleanupOk
      ? "Retry session start."
      : "Browsey's runtime lease retained cleanup ownership and will retry.",
    cleanup: {
      ok: cleanupOk,
      label: cleanupReceipt?.label ?? (cleanupResult?.timedOut ? "timeout" : "cleanup_failed"),
      trace_id: cleanupReceipt?.trace_id ?? null,
    },
    error: {
      code: error?.code === "route_persistence_failed"
        ? "route_persistence_failed"
        : "session_registration_failed",
      message: cleanupOk
        ? "Browsey could not persist session routing; the created session was stopped."
        : "Browsey could not persist session routing and cleanup was not confirmed.",
      cause: { code: causeCode, message: causeMessage },
    },
  };
}

function cancelledStartFailure(receipt, cleanupResult, reason) {
  const cleanupReceipt = cleanupResult?.receipt ?? null;
  const cleanupOk = cleanupResult?.timedOut !== true && (
    cleanupReceipt?.ok === true || cleanupReceipt?.label === "session_expired"
  );
  return {
    ok: false,
    operation: "start_session",
    session_id: receipt.session_id,
    provider: receipt.provider ?? null,
    label: cleanupOk ? "task_failed" : "cleanup_failed",
    retry_hint: cleanupOk
      ? "Start a new browser session."
      : "Browsey's runtime lease retained cleanup ownership and will retry.",
    cleanup: {
      ok: cleanupOk,
      label: cleanupReceipt?.label ?? (cleanupResult?.timedOut ? "timeout" : "cleanup_failed"),
      trace_id: cleanupReceipt?.trace_id ?? null,
    },
    error: {
      code: "session_start_cancelled",
      message: cleanupOk
        ? reason === "server_draining"
          ? "The browser started while Browsey's runtime was shutting down and was released."
          : "The browser started after its caller disconnected and was released."
        : reason === "server_draining"
          ? "The browser started while Browsey's runtime was shutting down; cleanup was not confirmed and the runtime retained ownership."
          : "The browser started after its caller disconnected; cleanup was not confirmed and the runtime retained ownership.",
    },
  };
}

function registrationCauseMessage(code) {
  if (["ENOSPC", "EDQUOT"].includes(code)) {
    return "The filesystem containing Browsey's private runtime state has no free space.";
  }
  if (["EACCES", "EPERM"].includes(code)) {
    return "Browsey cannot write to its private runtime-state directory.";
  }
  if (code === "EROFS") {
    return "Browsey's private runtime-state directory is on a read-only filesystem.";
  }
  return "Browsey could not write its private runtime-state record.";
}

function evidenceNotFound() {
  return {
    status: 404,
    body: errorBody("not_found", "Evidence was not found."),
  };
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
