import process from "node:process";
import { fileURLToPath } from "node:url";

import { createRecipeService } from "../recipes/service.mjs";
import { createFileCaptureStore } from "../capture/store.mjs";
import { createFileRecipeStore } from "../recipes/store.mjs";
import {
  redactEvidenceData,
  sanitizePublicEvidenceOutput,
} from "../core/evidence.mjs";

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

const USAGE = `Usage:
  browsey capture start [--json]
  browsey capture show <capture-id> [--json]
  browsey capture finish <capture-id> [--json]
  browsey capture delete <capture-id> [--abandon] [--json]

Capture a clean browser run before promoting it to a Recipe. Persistent browser
commands join the capture with --capture <capture-id>.

All successful and operational-failure responses are JSON.
`;

export async function runCaptureCli(argv = [], deps = {}) {
  const stdout = deps.stdout ?? ((value) => process.stdout.write(value));
  const stderr = deps.stderr ?? ((value) => process.stderr.write(value));
  const parsed = parseCaptureArgs(argv);

  if (!parsed.ok) {
    stderr(`${parsed.error}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (parsed.help) {
    stdout(USAGE);
    return EXIT.OK;
  }

  try {
    const service = deps.service ?? createNonBrowserService(deps);
    const result = await executeCapture(parsed, service);
    writeJson(stdout, result);
    return result?.ok === true ? EXIT.OK : EXIT.FAILED;
  } catch (error) {
    writeJson(stdout, commandFailure(error));
    return EXIT.FAILED;
  }
}

function parseCaptureArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    return argv.length === 1
      ? { ok: true, help: true }
      : { ok: false, error: "--help cannot be combined with another argument." };
  }

  const [command, ...rest] = argv;
  if (!["start", "show", "finish", "delete"].includes(command)) {
    return {
      ok: false,
      error: command
        ? `Unknown capture command: ${command}`
        : "A capture command is required.",
    };
  }

  const positionals = [];
  let abandon = false;
  for (const arg of rest) {
    if (arg === "--json") continue;
    if (arg === "--abandon" && command === "delete") {
      if (abandon) return { ok: false, error: "--abandon may be supplied only once." };
      abandon = true;
      continue;
    }
    if (arg.startsWith("-")) return { ok: false, error: `Unknown argument: ${arg}` };
    positionals.push(arg);
  }

  if (command === "start") {
    if (positionals.length !== 0) {
      return { ok: false, error: "capture start does not accept a capture ID." };
    }
    return { ok: true, command };
  }
  if (positionals.length !== 1) {
    return { ok: false, error: `capture ${command} requires exactly one capture ID.` };
  }
  return {
    ok: true,
    command,
    capture_id: positionals[0],
    ...(command === "delete" ? { abandon } : {}),
  };
}

async function executeCapture(parsed, service) {
  if (parsed.command === "start") return service.startCapture();
  if (parsed.command === "show") {
    return service.getCapture({ capture_id: parsed.capture_id });
  }
  if (parsed.command === "finish") {
    return service.finishCapture({ capture_id: parsed.capture_id });
  }
  return service.deleteCapture({
    capture_id: parsed.capture_id,
    abandon: parsed.abandon,
  });
}

function createNonBrowserService(deps) {
  const createService = deps.createService ?? createRecipeService;
  const createCaptureStore = deps.createCaptureStore ?? createFileCaptureStore;
  const createRecipeStore = deps.createRecipeStore ?? createFileRecipeStore;
  return createService({
    client: nonBrowserClient(),
    captureStore: deps.captureStore ?? createCaptureStore(),
    recipeStore: deps.recipeStore ?? createRecipeStore(),
  });
}

function nonBrowserClient() {
  const unavailable = async () => {
    throw new Error("This capture command does not run a browser.");
  };
  return Object.freeze({
    capabilities: () => ({ provider: null }),
    start_session: unavailable,
    run_action: unavailable,
    page_map: unavailable,
    run_command: unavailable,
    stop_session: unavailable,
  });
}

function commandFailure(error) {
  return {
    ok: false,
    status: "command_failed",
    error: {
      code: typeof error?.code === "string" ? error.code : "command_failed",
      message: "Capture command failed.",
    },
  };
}

function writeJson(stdout, value) {
  stdout(`${JSON.stringify(
    redactEvidenceData(sanitizePublicEvidenceOutput(value)),
    null,
    2,
  )}\n`);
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
  process.exitCode = await runCaptureCli(process.argv.slice(2));
}
