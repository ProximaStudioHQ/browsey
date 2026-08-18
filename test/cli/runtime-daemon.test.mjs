import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runRuntimeDaemon } from "../../src/cli/runtime-daemon.mjs";
import {
  RUNTIME_BUILD_IDENTITY,
  runtimeConfigurationIdentity,
} from "../../src/cli/runtime-identity.mjs";
import {
  claimRuntimePathCleanup,
  ensureRuntime,
  requestRuntime,
  runtimePaths,
} from "../../src/cli/runtime-transport.mjs";
import { browseyVersion } from "../../src/cli/version.mjs";
import { createHttpServer, drainHttpServer } from "../../src/http/server.mjs";

const OWNER_TOKEN = "runtime-owner-token-test";

function daemonArgv(paths, ownerToken = OWNER_TOKEN) {
  return [
    "--provider", "local",
    "--socket", paths.socket_path,
    "--pid-file", paths.pid_path,
    "--owner-token", ownerToken,
  ];
}

function listenUnix(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function connectUnix(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function unlinkIfPresent(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function assertMissing(filePath) {
  await assert.rejects(lstat(filePath), (error) => error?.code === "ENOENT");
}

test("runtime daemon owns one private socket and converges signals on bounded drain", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-"));
  const env = {
    ...process.env,
    BROWSEY_HOME: root,
    BROWSEY_RUNTIME_DRAIN_MS: "1234",
    BROWSEY_SESSION_MAX_IDLE_MS: "3600000",
    BROWSEY_SESSION_MAX_HARD_MS: "7200000",
  };
  const paths = runtimePaths("local", env);
  const signals = new EventEmitter();
  const processLike = { pid: 456, exitCode: null };
  const calls = [];
  const server = new EventEmitter();
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    const daemon = await runRuntimeDaemon(daemonArgv(paths), {
      env,
      signalTarget: signals,
      processLike,
      persistSessionRoute: async (sessionId, route, options) => {
        calls.push({ persistSessionRoute: { sessionId, route, options } });
      },
      discardSessionRoute: async (sessionId, options) => {
        calls.push({ discardSessionRoute: { sessionId, options } });
      },
      createClient: () => ({ capabilities() {}, stop_session() {} }),
      createServer: (options) => {
        calls.push({ create: options });
        return server;
      },
      listen: async (_server, socketPath) => calls.push({ listen: socketPath }),
      chmodSocket: async (socketPath) => calls.push({ chmod: socketPath }),
      statPath: async () => ({ ino: 123, isSocket: () => true }),
      readPath: async () => `${JSON.stringify({
        schema_version: 1,
        pid: 456,
        owner_token: OWNER_TOKEN,
      })}\n`,
      writePid: async (pidPath, pid, ownerToken) => calls.push({ pidPath, pid, ownerToken }),
      cleanupPath: async (value) => calls.push({ cleanup: value }),
      drain: async (_server, options) => {
        calls.push({ drain: options });
        return { ok: true, remaining_session_ids: [] };
      },
    });

    assert.equal(calls[0].create.insecure, true);
    assert.equal(calls[0].create.runtimeProvider, "local");
    assert.equal(calls[0].create.runtimeOwnerToken, OWNER_TOKEN);
    assert.match(calls[0].create.runtimeBuildIdentity, /^sha256:[a-f0-9]{64}$/);
    assert.equal(
      calls[0].create.runtimeConfigurationIdentity,
      runtimeConfigurationIdentity("local", env),
    );
    assert.equal(calls[0].create.idleLeaseMs, 300_000);
    assert.equal(calls[0].create.maxIdleLeaseMs, 3_600_000);
    assert.equal(calls[0].create.maxHardLeaseMs, 7_200_000);
    assert.deepEqual(calls.find((call) => call.pidPath), {
      pidPath: paths.pid_path,
      pid: 456,
      ownerToken: OWNER_TOKEN,
    });
    await calls[0].create.onSessionOwned({ session_id: "bsn_daemon_owned" });
    await calls[0].create.onSessionReleased("bsn_daemon_owned");
    assert.deepEqual(calls.find((call) => call.persistSessionRoute).persistSessionRoute, {
      sessionId: "bsn_daemon_owned",
      route: { provider: "local", socket_path: paths.socket_path },
      options: { env },
    });
    assert.deepEqual(calls.find((call) => call.discardSessionRoute).discardSessionRoute, {
      sessionId: "bsn_daemon_owned",
      options: { env },
    });

    signals.emit("SIGTERM");
    const result = await daemon.shutdown("SIGTERM");
    assert.equal(result.ok, true);
    assert.equal(processLike.exitCode, 0);
    assert.deepEqual(calls.find((call) => call.drain).drain, {
      timeout_ms: 1234,
      reason: "runtime_sigterm",
    });
    assert.ok(calls.some((call) => call.cleanup === paths.socket_path));
    assert.ok(calls.some((call) => call.cleanup === paths.pid_path));
    assert.equal(signals.listenerCount("SIGTERM"), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime daemon keeps signal handlers through drain and reports path cleanup failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-shutdown-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const signals = new EventEmitter();
  const processLike = { pid: 789, exitCode: null };
  const server = new EventEmitter();
  let finishDrain;
  const drainPending = new Promise((resolve) => { finishDrain = resolve; });
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    const daemon = await runRuntimeDaemon(daemonArgv(paths), {
      env,
      signalTarget: signals,
      processLike,
      createClient: () => ({ capabilities() {}, stop_session() {} }),
      createServer: () => server,
      listen: async () => {},
      statPath: async () => ({ ino: 123, isSocket: () => true }),
      readPath: async () => `${JSON.stringify({
        schema_version: 1,
        pid: 789,
        owner_token: OWNER_TOKEN,
      })}\n`,
      chmodSocket: async () => {},
      writePid: async () => {},
      cleanupPath: async (filePath) => {
        if (filePath === paths.pid_path) throw new Error("synthetic cleanup failure");
      },
      drain: async () => drainPending,
    });

    signals.emit("SIGTERM");
    assert.equal(signals.listenerCount("SIGTERM"), 1);
    signals.emit("SIGTERM");
    assert.equal(signals.listenerCount("SIGTERM"), 1);
    finishDrain({ ok: true, remaining_session_ids: [] });

    const result = await daemon.shutdown("SIGTERM");
    assert.equal(result.ok, false);
    assert.equal(result.paths_cleaned, false);
    assert.equal(processLike.exitCode, 1);
    assert.equal(signals.listenerCount("SIGTERM"), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime daemon rejects arbitrary socket and pid paths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-path-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  await assert.rejects(
    runRuntimeDaemon([
      "--provider", "local",
      "--socket", "/tmp/not-browsey.sock",
      "--pid-file", "/tmp/not-browsey.pid",
      "--owner-token", OWNER_TOKEN,
    ], { env }),
    /configured Browsey run directory/,
  );
  await rm(root, { recursive: true, force: true });
});

test("runtime daemon publishes structured private ownership and build health", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-record-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  let daemon;
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    daemon = await runRuntimeDaemon(daemonArgv(paths), {
      env,
      createClient: () => ({ capabilities() { return {}; }, stop_session() {} }),
    });
    const record = JSON.parse(await readFile(paths.pid_path, "utf8"));
    assert.deepEqual(record, {
      schema_version: 1,
      pid: process.pid,
      owner_token: OWNER_TOKEN,
    });
    assert.equal((await stat(paths.pid_path)).mode & 0o777, 0o600);

    const health = await requestRuntime({ socket_path: paths.socket_path, path: "/health" });
    assert.equal(health.owner_token, OWNER_TOKEN);
    assert.equal(health.build_identity, RUNTIME_BUILD_IDENTITY);
    assert.equal(health.configuration_identity, runtimeConfigurationIdentity("local", env));
    assert.equal(health.active_session_count, 0);
    assert.equal(health.active_operation_count, 0);
  } finally {
    await daemon?.shutdown("SIGTERM");
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime daemon EADDRINUSE leaves the live owner's real socket and pid untouched", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-owner-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
  const winner = createNetServer((socket) => socket.end("winner-alive"));
  let loser = null;

  try {
    await listenUnix(winner, paths.socket_path);
    await writeFile(paths.pid_path, "424242\n", { mode: 0o600 });

    await assert.rejects(
      runRuntimeDaemon(daemonArgv(paths), {
        env,
        createClient: () => ({ capabilities() {}, stop_session() {} }),
        createServer: () => {
          loser = createNetServer();
          return loser;
        },
      }),
      (error) => error?.code === "EADDRINUSE",
    );

    assert.equal((await lstat(paths.socket_path)).isSocket(), true);
    assert.equal(await readFile(paths.pid_path, "utf8"), "424242\n");
    assert.equal(await connectUnix(paths.socket_path), "winner-alive");
  } finally {
    await closeServer(loser);
    await closeServer(winner);
    await rm(root, { recursive: true, force: true });
  }
});

for (const failedStage of ["chmod", "pid-write"]) {
  test(`runtime daemon ${failedStage} failure drains before unlinking only paths it owns`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), `browsey-daemon-${failedStage}-`));
    const env = {
      ...process.env,
      BROWSEY_HOME: root,
      BROWSEY_RUNTIME_DRAIN_MS: "1000",
    };
    const paths = runtimePaths("local", env);
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.pid_path, "stale-owner\n", { mode: 0o600 });
    let server = null;
    let drainFinished = false;
    let drainOptions = null;
    const cleaned = [];

    try {
      await assert.rejects(
        runRuntimeDaemon(daemonArgv(paths), {
          env,
          createClient: () => ({ capabilities() {}, stop_session() {} }),
          createServer: (options) => {
            server = createHttpServer({ ...options, log: () => {} });
            return server;
          },
          drain: async (ownedServer, options) => {
            drainOptions = options;
            const result = await drainHttpServer(ownedServer, options);
            drainFinished = true;
            return result;
          },
          cleanupPath: async (filePath) => {
            assert.equal(drainFinished, true, "bounded drain completes before path cleanup");
            assert.equal(server.listening, false, "owned server is no longer listening");
            cleaned.push(filePath);
            await unlinkIfPresent(filePath);
          },
          ...(failedStage === "chmod"
            ? { chmodSocket: async () => { throw new Error("simulated chmod failure"); } }
            : { writePid: async () => { throw new Error("simulated pid-write failure"); } }),
        }),
        new RegExp(`simulated ${failedStage} failure`),
      );

      assert.deepEqual(drainOptions, {
        timeout_ms: 1000,
        reason: "runtime_startup_failed",
      });
      assert.deepEqual(cleaned, []);
      await assertMissing(paths.socket_path);
      assert.equal(await readFile(paths.pid_path, "utf8"), "stale-owner\n");
    } finally {
      await closeServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("runtime daemon leaves socket and PID replacements installed during shutdown cleanup", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-replacement-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const signals = new EventEmitter();
  const processLike = { pid: 8080, exitCode: null };
  const server = new EventEmitter();
  const cleaned = [];
  let replaced = false;
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    const daemon = await runRuntimeDaemon(daemonArgv(paths), {
      env,
      signalTarget: signals,
      processLike,
      createClient: () => ({ capabilities() {}, stop_session() {} }),
      createServer: () => server,
      listen: async () => {},
      chmodSocket: async () => {},
      writePid: async () => {},
      statPath: async () => ({
        ino: replaced ? 222 : 111,
        isSocket: () => true,
      }),
      readPath: async () => `${JSON.stringify({
        schema_version: 1,
        pid: replaced ? 9090 : 8080,
        owner_token: replaced ? "replacement-owner" : OWNER_TOKEN,
      })}\n`,
      cleanupPath: async (filePath) => { cleaned.push(filePath); },
      drain: async () => {
        replaced = true;
        return { ok: true, remaining_session_ids: [] };
      },
    });

    const result = await daemon.shutdown("SIGTERM");
    assert.equal(result.ok, true);
    assert.equal(result.paths_cleaned, true);
    assert.deepEqual(cleaned, []);
    assert.equal(processLike.exitCode, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime cleanup lock excludes a legitimate replacement between ownership check and unlink", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-cleanup-lock-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const processLike = { pid: 8181, exitCode: null };
  const server = new EventEmitter();
  const cleaned = [];
  let contender = null;
  let replacementInstalled = false;
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    const daemon = await runRuntimeDaemon(daemonArgv(paths), {
      env,
      processLike,
      signalTarget: new EventEmitter(),
      createClient: () => ({ capabilities() {}, stop_session() {} }),
      createServer: () => server,
      listen: async () => {},
      chmodSocket: async () => {},
      writePid: async () => {},
      statPath: async () => ({ ino: 111, isSocket: () => true }),
      readPath: async () => `${JSON.stringify({
        schema_version: 1,
        pid: 8181,
        owner_token: OWNER_TOKEN,
      })}\n`,
      cleanupPath: async (filePath) => {
        if (filePath === paths.socket_path) {
          // This callback runs after cleanupOwnedSocket's inode snapshot and
          // immediately before its pathname unlink.
          contender = await claimRuntimePathCleanup(
            paths.lock_path,
            "replacement-owner-token",
            { pid: 9191 },
          );
          if (contender.acquired) {
            replacementInstalled = true;
            await writeFile(paths.socket_path, "replacement\n", { mode: 0o600 });
          }
        }
        cleaned.push(filePath);
        await unlinkIfPresent(filePath);
      },
      drain: async () => ({ ok: true, remaining_session_ids: [] }),
    });

    const result = await daemon.shutdown("SIGTERM");
    assert.deepEqual(contender, { acquired: false, token: null, release: false });
    assert.equal(replacementInstalled, false);
    assert.equal(result.ok, true);
    assert.equal(result.paths_cleaned, true);
    assert.deepEqual(cleaned.sort(), [paths.pid_path, paths.socket_path].sort());
    await assertMissing(paths.lock_path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime cleanup atomically takes over and releases its matching launcher lock", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-own-lock-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const lockRecord = `${JSON.stringify({
    schema_version: 1,
    pid: process.pid,
    token: OWNER_TOKEN,
    created_at: new Date().toISOString(),
  })}\n`;
  const cleaned = [];
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.lock_path, lockRecord, { mode: 0o600 });
    const daemon = await runRuntimeDaemon(daemonArgv(paths), {
      env,
      signalTarget: new EventEmitter(),
      createClient: () => ({ capabilities() {}, stop_session() {} }),
      createServer: () => new EventEmitter(),
      listen: async () => {},
      chmodSocket: async () => {},
      writePid: async () => {},
      statPath: async () => ({ ino: 111, isSocket: () => true }),
      readPath: async () => `${JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        owner_token: OWNER_TOKEN,
      })}\n`,
      cleanupPath: async (filePath) => { cleaned.push(filePath); },
      drain: async () => ({ ok: true, remaining_session_ids: [] }),
    });

    const result = await daemon.shutdown("SIGTERM");
    assert.equal(result.ok, true);
    assert.equal(result.paths_cleaned, true);
    assert.deepEqual(cleaned.sort(), [paths.pid_path, paths.socket_path].sort());
    await assertMissing(paths.lock_path);
    await assertMissing(`${paths.lock_path}.cleanup`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a foreign active startup lock defers old-daemon cleanup and preserves every path", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-foreign-lock-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const foreignLock = `${JSON.stringify({
    schema_version: 1,
    pid: process.pid,
    token: "foreign-startup-owner",
    created_at: new Date().toISOString(),
  })}\n`;
  const cleaned = [];
  const processLike = { pid: 8282, exitCode: null };
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.lock_path, foreignLock, { mode: 0o600 });
    const daemon = await runRuntimeDaemon(daemonArgv(paths), {
      env,
      processLike,
      signalTarget: new EventEmitter(),
      createClient: () => ({ capabilities() {}, stop_session() {} }),
      createServer: () => new EventEmitter(),
      listen: async () => {},
      chmodSocket: async () => {},
      writePid: async () => {},
      statPath: async () => ({ ino: 111, isSocket: () => true }),
      readPath: async () => `${JSON.stringify({
        schema_version: 1,
        pid: 8282,
        owner_token: OWNER_TOKEN,
      })}\n`,
      cleanupPath: async (filePath) => { cleaned.push(filePath); },
      drain: async () => ({ ok: true, remaining_session_ids: [] }),
    });

    const result = await daemon.shutdown("SIGTERM");
    assert.equal(result.ok, true);
    assert.equal(result.paths_cleaned, false);
    assert.equal(result.paths_cleanup_deferred, true);
    assert.deepEqual(cleaned, []);
    assert.equal(await readFile(paths.lock_path, "utf8"), foreignLock);
    assert.equal(processLike.exitCode, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("slow startup-failure cleanup survives parent timeout and excludes a new launcher", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-daemon-slow-handoff-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  let runtimeReady = false;
  let replacementLaunches = 0;
  let daemonPromise = null;
  let handedOffToken = null;
  let enterDrain;
  let finishDrain;
  const drainEntered = new Promise((resolve) => { enterDrain = resolve; });
  const drainPending = new Promise((resolve) => { finishDrain = resolve; });
  const unavailable = () => {
    const error = new Error("runtime absent");
    error.code = "ENOENT";
    return error;
  };
  const requestHealth = async () => {
    if (!runtimeReady) throw unavailable();
    return {
      ok: true,
      version: browseyVersion(),
      provider: "local",
      build_identity: RUNTIME_BUILD_IDENTITY,
      configuration_identity: runtimeConfigurationIdentity("local", env),
    };
  };

  try {
    const parent = ensureRuntime("local", {
      env,
      requestRuntime: requestHealth,
      start_timeout_ms: 20,
      spawnRuntime: async ({ owner_token: ownerToken }) => {
        handedOffToken = ownerToken;
        daemonPromise = runRuntimeDaemon(daemonArgv(paths, ownerToken), {
          env,
          processLike: { pid: 737373, exitCode: null },
          signalTarget: new EventEmitter(),
          createClient: () => ({ capabilities() {}, stop_session() {} }),
          createServer: () => new EventEmitter(),
          listen: async () => {},
          statPath: async () => ({ ino: 111, isSocket: () => true }),
          chmodSocket: async () => { throw new Error("simulated slow startup failure"); },
          writePid: async () => {},
          readPath: async () => `${JSON.stringify({
            schema_version: 1,
            pid: 737373,
            owner_token: ownerToken,
          })}\n`,
          cleanupPath: async () => {},
          drain: async () => {
            enterDrain();
            return drainPending;
          },
        }).catch((error) => error);
        await drainEntered;
      },
    });

    await assert.rejects(parent, /startup deadline/i);
    const parentLock = JSON.parse(await readFile(paths.lock_path, "utf8"));
    const cleanupLock = JSON.parse(await readFile(`${paths.lock_path}.cleanup`, "utf8"));
    assert.equal(parentLock.token, handedOffToken, "parent release cannot remove the handed-off lock");
    assert.equal(cleanupLock.runtime_owner_token, handedOffToken);
    assert.equal(cleanupLock.pid, 737373);

    const contender = ensureRuntime("local", {
      env,
      requestRuntime: requestHealth,
      start_timeout_ms: 150,
      spawnRuntime: async () => {
        replacementLaunches += 1;
        runtimeReady = true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(replacementLaunches, 0, "the handed-off cleanup lock excludes a new launcher");

    finishDrain({ ok: true, remaining_session_ids: [] });
    const startupError = await daemonPromise;
    assert.match(startupError.message, /simulated slow startup failure/);
    const replacement = await contender;
    assert.equal(replacement.socket_path, paths.socket_path);
    assert.equal(replacementLaunches, 1);
    await assertMissing(`${paths.lock_path}.cleanup`);
    await assertMissing(paths.lock_path);
  } finally {
    finishDrain?.({ ok: true, remaining_session_ids: [] });
    await daemonPromise;
    await rm(root, { recursive: true, force: true });
  }
});
