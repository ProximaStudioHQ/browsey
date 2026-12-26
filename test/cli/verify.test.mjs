import { bindTestObservation, emptyWindow } from "../support/verify-observation.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { LABEL } from "../../src/core/labels.mjs";
import { runVerifyCli } from "../../src/cli/verify.mjs";

// A fake BrowseyClient mirroring the driver contract (same shape as the fake in
// test/verify/runner.test.mjs). `failCommands` is a set of zero-based step
// indices whose run_command receipt comes back ok:false, so a suite can be made
// to fail an assertion/step without a real browser.
function createFakeClient(options = {}) {
  const failCommands = options.failCommands ?? new Set();
  let stepIndex = -1;
  let currentUrl = null;

  return {
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input, context) {
      bindTestObservation(context, () => options.evidence ?? emptyWindow());
      currentUrl = input.url ?? null;
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_fake",
        current_url: currentUrl,
        session: { session_id: "bsn_fake", provider: "fake", current_url: currentUrl },
      };
    },
    async run_command(input) {
      stepIndex += 1;
      const verb = input.command[0];
      if (verb === "open") currentUrl = input.command[1];
      const failed = failCommands.has(stepIndex);
      return {
        ok: !failed,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        current_url: currentUrl,
        label: failed ? LABEL.ACTION_FAILED : LABEL.TASK_SUCCEEDED,
        evidence: options.evidence ?? {
          console: { entries: [], issues: [], watched: true },
          network: { entries: [], failing: [], watched: true },
        },
      };
    },
    async page_map(input) {
      return {
        ok: true,
        operation: "page_map",
        provider: "fake",
        session_id: input.session_id,
        current_url: currentUrl,
        page_map: { url: currentUrl, elements: [] },
      };
    },
    async stop_session(input) {
      return { ok: true, operation: "stop_session", provider: "fake", session_id: input.session_id };
    },
  };
}

// Capture stdout/stderr the CLI writes through the injected sinks.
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

async function withTempSuite(contents, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "browsey-cli-"));
  const file = path.join(dir, "x.suite.json");
  await writeFile(file, contents, "utf8");
  try {
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

test("structured receipts identify the exact source file, including whitespace, before interpolation", async t => {
  const source = JSON.stringify({ target: "http://localhost/${BROWSEY_TEST_PATH}", steps: [{ expect: { url_contains: "localhost" } }] }) + "\r\n";
  const previous = process.env.BROWSEY_TEST_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSEY_TEST_PATH;
    else process.env.BROWSEY_TEST_PATH = previous;
  });
  await withTempSuite(source, async file => {
    for (const mode of ["--json", "--brief"]) {
      process.env.BROWSEY_TEST_PATH = mode.slice(2);
      const cap = createCapture();
      const code = await runVerifyCli([file, mode, "--expected-sha256", sha256(source)], {
        ...cap, createClient: () => createFakeClient(),
      });
      assert.equal(code, 0, cap.errText());
      assert.equal(JSON.parse(cap.outText()).suite_sha256, sha256(source));
    }
  });
});

test("a mismatched, ambiguous or malformed suite pin stops before creating a client", async () => {
  const source = passingSuite();
  await withTempSuite(source, async file => {
    let starts = 0;
    const pin = ["--expected-sha256", sha256(source)];
    for (const args of [[file, "--expected-sha256", sha256(source + "\n")], [file, ...pin, ...pin],
      [file, "--expected-sha256", "invalid"], [file, "--expected-sha256"], [path.dirname(file), ...pin]]) {
      const cap = createCapture();
      assert.equal(await runVerifyCli(args, { ...cap, createClient() { starts++; } }), 2);
      assert.match(cap.errText(), /SHA-256 mismatch|--expected-sha256 requires/);
      assert.equal(cap.outText(), "");
    }
    assert.equal(starts, 0);
  });
});

function passingSuite() {
  return JSON.stringify({
    suite: "passing-suite",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/dashboard", expect: { url_contains: "/dashboard" } },
      { run: ["click", "@e1"] },
    ],
  });
}

function failingSuite() {
  return JSON.stringify({
    suite: "failing-suite",
    target: "http://localhost:3000",
    steps: [
      { open: "http://localhost:3000/settings", expect: { url_contains: "/dashboard" } },
    ],
  });
}

const COMMAND_EGRESS_CANARIES = Object.freeze([
  "BROWSEY_CLI_FILL_CANARY",
  "BROWSEY_CLI_TYPE_CANARY",
  "BROWSEY_CLI_SELECT_CANARY",
  "BROWSEY_CLI_KEYBOARD_CANARY",
  "BROWSEY_CLI_FIND_FILL_CANARY",
  "BROWSEY_CLI_URL_PASSWORD_CANARY",
  "BROWSEY_CLI_URL_TOKEN_CANARY",
]);

function credentialCommandSuite() {
  return JSON.stringify({
    suite: "credential-command-egress",
    target: "https://example.test/",
    steps: [
      { run: ["fill", "@password", COMMAND_EGRESS_CANARIES[0]] },
      { run: ["type", "@email", COMMAND_EGRESS_CANARIES[1]] },
      { run: ["select", "@account", COMMAND_EGRESS_CANARIES[2]] },
      { run: ["keyboard", "inserttext", COMMAND_EGRESS_CANARIES[3]] },
      { run: ["find", "label", "Password", "fill", COMMAND_EGRESS_CANARIES[4]] },
      {
        run: [
          "open",
          `https://user:${COMMAND_EGRESS_CANARIES[5]}@example.test/private?token=${COMMAND_EGRESS_CANARIES[6]}`,
        ],
      },
    ],
  });
}

test("verify CLI: passing suite -> exit 0 and a per-step summary mentioning each step", async () => {
  await withTempSuite(passingSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 0, "all assertions pass -> exit 0");
    const out = cap.outText();
    assert.match(out, /PASS/, "summary reports PASS");
    // Each step's command shows up in the readable summary.
    assert.match(out, /open/);
    assert.match(out, /click/);
    assert.match(out, /url_contains/, "the assertion kind is shown");
  });
});

test("verify CLI: failing assertion -> exit 1", async () => {
  await withTempSuite(failingSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 1, "a failed assertion -> exit 1");
    assert.match(cap.outText(), /FAIL/, "summary reports FAIL");
  });
});

test("verify CLI: failing step (non-ok command receipt) -> exit 1", async () => {
  const suite = JSON.stringify({
    suite: "step-fail",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000" }, { run: ["click", "@gone"] }],
  });
  await withTempSuite(suite, async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient({ failCommands: new Set([1]) }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 1);
    assert.match(cap.outText(), /FAIL/);
  });
});

test("verify CLI: human and JSON output recursively exclude every value-bearing command canary", async () => {
  await withTempSuite(credentialCommandSuite(), async (file) => {
    for (const mode of ["human", "json"]) {
      const cap = createCapture();
      const argv = mode === "json" ? [file, "--json"] : [file];
      const code = await runVerifyCli(argv, {
        createClient: () => createFakeClient(),
        stdout: cap.stdout,
        stderr: cap.stderr,
      });

      assert.equal(code, 0);
      const output = `${cap.outText()}${cap.errText()}`;
      for (const canary of COMMAND_EGRESS_CANARIES) {
        assert.ok(!output.includes(canary), `${canary} absent from ${mode} output`);
      }
      assert.match(output, /\[redacted/);
    }
  });
});

test("verify CLI: unconfirmed cleanup fails the run and prints only compact redacted cleanup evidence", async () => {
  await withTempSuite(passingSuite(), async (file) => {
    const client = createFakeClient();
    let stopAttempts = 0;
    client.stop_session = async (input) => {
      stopAttempts += 1;
      return {
        ok: false,
        operation: "stop_session",
        provider: "fake",
        session_id: input.session_id,
        label: LABEL.PROVIDER_FAILED,
        trace_id: `trc_cli_cleanup_${stopAttempts}`,
        retry_hint: "Retry stop_session with token=secret-query-value.",
        error: {
          label: LABEL.PROVIDER_FAILED,
          message: "Cleanup failed for password=secret-password.",
        },
      };
    };
    const cap = createCapture();

    const code = await runVerifyCli([file], {
      createClient: () => client,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 1);
    assert.equal(stopAttempts, 2);
    assert.match(cap.outText(), /cleanup failed \[provider_failed\] after 2 attempts/i);
    assert.match(cap.outText(), /trc_cli_cleanup_2/);
    assert.match(cap.outText(), /retry:/i);
    assert.match(cap.outText(), /Overall: FAIL/);
    assert.doesNotMatch(cap.outText(), /secret-password|secret-query-value/);
  });
});

test("verify CLI: failed startup prints and preserves the browser launch diagnosis", async () => {
  await withTempSuite(passingSuite(), async (file) => {
    const client = createFakeClient();
    client.start_session = async () => ({
      ok: false,
      operation: "start_session",
      provider: "local",
      session_id: "bsn_failed",
      label: LABEL.NAVIGATION_FAILED,
      error: { label: LABEL.NAVIGATION_FAILED, message: "Local navigation failed." },
      output: {
        stdout: "",
        stderr: "Auto-launch failed: Chrome not found. Checked browser cache.",
        exit_code: 1,
        killed: false,
      },
    });

    const human = createCapture();
    const humanCode = await runVerifyCli([file], {
      createClient: () => client,
      stdout: human.stdout,
      stderr: human.stderr,
    });
    assert.equal(humanCode, 1);
    assert.match(human.outText(), /start_session failed \[navigation_failed\]/);
    assert.match(human.outText(), /Chrome not found/);
    assert.match(human.outText(), /No suite steps ran/);

    const json = createCapture();
    const jsonCode = await runVerifyCli([file, "--json"], {
      createClient: () => client,
      stdout: json.stdout,
      stderr: json.stderr,
    });
    assert.equal(jsonCode, 1);
    const result = JSON.parse(json.outText());
    assert.equal(result.start_failure.label, LABEL.NAVIGATION_FAILED);
    assert.match(result.start_failure.output.stderr, /Chrome not found/);
  });
});

test("verify CLI: unwatched console channel -> exit 1 with the watcher message (vacuous-green is dead)", async () => {
  const suite = JSON.stringify({
    suite: "unwatched",
    target: "http://localhost:3000",
    expect: ["no_console_errors"],
    steps: [{ open: "http://localhost:3000" }],
  });
  await withTempSuite(suite, async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () =>
        createFakeClient({
          evidence: {
            console: { entries: [], issues: [], watched: false },
            network: { entries: [], failing: [], watched: true },
          },
        }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 1, "an unwatched console check can NEVER exit 0");
    const out = cap.outText();
    assert.match(out, /console watcher was not active/, "watcher message surfaces in the summary");
    assert.match(out, /watcher_inactive/, "distinct watcher_inactive detail rendered");
    assert.match(out, /Overall: FAIL/);
  });
});

test("verify CLI: missing file -> exit 2 with a clear error", async () => {
  const cap = createCapture();
  const code = await runVerifyCli(["/no/such/suite.json"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /not found|no such|cannot|read/i, "clear file error on stderr");
});

test("verify CLI: nested relative suite and storage-state paths use the Browsey root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-cli-project-"));
  try {
    const nested = path.join(root, "packages", "app");
    const suitePath = path.join(root, "verify", "smoke.suite.json");
    await mkdir(path.join(root, ".browsey"), { recursive: true });
    await mkdir(path.dirname(suitePath), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(root, ".browsey", "config.json"),
      '{"schema_version":1}\n',
    );
    await writeFile(
      suitePath,
      JSON.stringify({
        ...JSON.parse(passingSuite()),
        session: { storage_state: ".browsey/auth/session.json" },
      }),
    );
    const cap = createCapture();
    const client = createFakeClient();
    let startInput = null;
    const originalStart = client.start_session;
    client.start_session = async (input, context) => {
      startInput = input;
      return originalStart(input, context);
    };

    const code = await runVerifyCli(["verify/smoke.suite.json"], {
      cwd: nested,
      createClient: () => client,
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 0);
    assert.equal(
      startInput.storage_state,
      path.join(await realpath(root), ".browsey", "auth", "session.json"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verify CLI: marker-free relative suite paths preserve cwd behavior", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-cli-cwd-"));
  try {
    await writeFile(path.join(root, "smoke.suite.json"), passingSuite());
    const cap = createCapture();

    const code = await runVerifyCli(["smoke.suite.json"], {
      cwd: root,
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verify CLI: absolute suite paths bypass invalid project discovery", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-cli-absolute-"));
  try {
    const nested = path.join(root, "nested");
    const suitePath = path.join(root, "absolute.suite.json");
    await mkdir(path.join(nested, ".browsey"), { recursive: true });
    await writeFile(path.join(nested, ".browsey", "config.json"), "{ bad");
    await writeFile(suitePath, passingSuite());
    const cap = createCapture();

    const code = await runVerifyCli([suitePath], {
      cwd: nested,
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verify CLI: invalid nearest project config fails before browser creation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-cli-invalid-project-"));
  try {
    const nested = path.join(root, "nested");
    await mkdir(path.join(root, ".browsey"), { recursive: true });
    await mkdir(nested);
    await writeFile(path.join(root, ".browsey", "config.json"), "{ bad");
    const cap = createCapture();
    let createdClient = false;

    const code = await runVerifyCli(["verify/smoke.suite.json"], {
      cwd: nested,
      createClient: () => {
        createdClient = true;
        return createFakeClient();
      },
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 2);
    assert.equal(createdClient, false);
    assert.match(cap.errText(), /project config|valid JSON/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verify CLI: malformed JSON suite -> exit 2 with a clear error", async () => {
  await withTempSuite("{ not valid json", async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2);
    assert.match(cap.errText(), /json|parse/i, "clear parse error on stderr");
  });
});

test("verify CLI: invalid suite (bad schema) -> exit 2 with a clear error", async () => {
  // Valid JSON but not a valid suite (no steps) -> parseSuite throws SuiteError.
  await withTempSuite(JSON.stringify({ target: "http://localhost:3000" }), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2);
    assert.match(cap.errText(), /steps|suite/i);
  });
});

test("verify CLI: no path argument -> exit 2 with usage", async () => {
  const cap = createCapture();
  const code = await runVerifyCli([], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /Usage|usage/, "usage printed on stderr");
});

test("verify CLI: --help -> exit 0 and prints usage to stdout", async () => {
  const cap = createCapture();
  const code = await runVerifyCli(["--help"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 0);
  assert.match(cap.outText(), /browsey verify/, "usage mentions the command");
  assert.match(cap.outText(), /--headed/, "usage documents --headed");
});

test("verify CLI: --json emits the structured result with the expected top-level keys", async () => {
  await withTempSuite(passingSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file, "--json"], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0);

    const parsed = JSON.parse(cap.outText());
    for (const key of ["suite", "ok", "steps", "runChecks", "evidence_refs", "start_failure", "summary"]) {
      assert.ok(Object.hasOwn(parsed, key), `json result has ${key}`);
    }
    assert.equal(parsed.ok, true);
    assert.equal(parsed.suite, "passing-suite");
  });
});

test("verify CLI: --json on a failing suite still exits 1 and emits ok:false", async () => {
  await withTempSuite(failingSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file, "--json"], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 1);
    const parsed = JSON.parse(cap.outText());
    assert.equal(parsed.ok, false);
  });
});

test("verify CLI: --headed is accepted and passed through to createClient", async () => {
  await withTempSuite(passingSuite(), async (file) => {
    const cap = createCapture();
    let received = null;
    const code = await runVerifyCli([file, "--headed"], {
      createClient: (opts) => {
        received = opts;
        return createFakeClient();
      },
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0);
    assert.equal(received.headed, true, "headed flag threaded into createClient");
  });
});

test("verify CLI: default (no --headed) passes headed:false to createClient", async () => {
  await withTempSuite(passingSuite(), async (file) => {
    const cap = createCapture();
    let received = null;
    await runVerifyCli([file], {
      createClient: (opts) => {
        received = opts;
        return createFakeClient();
      },
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(received.headed, false, "headless by default");
  });
});

test("verify CLI: unknown flag -> exit 2 with usage", async () => {
  const cap = createCapture();
  const code = await runVerifyCli(["--bogus"], {
    createClient: () => createFakeClient(),
    stdout: cap.stdout,
    stderr: cap.stderr,
  });
  assert.equal(code, 2);
  assert.match(cap.errText(), /Usage|usage|unknown/i);
});

// --- egress-boundary redaction (regression guard) --------------------------

// A JWT-shaped token and a `token=` query param in the receipt's current_url,
// output, and page_map. The --json branch must deep-redact the result before it
// reaches stdout (the canonical redactor scrubs JWTs, `token=` query pairs, and
// Bearer headers), so a post-login secret never lands in CI logs.
const LEAK_JWT = "eyJhbGciOiJIUzI1Ni1.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dQw4w9WgXcQ";
const LEAK_URL = `http://localhost:3000/dashboard?token=${LEAK_JWT}`;

function createLeakyClient() {
  let currentUrl = null;
  return {
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input, context) {
      bindTestObservation(context);
      currentUrl = input.url ?? null;
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_fake",
        current_url: currentUrl,
        session: { session_id: "bsn_fake", provider: "fake", current_url: currentUrl },
      };
    },
    async run_command(input) {
      currentUrl = LEAK_URL;
      return {
        ok: true,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        current_url: LEAK_URL,
        label: LABEL.TASK_SUCCEEDED,
        output: { stdout: `Authorization: Bearer ${LEAK_JWT}`, stderr: "", exit_code: 0 },
        page_map: { url: LEAK_URL, elements: [{ ref: "e1", label: "x", value: LEAK_JWT }] },
        evidence: { console: { entries: [], issues: [] }, network: { entries: [], failing: [] } },
      };
    },
    async page_map(input) {
      return {
        ok: true,
        operation: "page_map",
        provider: "fake",
        session_id: input.session_id,
        current_url: LEAK_URL,
        page_map: { url: LEAK_URL, elements: [{ ref: "e1", label: "x", value: LEAK_JWT }] },
      };
    },
    async stop_session(input) {
      return { ok: true, operation: "stop_session", provider: "fake", session_id: input.session_id };
    },
  };
}

// --- failure facts in the human summary --------------------------------------

// A fake client shaped to fail a text_visible assertion with observable page
// state: the page_map carries visible text and elements, and the diagnostic
// screenshot (issued by the runner on step failure) returns an evidence ref.
function createFailureFactsClient({ pageText, pageUrl, elements, screenshotArtifact } = {}) {
  let currentUrl = null;
  return {
    capabilities() {
      return { provider: "fake" };
    },
    async start_session(input, context) {
      bindTestObservation(context);
      currentUrl = input.url ?? null;
      return {
        ok: true,
        operation: "start_session",
        provider: "fake",
        session_id: "bsn_fake",
        current_url: currentUrl,
        session: { session_id: "bsn_fake", provider: "fake", current_url: currentUrl },
      };
    },
    async run_command(input) {
      if (input.command[0] === "screenshot") {
        return {
          ok: true,
          operation: "run_command",
          provider: "fake",
          session_id: input.session_id,
          current_url: currentUrl,
          label: LABEL.TASK_SUCCEEDED,
          evidence: {
            screenshot: screenshotArtifact ?? {
              evidence_id: "bev_shot",
              kind: "screenshot",
              ref: "/evidence/shot.png",
            },
          },
        };
      }
      if (input.command[0] === "open") currentUrl = pageUrl ?? input.command[1];
      return {
        ok: true,
        operation: "run_command",
        provider: "fake",
        session_id: input.session_id,
        current_url: currentUrl,
        label: LABEL.TASK_SUCCEEDED,
        evidence: { console: { entries: [], issues: [] }, network: { entries: [], failing: [] } },
      };
    },
    async page_map(input) {
      return {
        ok: true,
        operation: "page_map",
        provider: "fake",
        session_id: input.session_id,
        current_url: currentUrl,
        page_map: {
          url: currentUrl,
          text: pageText ?? "",
          elements: elements ?? [{ ref: "e1", role: "button", label: "Sign in" }],
        },
      };
    },
    async stop_session(input) {
      return { ok: true, operation: "stop_session", provider: "fake", session_id: input.session_id };
    },
  };
}

function textVisibleSuite() {
  return JSON.stringify({
    suite: "facts",
    target: "https://app.test/login",
    steps: [{ open: "https://app.test/login", expect: { text_visible: "Welcome back" } }],
  });
}

test("verify CLI: failed assertion prints its message, observed facts, and screenshot ref", async () => {
  await withTempSuite(textVisibleSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () =>
        createFailureFactsClient({
          pageText: "Sign in to continue with your account.",
          pageUrl: "https://app.test/login",
        }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 1);
    const out = cap.outText();
    assert.match(out, /FAIL text_visible: .*Welcome back/, "message printed on the FAIL line");
    assert.match(out, /https:\/\/app\.test\/login/, "observed page url printed");
    assert.match(out, /Sign in to continue/, "observed visible text printed");
    assert.match(out, /\/evidence\/shot\.png/, "failure screenshot ref printed");
  });
});

test("verify CLI: failure screenshot with a file-store object ref prints the path, not [object Object]", async () => {
  // The real file artifact store returns `ref` as an OBJECT ({ kind:"file",
  // path, ... }), not a string — the summary must render the path.
  await withTempSuite(textVisibleSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () =>
        createFailureFactsClient({
          pageText: "Sign in to continue.",
          pageUrl: "https://app.test/login",
          screenshotArtifact: {
            evidence_id: "bev_shot",
            kind: "screenshot",
            ref: { kind: "file", path: "/home/u/.browsey/evidence/bev_shot.png", evidence_id: "bev_shot" },
          },
        }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 1);
    const out = cap.outText();
    assert.match(out, /\/home\/u\/\.browsey\/evidence\/bev_shot\.png/, "file path printed");
    assert.ok(!out.includes("[object Object]"), "no stringified object in the summary");
  });
});

test("verify CLI: passing suite prints no failure detail block", async () => {
  await withTempSuite(passingSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0);
    assert.doesNotMatch(cap.outText(), /observed|screenshot/i, "no failure facts on pass");
  });
});

test("verify CLI: HUMAN failure output redacts secrets (token= URL, Bearer page text)", async () => {
  await withTempSuite(textVisibleSuite(), async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () =>
        createFailureFactsClient({
          pageText: `Authorization: Bearer ${LEAK_JWT} — please sign in`,
          pageUrl: LEAK_URL,
        }),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 1);
    const out = cap.outText();
    // Raw secrets absent from the human summary.
    assert.ok(!out.includes(LEAK_JWT), "raw JWT must not reach human stdout");
    assert.ok(!/Bearer\s+eyJ/.test(out), "raw Bearer token must not reach human stdout");
    assert.ok(!/token=eyJ/.test(out), "raw token= query value must not reach human stdout");
    // Placeholder present: scrubbed, not dropped.
    assert.match(out, /\[redacted/, "redaction placeholder present");
    // The failure facts still render around the redactions.
    assert.match(out, /FAIL text_visible/);
    assert.match(out, /please sign in/, "non-secret page text survives redaction");
  });
});

// A non-token-shaped secret (a plain password) that neither the string scrubber
// nor a key-aware pass over {observed_text: ...} can recognize once it has been
// concatenated into free text — it must be excluded at the source.
const LEAK_PASSWORD = "hunter2-P@ssw0rdXyz";

test("verify CLI: form-field values never reach observed_text (human and --json)", async () => {
  const makeClient = () =>
    createFailureFactsClient({
      pageText: "Sign in to continue.",
      pageUrl: "https://app.test/login",
      elements: [{ ref: "e1", role: "textbox", label: "Password", value: LEAK_PASSWORD }],
    });

  await withTempSuite(textVisibleSuite(), async (file) => {
    const human = createCapture();
    const humanCode = await runVerifyCli([file], {
      createClient: makeClient,
      stdout: human.stdout,
      stderr: human.stderr,
    });
    assert.equal(humanCode, 1);
    assert.ok(
      !human.outText().includes(LEAK_PASSWORD),
      "field value must not reach human stdout via observed_text",
    );
    assert.match(human.outText(), /observed_text/, "observed_text still rendered");

    const json = createCapture();
    const jsonCode = await runVerifyCli([file, "--json"], {
      createClient: makeClient,
      stdout: json.stdout,
      stderr: json.stderr,
    });
    assert.equal(jsonCode, 1);
    assert.ok(
      !json.outText().includes(LEAK_PASSWORD),
      "field value must not reach --json stdout via observed_text",
    );
  });
});

test("verify CLI: value_equals is rejected before an unavailable value observation", async () => {
  const suite = JSON.stringify({
    suite: "vals",
    target: "https://app.test/login",
    steps: [
      {
        open: "https://app.test/login",
        expect: { value_equals: { target: "Password", value: "expected-value" } },
      },
    ],
  });
  await withTempSuite(suite, async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });

    assert.equal(code, 2);
    assert.equal(cap.outText(), "");
    assert.match(cap.errText(), /unknown assertion kind "value_equals"/i);
    assert.ok(!cap.errText().includes("expected-value"));
  });
});

test("verify CLI: unknown assertion kind -> exit 2 and the error lists the valid kinds", async () => {
  const suite = JSON.stringify({
    suite: "typo",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000", expect: "text_visable" }],
  });
  await withTempSuite(suite, async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file], {
      createClient: () => createFakeClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 2);
    const err = cap.errText();
    assert.match(err, /unknown assertion kind/i);
    assert.match(err, /text_visible/, "menu offers the near-miss kind");
    assert.match(err, /no_console_errors/, "menu includes verification kinds");
  });
});

test("verify CLI: --json deep-redacts receipt secrets (JWT / token= / Bearer) before stdout", async () => {
  const suite = JSON.stringify({
    suite: "leak",
    target: "http://localhost:3000",
    steps: [{ open: "http://localhost:3000", expect: { url_contains: "/dashboard" } }],
  });
  await withTempSuite(suite, async (file) => {
    const cap = createCapture();
    const code = await runVerifyCli([file, "--json"], {
      createClient: () => createLeakyClient(),
      stdout: cap.stdout,
      stderr: cap.stderr,
    });
    assert.equal(code, 0);

    const out = cap.outText();
    // Raw secrets must be absent from --json stdout.
    assert.ok(!out.includes(LEAK_JWT), "raw JWT must not reach --json stdout");
    assert.ok(!/Bearer\s+eyJ/.test(out), "raw Bearer token must not reach --json stdout");
    assert.ok(!/token=eyJ/.test(out), "raw token= query value must not reach --json stdout");
    // A redaction placeholder must be present (proves scrubbing ran, not dropping).
    assert.match(out, /\[redacted/, "redaction placeholder present");

    // Field shape is preserved (still a parseable result with the receipt fields).
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(typeof parsed.steps[0].receipt.current_url, "string");
    assert.ok(Object.hasOwn(parsed.steps[0].receipt, "output"));
    assert.ok(Object.hasOwn(parsed.steps[0].receipt, "page_map"));
  });
});

test("the delivery gate refuses unasserted commands before creating a browser", async () => {
  await withTempSuite(JSON.stringify({ target: "https://app.test", steps: [{ click: "#submit" }], expect: "no_console_errors" }), async file => {
    const cap = createCapture();
    let started = false;
    assert.equal(await runVerifyCli([file, "--require-outcome"], { ...cap, createClient: () => { started = true; } }), 2);
    assert.equal(started, false);
    assert.match(cap.errText(), /application outcome/);
  });
});

test("brief JSON points to detailed evidence and omits full browser receipts", async () => {
  const suite = JSON.parse(failingSuite());
  suite.expect = { visible: "Dashboard" };
  await withTempSuite(JSON.stringify(suite), async file => {
    const cap = createCapture();
    assert.equal(await runVerifyCli([file, "--brief", "--require-outcome"], { ...cap, createClient: () => createFakeClient() }), 1);
    const result = JSON.parse(cap.outText());
    assert.equal(result.steps[0].phase, "assertion");
    assert.equal(result.steps[0].failed_checks[0].kind, "url_contains");
    assert.ok(result.steps[0].details);
    assert.ok(!Object.hasOwn(result.steps[0], "receipt"));
  });
});

test("a forbidden command in a later step is rejected before any mutation or echoed secret", async () => {
  for (const command of [["set", "headers", "BROWSEY_HEADER_CANARY"], ["eval", "BROWSEY_SCRIPT_CANARY"]]) {
    const steps = [{ click: "#submit" }, { run: command }];
    await withTempSuite(JSON.stringify({ target: "https://app.test", steps }), async file => {
      const cap = createCapture();
      let started = false;
      assert.equal(await runVerifyCli([file, "--json"], { ...cap, createClient: () => { started = true; } }), 2);
      assert.equal(started, false);
      assert.doesNotMatch(cap.outText() + cap.errText(), /CANARY/);
    });
  }
});

test("the delivery gate rejects setup-only proof and missing project code before any mutation", async () => {
  for (const steps of [
    [{ expect: { visible: "Ready" } }, { click: "#submit" }],
    [{ action: { type: "click", target: { role: "button", name: "Approve" } },
       postcondition: { kind: "text_visible", text: "Approval submitted" } }],
    [{ click: "#submit", expect: [{ url_contains: "app" }, { text_visible: "Approved" }] }],
    [{ expect: [{ visible: "Receipt" }, { no_failed_requests: { ignore: "http" } }] }],
    [{ click: "#submit", expect: { request: { path: "/save", method: "POST", count: 0 } } }],
    [{ click: "#submit", expect: { element_count: { selector: ".save-error", equals: 0 } } }],
    [{ click: "#submit", expect: { project_check: { name: "missing" } } }],
  ]) {
    await withTempSuite(JSON.stringify({ target: "https://app.test", steps }), async file => {
      const cap = createCapture();
      let started = false;
      assert.equal(await runVerifyCli([file, "--require-outcome"], { ...cap, createClient: () => { started = true; } }), 2);
      assert.equal(started, false);
    });
  }
});

test("brief output counts ignored suite events even when all checks pass", async () => {
  const spec = { target: "https://app.test", steps: [{ run: ["get", "title"] }],
    expect: { no_failed_requests: { ignore: "^GET /metrics 503$" } } };
  const entry = { method: "GET", url: "/metrics", status: 503 };
  const evidence = emptyWindow();
  evidence.network.entries = [entry];
  await withTempSuite(JSON.stringify(spec), async file => {
    const cap = createCapture();
    assert.equal(await runVerifyCli([file, "--brief"], { ...cap, createClient: () => createFakeClient({ evidence }) }), 0);
    const result = JSON.parse(cap.outText());
    assert.equal(result.ignored_suite_events, 1);
    assert.equal(result.outcome_declared, false);
  });
});

test("only the operator can register project checks and predicates receive isolated facts", async () => {
  const spec = { target: "https://app.test", steps: [{ expect: [
    { project_check: { name: "first" } }, { project_check: { name: "second" } },
  ] }] };
  await withTempSuite(JSON.stringify(spec), async file => {
    const module = path.join(path.dirname(file), "checks.mjs");
    await writeFile(module, [
      'export function first(facts) { facts.page.url = "changed"; return true; }',
      'export function second({page}) { return page.url === "https://app.test"; }',
    ].join("\n"));
    const cap = createCapture();
    const code = await runVerifyCli([file, "--checks", module, "--brief", "--require-outcome"], {
      ...cap, createClient: () => createFakeClient(),
    });
    assert.equal(code, 0, cap.errText() + cap.outText());
    assert.equal(JSON.parse(cap.outText()).ok, true);
  });
});

test("directory verification waits for each cleanup and keeps the single-file receipt under each file", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "browsey-suites-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "nested"));
  for (const file of ["nested/b.suite.json", "a.suite.json"]) {
    await writeFile(path.join(dir, file), JSON.stringify({
      target: "http://localhost/" + file,
      steps: [{ expect: { url_contains: "localhost" } }],
    }));
  }
  await writeFile(path.join(dir, "baseline.json"), "{}");
  const events = [];
  const cap = createCapture();
  const code = await runVerifyCli([dir, "--brief"], { ...cap, createClient() {
    const client = createFakeClient();
    const start = client.start_session;
    client.start_session = (input, context) => {
      events.push(input.url);
      return start(input, context);
    };
    client.stop_session = async () => {
      await new Promise(resolve => setImmediate(resolve));
      events.push("closed");
      return { ok: true };
    };
    return client;
  } });
  assert.equal(code, 0, cap.errText());
  const result = JSON.parse(cap.outText());
  assert.deepEqual(events, ["http://localhost/a.suite.json", "closed", "http://localhost/nested/b.suite.json", "closed"]);
  assert.deepEqual(result.summary, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(result.suites.map(s => s.file), ["a.suite.json", "nested/b.suite.json"]);
  assert.ok(result.suites.every(s => s.ok && s.cleanup.ok && s.coverage.complete));
});

test("a directory preflights every gate before creating a client and rejects an empty tree", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "browsey-invalid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let starts = 0;
  async function reject(message) {
    const cap = createCapture();
    const code = await runVerifyCli([dir, "--require-outcome"], { ...cap, createClient() { starts++; } });
    assert.equal(code, 2);
    assert.match(cap.errText(), message);
    assert.equal(starts, 0);
  }
  await reject(/No .*suite.json/);
  await writeFile(path.join(dir, "a.suite.json"), JSON.stringify({
    target: "http://localhost", steps: [{ click: "#send", expect: { visible: "Receipt" } }],
  }));
  await writeFile(path.join(dir, "b.suite.json"), passingSuite());
  await reject(/application outcome/);
  await writeFile(path.join(dir, "b.suite.json"), "{");
  await reject(/b\.suite\.json/);
});

test("an unconfirmed stop fails a directory and never starts its next browser", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "browsey-stop-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await Promise.all(["a", "b"].map(key => writeFile(path.join(dir, key + ".suite.json"), passingSuite())));
  let clients = 0;
  const cap = createCapture();
  const code = await runVerifyCli([dir, "--json"], { ...cap, createClient() {
    clients++;
    return { ...createFakeClient(), stop_session: async () => ({ ok: false }) };
  } });
  assert.equal(code, 1);
  assert.equal(clients, 1);
  const report = JSON.parse(cap.outText());
  assert.equal(report.ok, false);
  assert.deepEqual(report.summary, { total: 2, passed: 0, failed: 1, skipped: 1 });
  assert.equal(report.suites[0].cleanup.ok, false);
  assert.equal(report.suites[1].skipped, "prerequisite_failed");
  assert.deepEqual(report.suites.map(row => row.suite_sha256), [sha256(passingSuite()), sha256(passingSuite())]);
});

test("CI can reject missing suites and disallow exceptions before any mutation", async () => {
  const spec = { target: "http://localhost", steps: [{ click: "#submit",
    expect: [{ visible: "Receipt" }, { no_console_errors: { ignore: "^.{1,}$" } }] }] };
  await withTempSuite(JSON.stringify(spec), async file => {
    for (const flags of [["--expected-suites", "2"], ["--expected-suites", "0"], ["--no-ignores"]]) {
      const cap = createCapture();
      let starts = 0;
      assert.equal(await runVerifyCli([file, "--require-outcome", ...flags], { ...cap, createClient() { starts++; } }), 2);
      assert.equal(starts, 0);
      assert.match(cap.errText(), /suite files|positive integer|ignore patterns/);
    }
  });
  const open = { target: "http://localhost", steps: [{ click: "#submit", expect: { visible: "Receipt" } }],
    open_requests: [{ method: "GET", path: "/events", reason: "A live stream." }] };
  await withTempSuite(JSON.stringify(open), async file => {
    const cap = createCapture();
    assert.equal(await runVerifyCli([file, "--no-ignores"], { ...cap, createClient() { assert.fail("started a browser"); } }), 2);
    assert.match(cap.errText(), /open_requests/);
  });
});

test("an interrupt during dispatch aborts the operation but leaves cleanup independent", async () => {
  const controller = new AbortController();
  let closes = 0;
  let writes = 0;
  const client = createFakeClient();
  client.run_command = async (_input, context) => {
    writes++;
    controller.abort();
    context.signal.throwIfAborted();
  };
  client.stop_session = async (_input, context) => {
    assert.equal(context.signal, undefined);
    closes++;
    return { ok: true };
  };
  await withTempSuite(passingSuite(), async file => {
    const cap = createCapture();
    const code = await runVerifyCli([file, "--brief"], { ...cap, signal: controller.signal, createClient: () => client });
    assert.equal(code, 1);
    assert.equal(writes, 1);
    assert.equal(closes, 1);
    const receipt = JSON.parse(cap.outText());
    assert.equal(receipt.ok, false);
    assert.equal(receipt.cleanup.ok, true);
  });
});

test("a suite cannot prove a later click with a successful startup GET", async () => {
  const startup = { request: { path: "/", method: "GET", status: 200 } };
  const spec = { target: "http://localhost", steps: [{ click: "#send" }], expect: [startup] };
  await withTempSuite(JSON.stringify(spec), async file => {
    const cap = createCapture();
    let started = false;
    const code = await runVerifyCli([file, "--require-outcome"], { ...cap, createClient() { started = true; } });
    assert.equal(code, 2);
    assert.equal(started, false);
    assert.match(cap.errText(), /request proof on the step/);
  });
});

test("the CI origin binds every initial target before dispatch and permits a page-load request", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "browsey-origin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = "http://127.0.0.1:3000";
  const spec = { target: origin + "/app", steps: [{ expect: "no_console_errors" }],
    expect: [{ request: { path: "/app", method: "GET", status: 200 } }] };
  await writeFile(path.join(dir, "a.suite.json"), JSON.stringify(spec));
  const second = path.join(dir, "b.suite.json");
  await writeFile(second, JSON.stringify({ ...spec, target: "https://wrong.example/app" }));
  let starts = 0;
  const run = async () => {
    const cap = createCapture();
    const code = await runVerifyCli([dir, "--target-origin", origin, "--expected-suites", "2", "--require-outcome"], {
      ...cap, createClient() {
        starts++;
        const evidence = emptyWindow();
        evidence.network.entries.push({ method: "GET", url: spec.target, status: 200, state: "finished" });
        return createFakeClient({ evidence });
      },
    });
    return { code, error: cap.errText(), result: cap.outText() };
  };
  const rejected = await run();
  assert.equal(rejected.code, 2);
  assert.equal(starts, 0);
  assert.match(rejected.error, /expected application origin/);
  await writeFile(second, JSON.stringify(spec));
  const accepted = await run();
  assert.equal(accepted.code, 0, accepted.error + accepted.result);
  assert.equal(starts, 2);
});
