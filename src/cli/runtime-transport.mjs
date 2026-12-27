import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { browseyVersion } from "./version.mjs";
import {
  parseRuntimeOwnerRecord,
  RUNTIME_BUILD_IDENTITY,
  runtimeConfigurationIdentity,
  validOwnerToken,
} from "./runtime-identity.mjs";

const PROVIDERS = new Set(["local", "steel"]);
const SESSION_ID = /^bsn_[A-Za-z0-9_-]{1,128}$/;
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const START_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 500;
const LOCK_FRESH_MS = 2_000;
const STARTUP_LOCK_SCHEMA_VERSION = 1;
const STARTUP_LOCK_PURPOSE = "runtime_startup";
const CLEANUP_LOCK_PURPOSE = "runtime_cleanup";

export async function ensureRuntime(provider = "local", options = {}) {
  if (!PROVIDERS.has(provider)) {
    throw new TypeError(`Unknown provider: ${provider} (expected local or steel).`);
  }

  const env = options.env ?? process.env;
  const paths = runtimePaths(provider, env);
  assertRuntimePath(paths.socket_path);
  const identity = {
    provider,
    version: options.version ?? browseyVersion(),
    build_identity: options.build_identity ?? RUNTIME_BUILD_IDENTITY,
    configuration_identity: options.configuration_identity ?? runtimeConfigurationIdentity(provider, env),
  };
  await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
  await chmod(paths.run_dir, 0o700);

  const firstProbe = await probeRuntime(paths.socket_path, identity, options);
  if (firstProbe.kind === "ready") {
    return { provider, socket_path: paths.socket_path };
  }
  assertSafeToStart(firstProbe, identity);

  let lock = await claimStartupLock(paths.lock_path, options);
  if (!lock.owned) {
    try {
      await waitForRuntime(paths.socket_path, identity, options);
      return { provider, socket_path: paths.socket_path };
    } catch (error) {
      if (error?.code !== "runtime_start_timeout") throw error;
      // A malformed or dead-owner lock may have aged out while we waited. One
      // bounded recovery attempt lets the same cold call make progress.
      lock = await claimStartupLock(paths.lock_path, options);
      if (!lock.owned) throw error;
    }
  }

  try {
    let ownedProbe = await probeRuntime(paths.socket_path, identity, options);
    if (ownedProbe.kind === "ready") {
      return { provider, socket_path: paths.socket_path };
    }
    if (ownedProbe.kind === "runtime_mismatch") {
      ownedProbe = await convergeIdleRuntimeMismatch(paths, identity, ownedProbe, options);
      if (ownedProbe.kind === "ready") {
        return { provider, socket_path: paths.socket_path };
      }
    }
    assertSafeToStart(ownedProbe, identity);
    await removeStaleSocket(paths.socket_path);
    await launchRuntime(provider, paths, { ...options, env, owner_token: lock.token });
    await waitForRuntime(paths.socket_path, identity, options);
    return { provider, socket_path: paths.socket_path };
  } finally {
    await releaseStartupLock(paths.lock_path, lock);
  }
}

export function requestRuntime({
  socket_path,
  method = "GET",
  path: requestPath = "/",
  headers = {},
  body,
}, options = {}) {
  const timeoutMs = options.timeout_ms ?? 120_000;
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = http.request({
      socketPath: socket_path,
      method,
      path: requestPath,
      headers: {
        ...headers,
        ...(payload
          ? {
              "content-type": "application/json",
              "content-length": String(payload.length),
            }
          : {}),
      },
    });

    const chunks = [];
    let size = 0;
    let settled = false;
    const finishError = (error) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", abort);
      request.destroy();
      reject(error);
    };
    const abort = () => {
      /** @type {Error & { code?: string }} */
      const error = new Error("Browsey runtime request was aborted.");
      error.code = "ABORT_ERR";
      finishError(error);
    };

    request.setTimeout(timeoutMs, () => {
      /** @type {Error & { code?: string }} */
      const error = new Error("Browsey runtime request timed out.");
      error.code = "ETIMEDOUT";
      finishError(error);
    });
    request.on("error", finishError);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    request.on("response", (response) => {
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > RESPONSE_LIMIT) {
          finishError(new Error("Browsey runtime response exceeded the size limit."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", finishError);
      response.on("end", () => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", abort);
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          reject(new Error("Browsey runtime returned malformed JSON."));
          return;
        }
        if ((response.statusCode ?? 500) >= 400) {
          const message = parsed?.error?.message ?? `Browsey runtime returned HTTP ${response.statusCode}.`;
          /** @type {Error & { status_code?: number, code?: string }} */
          const error = new Error(message);
          error.status_code = response.statusCode;
          error.code = parsed?.error?.code;
          reject(error);
          return;
        }
        resolve(parsed);
      });
    });
    if (!settled) {
      if (payload) request.write(payload);
      request.end();
    }
  });
}

export async function writeSessionRoute(sessionId, route, options = {}) {
  assertSessionId(sessionId);
  const env = options.env ?? process.env;
  const sessionsDir = runtimePaths(route.provider, env).sessions_dir;
  await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
  const destination = path.join(sessionsDir, `${sessionId}.json`);
  const temporary = path.join(
    sessionsDir,
    `.${sessionId}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  const record = validateRouteRecord({
    session_id: sessionId,
    provider: route.provider,
    socket_path: route.socket_path,
    created_at: new Date().toISOString(),
  }, env);
  try {
    await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await safeUnlink(temporary);
  }
}

export function createRoutePersistenceError(cause) {
  const causeCode = normalizedPersistenceCauseCode(cause?.code);
  /** @type {Error & { code?: string, cause_code?: string, public_message?: string }} */
  const error = new Error("Browsey could not persist its private session-routing record.");
  error.code = "route_persistence_failed";
  error.cause_code = causeCode;
  error.public_message = persistenceCauseMessage(causeCode);
  return error;
}

export async function readSessionRoute(sessionId, options = {}) {
  assertSessionId(sessionId);
  const env = options.env ?? process.env;
  const sessionPath = path.join(baseRunDirectory(env), "sessions", `${sessionId}.json`);
  try {
    return validateRouteRecord(JSON.parse(await readFile(sessionPath, "utf8")), env);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return null;
  }
}

export async function listSessionRoutes(options = {}) {
  const env = options.env ?? process.env;
  const sessionsDir = path.join(baseRunDirectory(env), "sessions");
  const request = options.requestRuntime ?? requestRuntime;
  let names;
  try {
    names = await readdir(sessionsDir);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }

  const results = [];
  const registries = new Map();
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const sessionId = name.slice(0, -5);
    if (!SESSION_ID.test(sessionId)) continue;
    const sessionPath = path.join(sessionsDir, name);
    let route;
    try {
      route = validateRouteRecord(JSON.parse(await readFile(sessionPath, "utf8")), env);
    } catch {
      results.push({
        session_id: sessionId,
        provider: null,
        runtime: "invalid_record",
        created_at: null,
      });
      continue;
    }
    const health = await probeRuntime(route.socket_path, {
      provider: route.provider,
      version: options.version ?? browseyVersion(),
      build_identity: options.build_identity ?? RUNTIME_BUILD_IDENTITY,
      configuration_identity: options.configuration_identity ?? runtimeConfigurationIdentity(route.provider, env),
    }, options);
    let runtime;
    let urls = {};
    if (health.kind === "ready") {
      if (!registries.has(route.socket_path)) {
        registries.set(route.socket_path, fetchRuntimeSessions(route.socket_path, request));
      }
      const sessions = await registries.get(route.socket_path);
      if (sessions === null) {
        runtime = "unresponsive_runtime";
      } else if (sessions.has(sessionId)) {
        urls = sessions.get(sessionId);
        runtime = "tracked";
      } else {
        runtime = "session_expired";
        await safeUnlink(sessionPath);
      }
    } else if (health.kind === "incompatible") {
      runtime = "incompatible_runtime";
    } else if (health.kind === "unresponsive") {
      runtime = "unresponsive_runtime";
    } else {
      runtime = "stale_runtime";
    }
    results.push({
      session_id: sessionId,
      provider: route.provider,
      runtime,
      ...urls,
      created_at: route.created_at,
    });
  }
  return results;
}

async function fetchRuntimeSessions(socketPath, request) {
  try {
    const result = await request({
      socket_path: socketPath,
      method: "GET",
      path: "/sessions",
    });
    if (result?.ok !== true || !Array.isArray(result.sessions)) return null;
    return new Map(result.sessions.filter(session => typeof session?.session_id === "string")
      .map(({ session_id, start_url, current_url }) => [session_id, { start_url, current_url }]));
  } catch {
    return null;
  }
}

export async function removeSessionRoute(sessionId, options = {}) {
  assertSessionId(sessionId);
  const sessionPath = path.join(baseRunDirectory(options.env ?? process.env), "sessions", `${sessionId}.json`);
  await safeUnlink(sessionPath);
}

function normalizedPersistenceCauseCode(value) {
  const code = typeof value === "string" ? value.toUpperCase() : "UNKNOWN";
  return new Set(["ENOSPC", "EACCES", "EPERM", "EROFS", "EDQUOT"]).has(code)
    ? code
    : "UNKNOWN";
}

function persistenceCauseMessage(code) {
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

// sockaddr_un.sun_path includes the final NUL. Refuse paths that could
// be truncated to the same socket for two unrelated runtime homes.
export function assertRuntimePath(socketPath) {
  const size = process.platform === "darwin" ? 104 : 108;
  if (Buffer.byteLength(socketPath) >= size) {
    throw new Error("Local runtime socket path is too long. Set BROWSEY_HOME to a shorter absolute path.");
  }
}

export function runtimePaths(provider, env = process.env) {
  if (!PROVIDERS.has(provider)) throw new TypeError(`Unknown provider: ${provider}.`);
  const runDir = baseRunDirectory(env);
  return {
    run_dir: runDir,
    sessions_dir: path.join(runDir, "sessions"),
    socket_path: path.join(runDir, `${provider}.sock`),
    pid_path: path.join(runDir, `${provider}.pid`),
    lock_path: path.join(runDir, `${provider}.startup.lock`),
    log_path: path.join(browseyHome(env), "logs", `runtime-${provider}.log`),
  };
}

export async function claimRuntimePathCleanup(lockPath, activeOwnerToken, options = {}) {
  if (!validOwnerToken(activeOwnerToken)) {
    throw new TypeError("Browsey runtime cleanup requires a valid owner token.");
  }

  const pid = options.pid ?? process.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new TypeError("Browsey runtime cleanup requires a valid owner PID.");
  }
  const token = randomUUID();
  const markerPath = cleanupLockPath(lockPath);
  const record = {
    schema_version: STARTUP_LOCK_SCHEMA_VERSION,
    pid,
    token,
    purpose: CLEANUP_LOCK_PURPOSE,
    runtime_owner_token: activeOwnerToken,
    created_at: new Date((options.now ?? Date.now)()).toISOString(),
  };
  try {
    await writeFile(markerPath, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return { acquired: false, token: null, release: false };
  }

  const observed = await inspectStartupLock(lockPath);
  if (observed && observed.owner?.token !== activeOwnerToken) {
    await releaseCleanupMarker(markerPath, record);
    return { acquired: false, token: null, release: false };
  }
  return {
    acquired: true,
    token,
    release: true,
    marker_path: markerPath,
    active_owner_token: activeOwnerToken,
    pid,
  };
}

export async function releaseRuntimePathCleanup(lockPath, claim) {
  if (claim?.acquired !== true || claim.release !== true) return;
  const marker = await inspectStartupLock(claim.marker_path);
  if (
    marker?.owner?.token !== claim.token ||
    marker.owner.runtime_owner_token !== claim.active_owner_token ||
    marker.owner.pid !== claim.pid ||
    marker.owner.purpose !== CLEANUP_LOCK_PURPOSE
  ) {
    throw new Error("Browsey runtime cleanup lock ownership changed before release.");
  }

  const active = await inspectStartupLock(lockPath);
  if (
    active?.owner?.token === claim.active_owner_token &&
    active.owner.purpose === STARTUP_LOCK_PURPOSE
  ) {
    await safeUnlink(lockPath);
  }
  await releaseCleanupMarker(claim.marker_path, {
    pid: claim.pid,
    token: claim.token,
    purpose: CLEANUP_LOCK_PURPOSE,
    runtime_owner_token: claim.active_owner_token,
  });
}

async function claimStartupLock(lockPath, options = {}) {
  if (await blockingCleanupLock(lockPath, options)) {
    return { owned: false, token: null };
  }
  const token = randomUUID();
  const record = {
    schema_version: STARTUP_LOCK_SCHEMA_VERSION,
    pid: process.pid,
    token,
    purpose: STARTUP_LOCK_PURPOSE,
    created_at: new Date((options.now ?? Date.now)()).toISOString(),
  };
  try {
    await writeFile(lockPath, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
    const claim = {
      owned: true,
      token,
      pid: record.pid,
      purpose: record.purpose,
    };
    if (await blockingCleanupLock(lockPath, options)) {
      await releaseStartupLock(lockPath, claim);
      return { owned: false, token: null };
    }
    return claim;
  } catch (error) {
    if (error?.code === "EEXIST") {
      const observed = await inspectStartupLock(lockPath);
      if (!observed) return claimStartupLock(lockPath, options);
      const now = (options.now ?? Date.now)();
      const freshnessMs = options.lock_fresh_ms ?? LOCK_FRESH_MS;
      const ageMs = Math.max(0, now - observed.mtimeMs);
      const ownerAlive = observed.owner?.pid
        ? (options.is_process_alive ?? isProcessAlive)(observed.owner.pid)
        : false;
      if (ageMs < freshnessMs || ownerAlive) {
        return { owned: false, token: null };
      }
      if (await quarantineStartupLock(lockPath, observed)) {
        return claimStartupLock(lockPath, options);
      }
      return { owned: false, token: null };
    }
    throw error;
  }
}

async function inspectStartupLock(lockPath) {
  try {
    const stat = await lstat(lockPath);
    const raw = await readFile(lockPath, "utf8");
    return {
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      raw,
      owner: parseStartupLock(raw),
    };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function parseStartupLock(raw) {
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    return { pid: Number(text), token: null, purpose: STARTUP_LOCK_PURPOSE, runtime_owner_token: null };
  }
  try {
    const value = JSON.parse(text);
    const purpose = value.purpose ?? STARTUP_LOCK_PURPOSE;
    if (
      value?.schema_version !== STARTUP_LOCK_SCHEMA_VERSION ||
      !Number.isInteger(value.pid) || value.pid <= 0 ||
      typeof value.token !== "string" || value.token.length < 8 ||
      ![STARTUP_LOCK_PURPOSE, CLEANUP_LOCK_PURPOSE].includes(purpose) ||
      (purpose === CLEANUP_LOCK_PURPOSE && !validOwnerToken(value.runtime_owner_token))
    ) return null;
    return {
      pid: value.pid,
      token: value.token,
      purpose,
      runtime_owner_token: purpose === CLEANUP_LOCK_PURPOSE ? value.runtime_owner_token : null,
    };
  } catch {
    return null;
  }
}

async function quarantineStartupLock(lockPath, observed) {
  const current = await inspectStartupLock(lockPath);
  if (!sameObservedLock(current, observed)) return false;
  const quarantinePath = `${lockPath}.stale.${randomUUID()}`;
  try {
    await rename(lockPath, quarantinePath);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  await safeUnlink(quarantinePath);
  return true;
}

function sameObservedLock(left, right) {
  return Boolean(
    left && right &&
    left.ino === right.ino &&
    left.mtimeMs === right.mtimeMs &&
    left.raw === right.raw,
  );
}

async function releaseStartupLock(lockPath, claim) {
  const cleanup = await inspectStartupLock(cleanupLockPath(lockPath));
  if (
    cleanup?.owner?.purpose === CLEANUP_LOCK_PURPOSE &&
    cleanup.owner.runtime_owner_token === claim.token
  ) return;
  const current = await inspectStartupLock(lockPath);
  if (
    current?.owner?.token !== claim.token ||
    current.owner.pid !== claim.pid ||
    current.owner.purpose !== claim.purpose
  ) return;
  await safeUnlink(lockPath);
}

function cleanupLockPath(lockPath) {
  return `${lockPath}.cleanup`;
}

async function blockingCleanupLock(lockPath, options) {
  const markerPath = cleanupLockPath(lockPath);
  const observed = await inspectStartupLock(markerPath);
  if (!observed) return null;
  const now = (options.now ?? Date.now)();
  const freshnessMs = options.lock_fresh_ms ?? LOCK_FRESH_MS;
  const ageMs = Math.max(0, now - observed.mtimeMs);
  const ownerAlive = observed.owner?.pid
    ? (options.is_process_alive ?? isProcessAlive)(observed.owner.pid)
    : false;
  if (ageMs < freshnessMs || ownerAlive) return observed;
  if (await quarantineStartupLock(markerPath, observed)) return null;
  return observed;
}

async function releaseCleanupMarker(markerPath, expected) {
  const current = await inspectStartupLock(markerPath);
  if (
    current?.owner?.pid !== expected.pid ||
    current.owner.token !== expected.token ||
    current.owner.purpose !== expected.purpose ||
    current.owner.runtime_owner_token !== expected.runtime_owner_token
  ) return;
  await safeUnlink(markerPath);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function launchRuntime(provider, paths, options) {
  const spawnRuntime = options.spawnRuntime ?? defaultSpawnRuntime;
  await mkdir(path.dirname(paths.log_path), { recursive: true, mode: 0o700 });
  await spawnRuntime({ provider, paths, env: options.env, owner_token: options.owner_token });
}

async function defaultSpawnRuntime({ provider, paths, env, owner_token: ownerToken }) {
  const daemonPath = fileURLToPath(new URL("./runtime-daemon.mjs", import.meta.url));
  const logFd = openSync(paths.log_path, "a", 0o600);
  try {
    const child = spawn(
      process.execPath,
      [
        daemonPath,
        "--provider", provider,
        "--socket", paths.socket_path,
        "--pid-file", paths.pid_path,
        "--owner-token", ownerToken,
      ],
      {
        detached: true,
        env,
        stdio: ["ignore", logFd, logFd],
      },
    );
    child.unref();
  } finally {
    closeSync(logFd);
  }
}

async function waitForRuntime(socketPath, identity, options) {
  const now = options.now ?? Date.now;
  const delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.start_timeout_ms ?? START_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const status = await probeRuntime(socketPath, identity, options);
    if (status.kind === "ready") return;
    assertSafeToStart(status, identity);
    await delay(50);
  }
  /** @type {Error & { code?: string }} */
  const error = new Error("Browsey runtime did not become ready before the startup deadline. Run browsey doctor and check logs/runtime-" + identity.provider + ".log under BROWSEY_HOME (default ~/.browsey).");
  error.code = "runtime_start_timeout";
  throw error;
}

async function probeRuntime(socketPath, identity, options = {}) {
  const request = options.requestRuntime ?? requestRuntime;
  try {
    const health = await request(
      { socket_path: socketPath, method: "GET", path: "/health" },
      { timeout_ms: options.probe_timeout_ms ?? PROBE_TIMEOUT_MS },
    );
    if (health?.ok !== true) return { kind: "unresponsive" };
    if (health.provider !== identity.provider) {
      return { kind: "incompatible", health };
    }
    if (
      health.version !== identity.version ||
      health.build_identity !== identity.build_identity ||
      health.configuration_identity !== identity.configuration_identity
    ) {
      return { kind: "runtime_mismatch", health };
    }
    return { kind: "ready", health };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ECONNREFUSED") {
      return { kind: "absent", error };
    }
    return { kind: "unresponsive", error };
  }
}

function assertSafeToStart(status, identity) {
  if (status.kind === "absent" || status.kind === "ready") return;
  if (status.kind === "runtime_mismatch") {
    try { assertIdleRuntimeHealth(status.health); }
    catch (error) {
      const differences = ["version", "build_identity", "configuration_identity"]
        .filter(key => status.health[key] !== identity[key]);
      throw new Error(error.message + " Mismatch in " + differences.join(", ") + ". Use the same package and --home, or choose a separate home.");
    }
    return;
  }
  if (status.kind === "incompatible") {
    throw new Error(
      `Browsey stale runtime provider mismatch (running: ${status.health?.provider ?? "unknown"}; ` +
        `expected: ${identity.provider}). Stop the stale runtime before retrying.`,
    );
  }
  throw new Error(
    "Browsey runtime is unresponsive; refusing to unlink its socket or launch a replacement.",
  );
}

async function convergeIdleRuntimeMismatch(paths, identity, status, options) {
  assertIdleRuntimeHealth(status.health);
  const observedOwner = await inspectRuntimeOwner(paths.pid_path);
  assertMatchingRuntimeOwner(observedOwner, status.health, options);
  const processIdentity = await requireRuntimeProcessIdentity(observedOwner.record.pid, options);

  // Revalidate both channels immediately before signaling. The health token
  // binds the responsive socket to the structured private PID record; inode +
  // raw-record equality prevents a pathname replacement from being trusted.
  const confirmedStatus = await probeRuntime(paths.socket_path, identity, options);
  if (confirmedStatus.kind === "ready") return confirmedStatus;
  if (!sameRuntimeMismatch(status, confirmedStatus)) {
    throw new Error("Browsey runtime ownership changed while validating a stale version/build; refusing to signal it.");
  }
  const confirmedOwner = await inspectRuntimeOwner(paths.pid_path);
  if (!sameObservedRuntimeOwner(observedOwner, confirmedOwner)) {
    throw new Error("Browsey runtime PID ownership changed while validating a stale build; refusing to signal it.");
  }
  assertMatchingRuntimeOwner(confirmedOwner, confirmedStatus.health, options);
  const confirmedProcessIdentity = await requireRuntimeProcessIdentity(confirmedOwner.record.pid, options);
  if (confirmedProcessIdentity !== processIdentity) {
    throw new Error("Browsey runtime PID identity changed during validation; refusing to signal it.");
  }

  const signalProcess = options.signal_process ?? ((pid, signal) => process.kill(pid, signal));
  signalProcess(confirmedOwner.record.pid, "SIGTERM");
  return waitForSignaledRuntimeExit(
    paths.socket_path,
    identity,
    confirmedStatus,
    {
      pid: confirmedOwner.record.pid,
      identity: confirmedProcessIdentity,
    },
    options,
  );
}

function assertIdleRuntimeHealth(health) {
  if (!validOwnerToken(health?.owner_token)) {
    throw new Error("Browsey stale runtime version/build has no valid owner identity; refusing to replace it.");
  }
  if (health.active_session_count !== 0) {
    throw new Error("Browsey stale runtime version/build has active sessions; refusing to replace it.");
  }
  if (health.active_operation_count !== 0) {
    throw new Error("Browsey stale runtime version/build has an active operation; refusing to replace it.");
  }
}

async function inspectRuntimeOwner(pidPath) {
  try {
    const stat = await lstat(pidPath);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return null;
    const raw = await readFile(pidPath, "utf8");
    return { ino: stat.ino, raw, record: parseRuntimeOwnerRecord(raw) };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function assertMatchingRuntimeOwner(observed, health, options) {
  if (!observed?.record || observed.record.owner_token !== health.owner_token) {
    throw new Error("Browsey stale runtime owner record does not match its health identity; refusing to signal it.");
  }
  const isAlive = options.is_process_alive ?? isProcessAlive;
  if (!isAlive(observed.record.pid)) {
    throw new Error("Browsey stale runtime owner PID is no longer alive; refusing to signal it.");
  }
}

function sameObservedRuntimeOwner(left, right) {
  return Boolean(
    left && right &&
    left.ino === right.ino &&
    left.raw === right.raw &&
    left.record?.pid === right.record?.pid &&
    left.record?.owner_token === right.record?.owner_token,
  );
}

function sameRuntimeMismatch(expected, actual) {
  return Boolean(
    actual?.kind === "runtime_mismatch" &&
    actual.health?.provider === expected.health?.provider &&
    actual.health?.version === expected.health?.version &&
    actual.health?.build_identity === expected.health?.build_identity &&
    actual.health?.configuration_identity === expected.health?.configuration_identity &&
    actual.health?.owner_token === expected.health?.owner_token &&
    actual.health?.active_session_count === 0 &&
    actual.health?.active_operation_count === 0,
  );
}

async function waitForSignaledRuntimeExit(
  socketPath,
  identity,
  signaledStatus,
  expectedProcess,
  options,
) {
  const now = options.now ?? Date.now;
  const delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (options.start_timeout_ms ?? START_TIMEOUT_MS);
  let originalExited = false;
  while (now() < deadline) {
    const currentProcessIdentity = await readRuntimeProcessIdentity(expectedProcess.pid, options);
    if (currentProcessIdentity === null) {
      originalExited = true;
    } else if (currentProcessIdentity !== expectedProcess.identity) {
      throw new Error("Browsey stale runtime PID was reused or changed identity; refusing to launch a replacement.");
    } else if (originalExited) {
      throw new Error("Browsey stale runtime PID was reused after exit; refusing to launch a replacement.");
    }

    const status = await probeRuntime(socketPath, identity, options);
    if (status.kind === "absent" && originalExited) {
      const finalProcessIdentity = await readRuntimeProcessIdentity(expectedProcess.pid, options);
      if (finalProcessIdentity === null) return status;
      throw new Error("Browsey stale runtime PID was reused after exit; refusing to launch a replacement.");
    }
    if (status.kind === "ready") {
      throw new Error("A different Browsey runtime appeared before the validated stale process fully exited.");
    }
    if (status.kind === "runtime_mismatch" && !sameRuntimeMismatch(signaledStatus, status)) {
      throw new Error("A different Browsey runtime appeared while the stale version/build was shutting down.");
    }
    if (status.kind === "incompatible") {
      throw new Error("An incompatible Browsey runtime appeared while the stale build was shutting down.");
    }
    await delay(50);
  }
  /** @type {Error & { code?: string }} */
  const error = new Error("Browsey stale runtime did not exit before the startup deadline; refusing to replace it.");
  error.code = "runtime_start_timeout";
  throw error;
}

async function requireRuntimeProcessIdentity(pid, options) {
  const identity = await readRuntimeProcessIdentity(pid, options);
  if (typeof identity !== "string" || identity.length === 0) {
    throw new Error("Browsey runtime process identity could not be confirmed; refusing to signal it.");
  }
  return identity;
}

async function readRuntimeProcessIdentity(pid, options) {
  const inspect = options.get_process_identity ?? defaultProcessIdentity;
  try {
    const identity = await inspect(pid);
    if (identity === null) return null;
    if (typeof identity !== "string" || identity.length === 0) {
      throw new Error("invalid process identity");
    }
    return identity;
  } catch (error) {
    if (error?.code === "runtime_identity_unavailable") throw error;
    throw new Error("Browsey runtime process identity is uncertain; refusing to launch a replacement.");
  }
}

async function defaultProcessIdentity(pid) {
  if (process.platform === "linux") {
    try {
      const raw = await readFile(`/proc/${pid}/stat`, "utf8");
      const closeParen = raw.lastIndexOf(")");
      const fields = closeParen >= 0 ? raw.slice(closeParen + 2).trim().split(/\s+/) : [];
      const startTicks = fields[19];
      if (!/^\d+$/.test(startTicks ?? "")) {
        throw new Error("Linux process start identity is malformed.");
      }
      return `linux:${startTicks}`;
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
      throw error;
    }
  }
  if (process.platform === "darwin") {
    return psProcessIdentity(pid);
  }
  throw new Error(`Unsupported runtime process identity platform: ${process.platform}`);
}

export function psProcessIdentity(pid, run = execFile) {
  return new Promise((resolve, reject) => {
    run(
      "/bin/ps",
      ["-ww", "-p", String(pid), "-o", "lstart=", "-o", "command="],
      { encoding: "utf8" },
      (error, stdout, stderr) => {
        const identity = String(stdout ?? "").trim();
        if (!error && identity) {
          resolve(`darwin:${createHash("sha256").update(identity).digest("hex")}`);
          return;
        }
        if (error && String(stderr ?? "").trim()) {
          /** @type {Error & { code?: string }} */
          const problem = new Error("Local runtime identity check unavailable. This ps command cannot verify the process with -ww. No process will be signaled. Check local process permissions or use a separate BROWSEY_HOME.");
          problem.code = "runtime_identity_unavailable";
          reject(problem);
          return;
        }
        if (Number(error?.code) === 1 && !identity) {
          resolve(null);
          return;
        }
        reject(error ?? new Error("macOS process start identity is unavailable."));
      },
    );
  });
}

async function removeStaleSocket(socketPath) {
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket()) {
      throw new Error(`Refusing to replace non-socket runtime path: ${socketPath}`);
    }
    await unlink(socketPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function validateRouteRecord(value, env) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError("Invalid Browsey session routing record.");
  }
  assertSessionId(value.session_id);
  if (!PROVIDERS.has(value.provider)) throw new TypeError("Invalid Browsey session provider.");
  if (typeof value.socket_path !== "string") throw new TypeError("Invalid Browsey runtime socket.");
  const expected = runtimePaths(value.provider, env).socket_path;
  if (value.socket_path !== expected) throw new TypeError("Browsey session route points outside its runtime.");
  if (typeof value.created_at !== "string" || Number.isNaN(Date.parse(value.created_at))) {
    throw new TypeError("Invalid Browsey session creation time.");
  }
  return {
    session_id: value.session_id,
    provider: value.provider,
    socket_path: value.socket_path,
    created_at: value.created_at,
  };
}

function assertSessionId(value) {
  if (typeof value !== "string" || !SESSION_ID.test(value)) {
    throw new TypeError("session-id must be a valid Browsey session ID.");
  }
}

export function browseyHome(env = process.env) {
  const configured = typeof env.BROWSEY_HOME === "string" ? env.BROWSEY_HOME.trim() : "";
  if (configured && !path.isAbsolute(configured)) {
    throw new TypeError("BROWSEY_HOME must be an absolute path.");
  }
  return configured || path.join(os.homedir(), ".browsey");
}

function baseRunDirectory(env) {
  return path.join(browseyHome(env), "run");
}

async function safeUnlink(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
