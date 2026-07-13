import { access } from "node:fs/promises";
import { constants } from "node:fs";

// Resolve an explicit browser first, then reuse Playwright's installed Chromium
// when available. agent-browser still gets the untouched environment when
// neither exists, allowing its normal managed/system-browser discovery to run.
export async function resolveLocalBrowserEnvironment(options = {}) {
  const env = options.env ?? process.env;
  const canExecute = options.canExecute ?? defaultCanExecute;
  const explicit = nonEmpty(env.AGENT_BROWSER_EXECUTABLE_PATH);

  if (explicit) {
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
    if (nonEmpty(executablePath) && await canExecute(executablePath)) {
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

  return {
    env,
    source: "agent-browser",
    executable_path: null,
    executable: null,
    error: null,
  };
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
