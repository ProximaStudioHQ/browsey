import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { readLocalScreenshot } from "../core/artifacts.mjs";
import process from "node:process";

import { validateCaptureId } from "../capture/schema.mjs";
import {
  redactEvidenceData,
  redactEvidenceString,
  sanitizePublicEvidenceOutput,
} from "../core/evidence.mjs";
import { LABEL } from "../core/labels.mjs";
import {
  MAX_SESSION_HARD_LEASE_MS,
  MAX_SESSION_IDLE_LEASE_MS,
  MIN_SESSION_LEASE_MS,
} from "../http/session-lifecycle.mjs";
import {
  ensureRuntime,
  browseyHome,
  createRoutePersistenceError,
  listSessionRoutes,
  readSessionRoute,
  removeSessionRoute,
  requestRuntime,
  writeSessionRoute,
} from "./runtime-transport.mjs";
import { isMainModule } from "./is-main-module.mjs";
import { recordingSettings, recordingWarnings } from "./records.mjs";

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
const CAPTURABLE_OPERATIONS = new Set(["start", "stop", "page", "action", "command", "screenshot"]);
const USAGE = `Usage:
  browsey session start [url] [--provider <local|steel>] [--input <json|->]
    [--idle-lease-ms <milliseconds>] [--hard-lease-ms <milliseconds>]
    [--capture <capture-id>] [--json]
  browsey session status <session-id> [--json]
  browsey session list [--json]
  browsey session stop <session-id> [--capture <capture-id>] [--json]
  browsey page <session-id> [--input <json|->] [--capture <capture-id>] [--json]
  browsey action <session-id> --input <json|-> [--capture <capture-id>] [--json]
  browsey command <session-id> [--lean] [--not-secret] [--capture <capture-id>] [--json] -- <browser argv...>
  browsey screenshot <session-id> [--out <new-file>] [--detail <low|standard|high>] [--target <selector>]
    [--region <x,y,width,height> | --full-page] [--format <png|jpeg>]
    [--quality <1-100>] [--annotate] [--capture <capture-id>] [--json]
  browsey batch run <session-id> --input <plan.json|json|-> [--json]
  browsey batch status <ledger-id> [--json]

The default local runtime starts automatically over an owner-only Unix socket.
For local mobile sessions, supply viewport and emulation in --input.
Emulation accepts isMobile, hasTouch, deviceScaleFactor, userAgent and reducedMotion.
No service process or TCP port is required. Use --input - for sensitive action
or session JSON so values are read from stdin instead of appearing in the
process list.
`;

export async function runRuntimeCli(argv = [], deps = {}) {
  const stdout = deps.stdout ?? ((value) => process.stdout.write(value));
  const stderr = deps.stderr ?? ((value) => process.stderr.write(value));
  const operations = {
    ensureRuntime: deps.ensureRuntime ?? ensureRuntime,
    requestRuntime: deps.requestRuntime ?? requestRuntime,
    writeSessionRoute: deps.writeSessionRoute ?? writeSessionRoute,
    readSessionRoute: deps.readSessionRoute ?? readSessionRoute,
    listSessionRoutes: deps.listSessionRoutes ?? listSessionRoutes,
    removeSessionRoute: deps.removeSessionRoute ?? removeSessionRoute,
    readStdin: deps.readStdin ?? readAllStdin,
    readFile: deps.readFile ?? readFile,
  };

  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    if (argv.includes("--json")) {
      stdout(`${JSON.stringify(errorResult({
        label: LABEL.VALIDATION_FAILED,
        code: "usage_error",
        message: redactEvidenceString(parsed.error),
      }), null, 2)}\n`);
    } else {
      stderr(`${redactEvidenceString(parsed.error)}\n\n${USAGE}`);
    }
    return EXIT.USAGE;
  }
  if (parsed.help) {
    stdout(USAGE);
    return EXIT.OK;
  }

  const warnings = recordingWarnings(parsed.json, stderr);
  try {
    const outcome = await execute(parsed, operations, warnings.notify);
    if (outcome.remove_route) {
      try {
        await operations.removeSessionRoute(outcome.remove_route);
      } catch {
        /** @type {Error & { code?: string, label?: string, trace_id?: string, retry_hint?: string }} */
        const error = new Error(
          "The browser session reached a terminal state, but Browsey could not remove its routing record.",
        );
        error.code = "route_cleanup_failed";
        error.label = LABEL.TASK_FAILED;
        error.trace_id = outcome.result?.trace_id ?? null;
        error.retry_hint = "Run browsey session list to reconcile local routing state.";
        throw error;
      }
    }
    const safe = redactEvidenceData(sanitizePublicEvidenceOutput(outcome.result));
    if (outcome.kind === "start") Object.assign(safe, redactEvidenceData(warnings.fields));
    if (safe.ok && (safe.evidence?.screenshot || parsed.out)) {
      const ref = safe.evidence?.screenshot;
      const source = await readLocalScreenshot(ref).catch(() => null);
      if (source && redactEvidenceString(source.path) === source.path) ref.local_path = source.path;
      if (parsed.out) {
        if (!source) throw new Error("Cannot export a screenshot without verified local evidence.");
        await writeFile(parsed.out, source.data, { flag: "wx", mode: 0o600 });
        safe.export_path = redactEvidenceString(path.resolve(parsed.out));
      }
    }
    writeResult(stdout, safe, parsed.json, outcome.kind);
    return outcome.result?.ok === false || outcome.result?.capture?.ok === false
      ? EXIT.FAILED
      : EXIT.OK;
  } catch (error) {
    if (error?.code === "session_not_found" && parsed.session_id) {
      try {
        await operations.removeSessionRoute(parsed.session_id);
      } catch {
        // The runtime already confirmed the session is absent. Preserve that
        // useful outcome even if local routing cleanup also needs attention.
      }
      error.label = LABEL.SESSION_EXPIRED;
      error.retry_hint ??= "Start a new Browsey session.";
    }
    if (parsed.json) {
      stdout(`${JSON.stringify(redactEvidenceData({ ...warnings.fields, ...errorResult({
        label: error?.label ?? LABEL.TASK_FAILED,
        code: error?.code ?? error?.label ?? LABEL.TASK_FAILED,
        message: error?.message ?? String(error),
        trace_id: error?.trace_id ?? null,
        retry_hint: error?.retry_hint ?? null,
      }) }), null, 2)}\n`);
    } else {
      stderr(`browsey: ${redactEvidenceString(error?.message ?? String(error))}\n`);
    }
    return error?.usage === true ? EXIT.USAGE : EXIT.FAILED;
  }
}

async function execute(parsed, operations, notify) {
  if (parsed.operation === "start") {
    const supplied = parsed.input === null
      ? {}
      : await readJsonObjectInput(parsed.input, operations);
    const startInput = normalizeStartInput(supplied);
    if (parsed.url && Object.hasOwn(startInput, "url")) {
      throw usageError("Session URL may be supplied positionally or through --input, not both.");
    }
    if (parsed.provider === "local") await recordingSettings(undefined, notify);
    const runtime = await operations.ensureRuntime(parsed.provider);
    const body = {
      ...startInput,
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(parsed.lease === null ? {} : { lease: parsed.lease }),
    };
    const result = await operations.requestRuntime({
      socket_path: runtime.socket_path,
      method: "POST",
      path: "/sessions",
      body,
      ...captureRequestHeaders(parsed.capture_id),
    });
    if (ownsStartedSession(result)) {
      try {
        await operations.writeSessionRoute(result.session_id, {
          provider: parsed.provider,
          socket_path: runtime.socket_path,
        });
      } catch (cause) {
        const persistenceError = createRoutePersistenceError(cause);
        const cleanup = await cleanupUnroutedSession({
          operations,
          socket_path: runtime.socket_path,
          session_id: result.session_id,
          capture_id: parsed.capture_id,
        });
        return {
          result: {
            ok: false,
            label: LABEL.TASK_FAILED,
            session_id: result.session_id,
            trace_id: cleanup.trace_id,
            retry_hint: cleanup.ok
              ? "Retry session start."
              : "The runtime lease will retry cleanup; run browsey session list before starting more work.",
            cleanup,
            error: {
              code: "route_persistence_failed",
              message: cleanup.ok
                ? "Browsey could not persist session routing; the created session was stopped."
                : "Browsey could not persist session routing and cleanup was not confirmed.",
              cause: {
                code: persistenceError.cause_code,
                message: persistenceError.public_message,
              },
            },
          },
          kind: "start",
        };
      }
    }
    return { result, kind: "start" };
  }

  if (parsed.operation === "list") {
    return {
      result: { ok: true, sessions: await operations.listSessionRoutes() },
      kind: "list",
    };
  }

  if (parsed.operation === "batch_status") {
    // Batch ledgers are machine-local Browsey state shared by every managed
    // provider runtime, so one stable local runtime can serve status without a
    // session-to-provider route.
    const runtime = await operations.ensureRuntime("local");
    return {
      result: await operations.requestRuntime({
        socket_path: runtime.socket_path,
        method: "GET",
        path: `/batches/${parsed.ledger_id}`,
      }),
      kind: "batch_status",
    };
  }

  const route = await operations.readSessionRoute(parsed.session_id);
  if (!route) throw sessionNotTrackedError(parsed.session_id);

  let request;
  if (parsed.operation === "status") {
    request = { method: "GET", path: `/sessions/${parsed.session_id}` };
  } else if (parsed.operation === "page") {
    const body = parsed.input === null
      ? {}
      : await readJsonObjectInput(parsed.input, operations);
    request = { method: "POST", path: `/sessions/${parsed.session_id}/page_map`, body };
  } else if (parsed.operation === "stop") {
    request = { method: "DELETE", path: `/sessions/${parsed.session_id}` };
  } else if (parsed.operation === "screenshot") {
    request = parsed.screenshot_options === null
      ? {
          method: "POST",
          path: `/sessions/${parsed.session_id}/command`,
          body: { command: ["screenshot"] },
        }
      : {
          method: "POST",
          path: `/sessions/${parsed.session_id}/screenshot`,
          body: parsed.screenshot_options,
        };
  } else if (parsed.operation === "command") {
    request = {
      method: "POST",
      path: `/sessions/${parsed.session_id}/command`,
      body: {
        command: parsed.command,
        ...(parsed.lean && { lean: true }),
        ...(parsed.not_secret && { secret: false }),
      },
    };
  } else if (parsed.operation === "action") {
    const body = await readJsonObjectInput(parsed.input, operations);
    request = {
      method: "POST",
      path: `/sessions/${parsed.session_id}/action`,
      body,
    };
  } else if (parsed.operation === "batch_run") {
    const body = await readBatchInput(parsed.input, operations);
    request = {
      method: "POST",
      path: `/sessions/${parsed.session_id}/batches`,
      body,
    };
  }

  const result = await operations.requestRuntime({
    socket_path: route.socket_path,
    ...request,
    ...captureRequestHeaders(parsed.capture_id),
  });
  const terminal = parsed.operation === "stop" && (result?.ok === true || result?.label === "session_expired");
  const expired = result?.label === "session_expired";
  return {
    result,
    kind: parsed.operation,
    remove_route: terminal || expired ? parsed.session_id : null,
  };
}

function ownsStartedSession(result) {
  return typeof result?.session_id === "string" && (
    result.ok === true || result.label === LABEL.CLEANUP_FAILED
  );
}

function parseArgs(argv) {
  const separator = argv.indexOf("--");
  const cliArgs = separator === -1 ? argv : argv.slice(0, separator);
  if (cliArgs.includes("-h") || cliArgs.includes("--help")) return { ok: true, help: true };
  const [command, ...rest] = argv;
  if (command === "session") return parseSession(rest);
  if (command === "batch") return parseBatch(rest);
  if (["page", "action", "command", "screenshot"].includes(command)) {
    return parseSessionOperation(command, rest);
  }
  return { ok: false, error: command ? `Unknown runtime command: ${command}` : "A runtime command is required." };
}

function parseBatch(argv) {
  const [subcommand, ...rest] = argv;
  if (subcommand === "run") {
    return parseSessionOperation("batch_run", rest);
  }
  if (subcommand === "status") {
    const parsed = parseSessionOperation("batch_status", rest, {
      identifierName: "ledger-id",
    });
    if (parsed.ok) {
      parsed.ledger_id = parsed.session_id;
      parsed.session_id = null;
      if (!/^bld_[a-f0-9]{32}$/.test(parsed.ledger_id)) {
        return { ok: false, error: "batch status requires a valid Browsey ledger-id." };
      }
    }
    return parsed;
  }
  return {
    ok: false,
    error: subcommand
      ? `Unknown batch command: ${subcommand}`
      : "A batch command is required.",
  };
}

function parseSession(argv) {
  const [subcommand, ...rest] = argv;
  if (subcommand === "start") {
    const parsed = {
      ok: true,
      help: false,
      operation: "start",
      provider: "local",
      url: null,
      lease: null,
      capture_id: null,
      input: null,
      json: false,
    };
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--json") parsed.json = true;
      else if (arg === "--input") {
        if (parsed.input !== null) return { ok: false, error: "--input may be specified only once." };
        const value = rest[++i];
        if (value === undefined) return { ok: false, error: "--input requires JSON or -." };
        parsed.input = value;
      } else if (arg.startsWith("--input=")) {
        if (parsed.input !== null) return { ok: false, error: "--input may be specified only once." };
        parsed.input = arg.slice(8);
        if (parsed.input === "") return { ok: false, error: "--input requires JSON or -." };
      } else if (arg === "--provider") {
        const value = rest[++i];
        if (!value) return { ok: false, error: "--provider requires local or steel." };
        parsed.provider = value;
      } else if (arg.startsWith("--provider=")) parsed.provider = arg.slice(11);
      else if (arg === "--idle-lease-ms" || arg.startsWith("--idle-lease-ms=")) {
        const value = optionValue(arg, rest, i);
        if (!arg.includes("=")) i += 1;
        const parsedValue = parseLeaseMilliseconds(
          value,
          MAX_SESSION_IDLE_LEASE_MS,
          "--idle-lease-ms",
        );
        if (!parsedValue.ok) return parsedValue;
        parsed.lease ??= {};
        parsed.lease.idle_ms = parsedValue.value;
      } else if (arg === "--hard-lease-ms" || arg.startsWith("--hard-lease-ms=")) {
        const value = optionValue(arg, rest, i);
        if (!arg.includes("=")) i += 1;
        const parsedValue = parseLeaseMilliseconds(
          value,
          MAX_SESSION_HARD_LEASE_MS,
          "--hard-lease-ms",
        );
        if (!parsedValue.ok) return parsedValue;
        parsed.lease ??= {};
        parsed.lease.hard_ms = parsedValue.value;
      }
      else if (arg === "--capture") {
        const error = setCaptureId(parsed, rest[++i]);
        if (error) return { ok: false, error };
      } else if (arg.startsWith("--capture=")) {
        const error = setCaptureId(parsed, arg.slice(10));
        if (error) return { ok: false, error };
      } else if (arg === "--viewport" || arg.startsWith("--viewport=")) {
        return { ok: false, error: `Use --input '{"viewport":{"width":1280,"height":720}}' for viewport size.` };
      } else if (arg === "--lease-ms" || arg.startsWith("--lease-ms=")) {
        return { ok: false, error: "Use --idle-lease-ms and --hard-lease-ms for session leases." };
      } else if (arg.startsWith("-")) return { ok: false, error: `Unknown argument: ${arg}` };
      else if (!parsed.url) parsed.url = arg;
      else return { ok: false, error: `Unexpected extra argument: ${arg}` };
    }
    if (!new Set(["local", "steel"]).has(parsed.provider)) {
      return { ok: false, error: `Unknown provider: ${parsed.provider} (expected local or steel).` };
    }
    if (parsed.url && !isHttpUrl(parsed.url)) {
      return { ok: false, error: "Session URL must use http:// or https://. Serve the file on a local HTTP server first." };
    }
    return parsed;
  }
  if (subcommand === "list") return parseSessionOperation("list", rest, { sessionRequired: false });
  if (subcommand === "status" || subcommand === "stop") {
    return parseSessionOperation(subcommand, rest);
  }
  return { ok: false, error: subcommand ? `Unknown session command: ${subcommand}` : "A session command is required." };
}

function parseSessionOperation(operation, argv, options = {}) {
  if (operation === "command") return parseCommand(argv);
  if (operation === "screenshot") return parseScreenshot(argv);
  const parsed = {
    ok: true,
    help: false,
    operation,
    session_id: null,
    capture_id: null,
    json: false,
    input: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") parsed.json = true;
    else if (["page", "action", "batch_run"].includes(operation) && arg === "--input") {
      if (parsed.input !== null) return { ok: false, error: "--input may be specified only once." };
      const value = argv[++i];
      if (value === undefined) return { ok: false, error: "--input requires JSON or -." };
      parsed.input = value;
    } else if (["page", "action", "batch_run"].includes(operation) && arg.startsWith("--input=")) {
      if (parsed.input !== null) return { ok: false, error: "--input may be specified only once." };
      parsed.input = arg.slice(8);
      if (parsed.input === "") return { ok: false, error: "--input requires JSON or -." };
    } else if (CAPTURABLE_OPERATIONS.has(operation) && arg === "--capture") {
      const error = setCaptureId(parsed, argv[++i]);
      if (error) return { ok: false, error };
    } else if (CAPTURABLE_OPERATIONS.has(operation) && arg.startsWith("--capture=")) {
      const error = setCaptureId(parsed, arg.slice(10));
      if (error) return { ok: false, error };
    } else if (arg.startsWith("-")) return { ok: false, error: `Unknown argument: ${arg}` };
    else if (options.sessionRequired !== false && !parsed.session_id) parsed.session_id = arg;
    else return { ok: false, error: `Unexpected extra argument: ${arg}` };
  }
  if (options.sessionRequired !== false && !parsed.session_id) {
    return {
      ok: false,
      error: `${operation} requires a ${options.identifierName ?? "session-id"}.`,
    };
  }
  if (["action", "batch_run"].includes(operation) && parsed.input === null) {
    const noun = operation === "batch_run" ? "batch run" : "action";
    return { ok: false, error: `${noun} requires --input <json|->.` };
  }
  return parsed;
}

function parseScreenshot(argv) {
  const parsed = {
    ok: true,
    help: false,
    operation: "screenshot",
    session_id: null,
    capture_id: null,
    json: false,
    screenshot_options: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--capture") {
      const error = setCaptureId(parsed, argv[++i]);
      if (error) return { ok: false, error };
    } else if (arg.startsWith("--capture=")) {
      const error = setCaptureId(parsed, arg.slice(10));
      if (error) return { ok: false, error };
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const value = optionValue(arg, argv, i);
      if (!arg.includes("=")) i += 1;
      if (parsed.out || !value || value.startsWith("-")) return { ok: false, error: "--out requires a new path." };
      parsed.out = value;
    } else if (arg === "--full-page") {
      setScreenshotOption(parsed, "full_page", true);
    } else if (arg === "--annotate") {
      setScreenshotOption(parsed, "annotate", true);
    } else if (arg === "--detail" || arg.startsWith("--detail=")) {
      const value = optionValue(arg, argv, i);
      if (!arg.includes("=")) i += 1;
      if (!["low", "standard", "high"].includes(value)) {
        return { ok: false, error: "--detail requires low, standard, or high." };
      }
      setScreenshotOption(parsed, "detail", value);
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      const value = optionValue(arg, argv, i);
      if (!arg.includes("=")) i += 1;
      if (typeof value !== "string" || value.trim() === "") {
        return { ok: false, error: "--target requires a non-empty selector." };
      }
      setScreenshotOption(parsed, "target", value);
    } else if (arg === "--region" || arg.startsWith("--region=")) {
      const value = optionValue(arg, argv, i);
      if (!arg.includes("=")) i += 1;
      const region = parseScreenshotRegion(value);
      if (!region) {
        return { ok: false, error: "--region requires x,y,width,height as non-negative integers with positive dimensions." };
      }
      setScreenshotOption(parsed, "region", region);
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const value = optionValue(arg, argv, i);
      if (!arg.includes("=")) i += 1;
      if (!["png", "jpeg"].includes(value)) {
        return { ok: false, error: "--format requires png or jpeg." };
      }
      setScreenshotOption(parsed, "format", value);
    } else if (arg === "--quality" || arg.startsWith("--quality=")) {
      const value = optionValue(arg, argv, i);
      if (!arg.includes("=")) i += 1;
      if (!/^\d+$/.test(value ?? "") || Number(value) < 1 || Number(value) > 100) {
        return { ok: false, error: "--quality requires an integer from 1 to 100." };
      }
      setScreenshotOption(parsed, "quality", Number(value));
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown argument: ${arg}` };
    } else if (!parsed.session_id) {
      parsed.session_id = arg;
    } else {
      return { ok: false, error: `Unexpected extra argument: ${arg}` };
    }
  }
  if (!parsed.session_id) {
    return { ok: false, error: "screenshot requires a session-id." };
  }
  const screenshot = parsed.screenshot_options;
  if (screenshot) {
    const targetModes =
      Number(Object.hasOwn(screenshot, "target")) +
      Number(Object.hasOwn(screenshot, "region")) +
      Number(screenshot.full_page === true);
    if (targetModes > 1) {
      return { ok: false, error: "--target, --region, and --full-page are mutually exclusive." };
    }
    if (Object.hasOwn(screenshot, "quality") && screenshot.format !== "jpeg") {
      return { ok: false, error: "--quality requires --format jpeg." };
    }
  }
  return parsed;
}

function setScreenshotOption(parsed, key, value) {
  parsed.screenshot_options ??= {};
  parsed.screenshot_options[key] = value;
}

function optionValue(arg, argv, index) {
  const separator = arg.indexOf("=");
  return separator === -1 ? argv[index + 1] : arg.slice(separator + 1);
}

function parseLeaseMilliseconds(value, maximum, option) {
  if (
    typeof value !== "string" ||
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < MIN_SESSION_LEASE_MS ||
    Number(value) > maximum
  ) {
    return {
      ok: false,
      error: `${option} requires an integer from ${MIN_SESSION_LEASE_MS} to ${maximum}.`,
    };
  }
  return { ok: true, value: Number(value) };
}

function parseScreenshotRegion(value) {
  const parts = typeof value === "string" ? value.split(",") : [];
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part))) return null;
  const [x, y, width, height] = parts.map(Number);
  if (
    ![x, y, width, height].every(Number.isSafeInteger) ||
    width < 1 ||
    height < 1
  ) {
    return null;
  }
  return { x, y, width, height };
}

function parseCommand(argv) {
  const separator = argv.indexOf("--");
  if (separator === -1) return { ok: false, error: "command requires -- before the browser argv." };
  const before = argv.slice(0, separator);
  const command = argv.slice(separator + 1);
  const parsed = {
    ok: true,
    help: false,
    operation: "command",
    session_id: null,
    capture_id: null,
    json: false,
    not_secret: false,
    command,
  };
  for (let i = 0; i < before.length; i += 1) {
    const arg = before[i];
    if (arg === "--lean") { parsed.lean = true; continue; }
    if (arg === "--json") parsed.json = true;
    else if (arg === "--not-secret") parsed.not_secret = true;
    else if (arg === "--capture") {
      const error = setCaptureId(parsed, before[++i]);
      if (error) return { ok: false, error };
    } else if (arg.startsWith("--capture=")) {
      const error = setCaptureId(parsed, arg.slice(10));
      if (error) return { ok: false, error };
    } else if (!arg.startsWith("-") && !parsed.session_id) parsed.session_id = arg;
    else return { ok: false, error: `Unknown command argument: ${arg}` };
  }
  if (!parsed.session_id) return { ok: false, error: "command requires a session-id." };
  if (command.length === 0) return { ok: false, error: "command requires a non-empty browser argv." };
  return parsed;
}

function writeResult(stdout, result, json, kind) {
  if (json) {
    stdout(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (kind === "start" && result?.ok) {
    stdout(`Started ${result.session_id}${result.current_url ? ` at ${result.current_url}` : ""}\n`);
    return;
  }
  if (kind === "list") {
    if (result.sessions.length === 0) stdout("No tracked Browsey sessions.\n");
    else for (const session of result.sessions) stdout(`${session.session_id}\t${session.provider}\t${session.runtime}${session.current_url ? "\t" + session.current_url : ""}\n`);
    return;
  }
  stdout(`${JSON.stringify(result, null, 2)}\n`);
}

async function readJsonObjectInput(input, operations) {
  const raw = input === "-" ? await operations.readStdin() : input;
  return parseJsonObjectInput(raw);
}

async function readBatchInput(input, operations) {
  let raw;
  if (input === "-") {
    raw = await operations.readStdin();
  } else if (/^\s*[{[]/.test(input)) {
    raw = input;
  } else {
    try {
      raw = await operations.readFile(input, "utf8");
    } catch {
      throw usageError("--input must name a readable Batch Plan JSON file.");
    }
  }
  const body = parseJsonObjectInput(raw);
  return Object.hasOwn(body, "plan") ? body : { plan: body };
}

function parseJsonObjectInput(raw) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw usageError("--input must contain a valid JSON object.");
  }
  if (!body || Object.getPrototypeOf(body) !== Object.prototype) {
    throw usageError("--input must contain a JSON object.");
  }
  return body;
}

function normalizeStartInput(value) {
  const deviceKeys = ["userAgent", "isMobile", "hasTouch", "deviceScaleFactor", "reducedMotion"];
  const specified = deviceKeys.filter(key => Object.hasOwn(value, key));
  if (specified.length) {
    if (Object.hasOwn(value, "emulation")) throw usageError("Specify device settings together inside emulation or at the top level.");
    value.emulation = Object.fromEntries(specified.map(key => [key, value[key]]));
    for (const key of specified) delete value[key];
  }
  const allowed = new Set([
    "url",
    "profile_key",
    "storage_state",
    "viewport",
    "emulation",
    "live_view",
    "network_policy",
    "profile_writeback",
  ]);
  for (const field of Object.keys(value)) {
    if (!allowed.has(field)) {
      throw usageError(`Session --input contains unsupported field: ${field}.`);
    }
  }
  return value;
}

async function cleanupUnroutedSession({ operations, socket_path, session_id, capture_id }) {
  let last = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      last = await operations.requestRuntime({
        socket_path,
        method: "DELETE",
        path: `/sessions/${session_id}`,
        ...captureRequestHeaders(capture_id),
      });
      if (last?.ok === true || last?.label === LABEL.SESSION_EXPIRED) {
        return {
          ok: true,
          label: last?.label ?? LABEL.TASK_SUCCEEDED,
          trace_id: last?.trace_id ?? null,
          retry_hint: null,
        };
      }
    } catch (error) {
      last = {
        ok: false,
        label: error?.label ?? LABEL.TASK_FAILED,
        trace_id: error?.trace_id ?? null,
        retry_hint: error?.retry_hint ?? null,
        error: { message: error?.message ?? String(error) },
      };
    }
  }
  return {
    ok: false,
    label: last?.label ?? LABEL.TASK_FAILED,
    trace_id: last?.trace_id ?? null,
    retry_hint: last?.retry_hint ?? null,
    error: {
      code: last?.error?.code ?? "cleanup_failed",
      message: last?.error?.message ?? "Session cleanup was not confirmed.",
    },
  };
}

function errorResult({ label, code, message, trace_id = null, retry_hint = null }) {
  return {
    ok: false,
    label,
    trace_id,
    retry_hint,
    error: {
      code,
      message: redactEvidenceString(message),
    },
  };
}

function usageError(message) {
  /** @type {Error & { usage?: boolean, code?: string, label?: string }} */
  const error = new Error(message);
  error.usage = true;
  error.code = "usage_error";
  error.label = LABEL.VALIDATION_FAILED;
  return error;
}

function sessionNotTrackedError(sessionId) {
  /** @type {Error & { code?: string, label?: string, retry_hint?: string }} */
  const error = new Error(`Session ${sessionId} is not tracked by this Browsey installation (BROWSEY_HOME=${browseyHome()}). Use the same BROWSEY_HOME and package as session start, then run browsey session list.`);
  error.code = "session_not_found";
  error.label = LABEL.SESSION_EXPIRED;
  error.retry_hint = "Check browsey session list in the original BROWSEY_HOME before opening a replacement.";
  return error;
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function setCaptureId(parsed, value) {
  if (value === undefined || value === "") {
    return "--capture requires a capture ID.";
  }
  if (parsed.capture_id !== null) {
    return "--capture may be specified only once.";
  }
  try {
    parsed.capture_id = validateCaptureId(value);
    return null;
  } catch {
    return "--capture must be a valid bcp_ capture ID.";
  }
}

function captureRequestHeaders(captureId) {
  return captureId
    ? { headers: { "x-browsey-capture-id": captureId } }
    : {};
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

if (isMainModule(import.meta.url)) {
  process.exitCode = await runRuntimeCli(process.argv.slice(2));
}
