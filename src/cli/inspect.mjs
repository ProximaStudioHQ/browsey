// `browsey inspect` CLI — the one-shot "look at the page" command.
//
// `runInspectCli(argv, deps)` opens a URL against an injectable BrowseyClient,
// waits a settle interval (so mount-time console output lands in the captured
// window), takes a page_map, and prints what is there: final URL, visible
// text, elements (ref/role/label), and the settle step's console/network
// evidence. Inspect is a look, not a verdict: page-side console errors and
// failed requests are reported as facts and never change the exit code. It
// returns an exit code; it never throws and never calls process.exit (the
// thin `main` does that).
//
// Exit codes:
//   0  inspection succeeded (even if the page has errors / failing requests)
//   1  the inspection itself failed (could not start / open / map the page)
//   2  usage error
//
// `deps.createClient` is injectable so tests drive a fake client (no browser).
// The default builds a local-adapter-backed BrowseyClient.

import process from "node:process";
import { fileURLToPath } from "node:url";

import { createBrowsey } from "../browsey.mjs";
import { redactEvidenceData, redactEvidenceString } from "../core/evidence.mjs";
import { createLocalAdapter } from "../providers/local/index.mjs";

const USAGE = `Usage:
  browsey inspect <url> [--json] [--screenshot] [--settle <ms>]

One-shot page inspection for suite authoring: opens the URL in a local
headless browser, waits for the page to settle, and reports the final URL,
visible text, elements (ref/role/label), and the console/network evidence
captured during the settle window.

Inspect is a look, not a verdict: console errors and failed requests on the
page are reported as facts but do NOT change the exit code.

Options:
  --json           Emit the machine-readable structured result (deep-redacted)
                   instead of the readable report.
  --screenshot     Also capture a screenshot and print its evidence ref.
  --settle <ms>    Milliseconds to wait after open before reading evidence
                   (default 500; 0 disables the wait). The settle wait is what
                   lets mount-time console output land in the captured window;
                   with 0, no console/network evidence is captured at all.
  --help           Show this help.

Coverage note: the network observer attaches only after the page load
completes, so mount-time network REQUESTS are never captured (the report
discloses each capture window). Mount-time CONSOLE output IS captured (native
buffer read during the settle step).

Exit codes: 0 = inspection succeeded (page errors included as facts),
1 = the inspection itself failed (could not start/open/map), 2 = usage error.
`;

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

const DEFAULT_SETTLE_MS = 500;
const TEXT_CAP = 500;
const ELEMENTS_CAP = 40;

function defaultCreateClient() {
  return createBrowsey({ adapter: createLocalAdapter() });
}

export async function runInspectCli(argv = [], deps = {}) {
  const createClient = deps.createClient ?? defaultCreateClient;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));

  const args = parseArgs(argv);
  if (!args.ok) {
    stderr(`${args.error}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (args.help) {
    stdout(USAGE);
    return EXIT.OK;
  }
  if (!args.url) {
    stderr(`A url is required.\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  // inspectPage never throws: driver errors come back as { ok:false, error }
  // and the session is stopped in its finally, so the CLI never leaks a
  // browser session or an uncaught exception.
  let inspection;
  try {
    inspection = await inspectPage(createClient(), args);
  } catch (error) {
    inspection = { ok: false, error: errorMessage(error) };
  }

  if (!inspection.ok) {
    stderr(`Inspection failed: ${redactEvidenceString(inspection.error)}\n`);
    return EXIT.FAILED;
  }

  if (args.json) {
    // Egress-boundary redaction, mirroring `browsey verify --json`: the result
    // embeds raw receipt material (final URL, page text, element values,
    // console/network entries) that can carry tokens or credentials.
    // Deep-redact with the canonical key-aware redactor before stdout.
    stdout(`${JSON.stringify(redactEvidenceData(inspection.result), null, 2)}\n`);
  } else {
    stdout(formatReport(inspection.result));
  }
  return EXIT.OK;
}

function parseArgs(argv) {
  const args = {
    ok: true,
    help: false,
    json: false,
    screenshot: false,
    settleMs: DEFAULT_SETTLE_MS,
    url: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--screenshot":
        args.screenshot = true;
        break;
      case "--settle": {
        const value = argv[i + 1];
        const ms = Number(value);
        if (value === undefined || !Number.isInteger(ms) || ms < 0) {
          return {
            ok: false,
            error: `--settle requires a non-negative integer in milliseconds${
              value === undefined ? "" : `, got: ${value}`
            }`,
          };
        }
        args.settleMs = ms;
        i += 1;
        break;
      }
      default:
        if (arg.startsWith("-")) {
          return { ok: false, error: `Unknown flag: ${arg}` };
        }
        if (args.url) {
          return { ok: false, error: `Unexpected extra argument: ${arg}` };
        }
        args.url = arg;
    }
  }
  return args;
}

// Drive the one-shot inspection: start_session(url) -> settle wait ->
// page_map -> optional screenshot. stop_session ALWAYS runs (finally) once a
// session id is known, even when a step fails or throws.
async function inspectPage(client, args) {
  let sessionId = null;
  try {
    const start = await client.start_session({ url: args.url }, {});
    sessionId = start.session_id ?? start.session?.session_id ?? null;
    if (!start.ok) {
      return { ok: false, error: receiptError(start, "could not open the page") };
    }

    let currentUrl = start.current_url ?? args.url;

    // Settle wait. Its receipt is the run's only evidence-carrying step: the
    // local adapter reads the native console buffer (which HAS the mount-time
    // output) and the injected network observer (post-load only) at this step.
    // A failed wait is not an inspection failure — evidence just stays empty.
    let evidence = null;
    if (args.settleMs > 0) {
      const settle = await client.run_command(
        { session_id: sessionId, command: ["wait", String(args.settleMs)] },
        {},
      );
      if (settle.current_url) currentUrl = settle.current_url;
      evidence = {
        console: settle.evidence?.console ?? null,
        network: settle.evidence?.network ?? null,
      };
    }

    const mapped = await client.page_map({ session_id: sessionId }, {});
    if (!mapped.ok) {
      return { ok: false, error: receiptError(mapped, "could not map the page") };
    }
    if (mapped.current_url) currentUrl = mapped.current_url;

    let screenshot = null;
    if (args.screenshot) {
      screenshot = await captureScreenshot(client, sessionId);
    }

    return {
      ok: true,
      result: {
        ok: true,
        url: currentUrl,
        settle_ms: args.settleMs,
        page_map: mapped.page_map ?? null,
        console: evidence?.console ?? null,
        network: evidence?.network ?? null,
        screenshot,
      },
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (sessionId) await safeStop(client, sessionId);
  }
}

// Best-effort: a screenshot failure must never mask the inspection result.
async function captureScreenshot(client, sessionId) {
  try {
    const receipt = await client.run_command(
      { session_id: sessionId, command: ["screenshot"] },
      {},
    );
    const artifact = receipt?.evidence?.screenshot;
    return artifact && (artifact.evidence_id || artifact.ref) ? artifact : null;
  } catch {
    return null;
  }
}

async function safeStop(client, sessionId) {
  try {
    await client.stop_session({ session_id: sessionId }, {});
  } catch {
    // stop_session is best-effort cleanup; a failure must not mask the result.
  }
}

// Readable report. Egress-boundary redaction is the SAME two-layer discipline
// as `browsey verify`'s summary:
//   1. key-aware deep redaction of every structure before it is flattened into
//      lines (redactEvidenceData on page_map / console / network) — catches
//      secrets under sensitive key NAMES (value, token, ...) while the key is
//      still visible;
//   2. per-line string scrubbing of the whole report (redactEvidenceString) —
//      catches secret-SHAPED substrings (Bearer/JWT, token=..., basic-auth
//      URLs) anywhere in free text.
function formatReport(result) {
  const pageMap = redactEvidenceData(result.page_map ?? {});
  const lines = [];

  lines.push(`URL: ${result.url ?? "(unknown)"}`);
  lines.push("");
  lines.push(...formatText(pageMap));
  lines.push("");
  lines.push(...formatElements(pageMap));
  lines.push("");
  lines.push(...formatConsole(result.console));
  lines.push("");
  lines.push(...formatNetwork(result.network));
  if (result.screenshot) {
    lines.push("");
    lines.push(`Screenshot: ${formatEvidenceRef(result.screenshot)}`);
  }
  lines.push("");
  return lines.map(redactEvidenceString).join("\n");
}

function formatText(pageMap) {
  const text = typeof pageMap.text === "string" ? pageMap.text : "";
  if (!text) return ["Visible text: (none captured)"];
  const capped = text.length > TEXT_CAP;
  const header = capped
    ? `Visible text (first ${TEXT_CAP} of ${text.length} chars):`
    : "Visible text:";
  const shown = capped ? `${text.slice(0, TEXT_CAP)}…` : text;
  return [header, ...shown.split("\n").map((line) => `  ${line}`)];
}

function formatElements(pageMap) {
  const elements = Array.isArray(pageMap.elements) ? pageMap.elements : [];
  if (elements.length === 0) return ["Elements: (none)"];
  const shown = elements.slice(0, ELEMENTS_CAP);
  const lines = [`Elements (${shown.length} of ${elements.length}):`];
  for (const element of shown) {
    const label = element.label ? ` ${JSON.stringify(element.label)}` : "";
    lines.push(`  ${element.ref ?? "(no ref)"}  ${element.role ?? "unknown"}${label}`);
  }
  if (elements.length > shown.length) {
    lines.push(`  … ${elements.length - shown.length} more (truncated)`);
  }
  return lines;
}

function formatConsole(block) {
  if (!block) return ["Console: (not captured — settle disabled)"];
  const data = redactEvidenceData(block);
  const entries = data.entries ?? [];
  const issues = data.issues ?? [];
  const lines = [
    `Console (${watchedWord(data.watched)}): ${count(entries, "entry", "entries")}, ${count(
      issues,
      "issue",
      "issues",
    )}${data.truncated ? ", truncated" : ""}`,
  ];
  for (const entry of entries) {
    lines.push(`  [${entry.level ?? "log"}] ${entry.text ?? ""}`);
  }
  return lines;
}

function formatNetwork(block) {
  if (!block) return ["Network: (not captured — settle disabled)"];
  const data = redactEvidenceData(block);
  const entries = data.entries ?? [];
  const failing = data.failing ?? [];
  const lines = [
    `Network (${watchedWord(data.watched)}, window: ${data.capture_window ?? "unknown"}): ${count(
      entries,
      "entry",
      "entries",
    )}, ${failing.length} failing${data.truncated ? ", truncated" : ""}`,
    "  note: the observer attaches post-load — mount-time requests are not captured",
  ];
  for (const entry of failing) {
    lines.push(`  FAILING ${formatNetworkEntry(entry)}`);
  }
  for (const entry of entries) {
    lines.push(`  ${formatNetworkEntry(entry)}`);
  }
  return lines;
}

// The file artifact store returns `ref` as an OBJECT ({ kind:"file", path,
// ... }); string refs come from other stores and fakes. Render something a
// human can open either way.
function formatEvidenceRef(artifact) {
  if (typeof artifact.ref === "string") return artifact.ref;
  if (typeof artifact.ref?.path === "string") return artifact.ref.path;
  return artifact.evidence_id ?? "(unrecorded)";
}

function formatNetworkEntry(entry) {
  if (!entry || typeof entry !== "object") return String(entry);
  if (typeof entry.url === "string") {
    const status = entry.status === undefined ? "" : ` ${entry.status}`;
    return `${entry.method ?? "GET"} ${entry.url}${status}`;
  }
  return JSON.stringify(entry);
}

function watchedWord(watched) {
  return watched === true ? "watched" : "UNWATCHED";
}

function count(list, singular, plural) {
  return `${list.length} ${list.length === 1 ? singular : plural}`;
}

function receiptError(receipt, fallback) {
  const message = receipt?.error?.message ?? receipt?.label ?? fallback;
  return `${fallback} (${message})`;
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

// --- thin entry point ------------------------------------------------------

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === process.argv[1];
  } catch {
    return false;
  }
}

async function main() {
  const code = await runInspectCli(process.argv.slice(2), {});
  process.exit(code);
}

if (isMainModule()) {
  main();
}
