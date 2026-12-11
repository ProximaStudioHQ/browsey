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
    stderr("agent-browser: NOT FOUND or not runnable on PATH\n");
    stderr("Reinstall Browsey dependencies with: npm install\n");
    return 1;
  }
  const versionLine = firstLine(version.stdout || version.stderr);
  stdout(`agent-browser: ${versionLine}\n`);
  const actualAgentBrowserVersion = extractVersion(versionLine);
  if (actualAgentBrowserVersion !== expectedAgentBrowserVersion) {
    stderr(
      `agent-browser: version mismatch (found ${actualAgentBrowserVersion ?? "unknown"}; ` +
      `expected ${expectedAgentBrowserVersion})\n`,
    );
    stderr("Reinstall Browsey dependencies with: npm install\n");
    return 1;
  }

  // Starting Chromium alone misses native modules imported by the daemon.
  // A shared install copied across platforms can launch yet fail every session.
  const probe = deps.probeDependencies ?? (async () => {
    await import("sharp");
    await import("playwright-core");
  });
  try {
    await probe();
  } catch {
    stderr("runtime:       FAILED loading sharp or playwright-core on " + platform + "-" + arch + ".\n");
    stderr("Reinstall Browsey dependencies on this platform with optional dependencies included.\n");
    return 1;
  }
  const runtime = await resolveEnvironment({ env: process.env });
  if (runtime.error) {
    stderr(`browser:       FAILED (${runtime.error})\n`);
    stderr(`${browserInstallHint(platform, arch)}\n`);
    return 1;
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
  await run("agent-browser", ["close"], { env, timeout_ms: 5000 });

  if (opened.exit_code !== 0 || opened.killed) {
    stderr("browser:       FAILED to launch\n");
    const detail = diagnostic(opened.stderr || opened.stdout);
    if (detail) stderr(`browser error: ${detail}\n`);
    stderr(`${browserInstallHint(platform, arch)}\n`);
    return 1;
  }

  const source = runtime.source === "playwright"
    ? `Playwright Chromium (${runtime.executable_path})`
    : runtime.source === "environment"
      ? `AGENT_BROWSER_EXECUTABLE_PATH (${runtime.executable_path})`
      : "agent-browser managed/system Chromium";
  stdout(`browser:       ok - ${source}\n`);
  return 0;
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
    return "Install an ARM64 browser with `npx playwright-core install chromium`; Browsey will auto-detect it. You may also set AGENT_BROWSER_EXECUTABLE_PATH explicitly.";
  }
  return "Install a browser with `npx agent-browser install`, or set AGENT_BROWSER_EXECUTABLE_PATH to a runnable Chromium/Chrome binary.";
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
