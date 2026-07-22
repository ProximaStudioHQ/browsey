import assert from "node:assert/strict";
import test from "node:test";

import { LABEL } from "../../src/core/labels.mjs";
import { runInspectCli } from "../../src/cli/inspect.mjs";

// A fake BrowseyClient mirroring the ops `browsey inspect` drives directly
// (start_session -> run_command(wait) -> page_map -> [screenshot] ->
// stop_session). Every call is recorded on `calls` so tests can assert the
// exact op sequence (settle skipped, stop always attempted, ...).
function createFakeClient(options = {}) {
  const calls = [];
  const finalUrl = options.finalUrl ?? "https://app.test/";
  const client = {
    calls,
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input) {
      calls.push(["start_session", input]);
      if (options.failStart) {
        return {
          ok: false,
          operation: "start_session",
          provider: "fake",
          session_id: options.startSessionId ?? null,
          label: LABEL.NAVIGATION_FAILED,
          error: { label: LABEL.NAVIGATION_FAILED, message: "Local navigation failed." },
          output: options.startStderr
            ? { stdout: "", stderr: options.startStderr, exit_code: 1, killed: false }
            : undefined,
        };
      }
      if (options.startWithoutSessionId) {
        return { ok: true, operation: "start_session", provider: "fake", current_url: input.url ?? null };
      }
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_fake",
        current_url: input.url ?? null,
        session: { session_id: "bsn_fake", provider: "fake", current_url: input.url ?? null },
      };
    },
    async run_command(input) {
      calls.push(["run_command", input]);
      if (input.command[0] === "screenshot") {
        if (options.throwScreenshot) {
          throw new Error("screenshot transport disconnected");
        }
        if (options.failScreenshot) {
          return {
            ok: false,
            operation: "run_command",
            provider: "fake",
            session_id: input.session_id,
            current_url: finalUrl,
            label: LABEL.ACTION_FAILED,
            error: { label: LABEL.ACTION_FAILED, message: "Screenshot command failed." },
            output: {
              stdout: "[screenshot-output:0]",
              stderr: "browser screenshot process exited 1",
              exit_code: 1,
              killed: false,
            },
          };
        }
        return {
          ok: true,
          operation: "run_command",
          provider: "fake",
          session_id: input.session_id,
          current_url: finalUrl,
          label: LABEL.TASK_SUCCEEDED,
          evidence: options.missingScreenshotEvidence ? {} : {
            screenshot: options.screenshotArtifact ?? {
              evidence_id: "bev_shot",
              kind: "screenshot",
              ref: "/evidence/shot.png",
            },
          },
        };
      }
      if (options.failSettle && input.command[0] === "wait") {
        return {
          ok: false,
          operation: "run_command",
          provider: "fake",
          session_id: input.session_id,
          current_url: finalUrl,
          label: LABEL.TIMEOUT,
          error: { label: LABEL.TIMEOUT, message: "Local command execution timed out." },
        };
      }
      return {
        ok: true,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        current_url: finalUrl,
        label: LABEL.TASK_SUCCEEDED,
        evidence: options.evidence ?? {
          console: { entries: [], issues: [], total: 0, truncated: false, watched: true },
          network: {
            entries: [],
            failing: [],
            total: 0,
            truncated: false,
            watched: true,
            capture_window: "post-load",
          },
        },
      };
    },
    async page_map(input) {
      calls.push(["page_map", input]);
      if (options.failPageMap) {
        return {
          ok: false,
          operation: "page_map",
          provider: "fake",
          session_id: input.session_id,
          label: LABEL.ACTION_FAILED,
          error: { label: LABEL.ACTION_FAILED, message: "Local page_map execution failed." },
        };
      }
      return {
        ok: true,
        operation: "page_map",
        provider: "fake",
        session_id: input.session_id,
        current_url: finalUrl,
        page_map: options.pageMap ?? {
          url: finalUrl,
          text: "Welcome back\nSign in to continue",
          elements: [
            { ref: "e1", role: "button", label: "Sign in" },
            { ref: "e2", role: "link", label: "Forgot password?" },
          ],
          element_count: 2,
          truncated: false,
        },
      };
    },
    async stop_session(input) {
      calls.push(["stop_session", input]);
      return { ok: true, operation: "stop_session", provider: "fake", session_id: input.session_id };
    },
  };
  return client;
}

function createCapture() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    outText: () => out.join(""),
    errText: () => err.join(""),
  };
}

function callsOf(client, op) {
  return client.calls.filter(([name]) => name === op);
}

test("inspect CLI: happy path -> exit 0; human report has URL, elements, console/network with watched + capture_window", async () => {
  const client = createFakeClient();
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0);
  const out = cap.outText();
  assert.match(out, /https:\/\/app\.test\//, "final URL printed");
  assert.match(out, /Welcome back/, "visible text printed");
  assert.match(out, /e1\s+button\s+"Sign in"/, "element ref/role/label printed");
  assert.match(out, /e2\s+link\s+"Forgot password\?"/, "second element printed");
  assert.match(out, /Console \(watched\)/, "console section carries the watched flag");
  assert.match(out, /Network \(watched, window: post-load\)/, "network section carries watched + capture_window");
  assert.match(out, /mount-time requests are not captured/i, "post-load window disclosed honestly");

  // Op sequence: settle wait (default 500ms) between open and page_map, then stop.
  const commands = callsOf(client, "run_command").map(([, input]) => input.command);
  assert.deepEqual(commands, [["wait", "500"]], "default settle wait issued, nothing else");
  assert.equal(callsOf(client, "page_map").length, 1);
  assert.equal(callsOf(client, "stop_session").length, 1, "session stopped");
});

test("inspect CLI: retries one unconfirmed cleanup and exits 0 after confirmed recovery", async () => {
  const client = createFakeClient();
  let stopAttempts = 0;
  client.stop_session = async (input) => {
    client.calls.push(["stop_session", input]);
    stopAttempts += 1;
    return {
      ok: stopAttempts === 2,
      operation: "stop_session",
      provider: "fake",
      session_id: input.session_id,
      label: stopAttempts === 2 ? LABEL.TASK_SUCCEEDED : LABEL.PROVIDER_FAILED,
      trace_id: `trc_inspect_${stopAttempts}`,
      retry_hint: stopAttempts === 1 ? "Retry stop_session." : null,
      error: stopAttempts === 1
        ? { label: LABEL.PROVIDER_FAILED, message: "Cleanup not confirmed." }
        : undefined,
    };
  };
  const cap = createCapture();

  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0);
  assert.equal(stopAttempts, 2);
  assert.equal(cap.errText(), "");
});

test("inspect CLI: unconfirmed cleanup fails a successful inspection with redacted diagnostics", async () => {
  const client = createFakeClient();
  let stopAttempts = 0;
  client.stop_session = async (input) => {
    client.calls.push(["stop_session", input]);
    stopAttempts += 1;
    return {
      ok: false,
      operation: "stop_session",
      provider: "fake",
      session_id: input.session_id,
      label: LABEL.PROVIDER_FAILED,
      trace_id: `trc_inspect_cleanup_${stopAttempts}`,
      retry_hint: "Retry with token=inspect-secret.",
      error: { label: LABEL.PROVIDER_FAILED, message: "password=inspect-password" },
    };
  };
  const cap = createCapture();

  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 1);
  assert.equal(stopAttempts, 2);
  assert.equal(cap.outText(), "", "a cleanup failure cannot print a success report");
  assert.match(cap.errText(), /cleanup failed \[provider_failed\] after 2 attempts/i);
  assert.match(cap.errText(), /trc_inspect_cleanup_2/);
  assert.match(cap.errText(), /retry:/i);
  assert.doesNotMatch(cap.errText(), /inspect-secret|inspect-password/);
});

test("inspect CLI: --json emits a compact structured cleanup failure", async () => {
  const client = createFakeClient();
  client.stop_session = async (input) => ({
    ok: false,
    operation: "stop_session",
    provider: "fake",
    session_id: input.session_id,
    label: LABEL.PROVIDER_FAILED,
    trace_id: "trc_inspect_json_cleanup",
    retry_hint: "Retry with token=json-secret.",
    error: { label: LABEL.PROVIDER_FAILED, message: "password=json-password" },
  });
  const cap = createCapture();

  const code = await runInspectCli(["https://app.test/", "--json"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 1);
  assert.equal(cap.errText(), "");
  const output = JSON.parse(cap.outText());
  assert.deepEqual(Object.keys(output).sort(), ["cleanup", "error", "ok"]);
  assert.equal(output.ok, false);
  assert.equal(output.cleanup.trace_id, "trc_inspect_json_cleanup");
  assert.equal(output.cleanup.attempts, 2);
  assert.doesNotMatch(cap.outText(), /json-secret|json-password/);
});

test("inspect CLI: page-map failure stays primary when cleanup also fails", async () => {
  const client = createFakeClient({ failPageMap: true });
  let stopAttempts = 0;
  client.stop_session = async (input) => {
    client.calls.push(["stop_session", input]);
    stopAttempts += 1;
    throw new Error("cleanup transport leaked password=hidden-cleanup-secret");
  };
  const cap = createCapture();

  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 1);
  assert.equal(stopAttempts, 2);
  assert.match(cap.errText(), /Inspection failed: could not map the page \(Local page_map execution failed\.\)/);
  assert.match(cap.errText(), /cleanup failed \[provider_failed\]/i);
  assert.doesNotMatch(cap.errText(), /hidden-cleanup-secret/);
});

test("inspect CLI: console errors + failing requests are printed as facts and still exit 0", async () => {
  const client = createFakeClient({
    evidence: {
      console: {
        entries: [
          { level: "log", text: "booting app" },
          { level: "error", text: "Uncaught TypeError: boom" },
        ],
        issues: [{ level: "error", text: "Uncaught TypeError: boom" }],
        total: 2,
        truncated: false,
        watched: true,
      },
      network: {
        entries: [{ method: "GET", url: "https://app.test/api/items", status: 500, ok: false }],
        failing: [{ method: "GET", url: "https://app.test/api/items", status: 500, ok: false }],
        total: 1,
        truncated: false,
        watched: true,
        capture_window: "full",
      },
    },
  });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0, "inspect is a look, not a verdict: page errors never make it nonzero");
  const out = cap.outText();
  assert.match(out, /Uncaught TypeError: boom/, "console error text printed");
  assert.match(out, /1 issue/, "issue count printed");
  assert.match(out, /GET https:\/\/app\.test\/api\/items 500/, "failing request printed");
  assert.match(out, /1 failing/, "failing count printed");
});

test("inspect CLI: start_session failure -> exit 1, clear stderr, stop_session still attempted (session id known)", async () => {
  const client = createFakeClient({
    failStart: true,
    startSessionId: "bsn_dead",
    startStderr: "Auto-launch failed: Chrome not found.",
  });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 1);
  assert.match(cap.errText(), /Inspection failed/i, "clear failure line on stderr");
  assert.match(cap.errText(), /navigation failed/i, "receipt error message surfaced");
  assert.match(cap.errText(), /Chrome not found/, "browser stderr surfaced");
  const stops = callsOf(client, "stop_session");
  assert.equal(stops.length, 1, "stop_session attempted for the known session id");
  assert.equal(stops[0][1].session_id, "bsn_dead");
});

test("inspect CLI: start_session throws (no session id) -> exit 1, never throws uncaught", async () => {
  const client = createFakeClient();
  client.start_session = async () => {
    throw new Error("adapter exploded");
  };
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 1);
  assert.match(cap.errText(), /adapter exploded/);
  assert.equal(callsOf(client, "stop_session").length, 0, "no session id -> nothing to stop");
});

test("inspect CLI: page_map failure -> exit 1 with stderr, session still stopped", async () => {
  const client = createFakeClient({ failPageMap: true });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 1);
  assert.match(cap.errText(), /Inspection failed/i);
  assert.equal(callsOf(client, "stop_session").length, 1, "stop still attempted on map failure");
});

test("inspect CLI: no url -> exit 2 with usage", async () => {
  const cap = createCapture();
  const code = await runInspectCli([], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /Usage|usage/, "usage printed on stderr");
});

test("inspect CLI: unknown flag -> exit 2 with usage", async () => {
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--bogus"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /Unknown flag/i);
});

test("inspect CLI: --settle without a value / non-numeric value -> exit 2", async () => {
  for (const argv of [["https://app.test/", "--settle"], ["https://app.test/", "--settle", "soon"]]) {
    const cap = createCapture();
    const code = await runInspectCli(argv, {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2, `argv ${JSON.stringify(argv)} is a usage error`);
    assert.match(cap.errText(), /--settle/);
  }
});

test("inspect CLI: --help -> exit 0, prints usage and the look-not-verdict exit-code contract", async () => {
  const cap = createCapture();
  const code = await runInspectCli(["--help"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 0);
  const out = cap.outText();
  assert.match(out, /browsey inspect <url>/, "usage names the command");
  assert.match(out, /--screenshot/, "usage documents --screenshot");
  assert.match(out, /--settle/, "usage documents --settle");
  assert.match(out, /not a verdict/i, "usage says page errors do not change the exit code");
});

test("inspect CLI: --screenshot captures and prints the evidence ref", async () => {
  const client = createFakeClient();
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--screenshot"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 0);
  assert.match(cap.outText(), /\/evidence\/shot\.png/, "screenshot evidence ref printed");
  const commands = callsOf(client, "run_command").map(([, input]) => input.command);
  assert.deepEqual(commands, [["wait", "500"], ["screenshot"]]);
});

test("inspect CLI: --screenshot with a file-store object ref prints the file path, not [object Object]", async () => {
  // The real file artifact store returns ref as an OBJECT ({ kind:"file",
  // path, ... }), not a string — the human line must render the path.
  const client = createFakeClient({
    screenshotArtifact: {
      evidence_id: "bev_shot",
      kind: "screenshot",
      ref: { kind: "file", path: "/home/u/.browsey/evidence/bev_shot.png", evidence_id: "bev_shot" },
    },
  });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--screenshot"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 0);
  const out = cap.outText();
  assert.match(out, /\/home\/u\/\.browsey\/evidence\/bev_shot\.png/, "file path printed");
  assert.ok(!out.includes("[object Object]"), "no stringified object in the report");
});

test("inspect CLI: an explicitly requested screenshot failure is surfaced and exits 1", async () => {
  const client = createFakeClient({ failScreenshot: true });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--screenshot"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 1);
  assert.equal(cap.outText(), "", "no successful inspection is printed");
  assert.match(cap.errText(), /could not capture screenshot/i);
  assert.match(cap.errText(), /Screenshot command failed/);
  assert.match(cap.errText(), /screenshot process exited 1/);
  assert.equal(callsOf(client, "stop_session").length, 1, "session is still stopped");
});

test("inspect CLI: ok screenshot receipt without evidence is a visible contract failure", async () => {
  const client = createFakeClient({ missingScreenshotEvidence: true });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--screenshot"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 1);
  assert.match(cap.errText(), /returned ok but no screenshot evidence/i);
  assert.equal(callsOf(client, "stop_session").length, 1, "session is still stopped");
});

test("inspect CLI: screenshot transport errors are surfaced instead of becoming null", async () => {
  const client = createFakeClient({ throwScreenshot: true });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--screenshot"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 1);
  assert.match(cap.errText(), /screenshot transport disconnected/i);
  assert.equal(callsOf(client, "stop_session").length, 1, "session is still stopped");
});

test("inspect CLI: no --screenshot -> no screenshot command issued", async () => {
  const client = createFakeClient();
  const cap = createCapture();
  await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  const commands = callsOf(client, "run_command").map(([, input]) => input.command);
  assert.ok(!commands.some((c) => c[0] === "screenshot"), "no screenshot without the flag");
});

test("inspect CLI: --settle 0 skips the wait command entirely", async () => {
  const client = createFakeClient();
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--settle", "0"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 0);
  const commands = callsOf(client, "run_command").map(([, input]) => input.command);
  assert.deepEqual(commands, [], "no wait (or any other) command issued with --settle 0");
  assert.match(cap.outText(), /not captured/i, "report discloses console/network were not captured");
});

test("inspect CLI: settle wait failure -> exit 0 with honest disclosure on both channels (human)", async () => {
  const client = createFakeClient({ failSettle: true });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0, "a failed settle is disclosed, not an inspection failure");
  const out = cap.outText();
  assert.match(out, /Console: \(settle wait failed: timeout/, "console line names the settle failure");
  assert.match(out, /Network: \(settle wait failed: timeout/, "network line names the settle failure");
  assert.doesNotMatch(out, /settle disabled/, "must not claim the user disabled the settle");
  assert.equal(callsOf(client, "stop_session").length, 1, "session still stopped");
});

test("inspect CLI: settle wait failure -> --json carries settle_failed + label", async () => {
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--json"], {
    createClient: () => createFakeClient({ failSettle: true }),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0);
  const parsed = JSON.parse(cap.outText());
  assert.equal(parsed.settle_failed, true, "settle failure marked in the structured result");
  assert.equal(parsed.settle_failure_label, "timeout", "failure label carried");
  assert.equal(parsed.console, null);
  assert.equal(parsed.network, null);
});

test("inspect CLI: successful run marks settle_failed false in --json", async () => {
  const cap = createCapture();
  await runInspectCli(["https://app.test/", "--json"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  const parsed = JSON.parse(cap.outText());
  assert.equal(parsed.settle_failed, false);
  assert.equal(parsed.settle_failure_label, null);
});

test("inspect CLI: the wait command's timeout_ms covers the settle interval (--settle 25000)", async () => {
  const client = createFakeClient();
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--settle", "25000"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 0);
  const waits = callsOf(client, "run_command").filter(([, input]) => input.command[0] === "wait");
  assert.equal(waits.length, 1);
  assert.deepEqual(waits[0][1].command, ["wait", "25000"]);
  assert.equal(
    waits[0][1].timeout_ms,
    35000,
    "timeout_ms = settle + margin, so a long settle is not brushed by the 30s default",
  );
});

test("inspect CLI: --settle above the max (e.g. 31000) -> exit 2, error names the max", async () => {
  // 25000 is a live-probed provider limit: agent-browser's daemon fails wait
  // commands around >=30s, so a bigger settle is rejected up front instead of
  // dying mid-run.
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--settle", "31000"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /--settle .*25000/, "error names the max");
});

test("inspect CLI: --settle rejects non-plain-digit forms (1e3, 0x10, 12.5, -1)", async () => {
  for (const value of ["1e3", "0x10", "12.5", "-1"]) {
    const cap = createCapture();
    const code = await runInspectCli(["https://app.test/", "--settle", value], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2, `--settle ${value} is a usage error`);
    assert.match(cap.errText(), /--settle/);
  }
});

test("inspect CLI: --help wins over other/unknown flags (exit 0)", async () => {
  const cap = createCapture();
  const code = await runInspectCli(["--help", "--bogus"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 0);
  assert.match(cap.outText(), /browsey inspect <url>/);
});

test("inspect CLI: ok start receipt WITHOUT a session id -> exit 1, no doomed page_map", async () => {
  const client = createFakeClient({ startWithoutSessionId: true });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 1);
  assert.match(cap.errText(), /session id/i, "error names the missing session id");
  assert.equal(callsOf(client, "page_map").length, 0, "no page_map without a session");
  assert.equal(callsOf(client, "stop_session").length, 0, "nothing to stop");
});

test("inspect CLI: --settle 1200 issues wait 1200", async () => {
  const client = createFakeClient();
  const cap = createCapture();
  await runInspectCli(["https://app.test/", "--settle", "1200"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  const commands = callsOf(client, "run_command").map(([, input]) => input.command);
  assert.deepEqual(commands, [["wait", "1200"]]);
});

// --- egress-boundary redaction ----------------------------------------------

// A JWT riding a `?token=` query param on the final URL, a Bearer header logged
// into the page's visible text, and a form-field value on an element. Both
// output modes must scrub them: human via key-aware structure redaction +
// per-line string scrubbing, --json via deep redaction of the whole result.
const LEAK_JWT = "eyJhbGciOiJIUzI1Ni1.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dQw4w9WgXcQ";
const LEAK_URL = `https://app.test/dashboard?token=${LEAK_JWT}`;
const LEAK_PASSWORD = "hunter2-P@ssw0rdXyz";

function createLeakyClient() {
  return createFakeClient({
    finalUrl: LEAK_URL,
    pageMap: {
      url: LEAK_URL,
      text: `Authorization: Bearer ${LEAK_JWT} — please sign in`,
      elements: [{ ref: "e1", role: "textbox", label: "Password", value: LEAK_PASSWORD }],
      element_count: 1,
      truncated: false,
    },
  });
}

test("inspect CLI: human output redacts token= URL, Bearer text, and form value", async () => {
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => createLeakyClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0);
  const out = cap.outText();
  assert.ok(!out.includes(LEAK_JWT), "raw JWT must not reach human stdout");
  assert.ok(!/Bearer\s+eyJ/.test(out), "raw Bearer token must not reach human stdout");
  assert.ok(!/token=eyJ/.test(out), "raw token= query value must not reach human stdout");
  assert.ok(!out.includes(LEAK_PASSWORD), "form-field value must not reach human stdout");
  assert.match(out, /\[redacted/, "redaction placeholder present (scrubbed, not dropped)");
  assert.match(out, /please sign in/, "non-secret page text survives redaction");
});

test("inspect CLI: --json output deep-redacts the same secrets", async () => {
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/", "--json"], {
    createClient: () => createLeakyClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0);
  const out = cap.outText();
  assert.ok(!out.includes(LEAK_JWT), "raw JWT must not reach --json stdout");
  assert.ok(!/Bearer\s+eyJ/.test(out), "raw Bearer token must not reach --json stdout");
  assert.ok(!/token=eyJ/.test(out), "raw token= query value must not reach --json stdout");
  assert.ok(!out.includes(LEAK_PASSWORD), "form-field value must not reach --json stdout");
  assert.match(out, /\[redacted/, "redaction placeholder present");

  // Field shape preserved: still a parseable structured result.
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(typeof parsed.url, "string");
  for (const key of ["page_map", "console", "network", "screenshot", "settle_ms"]) {
    assert.ok(Object.hasOwn(parsed, key), `json result has ${key}`);
  }
  assert.equal(parsed.page_map.elements[0].value, "[redacted]", "element value key-aware redacted");
});

test("inspect CLI: text cap never splits a redaction placeholder mid-token", async () => {
  // Redacted text: 495 a's + "[redacted-bearer-token]" (spans the 500 cap) +
  // trailing text. The cut must extend past the placeholder, never split it.
  const raw = `${"a".repeat(495)}Bearer ${LEAK_JWT} trailing words beyond the cap`;
  const client = createFakeClient({
    pageMap: {
      url: "https://app.test/",
      text: raw,
      elements: [],
      element_count: 0,
      truncated: false,
    },
  });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0);
  const out = cap.outText();
  assert.match(out, /\[redacted-bearer-token\]/, "placeholder rendered whole");
  assert.doesNotMatch(out, /\[redacted[^\]]*…/, "no placeholder split by the truncation cut");
  assert.ok(!out.includes(LEAK_JWT), "raw JWT still absent");
});

test("inspect CLI: visible text is capped (~500 chars) and elements capped at 40 with a truncation note", async () => {
  const longText = "lorem ipsum dolor sit amet ".repeat(40); // > 500 chars
  const manyElements = Array.from({ length: 55 }, (_, i) => ({
    ref: `e${i + 1}`,
    role: "link",
    label: `Item ${i + 1}`,
  }));
  const client = createFakeClient({
    pageMap: {
      url: "https://app.test/",
      text: longText,
      elements: manyElements,
      element_count: 55,
      truncated: false,
    },
  });
  const cap = createCapture();
  const code = await runInspectCli(["https://app.test/"], {
    createClient: () => client,
    stdout: cap.stdout,
    stderr: cap.stderr,
  });

  assert.equal(code, 0);
  const out = cap.outText();
  assert.match(out, /first 500 of \d+ chars/, "text cap disclosed");
  assert.match(out, /Actionable elements \(40 of 55\)/, "element cap disclosed");
  assert.match(out, /15 more/, "truncation note names the hidden count");
  assert.ok(!out.includes("Item 41"), "elements past the cap are not printed");
});
