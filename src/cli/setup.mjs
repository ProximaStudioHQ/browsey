import { execFile } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { redactEvidenceString } from "../core/evidence.mjs";
import { initializeBrowseyProject } from "../core/project.mjs";
import { checkLocalRuntime } from "./doctor.mjs";
import { runSelfTest } from "./self-test.mjs";
import { isMainModule } from "./is-main-module.mjs";

const USAGE = `Usage: browsey setup [--no-download] [--json]

Create or reuse .browsey/config.json and test a real local browser.
If Chrome is missing, download the Chromium build pinned by Browsey.
--no-download  Use existing browsers only.
--json         Emit a single readiness receipt.
`;

export async function runSetupCli(argv = [], deps = {}) {
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text));
  if (argv.includes("--help") || argv.includes("-h")) {
    stdout(USAGE);
    return 0;
  }
  if (argv.some((arg) => arg !== "--json" && arg !== "--no-download")) {
    stderr(USAGE);
    return 2;
  }

  const json = argv.includes("--json");
  const progress = (message) => { if (!json) stderr(`${message}\n`); };
  const result = await setup({
    progress,
    allowDownload: !argv.includes("--no-download"),
    initialize: deps.initialize ?? initializeBrowseyProject,
    probe: deps.probe ?? checkLocalRuntime,
    install: deps.install ?? installChromium,
    selfTest: deps.selfTest ?? runSelfTest,
  });
  if (json) stdout(`${JSON.stringify(result)}\n`);
  else if (!result.ok) stderr(`Setup failed (${result.phase}). ${result.error.message}\n`);
  else {
    stdout("Browsey is ready. Verified a form save, screenshot and cleanup on a local test page.\n");
    stdout(`Project marker: ${result.project.config_path}\n`);
    stdout(`For your first app check, ask your agent to follow ${result.guide} from step 2.\n`);
  }
  return result.ok ? 0 : 1;
}

async function setup({ progress, allowDownload, initialize, probe, install, selfTest }) {
  const result = { operation: "setup", ok: false, phase: "init", installed_browser: false };
  try {
    // Validate the project boundary before touching the browser cache. An
    // existing marker is safe to reuse when retrying a failed installation.
    result.project = await initialize(process.cwd());
    result.phase = "doctor";
    progress("Checking dependencies and looking for a working browser…");
    let runtime = await probe();
    if (runtime.code === "browser_missing" && allowDownload) {
      result.phase = "download";
      progress("Chrome was not found. Downloading Chromium into the Playwright cache…");
      await install();
      result.installed_browser = true;
      result.phase = "doctor";
      runtime = await probe();
    }
    if (!runtime.ok) {
      result.error = { code: runtime.code, message: runtime.message };
      return result;
    }

    result.browser_source = runtime.source;
    result.phase = "self-test";
    progress("Testing a form save, screenshot and cleanup on a local page…");
    result.self_test = await selfTest();
    if (!result.self_test.ok) {
      result.error = result.self_test.error ?? { message: "Self-test did not confirm readiness." };
      return result;
    }
    result.ok = true;
    result.phase = "ready";
    result.guide = fileURLToPath(new URL("../../AGENTS-SETUP.md", import.meta.url));
  } catch (error) {
    result.error = { code: error.code ?? result.phase, message: redactEvidenceString(error.message ?? String(error)) };
  }
  return result;
}

async function installChromium() {
  // Resolve from this package even when the application owns a different
  // Playwright version. Never ask npx to choose a version or run sudo.
  const manifest = fileURLToPath(import.meta.resolve("playwright-core/package.json"));
  const cli = path.join(path.dirname(manifest), "cli.js");
  try {
    await promisify(execFile)(process.execPath, [cli, "install", "--no-shell", "chromium"], {
      env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
      timeout: 300_000,
    });
  } catch (error) {
    // Installer logs can contain authenticated mirror and proxy URLs.
    const cause = error.killed ? "timed out" : "failed";
    throw new Error(`Chromium download ${cause}. Check network access and cache permissions, then rerun setup or set AGENT_BROWSER_EXECUTABLE_PATH to an installed browser.`);
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await runSetupCli(process.argv.slice(2));
}
