import { execFile } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { redactEvidenceString } from "../core/evidence.mjs";
import { resolveLocalBrowserEnvironment } from "../providers/local/browser-runtime.mjs";
import { browseyVersion, supportedAgentBrowserVersion } from "./version.mjs";

const PROBE_TIMEOUT_MS = 20000;
const DIAGNOSTIC_LIMIT = 2000;

export async function runDoctorCli(deps = {}) {
  const stdout = deps.stdout ?? ((value) => process.stdout.write(value));
  const stderr = deps.stderr ?? ((value) => process.stderr.write(value));
  const result = await checkLocalRuntime({ ...deps, stdout });
  if (!result.ok) stderr(`${result.message}\n`);
  return result.ok ? 0 : 1;
}

// Diagnostic only. Setup uses the same native launch probe and may repair
// exactly one condition, a missing browser under automatic discovery.
export async function checkLocalRuntime(deps = {}) {
  const stdout = deps.stdout ?? (() => {});
  const run = deps.run ?? runExecutable;
  const resolveEnvironment = deps.resolveEnvironment ?? resolveLocalBrowserEnvironment;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const versionValue = deps.browseyVersion ?? browseyVersion();
  const expectedAgentBrowserVersion = deps.agentBrowserVersion ?? supportedAgentBrowserVersion();
  const browseyPath = deps.browseyPath ?? process.env.BROWSEY_CLI_PATH ?? process.argv[1];

  stdout(`browsey:       ${versionValue} (${browseyPath})\n`);
  stdout(`node:          ${process.version}\n`);

  const version = await run("agent-browser", ["--version"], {
    env: process.env,
    timeout_ms: 5000,
  });
  if (version.exit_code !== 0) {
    return failure("dependency", "agent-browser: NOT FOUND or not runnable on PATH\nReinstall Browsey dependencies with: npm install");
  }
  const versionLine = firstLine(version.stdout || version.stderr);
  stdout(`agent-browser: ${versionLine}\n`);
  const actualAgentBrowserVersion = extractVersion(versionLine);
  if (actualAgentBrowserVersion !== expectedAgentBrowserVersion) {
    return failure("dependency",
      `agent-browser: version mismatch (found ${actualAgentBrowserVersion ?? "unknown"}; ` +
      `expected ${expectedAgentBrowserVersion})\nReinstall Browsey dependencies with: npm install`,
    );
  }

  // Starting Chromium alone misses native modules imported by the daemon.
  // A shared install copied across platforms can launch yet fail every session.
  const probe = deps.probeDependencies ?? (async () => {
    await import("sharp");
    await import("playwright-core");
    await import("./runtime-daemon.mjs");
  });
  try {
    await probe();
  } catch {
    return failure("dependency",
      `runtime:       FAILED loading sharp or playwright-core or the Browsey daemon on ${platform}-${arch}.\n` +
      "Reinstall Browsey dependencies on this platform with optional dependencies included.",
    );
  }
  try {
    const { assertRuntimePath, runtimePaths } = await import("./runtime-transport.mjs");
    assertRuntimePath(runtimePaths("local", deps.env ?? process.env).socket_path);
  } catch (error) {
    const message = "runtime:       FAILED (" + diagnostic(error.message) + ")";
    return failure("configuration", message);
  }
  const runtime = await resolveEnvironment({ env: process.env });
  if (runtime.error) {
    return failure("configuration", `browser:       FAILED (${runtime.error})\nCorrect or unset AGENT_BROWSER_EXECUTABLE_PATH.`);
  }

  const session = `browsey-doctor-${process.pid}`;
  const env = {
    ...runtime.env,
    AGENT_BROWSER_SESSION: session,
  };
  const opened = await run("agent-browser", ["open", "about:blank"], {
    env,
    timeout_ms: PROBE_TIMEOUT_MS,
  });

  // Always try to remove the isolated probe session, including after a partial
  // launch. Cleanup output must not replace the launch diagnosis.
  const closed = await run("agent-browser", ["close"], { env, timeout_ms: 5000 });

  if (opened.exit_code !== 0 || opened.killed) {
    const detail = diagnostic(opened.stderr || opened.stdout);
    // agent-browser 0.25.4 reports discovery failure with this specific
    // message. A timeout, a broken binary or missing OS libraries must
    // never trigger a second browser installation.
    const missing = runtime.source === "agent-browser" && !opened.killed &&
      /\bChrome not found\. Checked:/i.test(detail);
    const hint = missing ? browserInstallHint(platform, arch)
      : platform === "linux" && /shared libraries|cannot open shared object/i.test(detail)
        ? "Install the Chromium system libraries with your system administrator or use hosted verification."
        : "Check the launch error and the configured browser executable.";
    return failure(missing ? "browser_missing" : "launch",
      `browser:       FAILED to launch\n${detail ? `browser error: ${detail}\n` : ""}${hint}`,
    );
  }
  if (closed.exit_code !== 0 || closed.killed) {
    return failure("cleanup", `Could not confirm cleanup of browser probe ${session}.`);
  }

  const source = {
    shared: `shared Chromium (${runtime.executable_path})`,
    playwright: `Playwright Chromium (${runtime.executable_path})`,
    environment: `AGENT_BROWSER_EXECUTABLE_PATH (${runtime.executable_path})`,
  }[runtime.source] ?? "agent-browser managed/system Chromium";
  stdout(`browser:       ok - ${source}\n`);
  return { ok: true, source: runtime.source };
}

function failure(code, message) {
  return { ok: false, code, message: diagnostic(message) };
}

function runExecutable(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = execFile(command, args, {
      env: options.env,
      timeout: options.timeout_ms,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? error?.message ?? ""),
        exit_code: Number.isInteger(error?.code) ? error.code : error ? 1 : 0,
        killed: error?.killed === true,
      });
    });
    child.stdin?.end();
  });
}

function browserInstallHint(platform, arch) {
  if (platform === "linux" && arch === "arm64") {
    return "Run Browsey setup to install Chromium, or use the local playwright-core install chromium command on ARM64.";
  }
  return "Run Browsey setup to install Chromium or set AGENT_BROWSER_EXECUTABLE_PATH to a runnable Chromium/Chrome binary.";
}

function diagnostic(value) {
  const redacted = redactEvidenceString(String(value ?? "").trim());
  return redacted.length <= DIAGNOSTIC_LIMIT
    ? redacted
    : `${redacted.slice(0, DIAGNOSTIC_LIMIT)}…`;
}

function firstLine(value) {
  return String(value ?? "").trim().split(/\r?\n/, 1)[0] || "unknown version";
}

function extractVersion(value) {
  return /(?:^|\s|v)(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/.exec(String(value))?.[1] ?? null;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === process.argv[1];
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = await runDoctorCli();
}
