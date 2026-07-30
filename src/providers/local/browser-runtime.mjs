import { access, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// Resolve an explicit browser first, then reuse Playwright's installed Chromium
// when available. agent-browser still gets the untouched environment when
// neither exists, allowing its normal managed/system-browser discovery to run.
export async function resolveLocalBrowserEnvironment(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const canExecute = options.canExecute ?? defaultCanExecute;
  const explicit = nonEmpty(env.AGENT_BROWSER_EXECUTABLE_PATH);

  if (explicit) {
    const candidatePlatform = knownBrowserPlatform(explicit);
    if (candidatePlatform && candidatePlatform !== platform) {
      return {
        env,
        source: "environment",
        executable_path: explicit,
        executable: false,
        error:
          `AGENT_BROWSER_EXECUTABLE_PATH is configured for ${candidatePlatform}, ` +
          `but the current platform is ${platform}: ${explicit}`,
      };
    }
    const executable = await canExecute(explicit);
    return {
      env,
      source: "environment",
      executable_path: explicit,
      executable,
      error: executable
        ? null
        : `AGENT_BROWSER_EXECUTABLE_PATH is not executable: ${explicit}`,
    };
  }

  try {
    const loadPlaywright = options.loadPlaywright ?? (() => import("playwright-core"));
    const playwright = await loadPlaywright();
    const executablePath = playwright?.chromium?.executablePath?.();
    if (
      nonEmpty(executablePath) &&
      isCandidateForPlatform(executablePath, platform) &&
      await canExecute(executablePath)
    ) {
      return {
        env: { ...env, AGENT_BROWSER_EXECUTABLE_PATH: executablePath },
        source: "playwright",
        executable_path: executablePath,
        executable: true,
        error: null,
      };
    }
  } catch {
    // playwright-core can be absent in source-only development or its browser
    // may not be installed. agent-browser's own discovery remains the fallback.
  }

  const discoverBrowserPaths = options.discoverBrowserPaths ?? (() => defaultBrowserPaths({ env }));
  for (const executablePath of await discoverBrowserPaths()) {
    if (
      nonEmpty(executablePath) &&
      isCandidateForPlatform(executablePath, platform) &&
      await canExecute(executablePath)
    ) {
      return {
        env: { ...env, AGENT_BROWSER_EXECUTABLE_PATH: executablePath },
        source: "shared",
        executable_path: executablePath,
        executable: true,
        error: null,
      };
    }
  }

  return {
    env,
    source: "agent-browser",
    executable_path: null,
    executable: null,
    error: null,
  };
}

async function defaultBrowserPaths({ env }) {
  const roots = [
    nonEmpty(env.PLAYWRIGHT_BROWSERS_PATH),
    path.join(homedir(), ".claude", "tools", "browsers"),
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries
      .filter((value) => value.isDirectory() && /^(?:chromium|chrome)-/i.test(value.name))
      .sort((left, right) => right.name.localeCompare(left.name))) {
      const base = path.join(root, entry.name);
      candidates.push(
        path.join(base, "chrome-linux", "chrome"),
        path.join(base, "chrome-linux64", "chrome"),
        path.join(base, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        path.join(base, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      );
    }
  }
  return candidates;
}

async function defaultCanExecute(filePath) {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function isCandidateForPlatform(filePath, platform) {
  const candidatePlatform = knownBrowserPlatform(filePath);
  return candidatePlatform === null || candidatePlatform === platform;
}

function knownBrowserPlatform(filePath) {
  const segments = String(filePath).split(/[\\/]+/);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment === "chrome-linux" || segment === "chrome-linux64") return "linux";
    if (
      segment === "chrome-mac" ||
      segment === "chrome-mac-x64" ||
      segment === "chrome-mac-arm64"
    ) {
      return "darwin";
    }
    if (
      segment === "chrome-win" ||
      segment === "chrome-win32" ||
      segment === "chrome-win64"
    ) {
      return "win32";
    }
  }
  return null;
}
