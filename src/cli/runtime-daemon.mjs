import { randomUUID } from "node:crypto";
import { chmod, lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import process from "node:process";

import { createHttpServer, drainHttpServer, hasIdleRuntime } from "../http/server.mjs";
import {
  MAX_SESSION_HARD_LEASE_MS,
  MAX_SESSION_IDLE_LEASE_MS,
} from "../http/session-lifecycle.mjs";
import { createProviderClient } from "./provider-client.mjs";
import { localStore } from "./records.mjs";
import {
  parseRuntimeOwnerRecord,
  RUNTIME_BUILD_IDENTITY,
  runtimeConfigurationIdentity,
  runtimeOwnerRecord,
  validOwnerToken,
} from "./runtime-identity.mjs";
import {
  claimRuntimePathCleanup,
  createRoutePersistenceError,
  removeSessionRoute,
  releaseRuntimePathCleanup,
  runtimePaths,
  writeSessionRoute,
} from "./runtime-transport.mjs";
import { isMainModule } from "./is-main-module.mjs";

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

export async function runRuntimeDaemon(argv = [], deps = {}) {
  const env = deps.env ?? process.env;
  const parsed = parseArgs(argv, env);
  if (!parsed.ok) throw usageError(parsed.error);

  const createClient = deps.createClient ?? createProviderClient;
  const createServer = deps.createServer ?? createHttpServer;
  const listen = deps.listen ?? listenSocket;
  const writePid = deps.writePid ?? writePidFile;
  const chmodSocket = deps.chmodSocket ?? ((socketPath) => chmod(socketPath, 0o600));
  const cleanupPath = deps.cleanupPath ?? safeUnlink;
  const statPath = deps.statPath ?? lstat;
  const readPath = deps.readPath ?? ((filePath) => readFile(filePath, "utf8"));
  const claimPathCleanup = deps.claimPathCleanup ?? claimRuntimePathCleanup;
  const releasePathCleanup = deps.releasePathCleanup ?? releaseRuntimePathCleanup;
  const persistSessionRoute = deps.persistSessionRoute ?? writeSessionRoute;
  const discardSessionRoute = deps.discardSessionRoute ?? removeSessionRoute;
  const signalTarget = deps.signalTarget ?? process;
  const processLike = deps.processLike ?? process;
  const drain = deps.drain ?? drainHttpServer;

  const client = createClient({ provider: parsed.provider, env });
  const server = createServer({
    client,
    ...(parsed.provider === "local" && { requestStore: () => localStore(undefined, { daemon: true }) }),
    insecure: true,
    recipes: supportsRecipeClient(client),
    runtimeProvider: parsed.provider,
    runtimeBuildIdentity: RUNTIME_BUILD_IDENTITY,
    runtimeConfigurationIdentity: runtimeConfigurationIdentity(parsed.provider, env),
    runtimeOwnerToken: parsed.owner_token,
    onSessionOwned: async (receipt) => {
      try {
        await persistSessionRoute(receipt.session_id, {
          provider: parsed.provider,
          socket_path: parsed.socket_path,
        }, { env });
      } catch (cause) {
        throw createRoutePersistenceError(cause);
      }
    },
    onSessionReleased: async (sessionId) => {
      await discardSessionRoute(sessionId, { env });
    },
    ...leaseOptions(env),
  });

  let ownsRuntimePaths = false;
  let ownedSocketInode = null;
  const ownerRecord = runtimeOwnerRecord(processLike.pid ?? process.pid, parsed.owner_token);
  try {
    await listen(server, parsed.socket_path);
    // A successful listen is the ownership boundary. Before it, EADDRINUSE
    // means another daemon owns both paths and this process must touch neither.
    ownsRuntimePaths = true;
    const socketStat = await statPath(parsed.socket_path);
    if (!socketStat.isSocket()) {
      throw new Error("Browsey runtime listener did not create a Unix socket.");
    }
    ownedSocketInode = socketStat.ino;
    await chmodSocket(parsed.socket_path);
    await writePid(parsed.pid_path, ownerRecord.pid, ownerRecord.owner_token);
  } catch (error) {
    if (ownsRuntimePaths) {
      await cleanupFailedStartup({
        server,
        drain,
        cleanupPath,
        statPath,
        readPath,
        claimPathCleanup,
        releasePathCleanup,
        paths: parsed,
        ownerRecord,
        ownedSocketInode,
        timeoutMs: numericEnv(env.BROWSEY_RUNTIME_DRAIN_MS, 15_000, 1_000, 120_000),
      });
    }
    throw error;
  }

  let shutdownPromise = null;
  let idleTimer;
  const removeHandlers = () => {
    const remove = signalTarget.off?.bind(signalTarget) ?? signalTarget.removeListener.bind(signalTarget);
    remove("SIGINT", onSigint);
    remove("SIGTERM", onSigterm);
  };
  const shutdown = (signal = "SIGTERM") => {
    if (shutdownPromise) return shutdownPromise;
    clearTimeout(idleTimer);
    shutdownPromise = (async () => {
      const pathCleanup = await beginRuntimePathCleanup({
        paths: parsed,
        ownerRecord,
        claimPathCleanup,
      });
      let result;
      try {
        result = await drain(server, {
          timeout_ms: numericEnv(env.BROWSEY_RUNTIME_DRAIN_MS, 15_000, 1_000, 120_000),
          reason: `runtime_${String(signal).toLowerCase()}`,
        });
      } catch {
        result = { ok: false, timed_out: false, remaining_session_ids: [] };
      }

      const cleanup = await finishRuntimePathCleanup({
        pathCleanup,
        paths: parsed,
        ownerRecord,
        ownedSocketInode,
        cleanupPath,
        statPath,
        readPath,
        releasePathCleanup,
      });
      const final = {
        ...result,
        ok: result?.ok === true && cleanup.ok,
        paths_cleaned: cleanup.cleaned,
        ...(cleanup.deferred ? { paths_cleanup_deferred: true } : {}),
      };
      processLike.exitCode = final.ok ? EXIT.OK : EXIT.FAILED;
      removeHandlers();
      return final;
    })();
    return shutdownPromise;
  };
  const onSigint = () => { void shutdown("SIGINT"); };
  const onSigterm = () => { void shutdown("SIGTERM"); };
  signalTarget.on("SIGINT", onSigint);
  signalTarget.on("SIGTERM", onSigterm);

  // Keep the socket warm between jobs. Only this daemon may retire itself.
  // Check both the HTTP lifecycle and any sockets still parsing requests.
  if (server.on && server.getConnections) {
    let generation = 0;
    const schedule = () => {
      clearTimeout(idleTimer);
      if (shutdownPromise) return;
      const current = ++generation;
      idleTimer = setTimeout(() => {
        server.getConnections((error, count) => {
          if (shutdownPromise || current !== generation) return;
          if (error || count || !hasIdleRuntime(server)) return schedule();
          // Stop accepting new sessions before asynchronous path cleanup.
          server.close();
          void shutdown("idle");
        });
      }, deps.idleMs ?? 60000);
      idleTimer.unref();
    };
    server.on("connection", socket => { ++generation; socket.once("close", schedule); });
    schedule();
  }
  return Object.freeze({ server, shutdown, dispose: removeHandlers, ...parsed });
}

function supportsRecipeClient(client) {
  return [
    "capabilities",
    "start_session",
    "run_action",
    "page_map",
    "run_command",
    "stop_session",
  ].every((method) => typeof client?.[method] === "function");
}

function parseArgs(argv, env) {
  let provider = null;
  let socketPath = null;
  let pidPath = null;
  let ownerToken = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--provider") provider = argv[++i] ?? null;
    else if (arg === "--socket") socketPath = argv[++i] ?? null;
    else if (arg === "--pid-file") pidPath = argv[++i] ?? null;
    else if (arg === "--owner-token") ownerToken = argv[++i] ?? null;
    else return { ok: false, error: `Unknown runtime-daemon argument: ${arg}` };
  }
  if (provider !== "local" && provider !== "steel") {
    return { ok: false, error: "runtime-daemon requires --provider local|steel." };
  }
  if (!validOwnerToken(ownerToken)) {
    return { ok: false, error: "runtime-daemon requires a valid --owner-token." };
  }
  const expected = runtimePaths(provider, env);
  if (socketPath !== expected.socket_path || pidPath !== expected.pid_path) {
    return { ok: false, error: "runtime-daemon paths must use the configured Browsey run directory." };
  }
  return {
    ok: true,
    provider,
    socket_path: socketPath,
    pid_path: pidPath,
    lock_path: expected.lock_path,
    owner_token: ownerToken,
  };
}

function leaseOptions(env) {
  const idleLeaseMs = numericEnv(
    env.BROWSEY_SESSION_IDLE_MS,
    5 * 60_000,
    1_000,
    MAX_SESSION_IDLE_LEASE_MS,
  );
  const hardLeaseMs = numericEnv(
    env.BROWSEY_SESSION_HARD_MS,
    30 * 60_000,
    1_000,
    MAX_SESSION_HARD_LEASE_MS,
  );
  return {
    idleLeaseMs,
    hardLeaseMs,
    maxIdleLeaseMs: numericEnv(
      env.BROWSEY_SESSION_MAX_IDLE_MS,
      MAX_SESSION_IDLE_LEASE_MS,
      idleLeaseMs,
      MAX_SESSION_IDLE_LEASE_MS,
    ),
    maxHardLeaseMs: numericEnv(
      env.BROWSEY_SESSION_MAX_HARD_MS,
      MAX_SESSION_HARD_LEASE_MS,
      hardLeaseMs,
      MAX_SESSION_HARD_LEASE_MS,
    ),
    reapIntervalMs: numericEnv(env.BROWSEY_SESSION_REAP_MS, 15_000, 250, 60_000),
    stopTimeoutMs: numericEnv(env.BROWSEY_SESSION_STOP_MS, 10_000, 1_000, 120_000),
    drainTimeoutMs: numericEnv(env.BROWSEY_RUNTIME_DRAIN_MS, 15_000, 1_000, 120_000),
  };
}

function numericEnv(value, fallback, minimum, maximum) {
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(String(value))) throw usageError("Browsey runtime lease settings must be integer milliseconds.");
  const number = Number(value);
  if (number < minimum || number > maximum) {
    throw usageError(`Browsey runtime lease setting must be between ${minimum} and ${maximum} ms.`);
  }
  return number;
}

function listenSocket(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("error", onError);
      reject(error);
    };
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
}

async function writePidFile(pidPath, pid, ownerToken) {
  const temporary = `${pidPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(runtimeOwnerRecord(pid, ownerToken))}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, pidPath);
  } finally {
    await safeUnlink(temporary);
  }
}

async function cleanupFailedStartup({
  server,
  drain,
  cleanupPath,
  statPath,
  readPath,
  claimPathCleanup,
  releasePathCleanup,
  paths,
  ownerRecord,
  ownedSocketInode,
  timeoutMs,
}) {
  const pathCleanup = await beginRuntimePathCleanup({
    paths,
    ownerRecord,
    claimPathCleanup,
  });
  try {
    await drain(server, {
      timeout_ms: timeoutMs,
      reason: "runtime_startup_failed",
    });
  } catch {
    // A custom/failed drain cannot leave the just-bound server reachable.
    server.closeAllConnections?.();
  }

  await boundedClose(server, timeoutMs);
  await finishRuntimePathCleanup({
    pathCleanup,
    paths,
    ownerRecord,
    ownedSocketInode,
    cleanupPath,
    statPath,
    readPath,
    releasePathCleanup,
  });
}

async function beginRuntimePathCleanup({
  paths,
  ownerRecord,
  claimPathCleanup,
}) {
  try {
    const claim = await claimPathCleanup(paths.lock_path, ownerRecord.owner_token, {
      pid: ownerRecord.pid,
    });
    if (claim?.acquired !== true) {
      return { failed: false, deferred: true, claim: null };
    }
    return { failed: false, deferred: false, claim };
  } catch {
    return { failed: true, deferred: false, claim: null };
  }
}

async function finishRuntimePathCleanup({
  pathCleanup,
  paths,
  ownerRecord,
  ownedSocketInode,
  cleanupPath,
  statPath,
  readPath,
  releasePathCleanup,
}) {
  if (pathCleanup.failed) {
    return { ok: false, cleaned: false, deferred: false };
  }
  if (pathCleanup.deferred) {
    return { ok: true, cleaned: false, deferred: true };
  }

  let cleanup = null;
  try {
    cleanup = await cleanupOwnedRuntimePaths({
      paths,
      ownerRecord,
      ownedSocketInode,
      cleanupPath,
      statPath,
      readPath,
    });
  } catch {
    // Cleanup failure is surfaced below after the exact lock is released.
  }
  let released = true;
  try {
    await releasePathCleanup(paths.lock_path, pathCleanup.claim);
  } catch {
    released = false;
  }
  const cleaned = cleanup?.every((entry) => entry.status === "fulfilled") === true;
  return { ok: cleaned && released, cleaned, deferred: false };
}

async function cleanupOwnedRuntimePaths({
  paths,
  ownerRecord,
  ownedSocketInode,
  cleanupPath,
  statPath,
  readPath,
}) {
  return Promise.allSettled([
    cleanupOwnedSocket(paths.socket_path, ownedSocketInode, statPath, cleanupPath),
    cleanupOwnedPid(paths.pid_path, ownerRecord, readPath, cleanupPath),
  ]);
}

async function cleanupOwnedSocket(socketPath, ownedInode, statPath, cleanupPath) {
  if (ownedInode === null) return;
  let current;
  try {
    current = await statPath(socketPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!current.isSocket() || current.ino !== ownedInode) return;
  await cleanupPath(socketPath);
}

async function cleanupOwnedPid(pidPath, ownedRecord, readPath, cleanupPath) {
  let current;
  try {
    current = parseRuntimeOwnerRecord(await readPath(pidPath));
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (
    current?.pid !== ownedRecord.pid ||
    current?.owner_token !== ownedRecord.owner_token
  ) return;
  await cleanupPath(pidPath);
}

async function boundedClose(server, timeoutMs) {
  if (!server?.listening || typeof server.close !== "function") return;

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, timeoutMs);
    timer.unref?.();
    try {
      server.close(finish);
    } catch {
      finish();
    }
  });
}

async function safeUnlink(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function usageError(message) {
  /** @type {Error & { exit_code?: number }} */
  const error = new Error(message);
  error.exit_code = EXIT.USAGE;
  return error;
}

if (isMainModule(import.meta.url)) {
  try {
    await runRuntimeDaemon(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`browsey runtime: ${error?.message ?? String(error)}\n`);
    process.exitCode = error?.exit_code ?? EXIT.FAILED;
  }
}
