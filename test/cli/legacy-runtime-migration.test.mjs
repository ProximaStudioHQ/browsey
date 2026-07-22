import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { migrateLegacyRuntimes } from "../../scripts/migrate-legacy-runtime.mjs";

const HOME = "/safe/user/.browsey";
const INSTALLED_ROOT = "/safe/user/.claude/tools/browsey";
const NODE_PATH = "/safe/node";
const UID = 1000;
const VERSION = "0.1.0";

function missing() {
  const error = new Error("missing");
  error.code = "ENOENT";
  throw error;
}

function expectedArgv(provider) {
  const run = path.join(HOME, "run");
  return [
    NODE_PATH,
    path.join(INSTALLED_ROOT, "src", "cli", "runtime-daemon.mjs"),
    "--provider", provider,
    "--socket", path.join(run, `${provider}.sock`),
    "--pid-file", path.join(run, `${provider}.pid`),
  ];
}

function createHarness(providerPatches = { local: {} }) {
  const states = new Map();
  let nextPid = 4100;
  for (const [provider, patch] of Object.entries(providerPatches)) {
    states.set(provider, {
      pid: nextPid++,
      pidRaw: null,
      pidMode: 0o100600,
      pidUid: UID,
      socketUid: UID,
      health: { ok: true, version: VERSION, provider },
      sessions: { ok: true, sessions: [] },
      argv: expectedArgv(provider),
      processUid: UID,
      startIdentity: `start-${provider}`,
      confirmStartIdentity: null,
      exited: false,
      socketPresent: true,
      ...patch,
    });
  }
  for (const state of states.values()) {
    if (state.pidRaw === null) state.pidRaw = `${state.pid}\n`;
  }

  const signals = [];
  const inspections = new Map();
  let clock = 0;
  const runDir = path.join(HOME, "run");
  const providerFor = (value, suffix) => {
    const name = path.basename(value);
    return name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
  };

  const options = {
    browsey_home: HOME,
    installed_root: INSTALLED_ROOT,
    providers: [...states.keys()],
    uid: UID,
    node_path: NODE_PATH,
    timeout_ms: 200,
    canonicalPath: async (value) => value,
    now: () => clock,
    delay: async (ms) => { clock += ms; },
    statPath: async (value) => {
      if (value === runDir) {
        return { uid: UID, mode: 0o40700, isDirectory: () => true };
      }
      const pidProvider = providerFor(value, ".pid");
      if (pidProvider) {
        const state = states.get(pidProvider);
        if (!state) return missing();
        return {
          uid: state.pidUid,
          mode: state.pidMode,
          ino: state.pid + 10,
          isFile: () => true,
        };
      }
      const socketProvider = providerFor(value, ".sock");
      if (socketProvider) {
        const state = states.get(socketProvider);
        if (!state || !state.socketPresent) return missing();
        return {
          uid: state.socketUid,
          mode: 0o140600,
          ino: state.pid + 20,
          isSocket: () => true,
        };
      }
      return missing();
    },
    readPath: async (value) => {
      if (value === path.join(INSTALLED_ROOT, "package.json")) {
        return JSON.stringify({ version: VERSION });
      }
      const provider = providerFor(value, ".pid");
      if (provider && states.has(provider)) return states.get(provider).pidRaw;
      return missing();
    },
    requestJson: async (socketPath, requestPath) => {
      const provider = providerFor(socketPath, ".sock");
      const state = states.get(provider);
      if (requestPath === "/health") return state.health;
      if (requestPath === "/sessions") return state.sessions;
      throw new Error(`unexpected request: ${requestPath}`);
    },
    inspectProcess: async (pid) => {
      const state = [...states.values()].find((entry) => entry.pid === pid);
      if (!state || state.exited) return null;
      const count = inspections.get(pid) ?? 0;
      inspections.set(pid, count + 1);
      return {
        pid,
        uid: state.processUid,
        executable: state.argv[0],
        argv: state.argv,
        start_identity:
          count > 0 && state.confirmStartIdentity
            ? state.confirmStartIdentity
            : state.startIdentity,
      };
    },
    signalProcess: (pid, signal) => {
      signals.push({ pid, signal });
      const state = [...states.values()].find((entry) => entry.pid === pid);
      state.exited = true;
      state.socketPresent = false;
    },
  };

  return { options, signals, states };
}

test("idle legacy local and steel runtimes migrate using the installed package version", async () => {
  const harness = createHarness({ local: {}, steel: {} });

  const result = await migrateLegacyRuntimes(harness.options);

  assert.deepEqual(result, {
    ok: true,
    migrated: ["local", "steel"],
    preserved_modern: [],
  });
  assert.deepEqual(
    harness.signals.map((entry) => entry.signal),
    ["SIGTERM", "SIGTERM"],
  );
});

test("in-place migration safely accepts an older legacy health version", async () => {
  const harness = createHarness({
    local: { health: { ok: true, version: "0.0.9", provider: "local" } },
  });
  harness.options.allow_version_mismatch = true;

  const result = await migrateLegacyRuntimes(harness.options);

  assert.deepEqual(result.migrated, ["local"]);
  assert.deepEqual(harness.signals, [{ pid: 4100, signal: "SIGTERM" }]);
});

for (const [name, patch, message] of [
  ["active sessions", { sessions: { ok: true, sessions: [{ session_id: "bsn_live" }] } }, /active sessions/],
  ["health provider mismatch", { health: { ok: true, version: VERSION, provider: "steel" } }, /health does not match/],
  ["health version mismatch", { health: { ok: true, version: "9.9.9", provider: "local" } }, /health does not match/],
  ["runtime daemon path mismatch", { argv: [NODE_PATH, "/tmp/not-browsey.mjs"] }, /argv does not exactly match/],
  ["runtime provider argv mismatch", {
    argv: expectedArgv("local").map((value, index) => index === 3 ? "steel" : value),
  }, /argv does not exactly match/],
  ["runtime socket argv mismatch", {
    argv: expectedArgv("local").map((value, index) => index === 5 ? "/tmp/not-browsey.sock" : value),
  }, /argv does not exactly match/],
  ["runtime PID argv mismatch", {
    argv: expectedArgv("local").map((value, index) => index === 7 ? "/tmp/not-browsey.pid" : value),
  }, /argv does not exactly match/],
  ["OS user mismatch", { processUid: UID + 1 }, /different OS user/],
  ["PID file owner mismatch", { pidUid: UID + 1 }, /PID record is not private and owned/],
  ["socket owner mismatch", { socketUid: UID + 1 }, /not an owned Unix socket/],
  ["non-private PID record", { pidMode: 0o100644 }, /PID record is not private/],
  ["non-numeric legacy PID", { pidRaw: "not-a-pid\n" }, /neither valid legacy nor modern/],
  ["modern health identity", {
    health: {
      ok: true,
      version: VERSION,
      provider: "local",
      owner_token: "modern-owner-token",
      build_identity: "sha256:modern",
    },
  }, /modern ownership/],
]) {
  test(`${name} fails closed without signaling`, async () => {
    const harness = createHarness({ local: patch });

    await assert.rejects(migrateLegacyRuntimes(harness.options), message);

    assert.deepEqual(harness.signals, []);
  });
}

test("a coherent modern structured owner is preserved without signaling", async () => {
  const harness = createHarness({
    local: {
      pidRaw: `${JSON.stringify({
        schema_version: 1,
        pid: 4100,
        owner_token: "modern-owner-token",
      })}\n`,
      health: {
        ok: true,
        version: "0.0.9",
        provider: "local",
        owner_token: "modern-owner-token",
        build_identity: "sha256:old-modern-build",
      },
    },
  });

  const result = await migrateLegacyRuntimes(harness.options);

  assert.deepEqual(result, { ok: true, migrated: [], preserved_modern: ["local"] });
  assert.deepEqual(harness.signals, []);
});

test("a modern PID record paired with legacy health fails closed", async () => {
  const harness = createHarness({
    local: {
      pidRaw: `${JSON.stringify({
        schema_version: 1,
        pid: 4100,
        owner_token: "modern-owner-token",
      })}\n`,
    },
  });

  await assert.rejects(
    migrateLegacyRuntimes(harness.options),
    /modern owner record does not match responsive runtime health/,
  );

  assert.deepEqual(harness.signals, []);
});

test("a modern PID owner-token mismatch fails closed", async () => {
  const harness = createHarness({
    local: {
      pidRaw: `${JSON.stringify({
        schema_version: 1,
        pid: 4100,
        owner_token: "modern-owner-token",
      })}\n`,
      health: {
        ok: true,
        version: VERSION,
        provider: "local",
        owner_token: "different-owner-token",
        build_identity: "sha256:modern",
      },
    },
  });

  await assert.rejects(
    migrateLegacyRuntimes(harness.options),
    /modern owner record does not match responsive runtime health/,
  );

  assert.deepEqual(harness.signals, []);
});

test("OS process identity change during immediate revalidation fails closed", async () => {
  const harness = createHarness({ local: { confirmStartIdentity: "replacement-process" } });

  await assert.rejects(
    migrateLegacyRuntimes(harness.options),
    /identity changed before migration/,
  );

  assert.deepEqual(harness.signals, []);
});
