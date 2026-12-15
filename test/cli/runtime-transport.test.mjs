import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  ensureRuntime,
  psProcessIdentity,
  createRoutePersistenceError,
  listSessionRoutes,
  readSessionRoute,
  removeSessionRoute,
  requestRuntime,
  runtimePaths,
  writeSessionRoute,
} from "../../src/cli/runtime-transport.mjs";
import {
  RUNTIME_BUILD_IDENTITY,
  runtimeConfigurationIdentity,
} from "../../src/cli/runtime-identity.mjs";
import { browseyVersion } from "../../src/cli/version.mjs";

const execFileAsync = promisify(execFile);
const CAPTURE_ID = "bcp_0123456789abcdef";

function healthy(provider = "local", version = browseyVersion(), env = process.env) {
  return {
    ok: true,
    version,
    provider,
    build_identity: RUNTIME_BUILD_IDENTITY,
    configuration_identity: runtimeConfigurationIdentity(provider, env),
    owner_token: "owner-current-build",
    active_session_count: 0,
    active_operation_count: 0,
  };
}

function unavailable(code = "ENOENT") {
  const error = new Error(`runtime unavailable: ${code}`);
  error.code = code;
  return error;
}

test("requestRuntime forwards an explicit capture header over the Unix socket", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-runtime-header-"));
  const socketPath = path.join(root, "runtime.sock");
  let observedHeader = null;
  const server = http.createServer((request, response) => {
    observedHeader = request.headers["x-browsey-capture-id"];
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":true}\n');
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });

    const result = await requestRuntime({
      socket_path: socketPath,
      method: "POST",
      path: "/sessions",
      headers: { "x-browsey-capture-id": CAPTURE_ID },
      body: {},
    });

    assert.equal(result.ok, true);
    assert.equal(observedHeader, CAPTURE_ID);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("requestRuntime abort destroys a slow caller request", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-runtime-abort-"));
  const socketPath = path.join(root, "runtime.sock");
  let requestClosed = false;
  let markRequestStarted;
  const requestStarted = new Promise((resolve) => { markRequestStarted = resolve; });
  const server = http.createServer((request) => {
    markRequestStarted();
    request.once("close", () => { requestClosed = true; });
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    const controller = new AbortController();
    const pending = requestRuntime({
      socket_path: socketPath,
      method: "POST",
      path: "/sessions",
      body: {},
    }, { signal: controller.signal, timeout_ms: 1_000 });

    await requestStarted;
    controller.abort();
    await assert.rejects(pending, (error) => error?.code === "ABORT_ERR");
    for (let count = 0; count < 20 && !requestClosed; count += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requestClosed, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("route writes clean temporary files after persistence failure", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-route-write-failure-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  try {
    await mkdir(path.join(paths.sessions_dir, "bsn_collision.json"), { recursive: true });
    await assert.rejects(
      writeSessionRoute("bsn_collision", {
        provider: "local",
        socket_path: paths.socket_path,
      }, { env }),
    );
    assert.deepEqual(
      (await readdir(paths.sessions_dir)).filter((name) => name.startsWith(".bsn_collision")),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("route persistence causes are normalized without retaining private paths", () => {
  const cause = new Error("ENOSPC at /private/runtime/path");
  cause.code = "ENOSPC";
  const error = createRoutePersistenceError(cause);

  assert.equal(error.code, "route_persistence_failed");
  assert.equal(error.cause_code, "ENOSPC");
  assert.match(error.public_message, /no free space/i);
  assert.doesNotMatch(JSON.stringify(error), /private\/runtime/);
});

test("routing records are private, bounded, and contain no provider handle", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-routes-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  try {
    const paths = runtimePaths("local", env);
    await writeSessionRoute("bsn_safe", {
      provider: "local",
      socket_path: paths.socket_path,
      cdp_url: "wss://must-not-persist",
    }, { env });

    const route = await readSessionRoute("bsn_safe", { env });
    assert.deepEqual(Object.keys(route).sort(), [
      "created_at",
      "provider",
      "session_id",
      "socket_path",
    ]);
    const routePath = path.join(paths.sessions_dir, "bsn_safe.json");
    assert.equal((await stat(routePath)).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(routePath, "utf8"), /must-not-persist|cdp/i);

    const listed = await listSessionRoutes({
      env,
      requestRuntime: async () => { throw unavailable(); },
    });
    assert.equal(listed[0].runtime, "stale_runtime");
    assert.equal(Object.hasOwn(listed[0], "socket_path"), false);

    await removeSessionRoute("bsn_safe", { env });
    assert.equal(await readSessionRoute("bsn_safe", { env }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session listing reconciles expired and corrupt route records", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-route-reconcile-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  try {
    await writeSessionRoute("bsn_live", {
      provider: "local",
      socket_path: paths.socket_path,
    }, { env });
    await writeSessionRoute("bsn_gone", {
      provider: "local",
      socket_path: paths.socket_path,
    }, { env });
    await writeFile(path.join(paths.sessions_dir, "bsn_corrupt.json"), "not json\n", { mode: 0o600 });

    const listed = await listSessionRoutes({
      env,
      requestRuntime: async (request) => {
        if (request.path === "/health") return healthy();
        if (request.path === "/sessions") {
          return { ok: true, sessions: [{ session_id: "bsn_live" }] };
        }
        throw new Error(`unexpected route ${request.path}`);
      },
    });

    assert.deepEqual(listed.map(({ session_id, runtime }) => ({ session_id, runtime })), [
      { session_id: "bsn_corrupt", runtime: "invalid_record" },
      { session_id: "bsn_gone", runtime: "session_expired" },
      { session_id: "bsn_live", runtime: "tracked" },
    ]);
    assert.equal(await readSessionRoute("bsn_gone", { env }), null);
    assert.notEqual(await readSessionRoute("bsn_live", { env }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session listing distinguishes an unresponsive runtime from a missing one", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-route-unresponsive-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  try {
    await writeSessionRoute("bsn_wait", {
      provider: "local",
      socket_path: paths.socket_path,
    }, { env });
    const listed = await listSessionRoutes({
      env,
      requestRuntime: async () => { throw unavailable("ETIMEDOUT"); },
    });
    assert.equal(listed[0].runtime, "unresponsive_runtime");
    assert.notEqual(await readSessionRoute("bsn_wait", { env }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("BROWSEY_HOME must be absolute so runtime identity is cwd-independent", () => {
  assert.throws(
    () => runtimePaths("local", { ...process.env, BROWSEY_HOME: "relative/runtime" }),
    /BROWSEY_HOME.*absolute/i,
  );
});

test("concurrent cold starts elect one runtime owner", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-election-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  let ready = false;
  let launches = 0;
  const requestRuntime = async () => {
    if (!ready) throw unavailable();
    return healthy();
  };
  const spawnRuntime = async () => {
    launches += 1;
    ready = true;
  };
  try {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => ensureRuntime("local", {
        env,
        requestRuntime,
        spawnRuntime,
        start_timeout_ms: 2_000,
      })),
    );
    assert.equal(launches, 1);
    assert.equal(new Set(results.map((result) => result.socket_path)).size, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("separate processes elect one owner for a real Unix-socket runtime", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-process-election-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const helperPath = path.join(root, "runtime-helper.mjs");
  const workerPath = path.join(root, "runtime-worker.mjs");
  const launchLogPath = path.join(root, "launches.log");
  const transportUrl = new URL("../../src/cli/runtime-transport.mjs", import.meta.url).href;

  await writeFile(helperPath, `
import { appendFileSync } from "node:fs";
import http from "node:http";

const [socketPath, launchLogPath, provider, version, buildIdentity, configurationIdentity] = process.argv.slice(2);
appendFileSync(launchLogPath, \`${"${process.pid}"}\\n\`);
const server = http.createServer((request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ ok: true, version, provider, build_identity: buildIdentity, configuration_identity: configurationIdentity }));
  if (request.url === "/shutdown") setImmediate(shutdown);
});
function shutdown() {
  server.close(() => process.exit(0));
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
server.listen(socketPath);
`);
  await writeFile(workerPath, `
import { spawn } from "node:child_process";
import { ensureRuntime } from ${JSON.stringify(transportUrl)};

const result = await ensureRuntime("local", {
  env: process.env,
  version: process.env.BROWSEY_EXPECTED_VERSION,
  start_timeout_ms: 5_000,
  spawnRuntime: async ({ provider, paths }) => {
    const child = spawn(process.execPath, [
      process.env.BROWSEY_TEST_RUNTIME_HELPER,
      paths.socket_path,
      process.env.BROWSEY_TEST_LAUNCH_LOG,
      provider,
      process.env.BROWSEY_EXPECTED_VERSION,
      process.env.BROWSEY_EXPECTED_BUILD,
      process.env.BROWSEY_EXPECTED_CONFIGURATION,
    ], { detached: true, stdio: "ignore" });
    child.unref();
  },
});
process.stdout.write(JSON.stringify(result));
`);

  const childEnv = {
    ...env,
    BROWSEY_EXPECTED_VERSION: browseyVersion(),
    BROWSEY_EXPECTED_BUILD: RUNTIME_BUILD_IDENTITY,
    BROWSEY_EXPECTED_CONFIGURATION: runtimeConfigurationIdentity("local", env),
    BROWSEY_TEST_RUNTIME_HELPER: helperPath,
    BROWSEY_TEST_LAUNCH_LOG: launchLogPath,
  };
  try {
    const workers = await Promise.all(
      Array.from({ length: 8 }, () => execFileAsync(process.execPath, [workerPath], {
        env: childEnv,
        timeout: 10_000,
      })),
    );
    const results = workers.map(({ stdout }) => JSON.parse(stdout));
    assert.equal(new Set(results.map((result) => result.socket_path)).size, 1);
    assert.equal(results[0].socket_path, paths.socket_path);

    const launches = (await readFile(launchLogPath, "utf8")).trim().split("\n");
    assert.equal(launches.length, 1);
    assert.match(launches[0], /^\d+$/);
    assert.equal((await stat(paths.socket_path)).isSocket(), true);

    await requestRuntime({ socket_path: paths.socket_path, path: "/shutdown" });
  } finally {
    try {
      const pids = (await readFile(launchLogPath, "utf8")).trim().split("\n");
      for (const pid of pids) {
        if (/^\d+$/.test(pid)) {
          try { process.kill(Number(pid), "SIGTERM"); } catch {}
        }
      }
    } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("a dead startup owner does not permanently wedge the runtime", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-dead-lock-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  let ready = false;
  try {
    await writeFile(paths.lock_path, "99999999\n", { recursive: true }).catch(async () => {
      // ensureRuntime creates the run directory; seed once, then retry below.
      await ensureRuntime("local", {
        env,
        requestRuntime: async () => healthy(),
        spawnRuntime: async () => {},
      });
      await writeFile(paths.lock_path, "99999999\n");
    });
    const result = await ensureRuntime("local", {
      env,
      requestRuntime: async () => {
        if (!ready) throw unavailable();
        return healthy();
      },
      spawnRuntime: async () => { ready = true; },
      start_timeout_ms: 2_000,
      lock_fresh_ms: 1,
    });
    assert.equal(result.socket_path, paths.socket_path);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const contents of ["", "not-json\n"]) {
  test(`a stale malformed startup lock (${JSON.stringify(contents)}) is quarantined and retried`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "browsey-malformed-lock-"));
    const env = { ...process.env, BROWSEY_HOME: root };
    const paths = runtimePaths("local", env);
    let ready = false;
    let launches = 0;
    try {
      await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
      await writeFile(paths.lock_path, contents, { mode: 0o600 });
      const old = new Date(Date.now() - 60_000);
      await utimes(paths.lock_path, old, old);

      const result = await ensureRuntime("local", {
        env,
        requestRuntime: async () => {
          if (!ready) throw unavailable();
          return healthy();
        },
        spawnRuntime: async () => {
          launches += 1;
          ready = true;
        },
        start_timeout_ms: 100,
        lock_fresh_ms: 10,
      });

      assert.equal(result.socket_path, paths.socket_path);
      assert.equal(launches, 1);
      await assert.rejects(readFile(paths.lock_path), { code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a stale dead cleanup handoff marker does not permanently wedge startup", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-stale-cleanup-lock-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const cleanupLockPath = `${paths.lock_path}.cleanup`;
  let ready = false;
  let launches = 0;
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    await writeFile(cleanupLockPath, `${JSON.stringify({
      schema_version: 1,
      pid: 99999999,
      token: "stale-cleanup-token",
      purpose: "runtime_cleanup",
      runtime_owner_token: "stale-runtime-owner",
      created_at: new Date(Date.now() - 60_000).toISOString(),
    })}\n`, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    await utimes(cleanupLockPath, old, old);

    const result = await ensureRuntime("local", {
      env,
      requestRuntime: async () => {
        if (!ready) throw unavailable();
        return healthy();
      },
      spawnRuntime: async () => {
        launches += 1;
        ready = true;
      },
      is_process_alive: () => false,
      lock_fresh_ms: 1,
      start_timeout_ms: 100,
    });

    assert.equal(result.socket_path, paths.socket_path);
    assert.equal(launches, 1);
    await assert.rejects(readFile(cleanupLockPath), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a timed-out but live runtime is never unlinked or replaced", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-slow-runtime-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
  const server = http.createServer((_request, response) => {
    setTimeout(() => {
      if (response.destroyed) return;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(healthy()));
    }, 120);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.socket_path, resolve);
  });
  const original = await stat(paths.socket_path);
  let launches = 0;
  try {
    await assert.rejects(
      ensureRuntime("local", {
        env,
        spawnRuntime: async () => { launches += 1; },
        probe_timeout_ms: 20,
        start_timeout_ms: 60,
      }),
      /unresponsive|timed out/i,
    );
    assert.equal(launches, 0);
    assert.equal((await stat(paths.socket_path)).ino, original.ino);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("a responsive runtime with the wrong provider fails closed without replacement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-wrong-provider-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(healthy("steel")));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.socket_path, resolve);
  });
  const original = await stat(paths.socket_path);
  let launches = 0;
  try {
    await assert.rejects(
      ensureRuntime("local", {
        env,
        spawnRuntime: async () => { launches += 1; },
        start_timeout_ms: 100,
      }),
      /provider.*mismatch|stale runtime/i,
    );
    assert.equal(launches, 0);
    assert.equal((await stat(paths.socket_path)).ino, original.ino);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("an old-version runtime without validated PID ownership fails closed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-unowned-version-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(healthy("local", "0.0.0-stale")));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.socket_path, resolve);
  });
  const original = await stat(paths.socket_path);
  let signals = 0;
  let launches = 0;
  try {
    await assert.rejects(
      ensureRuntime("local", {
        env,
        signal_process: () => { signals += 1; },
        spawnRuntime: async () => { launches += 1; },
        start_timeout_ms: 100,
      }),
      /owner record|owner identity/i,
    );
    assert.equal(signals, 0);
    assert.equal(launches, 0);
    assert.equal((await stat(paths.socket_path)).ino, original.ino);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

for (const [description, staleIdentity] of [
  ["same-version runtime from another build", { build_identity: "sha256:old-build" }],
  ["old-version runtime", { version: "0.1.0", build_identity: "sha256:old-version-build" }],
]) {
  test(`an idle ${description} is validated, signaled, and replaced`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "browsey-runtime-replace-"));
    const env = { ...process.env, BROWSEY_HOME: root };
    const paths = runtimePaths("local", env);
    const oldOwnerToken = "owner-old-runtime";
    const oldPid = 4242;
    let oldRunning = true;
    let replacementReady = false;
    const signals = [];
    try {
      await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
      await writeFile(paths.pid_path, `${JSON.stringify({
        schema_version: 1,
        pid: oldPid,
        owner_token: oldOwnerToken,
      })}\n`, { mode: 0o600 });

      const result = await ensureRuntime("local", {
        env,
        requestRuntime: async () => {
          if (replacementReady) return healthy();
          if (!oldRunning) throw unavailable("ECONNREFUSED");
          return {
            ...healthy(),
            ...staleIdentity,
            owner_token: oldOwnerToken,
          };
        },
        is_process_alive: (pid) => pid === oldPid && oldRunning,
        get_process_identity: (pid) => pid === oldPid && oldRunning
          ? "process-old-runtime"
          : null,
        signal_process: (pid, signal) => {
          signals.push({ pid, signal });
          oldRunning = false;
        },
        spawnRuntime: async () => { replacementReady = true; },
        start_timeout_ms: 500,
        delay: async () => {},
      });

      assert.equal(result.socket_path, paths.socket_path);
      assert.deepEqual(signals, [{ pid: oldPid, signal: "SIGTERM" }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a stale runtime socket disappearing does not permit replacement before the validated process exits", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-runtime-process-exit-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const oldOwnerToken = "owner-old-runtime";
  const oldPid = 4242;
  let oldServing = true;
  let oldAlive = true;
  let replacementReady = false;
  let launches = 0;
  let releaseExitDelay;
  let observeAbsent;
  const exitDelay = new Promise((resolve) => { releaseExitDelay = resolve; });
  const absentObserved = new Promise((resolve) => { observeAbsent = resolve; });
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.pid_path, `${JSON.stringify({
      schema_version: 1,
      pid: oldPid,
      owner_token: oldOwnerToken,
    })}\n`, { mode: 0o600 });

    const ensuring = ensureRuntime("local", {
      env,
      requestRuntime: async () => {
        if (replacementReady) return healthy();
        if (!oldServing) {
          observeAbsent();
          throw unavailable("ECONNREFUSED");
        }
        return {
          ...healthy(),
          build_identity: "sha256:old-build",
          owner_token: oldOwnerToken,
        };
      },
      is_process_alive: (pid) => pid === oldPid && oldAlive,
      get_process_identity: (pid) => pid === oldPid && oldAlive
        ? "process-old-runtime"
        : null,
      signal_process: () => { oldServing = false; },
      spawnRuntime: async () => {
        launches += 1;
        replacementReady = true;
      },
      delay: async () => {
        if (oldAlive) await exitDelay;
      },
      start_timeout_ms: 500,
    });

    await absentObserved;
    assert.equal(launches, 0);
    oldAlive = false;
    releaseExitDelay();
    const result = await ensuring;

    assert.equal(result.socket_path, paths.socket_path);
    assert.equal(launches, 1);
  } finally {
    releaseExitDelay();
    await rm(root, { recursive: true, force: true });
  }
});

test("a reused stale runtime PID fails closed without launching a replacement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-runtime-pid-reuse-"));
  const env = { ...process.env, BROWSEY_HOME: root };
  const paths = runtimePaths("local", env);
  const oldOwnerToken = "owner-old-runtime";
  const oldPid = 4242;
  let oldServing = true;
  let processIdentity = "process-old-runtime";
  let launches = 0;
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.pid_path, `${JSON.stringify({
      schema_version: 1,
      pid: oldPid,
      owner_token: oldOwnerToken,
    })}\n`, { mode: 0o600 });

    await assert.rejects(
      ensureRuntime("local", {
        env,
        requestRuntime: async () => {
          if (!oldServing) throw unavailable("ECONNREFUSED");
          return {
            ...healthy(),
            build_identity: "sha256:old-build",
            owner_token: oldOwnerToken,
          };
        },
        is_process_alive: (pid) => pid === oldPid,
        get_process_identity: (pid) => pid === oldPid ? processIdentity : null,
        signal_process: () => {
          oldServing = false;
          processIdentity = "process-reused-pid";
        },
        spawnRuntime: async () => { launches += 1; },
        delay: async () => {},
        start_timeout_ms: 100,
      }),
      /PID.*reused|changed identity/i,
    );
    assert.equal(launches, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed local start is recovered on the next attempt after explicit browser configuration changes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-runtime-local-config-"));
  const originalEnv = { ...process.env, BROWSEY_HOME: root };
  delete originalEnv.AGENT_BROWSER_EXECUTABLE_PATH;
  delete originalEnv.PLAYWRIGHT_BROWSERS_PATH;
  const configuredEnv = {
    ...originalEnv,
    AGENT_BROWSER_EXECUTABLE_PATH: "/configured/browser-for-retry",
  };
  const oldPid = 4242;
  let runtimeRunning = false;
  let runtimeOwnerToken = null;
  let runtimeConfiguration = null;
  let runtimeHasExplicitBrowser = false;
  let launches = 0;
  let signals = 0;
  const request = async ({ path: requestPath }) => {
    if (!runtimeRunning) throw unavailable("ECONNREFUSED");
    if (requestPath === "/sessions") {
      return runtimeHasExplicitBrowser
        ? { ok: true, session_id: "bsn_recovered" }
        : { ok: false, label: "provider_failed", error: { message: "browser unavailable" } };
    }
    return {
      ...healthy(),
      configuration_identity: runtimeConfiguration,
      owner_token: runtimeOwnerToken,
    };
  };
  const spawnRuntime = async ({ env, owner_token: ownerToken, paths }) => {
    launches += 1;
    runtimeRunning = true;
    runtimeOwnerToken = ownerToken;
    runtimeConfiguration = runtimeConfigurationIdentity("local", env);
    runtimeHasExplicitBrowser = Boolean(env.AGENT_BROWSER_EXECUTABLE_PATH);
    await writeFile(paths.pid_path, `${JSON.stringify({
      schema_version: 1,
      pid: oldPid,
      owner_token: ownerToken,
    })}\n`, { mode: 0o600 });
  };

  try {
    const firstRuntime = await ensureRuntime("local", {
      env: originalEnv,
      requestRuntime: request,
      spawnRuntime,
      start_timeout_ms: 100,
      delay: async () => {},
    });
    const failed = await request({ socket_path: firstRuntime.socket_path, method: "POST", path: "/sessions" });
    assert.equal(failed.ok, false);
    assert.equal(launches, 1);

    const recoveredRuntime = await ensureRuntime("local", {
      env: configuredEnv,
      requestRuntime: request,
      spawnRuntime,
      is_process_alive: (pid) => pid === oldPid && runtimeRunning,
      get_process_identity: (pid) => pid === oldPid && runtimeRunning
        ? "process-local-runtime"
        : null,
      signal_process: () => {
        signals += 1;
        runtimeRunning = false;
      },
      start_timeout_ms: 100,
      delay: async () => {},
    });
    const recovered = await request({
      socket_path: recoveredRuntime.socket_path,
      method: "POST",
      path: "/sessions",
    });

    assert.equal(recovered.ok, true);
    assert.equal(launches, 2);
    assert.equal(signals, 1, "the retry automatically replaces the idle stale-config daemon");
    assert.notEqual(
      runtimeConfigurationIdentity("local", originalEnv),
      runtimeConfigurationIdentity("local", configuredEnv),
    );
    assert.doesNotMatch(runtimeConfiguration, /configured|browser-for-retry/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session lease policy participates in runtime configuration identity", () => {
  const baseline = {
    BROWSEY_SESSION_IDLE_MS: "300000",
    BROWSEY_SESSION_HARD_MS: "1800000",
    BROWSEY_SESSION_MAX_IDLE_MS: "86400000",
    BROWSEY_SESSION_MAX_HARD_MS: "604800000",
  };
  for (const [field, value] of [
    ["BROWSEY_SESSION_IDLE_MS", "600000"],
    ["BROWSEY_SESSION_HARD_MS", "3600000"],
    ["BROWSEY_SESSION_MAX_IDLE_MS", "43200000"],
    ["BROWSEY_SESSION_MAX_HARD_MS", "302400000"],
  ]) {
    assert.notEqual(
      runtimeConfigurationIdentity("local", baseline),
      runtimeConfigurationIdentity("local", { ...baseline, [field]: value }),
      field,
    );
  }
});

test("an idle Steel runtime is replaced when its key or provider options change without exposing them", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-runtime-steel-config-"));
  const oldEnv = {
    ...process.env,
    BROWSEY_HOME: root,
    STEEL_API_KEY: "steel-secret-old-value",
    STEEL_USE_PROXY: "0",
    STEEL_SOLVE_CAPTCHA: "false",
  };
  const newEnv = {
    ...oldEnv,
    STEEL_API_KEY: "steel-secret-new-value",
    STEEL_USE_PROXY: "true",
    STEEL_SOLVE_CAPTCHA: "1",
  };
  const paths = runtimePaths("steel", newEnv);
  const oldOwnerToken = "owner-old-steel-runtime";
  const oldPid = 4242;
  let oldRunning = true;
  let replacementReady = false;
  let launches = 0;
  const oldIdentity = runtimeConfigurationIdentity("steel", oldEnv);
  const newIdentity = runtimeConfigurationIdentity("steel", newEnv);
  try {
    await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.pid_path, `${JSON.stringify({
      schema_version: 1,
      pid: oldPid,
      owner_token: oldOwnerToken,
    })}\n`, { mode: 0o600 });

    const result = await ensureRuntime("steel", {
      env: newEnv,
      requestRuntime: async () => {
        if (replacementReady) return healthy("steel", browseyVersion(), newEnv);
        if (!oldRunning) throw unavailable("ECONNREFUSED");
        return {
          ...healthy("steel", browseyVersion(), oldEnv),
          owner_token: oldOwnerToken,
        };
      },
      is_process_alive: (pid) => pid === oldPid && oldRunning,
      get_process_identity: (pid) => pid === oldPid && oldRunning
        ? "process-old-steel-runtime"
        : null,
      signal_process: () => { oldRunning = false; },
      spawnRuntime: async () => {
        launches += 1;
        replacementReady = true;
      },
      start_timeout_ms: 100,
      delay: async () => {},
    });

    assert.notEqual(oldIdentity, newIdentity);
    assert.match(oldIdentity, /^sha256:[a-f0-9]{64}$/);
    assert.match(newIdentity, /^sha256:[a-f0-9]{64}$/);
    assert.doesNotMatch(`${oldIdentity}${newIdentity}${JSON.stringify(result)}`, /steel-secret|USE_PROXY|SOLVE_CAPTCHA/);
    assert.equal(launches, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime configuration fingerprints are provider-scoped and normalize boolean semantics", () => {
  const baseline = {
    AGENT_BROWSER_EXECUTABLE_PATH: "/local/chrome",
    PLAYWRIGHT_BROWSERS_PATH: "/local/playwright",
    STEEL_API_KEY: "steel-key",
    STEEL_USE_PROXY: "1",
    STEEL_SOLVE_CAPTCHA: "false",
  };
  assert.equal(
    runtimeConfigurationIdentity("local", baseline),
    runtimeConfigurationIdentity("local", { ...baseline, STEEL_API_KEY: "rotated-steel-key" }),
  );
  assert.equal(
    runtimeConfigurationIdentity("steel", baseline),
    runtimeConfigurationIdentity("steel", {
      ...baseline,
      AGENT_BROWSER_EXECUTABLE_PATH: "/different/local/chrome",
      STEEL_USE_PROXY: "true",
    }),
  );
});

for (const [title, healthPatch, pidToken, ownerAlive, staleIdentity] of [
  ["a build mismatch with active sessions", { active_session_count: 1 }, "owner-old-build", true, { build_identity: "sha256:old-build" }],
  ["a build mismatch with an active operation", { active_operation_count: 1 }, "owner-old-build", true, { build_identity: "sha256:old-build" }],
  ["a build mismatch with an owner-token mismatch", {}, "replacement-owner", true, { build_identity: "sha256:old-build" }],
  ["a build mismatch with a dead owner PID", {}, "owner-old-build", false, { build_identity: "sha256:old-build" }],
  ["an active old-version runtime", { active_session_count: 1 }, "owner-old-build", true, { version: "0.1.0", build_identity: "sha256:old-version-build" }],
  ["an active old-configuration runtime", { active_session_count: 1 }, "owner-old-build", true, { configuration_identity: "sha256:old-configuration" }],
]) {
  test(`${title} is never signaled or replaced`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "browsey-build-refuse-"));
    const env = { ...process.env, BROWSEY_HOME: root };
    const paths = runtimePaths("local", env);
    let signals = 0;
    let launches = 0;
    try {
      await mkdir(paths.run_dir, { recursive: true, mode: 0o700 });
      await writeFile(paths.pid_path, `${JSON.stringify({
        schema_version: 1,
        pid: 4242,
        owner_token: pidToken,
      })}\n`, { mode: 0o600 });
      await assert.rejects(
        ensureRuntime("local", {
          env,
          requestRuntime: async () => ({
            ...healthy(),
            ...staleIdentity,
            owner_token: "owner-old-build",
            ...healthPatch,
          }),
          is_process_alive: () => ownerAlive,
          signal_process: () => { signals += 1; },
          spawnRuntime: async () => { launches += 1; },
          start_timeout_ms: 100,
        }),
        /build|version|owner|active|session/i,
      );
      assert.equal(signals, 0);
      assert.equal(launches, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("unsupported macOS ps flags never report a running owner as missing", async () => {
  const run = (diagnostic) => (_command, args, _options, callback) => {
    assert.ok(args.includes("-ww"));
    callback({ code: 1 }, "", diagnostic);
  };
  await assert.rejects(psProcessIdentity(10, run("illegal option -w")), { code: "runtime_identity_unavailable" });
  assert.equal(await psProcessIdentity(10, run("")), null);
});

test("an oversized runtime path cannot reach a different socket", async () => {
  await assert.rejects(ensureRuntime("local", { env: { BROWSEY_HOME: "/" + "é".repeat(60) } }), /socket path is too long/);
});
