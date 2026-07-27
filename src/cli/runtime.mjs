import process from "node:process";
import { fileURLToPath } from "node:url";

import { validateCaptureId } from "../capture/schema.mjs";
import {
  redactEvidenceData,
  redactEvidenceString,
  sanitizePublicEvidenceOutput,
} from "../core/evidence.mjs";
import { LABEL } from "../core/labels.mjs";
import {
  ensureRuntime,
  listSessionRoutes,
  readSessionRoute,
  removeSessionRoute,
  requestRuntime,
  writeSessionRoute,
} from "./runtime-transport.mjs";

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
const CAPTURABLE_OPERATIONS = new Set(["start", "stop", "page", "action", "command", "screenshot"]);
const USAGE = `Usage:
  browsey session start [url] [--provider <local|steel>] [--capture <capture-id>] [--json]
  browsey session status <session-id> [--json]
  browsey session list [--json]
  browsey session stop <session-id> [--capture <capture-id>] [--json]
  browsey page <session-id> [--capture <capture-id>] [--json]
  browsey action <session-id> --input <json|-> [--capture <capture-id>] [--json]
  browsey command <session-id> [--capture <capture-id>] [--json] -- <browser argv...>
  browsey screenshot <session-id> [--capture <capture-id>] [--json]

The default local runtime starts automatically over an owner-only Unix socket.
No service process or TCP port is required. Use --input - for sensitive action
values so they are read from stdin instead of appearing in the process list.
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
  };

  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    if (argv.includes("--json")) {
      stdout(`${JSON.stringify(errorResult({
        label: LABEL.VALIDATION_FAILED,
        code: "usage_error",
        message: parsed.error,
      }), null, 2)}\n`);
    } else {
      stderr(`${parsed.error}\n\n${USAGE}`);
    }
    return EXIT.USAGE;
  }
  if (parsed.help) {
    stdout(USAGE);
    return EXIT.OK;
  }

  try {
    const outcome = await execute(parsed, operations);
    if (outcome.remove_route) {
      try {
        await operations.removeSessionRoute(outcome.remove_route);
      } catch {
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
      error.retry_hint = "Start a new Browsey session.";
    }
    if (parsed.json) {
      stdout(`${JSON.stringify(redactEvidenceData(errorResult({
        label: error?.label ?? LABEL.TASK_FAILED,
        code: error?.code ?? error?.label ?? LABEL.TASK_FAILED,
        message: error?.message ?? String(error),
        trace_id: error?.trace_id ?? null,
        retry_hint: error?.retry_hint ?? null,
      })), null, 2)}\n`);
    } else {
      stderr(`browsey: ${redactEvidenceString(error?.message ?? String(error))}\n`);
    }
    return error?.usage === true ? EXIT.USAGE : EXIT.FAILED;
  }
}

async function execute(parsed, operations) {
  if (parsed.operation === "start") {
    const runtime = await operations.ensureRuntime(parsed.provider);
    const result = await operations.requestRuntime({
      socket_path: runtime.socket_path,
      method: "POST",
      path: "/sessions",
      body: parsed.url ? { url: parsed.url } : {},
      ...captureRequestHeaders(parsed.capture_id),
    });
    if (ownsStartedSession(result)) {
      try {
        await operations.writeSessionRoute(result.session_id, {
          provider: parsed.provider,
          socket_path: runtime.socket_path,
        });
      } catch {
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

  const route = await operations.readSessionRoute(parsed.session_id);
  if (!route) throw sessionNotTrackedError(parsed.session_id);

  let request;
  if (parsed.operation === "status") {
    request = { method: "GET", path: `/sessions/${parsed.session_id}` };
  } else if (parsed.operation === "page") {
    request = { method: "POST", path: `/sessions/${parsed.session_id}/page_map`, body: {} };
  } else if (parsed.operation === "stop") {
    request = { method: "DELETE", path: `/sessions/${parsed.session_id}` };
  } else if (parsed.operation === "screenshot") {
    request = {
      method: "POST",
      path: `/sessions/${parsed.session_id}/command`,
      body: { command: ["screenshot"] },
    };
  } else if (parsed.operation === "command") {
    request = {
      method: "POST",
      path: `/sessions/${parsed.session_id}/command`,
      body: { command: parsed.command },
    };
  } else if (parsed.operation === "action") {
    const raw = parsed.input === "-" ? await operations.readStdin() : parsed.input;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw usageError("--input must contain a valid JSON object.");
    }
    if (!body || Object.getPrototypeOf(body) !== Object.prototype) {
      throw usageError("--input must contain a JSON object.");
    }
    request = {
      method: "POST",
      path: `/sessions/${parsed.session_id}/action`,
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
  if (["page", "action", "command", "screenshot"].includes(command)) {
    return parseSessionOperation(command, rest);
  }
  return { ok: false, error: command ? `Unknown runtime command: ${command}` : "A runtime command is required." };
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
      capture_id: null,
      json: false,
    };
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--json") parsed.json = true;
      else if (arg === "--provider") {
        const value = rest[++i];
        if (!value) return { ok: false, error: "--provider requires local or steel." };
        parsed.provider = value;
      } else if (arg.startsWith("--provider=")) parsed.provider = arg.slice(11);
      else if (arg === "--capture") {
        const error = setCaptureId(parsed, rest[++i]);
        if (error) return { ok: false, error };
      } else if (arg.startsWith("--capture=")) {
        const error = setCaptureId(parsed, arg.slice(10));
        if (error) return { ok: false, error };
      } else if (arg.startsWith("-")) return { ok: false, error: `Unknown argument: ${arg}` };
      else if (!parsed.url) parsed.url = arg;
      else return { ok: false, error: `Unexpected extra argument: ${arg}` };
    }
    if (!new Set(["local", "steel"]).has(parsed.provider)) {
      return { ok: false, error: `Unknown provider: ${parsed.provider} (expected local or steel).` };
    }
    if (parsed.url && !isHttpUrl(parsed.url)) {
      return { ok: false, error: "Session URL must use http:// or https://." };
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
    else if (operation === "action" && arg === "--input") {
      const value = argv[++i];
      if (value === undefined) return { ok: false, error: "--input requires JSON or -." };
      parsed.input = value;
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
    return { ok: false, error: `${operation} requires a session-id.` };
  }
  if (operation === "action" && parsed.input === null) {
    return { ok: false, error: "action requires --input <json|->." };
  }
  return parsed;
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
    command,
  };
  for (let i = 0; i < before.length; i += 1) {
    const arg = before[i];
    if (arg === "--json") parsed.json = true;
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
    else for (const session of result.sessions) stdout(`${session.session_id}\t${session.provider}\t${session.runtime}\n`);
    return;
  }
  stdout(`${JSON.stringify(result, null, 2)}\n`);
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
  const error = new Error(message);
  error.usage = true;
  return error;
}

function sessionNotTrackedError(sessionId) {
  const error = new Error(`Session ${sessionId} is not tracked by this Browsey installation.`);
  error.code = "session_not_found";
  error.label = LABEL.SESSION_EXPIRED;
  error.retry_hint = "Start a new Browsey session.";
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await runRuntimeCli(process.argv.slice(2));
}
