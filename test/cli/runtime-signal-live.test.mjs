import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

// Allow room for the per-session Agent Browser socket name on macOS.
const socketRoot = process.platform === "darwin" ? "/private/tmp" : tmpdir();

const RUN_LIVE = process.env.BROWSEY_RUNTIME_E2E === "1";
const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const browseyBin = path.join(projectRoot, "bin/browsey");

test(
  "a failed local self-test recovers after browser configuration changes without manual runtime cleanup",
  { skip: RUN_LIVE ? false : "set BROWSEY_RUNTIME_E2E=1 to run live", timeout: 60_000 },
  async () => {
    const root = await mkdtemp(path.join(socketRoot, "browsey-runtime-config-recovery-"));
    const baseEnv = { ...process.env, BROWSEY_HOME: root };
    const invalidEnv = {
      ...baseEnv,
      AGENT_BROWSER_EXECUTABLE_PATH: path.join(root, "missing-browser"),
    };
    let runtimeProcess = null;
    try {
      let failed;
      try {
        await execFileAsync(browseyBin, ["self-test", "--json"], {
          cwd: projectRoot,
          env: invalidEnv,
          timeout: 20_000,
        });
      } catch (error) {
        failed = JSON.parse(error.stdout);
      }
      assert.equal(failed?.ok, false);
      assert.equal(failed?.error?.label, "provider_failed");
      assert.notEqual(failed?.cleanup?.label, "cleanup_failed");

      const oldRecord = JSON.parse(await readFile(path.join(root, "run/local.pid"), "utf8"));
      runtimeProcess = await processRecord(oldRecord.pid);
      assert.ok(runtimeProcess, "the zero-session failed-config daemon is still alive before retry");

      // Restore the actual host configuration. Agent Browser may manage
      // Chromium itself even when Playwright has no explicit binary path.
      const configuredEnv = baseEnv;
      const retried = await execFileAsync(browseyBin, ["self-test", "--json"], {
        cwd: projectRoot,
        env: configuredEnv,
        timeout: 30_000,
      });
      const recovered = JSON.parse(retried.stdout);
      assert.equal(recovered.ok, true);

      const replacementRecord = JSON.parse(await readFile(path.join(root, "run/local.pid"), "utf8"));
      assert.notEqual(
        replacementRecord.owner_token,
        oldRecord.owner_token,
        "the retry replaced the stale-config daemon automatically",
      );
      runtimeProcess = await processRecord(replacementRecord.pid);
    } finally {
      runtimeProcess = await managedRuntimeProcess(root) ?? runtimeProcess;
      if (runtimeProcess) {
        await terminateExactProcess(runtimeProcess);
        await waitUntil(async () => !(await isSameProcess(runtimeProcess)), 10_000).catch(() => {});
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function managedRuntimeProcess(root) {
  try {
    const pidPath = path.join(root, "run/local.pid");
    const socketPath = path.join(root, "run/local.sock");
    const record = JSON.parse(await readFile(pidPath, "utf8"));
    if (
      record?.schema_version !== 1 ||
      !Number.isInteger(record.pid) || record.pid <= 0 ||
      typeof record.owner_token !== "string" || record.owner_token.length < 8
    ) return null;
    const candidate = await processRecord(record.pid);
    if (
      !candidate?.command.includes("runtime-daemon.mjs") ||
      !candidate.command.includes(socketPath)
    ) return null;
    return candidate;
  } catch {
    return null;
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  for (const inFlight of [false, true]) {
    test(
      `managed runtime ${signal} drains ${inFlight ? "an in-flight operation" : "an idle session"} and its browser processes`,
      { skip: RUN_LIVE ? false : "set BROWSEY_RUNTIME_E2E=1 to run live", timeout: 60_000 },
      async () => {
        const root = await mkdtemp(path.join(socketRoot, "browsey-runtime-signal-"));
        const env = { ...process.env, BROWSEY_HOME: root, AGENT_BROWSER_SOCKET_DIR: root };
        const fixture = await startFixture();
        let runtimeProcess = null;
        let ownedBrowserProcesses = new Map();
        let command = null;
        try {
          const started = await execFileAsync(
            browseyBin,
            ["session", "start", fixture.url, "--json"],
            { cwd: projectRoot, env, timeout: 20_000 },
          );
          const sessionId = JSON.parse(started.stdout).session_id;
          const runtimeRecord = JSON.parse(await readFile(path.join(root, "run/local.pid"), "utf8"));
          const runtimePid = runtimeRecord.pid;
          runtimeProcess = await processRecord(runtimePid);
          assert.match(sessionId, /^bsn_/);
          assert.equal(Number.isInteger(runtimePid), true);
          assert.ok(runtimeProcess, "the runtime PID belongs to a live process");
          assert.match(runtimeProcess.command, /runtime-daemon\.mjs/);

          ownedBrowserProcesses = await waitForOwnedBrowserProcesses(root, 10_000);
          assert.ok(
            [...ownedBrowserProcesses.values()].some((record) => isAgentBrowserProcess(record.command)),
            "session startup created an Agent Browser process",
          );
          assert.ok(
            [...ownedBrowserProcesses.values()].some((record) => isChromiumProcess(record.command)),
            "session startup created Chromium processes",
          );

          if (inFlight) {
            command = spawn(
              browseyBin,
              ["command", sessionId, "--json", "--", "wait", "10000"],
              { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] },
            );
            await waitUntil(() => command.exitCode === null, 1_000);
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.equal(command.exitCode, null, "the browser command is still in flight before shutdown");
            ownedBrowserProcesses = await browserProcesses(root);
          }

          process.kill(runtimeProcess.pid, signal);
          await waitUntil(async () => !(await isSameProcess(runtimeProcess)), 20_000);
          if (command) await waitForChild(command, 20_000);

          await assert.rejects(access(path.join(root, "run/local.sock")));
          await assert.rejects(access(path.join(root, "run/local.pid")));
          await assert.rejects(access(path.join(root, "run/local.startup.lock")));
          await assert.rejects(access(path.join(root, "run/local.startup.lock.cleanup")));
          await waitUntil(
            async () => !(await anyExactProcessesAlive(ownedBrowserProcesses)),
            10_000,
          );
        } finally {
          if (command && command.exitCode === null) command.kill("SIGTERM");
          if (runtimeProcess) await terminateExactProcess(runtimeProcess);
          await terminateExactProcesses(ownedBrowserProcesses);
          await fixture.close();
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  }
}

async function startFixture() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><html><body><main>Browsey signal fixture</main></body></html>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// A machine-wide before/after PID difference can include another worker's
// browser. Start at the daemon PID in this fixture's private socket directory
// and follow only descendants. Never signal an unrelated concurrent session.
async function waitForOwnedBrowserProcesses(root, timeoutMs) {
  let owned;
  await waitUntil(async () => {
    owned = await browserProcesses(root);
    return [...owned.values()].some(record => isChromiumProcess(record.command));
  }, timeoutMs);
  return owned;
}

async function browserProcesses(root) {
  const names = (await readdir(root)).filter(name => /^abx_[a-z0-9]+\.pid$/.test(name));
  if (names.length !== 1) return new Map();
  const pid = Number(await readFile(path.join(root, names[0]), "utf8"));
  const { stdout } = await execFileAsync("ps", ["-Ao", "pid=,ppid=,command="]);
  const records = stdout.split("\n").map(parseProcessRecord).filter(Boolean);
  const daemon = records.find(record => record.pid === pid && isAgentBrowserProcess(record.command));
  if (!daemon) return new Map();
  const owned = new Map([[pid, daemon]]);
  for (const parent of owned.values()) {
    for (const record of records) {
      if (record.ppid === parent.pid && isChromiumProcess(record.command)) owned.set(record.pid, record);
    }
  }
  return owned;
}

async function processRecord(pid) {
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "pid=,ppid=,command="]);
    return parseProcessRecord(stdout.trim());
  } catch {
    return null;
  }
}

function parseProcessRecord(line) {
  const match = String(line).match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
  if (!match) return null;
  return { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] };
}

function executableName(command) {
  const executable = String(command).trim().split(/\s+/, 1)[0];
  return path.basename(executable).toLowerCase();
}

function isAgentBrowserProcess(command) {
  const name = executableName(command);
  return name === "agent-browser" || name.startsWith("agent-browser-");
}

function isChromiumProcess(command) {
  const name = executableName(command);
  return ["chrome", "chromium", "chromium-browser", "chrome_crashpad_handler"].includes(name)
    || /\/Contents\/MacOS\/(?:Chromium|Google Chrome(?: for Testing)?)(?: Helper)?(?: |$)/.test(command);
}

async function isSameProcess(expected) {
  const current = await processRecord(expected.pid);
  return current?.command === expected.command;
}

async function anyExactProcessesAlive(expectedProcesses) {
  for (const expected of expectedProcesses.values()) {
    if (await isSameProcess(expected)) return true;
  }
  return false;
}

async function terminateExactProcess(expected, signal = "SIGTERM") {
  if (!(await isSameProcess(expected))) return;
  try {
    process.kill(expected.pid, signal);
  } catch {}
}

async function terminateExactProcesses(expectedProcesses) {
  for (const expected of expectedProcesses.values()) {
    await terminateExactProcess(expected);
  }
  await waitUntil(
    async () => !(await anyExactProcessesAlive(expectedProcesses)),
    2_000,
  ).catch(() => {});
  for (const expected of expectedProcesses.values()) {
    await terminateExactProcess(expected, "SIGKILL");
  }
}

async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Condition did not become true before the deadline.");
}

function waitForChild(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Child did not exit before the deadline.")), timeoutMs);
    const finish = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    child.once("exit", finish);
    child.once("error", reject);
  });
}
