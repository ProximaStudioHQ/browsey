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

import { createBrowsey } from "../browsey.mjs";
import { localStore, recordingWarnings } from "./records.mjs";
import { redactEvidenceData, redactEvidenceString } from "../core/evidence.mjs";
import { createLocalAdapter } from "../providers/local/index.mjs";
import { stopSessionWithRetry } from "../verify/cleanup.mjs";
import { isMainModule } from "./is-main-module.mjs";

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
  --screenshot     Also capture a screenshot and print its evidence ref. If the
                   screenshot fails, inspection exits 1 with the provider error.
  --settle <ms>    Milliseconds to wait after open before reading evidence
                   (default 500; 0 disables the wait; max 25000 — longer
                   waits exceed what the local browser daemon can execute).
                   The settle wait is what lets mount-time console output
                   land in the captured window; with 0, no console/network
                   evidence is captured at all.
  --help           Show this help.

Coverage note: the network observer attaches only after the page load
completes, so mount-time network REQUESTS are never captured (the report
discloses each capture window). Mount-time CONSOLE output IS captured (native
buffer read during the settle step).

Redaction note: output redaction is key- and shape-based (Bearer/JWT tokens,
token=/password= pairs, sensitive keys). A bare secret rendered in page text
or an element label (e.g. an sk-live-... key printed on the page) has no
recognizable shape and WILL print — treat inspected page text accordingly.

Exit codes: 0 = inspection succeeded (page errors included as facts),
1 = the inspection itself failed (could not start/open/map), 2 = usage error.
`;

const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

const DEFAULT_SETTLE_MS = 500;
// Cap probed live, not chosen from the validator's 120000 timeout ceiling:
// agent-browser's daemon client gives up on `wait` commands around >=30s
// ("Resource temporarily unavailable ... daemon may be busy", exit 1, and the
// daemon stays busy long enough to time out the FOLLOWING page_map). 25000
// stays safely under that with the evidence-capture overhead on top. A page
// that needs longer than this to settle needs a verify suite with wait-for
// steps, not a bigger inspect settle.
const MAX_SETTLE_MS = 25000;
// The wait command's timeout_ms must cover the settle interval itself, or the
// default 30s exec timeout kills any settle >= 30000 and the evidence vanishes.
const SETTLE_TIMEOUT_MARGIN_MS = 10000;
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

  // inspectPage never throws: driver errors come back as { ok:false, error },
  // and cleanup is confirmed (with one safe retry) before success is reported.
  let inspection;
  const warnings = recordingWarnings(args.json, stderr);
  try {
    inspection = await inspectPage(createClient(), args, warnings.notify);
  } catch (error) {
    inspection = { ok: false, error: errorMessage(error) };
  }

  if (!inspection.ok) {
    if (args.json && (inspection.cleanup?.ok === false || warnings.fields.recording_warnings)) {
      stdout(`${JSON.stringify(redactEvidenceData({
        ok: false,
        error: inspection.error,
        cleanup: inspection.cleanup,
        ...warnings.fields,
      }), null, 2)}\n`);
      return EXIT.FAILED;
    }
    stderr(`Inspection failed: ${redactEvidenceString(inspection.error)}\n`);
    if (inspection.cleanup?.ok === false) {
      stderr(formatCleanupFailure(inspection.cleanup));
    }
    return EXIT.FAILED;
  }

  if (args.json) {
    // Egress-boundary redaction, mirroring `browsey verify --json`: the result
    // embeds raw receipt material (final URL, page text, element values,
    // console/network entries) that can carry tokens or credentials.
    // Deep-redact with the canonical key-aware redactor before stdout.
    stdout(`${JSON.stringify(redactEvidenceData({ ...inspection.result, ...warnings.fields }), null, 2)}\n`);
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
  // Help wins over everything else, including flags we would otherwise reject.
  if (argv.includes("-h") || argv.includes("--help")) {
    return { ...args, help: true };
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--json":
        args.json = true;
        break;
      case "--screenshot":
        args.screenshot = true;
        break;
      case "--settle": {
        const value = argv[i + 1];
        // Plain digits only: Number() would accept 1e3 / 0x10 / 12.5-ish forms.
        if (value === undefined || !/^\d+$/.test(value)) {
          return {
            ok: false,
            error: `--settle requires a non-negative integer in milliseconds (plain digits)${
              value === undefined ? "" : `, got: ${value}`
            }`,
          };
        }
        const ms = Number(value);
        if (ms > MAX_SETTLE_MS) {
          return { ok: false, error: `--settle must be at most ${MAX_SETTLE_MS} ms, got: ${value}` };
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
// page_map -> optional screenshot. stop_session ALWAYS runs once a session id
// is known, even when a step fails or throws; unconfirmed cleanup is part of
// the result instead of being swallowed.
async function inspectPage(client, args, notify) {
  const lifecycle = { sessionId: null };
  const context = { artifact_store: await localStore(undefined, { notify }) };
  const inspection = await inspectWork(client, args, lifecycle, context);
  const cleanup = lifecycle.sessionId
    ? await stopSessionWithRetry(client, lifecycle.sessionId, context)
    : skippedCleanup();

  if (inspection.result) inspection.result.cleanup = cleanup;
  if (!cleanup.ok) {
    return {
      ok: false,
      error: inspection.ok
        ? "browser cleanup was not confirmed"
        : inspection.error,
      result: inspection.result ?? null,
      cleanup,
    };
  }
  return { ...inspection, cleanup };
}

async function inspectWork(client, args, lifecycle, context) {
  try {
    const start = await client.start_session({ url: args.url }, context);
    lifecycle.sessionId = start.session_id ?? start.session?.session_id ?? null;
    if (!start.ok) {
      return { ok: false, error: receiptError(start, "could not open the page") };
    }
    if (!lifecycle.sessionId) {
      // An ok receipt with no session id leaves nothing to drive (or stop):
      // every follow-up op would fail against a session we cannot name.
      return {
        ok: false,
        error: "could not open the page (start_session returned ok but no session id)",
      };
    }

    let currentUrl = start.current_url ?? args.url;

    // Settle wait. Its receipt is the run's only evidence-carrying step: the
    // local adapter reads the native console buffer (which HAS the mount-time
    // output) and the injected network observer (post-load only) at this step.
    // A failed wait is not an inspection failure, but it MUST be disclosed —
    // "no evidence" and "evidence read failed" are different facts. Its
    // timeout_ms covers the settle interval itself, or the 30s exec default
    // would kill any settle >= 30000.
    let evidence = null;
    let settleFailed = false;
    let settleFailureLabel = null;
    if (args.settleMs > 0) {
      const settle = await client.run_command(
        {
          session_id: lifecycle.sessionId,
          command: ["wait", String(args.settleMs)],
          timeout_ms: Math.max(30000, args.settleMs + SETTLE_TIMEOUT_MARGIN_MS),
        },
        context,
      );
      if (settle.current_url) currentUrl = settle.current_url;
      if (settle.ok === false) {
        settleFailed = true;
        settleFailureLabel = settle.label ?? settle.error?.label ?? "unknown";
      } else {
        evidence = {
          console: settle.evidence?.console ?? null,
          network: settle.evidence?.network ?? null,
        };
      }
    }

    const mapped = await client.page_map({ session_id: lifecycle.sessionId }, context);
    if (!mapped.ok) {
      return { ok: false, error: receiptError(mapped, "could not map the page") };
    }
    if (mapped.current_url) currentUrl = mapped.current_url;

    let screenshot = null;
    if (args.screenshot) {
      screenshot = await captureScreenshot(client, lifecycle.sessionId, context);
    }

    return {
      ok: true,
      result: {
        ok: true,
        url: currentUrl,
        settle_ms: args.settleMs,
        settle_failed: settleFailed,
        settle_failure_label: settleFailureLabel,
        page_map: mapped.page_map ?? null,
        console: evidence?.console ?? null,
        network: evidence?.network ?? null,
        screenshot,
      },
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

// Unlike verify's diagnostic-on-failure screenshot, this capture was explicitly
// requested by the caller. Treat a failed receipt, missing evidence, or thrown
// transport error as an inspection failure instead of silently returning null.
async function captureScreenshot(client, sessionId, context) {
  let receipt;
  try {
    receipt = await client.run_command(
      { session_id: sessionId, command: ["screenshot"] },
      context,
    );
  } catch (error) {
    throw new Error(`could not capture screenshot (${errorMessage(error)})`);
  }

  if (receipt?.ok === false) {
    throw new Error(receiptError(receipt, "could not capture screenshot"));
  }

  const artifact = receipt?.evidence?.screenshot;
  if (!artifact || (!artifact.evidence_id && !artifact.ref)) {
    throw new Error(
      "could not capture screenshot (provider returned ok but no screenshot evidence)",
    );
  }
  return artifact;
}

function skippedCleanup() {
  return {
    ok: true,
    attempted: false,
    attempts: 0,
    label: null,
    trace_id: null,
    retry_hint: null,
    error: null,
  };
}

function formatCleanupFailure(cleanup) {
  const attempts = cleanup.attempts === 1 ? "1 attempt" : `${cleanup.attempts} attempts`;
  const lines = [
    `Cleanup failed [${cleanup.label ?? "provider_failed"}] after ${attempts}.`,
  ];
  if (cleanup.error) lines.push(`  error: ${cleanup.error}`);
  if (cleanup.trace_id) lines.push(`  trace: ${cleanup.trace_id}`);
  if (cleanup.retry_hint) lines.push(`  retry: ${cleanup.retry_hint}`);
  return `${lines.map(redactEvidenceString).join("\n")}\n`;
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
// Known residual limitation (same as verify's summary): a non-shaped secret
// embedded in free page text or an element label (e.g. a bare sk-live-... key
// rendered on the page) is caught by neither layer — string-level scrubbing
// cannot recognize it, and inspect prints page text on every run. The --help
// text discloses this to users.
function formatReport(result) {
  const pageMap = redactEvidenceData(result.page_map ?? {});
  const settle = {
    attempted: result.settle_ms > 0,
    failed: result.settle_failed === true,
    label: result.settle_failure_label,
  };
  const lines = [];

  lines.push(`URL: ${result.url ?? "(unknown)"}`);
  lines.push("");
  lines.push(...formatText(pageMap));
  lines.push("");
  lines.push(...formatElements(pageMap));
  lines.push("");
  lines.push(...formatConsole(result.console, settle));
  lines.push("");
  lines.push(...formatNetwork(result.network, settle));
  if (result.screenshot) {
    lines.push("");
    lines.push(`Screenshot: ${formatEvidenceRef(result.screenshot)}`);
  }
  lines.push("");
  return lines.map(redactEvidenceString).join("\n");
}

function formatText(pageMap) {
  const text = typeof pageMap.text === "string" ? pageMap.text : "";
  if (!text) return ["Visible content: (none captured)"];
  if (text.length <= TEXT_CAP) {
    return ["Visible content:", ...text.split("\n").map((line) => `  ${line}`)];
  }
  const end = capEndAvoidingPlaceholderSplit(text, TEXT_CAP);
  const header = `Visible content (first ${end} of ${text.length} chars):`;
  return [header, ...`${text.slice(0, end)}…`.split("\n").map((line) => `  ${line}`)];
}

// Truncation must never split a `[redacted...]` placeholder mid-token. The
// text is deep-redacted BEFORE capping (capping raw text could leave a
// partial, still-decodable secret prefix that no longer matches any redaction
// shape), so a cut landing inside a placeholder extends to its closing
// bracket instead.
function capEndAvoidingPlaceholderSplit(text, cap) {
  const open = text.lastIndexOf("[redacted", cap);
  if (open === -1) return cap;
  const close = text.indexOf("]", open);
  return close >= cap ? close + 1 : cap;
}

function formatElements(pageMap) {
  const elements = Array.isArray(pageMap.elements) ? pageMap.elements : [];
  if (elements.length === 0) return ["Actionable elements: (none)"];
  const shown = elements.slice(0, ELEMENTS_CAP);
  const lines = [`Actionable elements (${shown.length} of ${elements.length}):`];
  for (const element of shown) {
    const label = element.label ? ` ${JSON.stringify(element.label)}` : "";
    lines.push(`  ${element.ref ?? "(no ref)"}  ${element.role ?? "unknown"}${label}`);
  }
  if (elements.length > shown.length) {
    lines.push(`  … ${elements.length - shown.length} more (truncated)`);
  }
  return lines;
}

function formatConsole(block, settle) {
  if (!block) return [`Console: ${missingEvidenceNote(settle)}`];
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

// Why the evidence is missing matters: a settle the USER disabled and a settle
// wait that DIED are different facts, and reporting the latter as the former
// hides a real capture failure behind an intentional-looking message.
function missingEvidenceNote(settle) {
  if (settle.failed) {
    return `(settle wait failed: ${settle.label ?? "unknown"} — evidence not captured)`;
  }
  if (settle.attempted) return "(no evidence on the settle receipt)";
  return "(not captured — settle disabled)";
}

function formatNetwork(block, settle) {
  if (!block) return [`Network: ${missingEvidenceNote(settle)}`];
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
  const diagnostic = redactEvidenceString(
    String(receipt?.output?.stderr ?? receipt?.output?.stdout ?? "").trim(),
  );
  const capped = diagnostic.length <= 2000 ? diagnostic : `${diagnostic.slice(0, 2000)}…`;
  return `${fallback} (${message})${capped ? `: ${capped}` : ""}`;
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

// --- thin entry point ------------------------------------------------------

async function main() {
  const code = await runInspectCli(process.argv.slice(2), {});
  // Let a piped stdout drain. process.exit cuts large --json output short.
  process.exitCode = code;
}

if (isMainModule(import.meta.url)) {
  main();
}
