import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  BrowseyProjectError,
  initializeBrowseyProject,
} from "../core/project.mjs";

const USAGE = `Usage:
  browsey init [directory] [--json]

Creates the minimal .browsey/config.json project marker. With no directory,
Browsey starts from the current working directory and selects the nearest
Browsey, git-worktree, or package root.

Options:
  --json  Emit one machine-readable result.
  --help  Show this help.
`;

export async function runInitCli(argv = [], deps = {}) {
  const stdout = deps.stdout ?? ((value) => process.stdout.write(value));
  const stderr = deps.stderr ?? ((value) => process.stderr.write(value));
  const cwd = deps.cwd ?? process.cwd();
  const initialize = deps.initializeProject ?? initializeBrowseyProject;
  const parsed = parseArgs(argv);

  if (!parsed.ok) {
    stderr(`${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.help) {
    stdout(USAGE);
    return 0;
  }

  const startDirectory = parsed.directory === null
    ? cwd
    : path.resolve(cwd, parsed.directory);
  try {
    const result = await initialize(startDirectory);
    const receipt = {
      ok: true,
      operation: "init",
      project_root: result.project_root,
      config_path: result.config_path,
      created: result.created,
    };
    if (parsed.json) {
      stdout(`${JSON.stringify(receipt, null, 2)}\n`);
    } else if (result.created) {
      stdout(`Initialized Browsey project at ${result.project_root}\n`);
    } else {
      stdout(`Browsey project already initialized at ${result.project_root}\n`);
    }
    return 0;
  } catch (error) {
    const failure = normalizeFailure(error);
    if (parsed.json) {
      stdout(`${JSON.stringify({
        ok: false,
        operation: "init",
        error: failure,
      }, null, 2)}\n`);
    } else {
      stderr(`Browsey init failed [${failure.code}]: ${failure.message}\n`);
    }
    return failure.code === "project_directory_invalid" ? 2 : 1;
  }
}

function parseArgs(argv) {
  const parsed = {
    ok: true,
    help: false,
    json: false,
    directory: null,
  };
  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    }
    if (parsed.directory !== null) {
      return { ok: false, error: `Unexpected extra argument: ${arg}` };
    }
    parsed.directory = arg;
  }
  return parsed;
}

function normalizeFailure(error) {
  if (error instanceof BrowseyProjectError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "project_init_failed",
    message: "Browsey could not initialize this project.",
  };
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
  process.exitCode = await runInitCli(process.argv.slice(2));
}
