// `browsey serve` CLI — start the Browsey HTTP service.
//
// `runServeCli(argv, deps)` builds a BrowseyClient over the chosen provider,
// wires the optional OpenAI-compatible brain from the env (BROWSEY_BRAIN_API_KEY
// or OPENROUTER_API_KEY, plus BROWSEY_BRAIN_MODEL -> createOpenAICompatibleBrain),
// and starts `createHttpServer` on --host/--port. Auth comes from BROWSEY_API_KEY;
// without a key the server refuses to start unless --insecure is passed (a
// loopback-only dev escape hatch).
//
// For terminal cases (--help, a usage/config error) it returns an EXIT code.
// For the running case it starts listening and returns `{ server, drain }` —
// the server keeps the event loop alive, so the process stays up. Tests inject
// `deps.createServer`/`deps.createClient` and NEVER bind a real port; the owner
// runs the real service.
//
// `deps` (all injectable for tests): createClient, createServer, createBrain,
// env, stdout, stderr.

import process from "node:process";
import { isIP } from "node:net";

import { createOpenAICompatibleBrain } from "../brain/openai-compatible.mjs";
import { drainHttpServer, createHttpServer } from "../http/server.mjs";
import { DEFAULT_DRAIN_TIMEOUT_MS } from "../http/session-lifecycle.mjs";
import { createProviderClient } from "./provider-client.mjs";
import { isMainModule } from "./is-main-module.mjs";

const USAGE = `Usage:
  browsey serve [--provider <local|steel>] [--port <n>] [--host <addr>] [--insecure]

Starts the Browsey HTTP service: a single BrowseyClient exposed over JSON routes
(GET /health, GET /capabilities, GET /sessions, GET /sessions/:id,
POST /sessions, POST /sessions/:id/command,
POST /sessions/:id/action, POST /sessions/:id/page_map,
POST /sessions/:id/prompt, DELETE /sessions/:id).
Capture and Recipe lifecycle routes are enabled under /captures and /recipes,
including promotion, validation, activation, replay, rollback, and retirement.
Operation responses are the raw, already-redacted Browsey receipts; session
status routes expose only lifecycle and lease metadata.

Options:
  --provider <name> Browser runtime: "local" (default) drives local Chromium;
                    "steel" drives a hosted Steel session (requires STEEL_API_KEY;
                    optional STEEL_USE_PROXY / STEEL_SOLVE_CAPTCHA).
  --port <n>        Port to listen on (default: $PORT or 3000).
  --host <addr>     Address to bind (default: 127.0.0.1).
  --insecure        Allow starting WITHOUT BROWSEY_API_KEY. Only for a
                    loopback-only dev listener; never expose a keyless port.
  --help            Show this help.

Environment:
  BROWSEY_API_KEY   Bearer token clients must send (Authorization: Bearer ...).
                    Required unless --insecure.
  BROWSEY_BRAIN_API_KEY  Brain credential (falls back to OPENROUTER_API_KEY). With
                    BROWSEY_BRAIN_MODEL, wires the optional OpenAI-compatible brain
                    so /prompt works out of the box. Optional; core never reads it.
  BROWSEY_BRAIN_MODEL    Model slug for the brain, e.g. anthropic/claude-3.5-sonnet
                    or openai/gpt-4o. Required to wire the brain.
  BROWSEY_BRAIN_BASE_URL OpenAI-compatible endpoint (default: OpenRouter,
                    https://openrouter.ai/api/v1).
  BROWSEY_BRAIN_MAX_TOKENS Completion-token limit for each brain reply
                    (default: 1024; allowed: 1-131072).
  PORT              Default port when --port is omitted.
`;

const EXIT = Object.freeze({ OK: 0, USAGE: 2 });
const DEFAULT_PORT = 3000;
const DEFAULT_HOST = "127.0.0.1";
const MAX_BRAIN_MAX_TOKENS = 131_072;

export async function runServeCli(argv = [], deps = {}) {
  const createClient = deps.createClient ?? createProviderClient;
  const createServer = deps.createServer ?? createHttpServer;
  const createBrain = deps.createBrain ?? createOpenAICompatibleBrain;
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));

  const args = parseArgs(argv, env);
  if (!args.ok) {
    stderr(`${args.error}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (args.help) {
    stdout(USAGE);
    return EXIT.OK;
  }
  if (args.insecure && !isLoopbackHost(args.host)) {
    stderr(
      "browsey serve: --insecure may only bind a loopback host " +
        "(127.0.0.1, ::1, or localhost).\n",
    );
    return EXIT.USAGE;
  }
  const brainMaxTokens = parseBrainMaxTokens(env.BROWSEY_BRAIN_MAX_TOKENS);
  if (!brainMaxTokens.ok) {
    stderr(`${brainMaxTokens.error}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  const apiKey = env.BROWSEY_API_KEY || undefined;
  // Provider-neutral brain wiring: a brain is wired only when BOTH a credential
  // (BROWSEY_BRAIN_API_KEY, or OPENROUTER_API_KEY as a fallback) AND a model are
  // present. Otherwise start with no brain, so /prompt returns brain_required.
  const brainApiKey = env.BROWSEY_BRAIN_API_KEY || env.OPENROUTER_API_KEY;
  const brainModel = env.BROWSEY_BRAIN_MODEL;
  const brain =
    brainApiKey && brainModel
      ? createBrain({
          apiKey: brainApiKey,
          model: brainModel,
          baseURL: env.BROWSEY_BRAIN_BASE_URL || undefined,
          maxTokens: brainMaxTokens.value,
        })
      : undefined;

  let server;
  try {
    const client = createClient({ provider: args.provider });
    server = createServer({
      client,
      apiKey,
      brain,
      insecure: args.insecure,
      recipes: true,
    });
  } catch (error) {
    // Missing key without --insecure, a missing STEEL_API_KEY, etc. — a
    // configuration error, not a runtime failure.
    stderr(`browsey serve: ${errorMessage(error)}\n`);
    return EXIT.USAGE;
  }

  try {
    await listen(server, args.port, args.host);
  } catch (error) {
    stderr(`browsey serve: could not listen on ${args.host}:${args.port} (${errorMessage(error)})\n`);
    return EXIT.USAGE;
  }

  const port = server.address()?.port ?? args.port;
  stdout(
    `browsey serve listening on http://${args.host}:${port} ` +
      `(provider: ${args.provider}, auth: ${apiKey ? "bearer" : "INSECURE — no key"}, ` +
      `brain: ${brain ? `openai-compatible (${brainModel})` : "none"})\n`,
  );
  return {
    server,
    drain: (options) => drainHttpServer(server, options),
  };
}

/**
 * Own SIGINT/SIGTERM for a listening Browsey server and converge both signals
 * on the same bounded, idempotent drain. The injected target/process/drain
 * arguments keep the ownership contract independently testable.
 */
/**
 * @param {{
 *   server?: import("node:http").Server, signalTarget?: NodeJS.Process,
 *   processLike?: NodeJS.Process, timeoutMs?: number, drain?: Function, stderr?: Function,
 * }} [options]
 */
export function installServeSignalHandlers({
  server,
  signalTarget = process,
  processLike = process,
  timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  drain = drainHttpServer,
  stderr = (value) => process.stderr.write(value),
} = {}) {
  let shutdownPromise = null;
  const onSigint = () => { void shutdown("SIGINT"); };
  const onSigterm = () => { void shutdown("SIGTERM"); };

  const removeHandlers = () => {
    const remove = signalTarget.off?.bind(signalTarget) ?? signalTarget.removeListener.bind(signalTarget);
    remove("SIGINT", onSigint);
    remove("SIGTERM", onSigterm);
  };
  const shutdown = (signal = "SIGTERM") => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = Promise.resolve()
      .then(() => drain(server, {
        timeout_ms: timeoutMs,
        reason: `signal_${String(signal).toLowerCase()}`,
      }))
      .then((result) => {
        if (result?.ok === true) {
          processLike.exitCode = 0;
        } else {
          processLike.exitCode = 1;
          stderr("browsey serve: shutdown timed out or was incomplete.\n");
        }
        return result;
      })
      .catch(() => {
        processLike.exitCode = 1;
        stderr("browsey serve: shutdown failed.\n");
        return { ok: false, timed_out: false, remaining_session_ids: [] };
      })
      .finally(removeHandlers);
    return shutdownPromise;
  };
  signalTarget.on("SIGINT", onSigint);
  signalTarget.on("SIGTERM", onSigterm);

  return Object.freeze({
    shutdown,
    done: () => shutdownPromise ?? Promise.resolve(null),
    dispose: removeHandlers,
  });
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("error", onError);
      reject(error);
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
}

function parseArgs(argv, env) {
  const args = {
    ok: true,
    help: false,
    provider: "local",
    port: defaultPort(env),
    host: DEFAULT_HOST,
    insecure: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--insecure":
        args.insecure = true;
        break;
      case "--provider": {
        const value = argv[++i];
        if (!value || value.startsWith("-")) {
          return { ok: false, error: "--provider requires a value (local or steel)." };
        }
        args.provider = value;
        break;
      }
      case "--port": {
        const value = argv[++i];
        const parsed = parsePort(value);
        if (!parsed.ok) return parsed;
        args.port = parsed.port;
        break;
      }
      case "--host": {
        const value = argv[++i];
        if (!value || value.startsWith("-")) {
          return { ok: false, error: "--host requires a value." };
        }
        args.host = value;
        break;
      }
      default: {
        if (arg.startsWith("--provider=")) {
          args.provider = arg.slice("--provider=".length);
          break;
        }
        if (arg.startsWith("--port=")) {
          const parsed = parsePort(arg.slice("--port=".length));
          if (!parsed.ok) return parsed;
          args.port = parsed.port;
          break;
        }
        if (arg.startsWith("--host=")) {
          args.host = arg.slice("--host=".length);
          break;
        }
        return { ok: false, error: `Unknown argument: ${arg}` };
      }
    }
  }
  if (args.provider !== "local" && args.provider !== "steel") {
    return { ok: false, error: `Unknown provider: ${args.provider} (expected local or steel).` };
  }
  return args;
}

function defaultPort(env) {
  const parsed = parsePort(env.PORT);
  return parsed.ok ? parsed.port : DEFAULT_PORT;
}

function parseBrainMaxTokens(value) {
  if (value === undefined || value === "") {
    return { ok: true, value: undefined };
  }
  if (!/^\d+$/.test(value)) {
    return {
      ok: false,
      error: `BROWSEY_BRAIN_MAX_TOKENS must be an integer between 1 and ${MAX_BRAIN_MAX_TOKENS}.`,
    };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_BRAIN_MAX_TOKENS) {
    return {
      ok: false,
      error: `BROWSEY_BRAIN_MAX_TOKENS must be between 1 and ${MAX_BRAIN_MAX_TOKENS}.`,
    };
  }
  return { ok: true, value: parsed };
}

function parsePort(value) {
  if (value === undefined || value === "" || !/^\d+$/.test(value)) {
    return { ok: false, error: `--port requires a port number (1-65535)${value === undefined ? "" : `, got: ${value}`}.` };
  }
  const port = Number(value);
  if (port < 1 || port > 65535) {
    return { ok: false, error: `--port must be between 1 and 65535, got: ${value}.` };
  }
  return { ok: true, port };
}

function isLoopbackHost(host) {
  const normalized = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (normalized === "localhost") return true;
  const family = isIP(normalized);
  if (family === 4) return normalized.split(".")[0] === "127";
  if (family === 6) return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
  return false;
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

// --- thin entry point ------------------------------------------------------

async function main() {
  const result = await runServeCli(process.argv.slice(2), {});
  // A number means a terminal case (help / usage / config error); exit with it.
  // Otherwise the server is listening and owns graceful SIGINT/SIGTERM cleanup.
  if (typeof result === "number") {
    process.exitCode = result;
    return;
  }
  installServeSignalHandlers({ server: result.server });
}

if (isMainModule(import.meta.url)) {
  main();
}
