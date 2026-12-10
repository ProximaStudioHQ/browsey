import { readFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { createFileCaptureStore } from "../capture/store.mjs";
import {
  redactEvidenceData,
  redactEvidenceString,
  sanitizePublicEvidenceOutput,
} from "../core/evidence.mjs";
import { createRecipeService } from "../recipes/service.mjs";
import { createFileRecipeStore } from "../recipes/store.mjs";
import { createProviderClient } from "./provider-client.mjs";

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
const BROWSER_COMMANDS = new Set(["validate", "replay"]);
const FILE_INPUT_COMMANDS = new Set(["promote", "derive", "activate"]);

const SUBCOMMAND_HELP = Object.freeze({
  promote: `Usage:
  browsey recipe promote <capture-id> --input <spec-json|path|->

Minimal v1/v2 promotion JSON:
  {
    "recipe_id": "my-recipe",
    "extractions": [{
      "page_map_sequence": 2,
      "collection": "elements",
      "match": { "role": "link", "name_prefix": "..." },
      "project": ["name"],
      "output_path": "items",
      "proof": { "require_untruncated": true, "min_items": 1, "max_items": 100, "unique_by": ["name"] }
    }],
    "output_contract": {
      "schema_id": "my-schema",
      "schema_version": 1,
      "json_schema": {
        "type": "object",
        "required": ["items"],
        "properties": { "items": { "type": "array", "items": { "type": "object", "required": ["name"], "properties": { "name": { "type": "string" } }, "additionalProperties": false } } },
        "additionalProperties": false
      }
    }
  }
`,
  derive: `Usage:
  browsey recipe derive <recipe-id> <version> --input <derive-json|path|->

Derive v3 parameterized Recipe JSON:
  {
    "tool": { "name": "tool_slug", "title": "Human Title", "description": "What it collects." },
    "network_policy": { "allow_private_networks": true },
    "bindings": [{
      "slot_id": "<slot_id from recipe inspect --eligible-inputs>",
      "codec": "slug_v1",
      "input": { "name": "param", "title": "Param", "description": "...", "schema": { "type": "string" } }
    }]
  }
Codecs: component_text_v1, uint_decimal_v1, slug_v1, date_v1, month_v1, week_v1, time_v1, boolean_v1.
Set network_policy.allow_private_networks: true for Local loopback/private development targets.
`,
  activate: `Usage:
  browsey recipe activate <recipe-id> <version> --input <lifecycle-json|path|->

Activation JSON:
  { "validation_id": "<val_id from recipe validate>", "expected_active_version": null }
`,
});

const USAGE = `Usage:
  browsey recipe promote <capture-id> --input <spec-json|path|->
  browsey recipe list
  browsey recipe inspect <recipe-id> [--version <n>] [--eligible-inputs]
  browsey recipe derive <recipe-id> <version> --input <derive-json|path|->
  browsey recipe tool <recipe-id> [--version <n>]
  browsey recipe validate <recipe-id> <version> [--input <inputs-json|->] [--provider <local|steel>]
  browsey recipe activate <recipe-id> <version> --input <lifecycle-json|path|->
  browsey recipe replay <recipe-id> [--input <inputs-json|->] [--provider <local|steel>]
  browsey recipe rollback <recipe-id> <version> --input <lifecycle-json|->
  browsey recipe retire <recipe-id> --input <lifecycle-json|->

Promotion input is the promotion spec. Validation and replay input is the
Recipe inputs object. Lifecycle input carries validation_id and/or
expected_active_version as required by the selected command.
Run \`browsey recipe <subcommand> --help\` for subcommand JSON templates.

All successful and operational-failure responses are JSON.
`;

export async function runRecipeCli(argv = [], deps = {}) {
  const stdout = deps.stdout ?? ((value) => process.stdout.write(value));
  const stderr = deps.stderr ?? ((value) => process.stderr.write(value));
  const inputOperations = {
    readFile: deps.readFile ?? readFile,
    readStdin: deps.readStdin ?? readAllStdin,
  };
  const parsed = parseRecipeArgs(argv);

  if (!parsed.ok) {
    stderr(`${parsed.error}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (parsed.help) {
    stdout(SUBCOMMAND_HELP[parsed.help_command] ?? USAGE);
    return EXIT.OK;
  }

  let input;
  try {
    input = await readInput(parsed, inputOperations);
  } catch (error) {
    stderr(`${error.message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  try {
    const service = deps.service ?? createServiceForCommand(parsed, deps);
    const result = await executeRecipe(parsed, input, service);
    writeJson(stdout, result);
    return result?.ok === true ? EXIT.OK : EXIT.FAILED;
  } catch (error) {
    writeJson(stdout, commandFailure(error));
    return EXIT.FAILED;
  }
}

function parseRecipeArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    if (argv.length === 1) return { ok: true, help: true, help_command: null };
    if (
      argv.length === 2 &&
      ["-h", "--help"].includes(argv[1]) &&
      [
        "promote",
        "list",
        "inspect",
        "derive",
        "tool",
        "validate",
        "activate",
        "replay",
        "rollback",
        "retire",
      ].includes(argv[0])
    ) {
      return { ok: true, help: true, help_command: argv[0] };
    }
    return { ok: false, error: "--help cannot be combined with another argument." };
  }

  const [command, ...rest] = argv;
  if (![
    "promote",
    "list",
    "inspect",
    "derive",
    "tool",
    "validate",
    "activate",
    "replay",
    "rollback",
    "retire",
  ].includes(command)) {
    return {
      ok: false,
      error: command ? `Unknown recipe command: ${command}` : "A recipe command is required.",
    };
  }

  const parsed = {
    ok: true,
    command,
    provider: "local",
    provider_set: false,
    input: null,
    version_flag: null,
    eligible_inputs: false,
    positionals: [],
  };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--json") continue;
    if (arg === "--eligible-inputs") {
      if (parsed.eligible_inputs) {
        return { ok: false, error: "--eligible-inputs may be supplied only once." };
      }
      parsed.eligible_inputs = true;
      continue;
    }
    if (arg === "--input") {
      if (parsed.input !== null) return { ok: false, error: "--input may be supplied only once." };
      const value = rest[++index];
      if (value === undefined) return { ok: false, error: "--input requires JSON or -." };
      parsed.input = value;
      continue;
    }
    if (arg.startsWith("--input=")) {
      if (parsed.input !== null) return { ok: false, error: "--input may be supplied only once." };
      parsed.input = arg.slice("--input=".length);
      if (parsed.input === "") return { ok: false, error: "--input requires JSON or -." };
      continue;
    }
    if (arg === "--provider") {
      const value = rest[++index];
      if (value === undefined) return { ok: false, error: "--provider requires local or steel." };
      parsed.provider = value;
      parsed.provider_set = true;
      continue;
    }
    if (arg.startsWith("--provider=")) {
      parsed.provider = arg.slice("--provider=".length);
      parsed.provider_set = true;
      continue;
    }
    if (arg === "--version") {
      if (parsed.version_flag !== null) {
        return { ok: false, error: "--version may be supplied only once." };
      }
      const value = rest[++index];
      if (value === undefined) return { ok: false, error: "--version requires a positive integer." };
      parsed.version_flag = value;
      continue;
    }
    if (arg.startsWith("--version=")) {
      if (parsed.version_flag !== null) {
        return { ok: false, error: "--version may be supplied only once." };
      }
      parsed.version_flag = arg.slice("--version=".length);
      continue;
    }
    if (arg.startsWith("-")) return { ok: false, error: `Unknown argument: ${arg}` };
    parsed.positionals.push(arg);
  }

  return validateRecipeArgs(parsed);
}

function validateRecipeArgs(parsed) {
  const { command, positionals } = parsed;
  const allowsProvider = BROWSER_COMMANDS.has(command);
  if (!allowsProvider && parsed.provider_set) {
    return { ok: false, error: `--provider is not valid for recipe ${command}.` };
  }
  if (!["local", "steel"].includes(parsed.provider)) {
    return { ok: false, error: "--provider requires local or steel." };
  }
  if (!["inspect", "tool"].includes(command) && parsed.version_flag !== null) {
    return { ok: false, error: `--version is not valid for recipe ${command}.` };
  }
  if (command !== "inspect" && parsed.eligible_inputs) {
    return { ok: false, error: `--eligible-inputs is not valid for recipe ${command}.` };
  }

  const expectedPositionals = {
    promote: 1,
    list: 0,
    inspect: 1,
    derive: 2,
    tool: 1,
    validate: 2,
    activate: 2,
    replay: 1,
    rollback: 2,
    retire: 1,
  }[command];
  if (positionals.length !== expectedPositionals) {
    return {
      ok: false,
      error: positionalUsageError(command),
    };
  }

  if (
    ["promote", "derive", "activate", "rollback", "retire"].includes(command) &&
    parsed.input === null
  ) {
    const inputForms = FILE_INPUT_COMMANDS.has(command)
      ? "<json|path|->"
      : "<json|->";
    return {
      ok: false,
      error: `recipe ${command} requires --input ${inputForms}.`,
    };
  }
  if (["list", "inspect", "tool"].includes(command) && parsed.input !== null) {
    return { ok: false, error: `--input is not valid for recipe ${command}.` };
  }

  const versionRaw = ["derive", "validate", "activate", "rollback"].includes(command)
    ? positionals[1]
    : parsed.version_flag;
  let version;
  if (versionRaw !== null) {
    version = parseVersion(versionRaw);
    if (version === null) {
      return { ok: false, error: "Recipe version must be a positive integer." };
    }
  }

  return {
    ok: true,
    command,
    provider: parsed.provider,
    input: parsed.input,
    id: positionals[0] ?? null,
    version,
    eligible_inputs: parsed.eligible_inputs,
  };
}

function positionalUsageError(command) {
  if (command === "list") return "recipe list does not accept a recipe ID.";
  if (command === "promote") return "recipe promote requires exactly one capture ID.";
  if (["derive", "validate", "activate", "rollback"].includes(command)) {
    return `recipe ${command} requires a recipe ID and version.`;
  }
  return `recipe ${command} requires exactly one recipe ID.`;
}

function parseVersion(value) {
  if (!/^[1-9]\d*$/.test(String(value))) return null;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : null;
}

async function readInput(parsed, operations) {
  if (parsed.input === null) {
    return BROWSER_COMMANDS.has(parsed.command) ? {} : null;
  }
  let raw;
  if (parsed.input === "-") {
    raw = await operations.readStdin();
  } else if (FILE_INPUT_COMMANDS.has(parsed.command) && !/^\s*[\[{]/.test(parsed.input)) {
    try {
      raw = await operations.readFile(parsed.input, "utf8");
    } catch {
      throw new Error("--input must name a readable JSON file.");
    }
  } else {
    raw = parsed.input;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("--input must contain valid JSON.");
  }
  if (!isPlainObject(value)) {
    throw new Error("--input must contain a JSON object.");
  }
  validateLifecycleInput(parsed.command, value);
  return value;
}

function validateLifecycleInput(command, input) {
  const allowed = {
    activate: ["validation_id", "expected_active_version"],
    rollback: ["validation_id", "expected_active_version"],
    retire: ["expected_active_version"],
  }[command];
  if (!allowed) return;

  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`--input contains unsupported field: ${unknown[0]}.`);
  }
  for (const key of allowed) {
    if (!Object.hasOwn(input, key)) throw new Error(`--input.${key} is required.`);
  }
}

async function executeRecipe(parsed, input, service) {
  if (parsed.command === "promote") {
    return service.promote({ capture_id: parsed.id, spec: input });
  }
  if (parsed.command === "list") return service.listRecipes();
  if (parsed.command === "inspect") {
    return service.inspectRecipe({
      recipe_id: parsed.id,
      ...(parsed.version === undefined ? {} : { version: parsed.version }),
      ...(parsed.eligible_inputs ? { eligible_inputs: true } : {}),
    });
  }
  if (parsed.command === "derive") {
    return service.deriveRecipe({
      recipe_id: parsed.id,
      version: parsed.version,
      spec: input,
    });
  }
  if (parsed.command === "tool") {
    return service.recipeTool({
      recipe_id: parsed.id,
      ...(parsed.version === undefined ? {} : { version: parsed.version }),
    });
  }
  if (parsed.command === "validate") {
    return service.validateRecipeVersion({
      recipe_id: parsed.id,
      version: parsed.version,
      inputs: input,
    });
  }
  if (parsed.command === "activate") {
    return service.activateRecipe({
      recipe_id: parsed.id,
      version: parsed.version,
      validation_id: input.validation_id,
      expected_active_version: input.expected_active_version,
    });
  }
  if (parsed.command === "replay") {
    return service.replayActive({ recipe_id: parsed.id, inputs: input });
  }
  if (parsed.command === "rollback") {
    return service.rollbackRecipe({
      recipe_id: parsed.id,
      version: parsed.version,
      validation_id: input.validation_id,
      expected_active_version: input.expected_active_version,
    });
  }
  return service.retireRecipe({
    recipe_id: parsed.id,
    expected_active_version: input.expected_active_version,
  });
}

function createServiceForCommand(parsed, deps) {
  const createService = deps.createService ?? createRecipeService;
  const createCaptureStore = deps.createCaptureStore ?? createFileCaptureStore;
  const createRecipeStore = deps.createRecipeStore ?? createFileRecipeStore;
  const client = BROWSER_COMMANDS.has(parsed.command)
    ? (deps.createClient ?? createProviderClient)({ provider: parsed.provider })
    : nonBrowserClient();
  return createService({
    client,
    captureStore: deps.captureStore ?? createCaptureStore(),
    recipeStore: deps.recipeStore ?? createRecipeStore(),
  });
}

function nonBrowserClient() {
  const unavailable = async () => {
    throw new Error("This Recipe command does not run a browser.");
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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function commandFailure(error) {
  const code = typeof error?.code === "string" ? error.code : "command_failed";
  const exposeMessage =
    (error instanceof TypeError || error?.expose === true) &&
    typeof error?.message === "string" &&
    error.message.trim() !== "";
  return {
    ok: false,
    status: "command_failed",
    error: {
      code,
      message: exposeMessage ? redactEvidenceString(error.message) : "Recipe command failed.",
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

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.resume();
  });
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
  process.exitCode = await runRecipeCli(process.argv.slice(2));
}
