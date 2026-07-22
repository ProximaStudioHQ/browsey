#!/usr/bin/env node

import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const PROVIDERS = ["local", "steel"];
const DEFAULT_TIMEOUT_MS = 10_000;

export async function migrateLegacyRuntimes(options = {}) {
  const browseyHome = requiredAbsolutePath(options.browsey_home, "browsey_home");
  const installedRoot = requiredAbsolutePath(options.installed_root, "installed_root");
  const providers = options.providers ?? PROVIDERS;
  const uid = options.uid ?? process.getuid?.();
  if (!Number.isInteger(uid) || uid < 0) {
    throw new Error("Legacy runtime migration requires the current OS user identity.");
  }

  const deps = {
    statPath: options.statPath ?? lstat,
    readPath: options.readPath ?? ((value) => readFile(value, "utf8")),
    requestJson: options.requestJson ?? requestUnixJson,
    inspectProcess: options.inspectProcess ?? inspectOsProcess,
    signalProcess: options.signalProcess ?? ((pid, signal) => process.kill(pid, signal)),
    canonicalPath: options.canonicalPath ?? realpath,
    now: options.now ?? Date.now,
    delay: options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
  const context = {
    browseyHome,
    installedRoot,
    uid,
    nodePath: options.node_path ?? process.execPath,
    timeoutMs: options.timeout_ms ?? DEFAULT_TIMEOUT_MS,
    allowVersionMismatch: options.allow_version_mismatch === true,
    deps,
    installedVersion: undefined,
  };

  const inspected = [];
  for (const provider of providers) {
    if (provider !== "local" && provider !== "steel") {
      throw new Error(`Unsupported Browsey runtime provider: ${provider}`);
    }
    inspected.push(await inspectProvider(provider, context));
  }

  const migrated = [];
  for (const candidate of inspected.filter((entry) => entry.kind === "legacy")) {
    const confirmed = await inspectProvider(candidate.provider, context);
    if (confirmed.kind !== "legacy" || !sameCandidate(candidate, confirmed)) {
      throw new Error(
        `Browsey ${candidate.provider} legacy runtime identity changed before migration; refusing to signal it.`,
      );
    }
    deps.signalProcess(candidate.pid, "SIGTERM");
    await waitForExit(candidate, context);
    migrated.push(candidate.provider);
  }

  return {
    ok: true,
    migrated,
    preserved_modern: inspected
      .filter((entry) => entry.kind === "modern")
      .map((entry) => entry.provider),
  };
}

async function inspectProvider(provider, context) {
  const paths = runtimePaths(context.browseyHome, provider);
  const pidStat = await optionalStat(paths.pidPath, context.deps.statPath);
  const socketStat = await optionalStat(paths.socketPath, context.deps.statPath);
  if (!pidStat && !socketStat) return { kind: "absent", provider };
  if (!pidStat || !socketStat) {
    throw new Error(`Browsey ${provider} legacy runtime paths are incomplete; refusing migration.`);
  }

  const runStat = await optionalStat(paths.runDir, context.deps.statPath);
  assertPrivateOwnedDirectory(runStat, context.uid, paths.runDir);
  assertPrivateOwnedFile(pidStat, context.uid, paths.pidPath);
  if (!socketStat.isSocket?.() || socketStat.uid !== context.uid) {
    throw new Error(`Browsey ${provider} runtime socket is not an owned Unix socket; refusing migration.`);
  }

  const pidRaw = await context.deps.readPath(paths.pidPath);
  const modernRecord = parseModernOwnerRecord(pidRaw);
  if (modernRecord) {
    const health = await context.deps.requestJson(paths.socketPath, "/health");
    if (
      health?.ok !== true ||
      health.provider !== provider ||
      typeof health.owner_token !== "string" ||
      health.owner_token !== modernRecord.owner_token ||
      typeof health.build_identity !== "string" ||
      health.build_identity.length === 0
    ) {
      throw new Error(
        `Browsey ${provider} modern owner record does not match responsive runtime health; refusing migration.`,
      );
    }
    return { kind: "modern", provider };
  }
  const pid = parseLegacyPid(pidRaw, provider);

  const health = await context.deps.requestJson(paths.socketPath, "/health");
  if (hasModernHealthIdentity(health)) {
    throw new Error(
      `Browsey ${provider} runtime publishes modern ownership with a legacy PID record; refusing migration.`,
    );
  }
  const installedVersion = await currentInstalledVersion(context);
  const versionMatches =
    health?.version === installedVersion ||
    (
      context.allowVersionMismatch &&
      typeof health?.version === "string" &&
      health.version.trim() !== ""
    );
  if (
    health?.ok !== true ||
    health.provider !== provider ||
    !versionMatches
  ) {
    throw new Error(`Browsey ${provider} legacy runtime health does not match the installed package.`);
  }

  const sessions = await context.deps.requestJson(paths.socketPath, "/sessions");
  if (sessions?.ok !== true || !Array.isArray(sessions.sessions)) {
    throw new Error(`Browsey ${provider} legacy runtime returned an invalid session registry.`);
  }
  if (sessions.sessions.length !== 0) {
    throw new Error(`Browsey ${provider} legacy runtime has active sessions; refusing migration.`);
  }

  const processIdentity = await context.deps.inspectProcess(pid);
  const expectedArgv = [
    context.nodePath,
    path.join(context.installedRoot, "src", "cli", "runtime-daemon.mjs"),
    "--provider", provider,
    "--socket", paths.socketPath,
    "--pid-file", paths.pidPath,
  ];
  await assertExactLegacyProcess(processIdentity, { pid, uid: context.uid, expectedArgv }, context);

  return {
    kind: "legacy",
    provider,
    pid,
    pidRaw,
    pidInode: pidStat.ino,
    socketInode: socketStat.ino,
    health: JSON.stringify(health),
    processIdentity: JSON.stringify(processIdentity),
    socketPath: paths.socketPath,
  };
}

async function assertExactLegacyProcess(identity, expected, context) {
  if (!identity || identity.pid !== expected.pid) {
    throw new Error("Browsey legacy runtime PID is not alive; refusing migration.");
  }
  if (identity.uid !== expected.uid) {
    throw new Error("Browsey legacy runtime belongs to a different OS user; refusing migration.");
  }
  if (Array.isArray(identity.argv)) {
    if (!sameArray(identity.argv, expected.expectedArgv)) {
      throw new Error("Browsey legacy runtime argv does not exactly match Browsey; refusing migration.");
    }
  } else if (identity.command !== expected.expectedArgv.join(" ")) {
    throw new Error("Browsey legacy runtime command does not exactly match Browsey; refusing migration.");
  }
  const expectedExecutable = await canonicalOrOriginal(expected.expectedArgv[0], context.deps.canonicalPath);
  const observedExecutable = await canonicalOrOriginal(identity.executable, context.deps.canonicalPath);
  if (observedExecutable !== expectedExecutable) {
    throw new Error("Browsey legacy runtime executable does not match Node; refusing migration.");
  }
  if (typeof identity.start_identity !== "string" || identity.start_identity.length === 0) {
    throw new Error("Browsey legacy runtime has no stable OS process identity; refusing migration.");
  }
}

async function waitForExit(candidate, context) {
  const deadline = context.deps.now() + context.timeoutMs;
  while (context.deps.now() < deadline) {
    const processIdentity = await context.deps.inspectProcess(candidate.pid);
    const originalExited =
      !processIdentity || JSON.stringify(processIdentity) !== candidate.processIdentity;
    const socketStat = await optionalStat(candidate.socketPath, context.deps.statPath);
    if (originalExited && !socketStat) return;
    await context.deps.delay(50);
  }
  throw new Error(
    `Browsey ${candidate.provider} legacy runtime did not exit and close its socket before the deadline.`,
  );
}

function sameCandidate(left, right) {
  return (
    left.provider === right.provider &&
    left.pid === right.pid &&
    left.pidRaw === right.pidRaw &&
    left.pidInode === right.pidInode &&
    left.socketInode === right.socketInode &&
    left.health === right.health &&
    left.processIdentity === right.processIdentity
  );
}

async function currentInstalledVersion(context) {
  if (context.installedVersion !== undefined) return context.installedVersion;
  let parsed;
  try {
    parsed = JSON.parse(await context.deps.readPath(path.join(context.installedRoot, "package.json")));
  } catch {
    throw new Error("Cannot verify the package version that owns the legacy Browsey runtime.");
  }
  if (typeof parsed?.version !== "string" || parsed.version.trim() === "") {
    throw new Error("The installed Browsey package has no valid version.");
  }
  context.installedVersion = parsed.version;
  return context.installedVersion;
}

function runtimePaths(browseyHome, provider) {
  const runDir = path.join(browseyHome, "run");
  return {
    runDir,
    pidPath: path.join(runDir, `${provider}.pid`),
    socketPath: path.join(runDir, `${provider}.sock`),
  };
}

function parseLegacyPid(raw, provider) {
  const value = String(raw).trim();
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`Browsey ${provider} runtime PID record is neither valid legacy nor modern ownership.`);
  }
  const pid = Number(value);
  if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) {
    throw new Error(`Browsey ${provider} legacy runtime PID is outside the supported range.`);
  }
  return pid;
}

function parseModernOwnerRecord(raw) {
  const value = String(raw).trim();
  if (!value.startsWith("{")) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (
    parsed &&
    Object.getPrototypeOf(parsed) === Object.prototype &&
    Number.isInteger(parsed.pid) &&
    parsed.pid > 0 &&
    typeof parsed.owner_token === "string" &&
    parsed.owner_token.length >= 8
  ) {
    return parsed;
  }
  throw new Error("Browsey runtime has a malformed modern owner record; refusing migration.");
}

function hasModernHealthIdentity(health) {
  return Boolean(
    health &&
    (Object.hasOwn(health, "owner_token") || Object.hasOwn(health, "build_identity")),
  );
}

function assertPrivateOwnedDirectory(stat, uid, value) {
  if (!stat?.isDirectory?.() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`Browsey runtime directory is not private and owned: ${value}`);
  }
}

function assertPrivateOwnedFile(stat, uid, value) {
  if (!stat?.isFile?.() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`Browsey runtime PID record is not private and owned: ${value}`);
  }
}

async function optionalStat(value, statPath) {
  try {
    return await statPath(value);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function canonicalOrOriginal(value, canonicalPath) {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return await canonicalPath(value);
  } catch {
    return value;
  }
}

function sameArray(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function requiredAbsolutePath(value, name) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path.`);
  }
  return path.resolve(value);
}

async function requestUnixJson(socketPath, requestPath) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: requestPath, method: "GET" });
    const chunks = [];
    let size = 0;
    request.setTimeout(1_000, () => request.destroy(new Error("Legacy runtime probe timed out.")));
    request.on("error", reject);
    request.on("response", (response) => {
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) request.destroy(new Error("Legacy runtime probe was too large."));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        if ((response.statusCode ?? 500) >= 400) {
          reject(new Error(`Legacy runtime probe returned HTTP ${response.statusCode}.`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new Error("Legacy runtime probe returned malformed JSON."));
        }
      });
    });
    request.end();
  });
}

async function inspectOsProcess(pid) {
  if (process.platform === "linux") {
    try {
      const [cmdline, status, statLine, executable] = await Promise.all([
        readFile(`/proc/${pid}/cmdline`),
        readFile(`/proc/${pid}/status`, "utf8"),
        readFile(`/proc/${pid}/stat`, "utf8"),
        realpath(`/proc/${pid}/exe`),
      ]);
      const uidLine = status.split("\n").find((line) => line.startsWith("Uid:"));
      const uid = Number(uidLine?.trim().split(/\s+/)[2]);
      const close = statLine.lastIndexOf(") ");
      const fields = close >= 0 ? statLine.slice(close + 2).trim().split(/\s+/) : [];
      const argv = cmdline.toString("utf8").split("\0").filter(Boolean);
      return {
        pid,
        uid,
        executable,
        argv,
        start_identity: fields[19] ?? "",
      };
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return null;
      throw error;
    }
  }

  try {
    const [uidResult, startResult, commandResult] = await Promise.all([
      execFileAsync("ps", ["-p", String(pid), "-o", "uid="]),
      execFileAsync("ps", ["-p", String(pid), "-o", "lstart="]),
      execFileAsync("ps", ["-ww", "-p", String(pid), "-o", "command="]),
    ]);
    const command = commandResult.stdout.trim().replace(/\s+/g, " ");
    return {
      pid,
      uid: Number(uidResult.stdout.trim()),
      executable: command.split(" ")[0],
      command,
      start_identity: startResult.stdout.trim().replace(/\s+/g, " "),
    };
  } catch (error) {
    if (error?.code === 1) return null;
    throw error;
  }
}

function parseCli(argv) {
  let browseyHome = null;
  let installedRoot = null;
  let allowVersionMismatch = false;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--browsey-home") browseyHome = argv[++index] ?? null;
    else if (value === "--installed-root") installedRoot = argv[++index] ?? null;
    else if (value === "--allow-legacy-version-mismatch") allowVersionMismatch = true;
    else throw new Error(`Unknown legacy runtime migration argument: ${value}`);
  }
  return {
    browsey_home: browseyHome,
    installed_root: installedRoot,
    allow_version_mismatch: allowVersionMismatch,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrateLegacyRuntimes(parseCli(process.argv.slice(2)))
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => {
      process.stderr.write(`browsey install: ${error.message}\n`);
      process.exitCode = 1;
    });
}
