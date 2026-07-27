import assert from "node:assert/strict";
import test from "node:test";

import { runCaptureCli } from "../../src/cli/capture.mjs";

function output() {
  const stdout = [];
  const stderr = [];
  return {
    stdout: (value) => stdout.push(value),
    stderr: (value) => stderr.push(value),
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}

function fakeService(options = {}) {
  const calls = [];
  return {
    calls,
    async startCapture() {
      calls.push(["startCapture"]);
      return options.startResult ?? {
        ok: true,
        status: "capture_open",
        capture_id: "bcp_cli123",
      };
    },
    async getCapture(input) {
      calls.push(["getCapture", input]);
      return { ok: true, status: "capture_found", capture: { capture_id: input.capture_id } };
    },
    async finishCapture(input) {
      calls.push(["finishCapture", input]);
      return { ok: true, status: "capture_finalized", capture_id: input.capture_id };
    },
    async deleteCapture(input) {
      calls.push(["deleteCapture", input]);
      return { ok: true, status: "capture_deleted", capture_id: input.capture_id };
    },
  };
}

test("capture CLI maps all noun commands to RecipeService and emits JSON", async () => {
  const cases = [
    {
      argv: ["start"],
      call: ["startCapture"],
      status: "capture_open",
    },
    {
      argv: ["show", "bcp_cli123", "--json"],
      call: ["getCapture", { capture_id: "bcp_cli123" }],
      status: "capture_found",
    },
    {
      argv: ["finish", "bcp_cli123"],
      call: ["finishCapture", { capture_id: "bcp_cli123" }],
      status: "capture_finalized",
    },
    {
      argv: ["delete", "bcp_cli123", "--abandon"],
      call: ["deleteCapture", { capture_id: "bcp_cli123", abandon: true }],
      status: "capture_deleted",
    },
  ];

  for (const fixture of cases) {
    const service = fakeService();
    const capture = output();
    const code = await runCaptureCli(fixture.argv, {
      service,
      stdout: capture.stdout,
      stderr: capture.stderr,
    });
    assert.equal(code, 0, fixture.argv.join(" "));
    assert.deepEqual(service.calls, [fixture.call]);
    assert.equal(JSON.parse(capture.stdoutText()).status, fixture.status);
    assert.equal(capture.stderrText(), "");
  }
});

test("capture CLI exits 1 for a closed operation failure", async () => {
  const capture = output();
  const code = await runCaptureCli(["start"], {
    service: fakeService({
      startResult: {
        ok: false,
        status: "capture_failed",
        error: { code: "capture_failed", message: "store unavailable" },
      },
    }),
    stdout: capture.stdout,
    stderr: capture.stderr,
  });

  assert.equal(code, 1);
  assert.equal(JSON.parse(capture.stdoutText()).status, "capture_failed");
  assert.equal(capture.stderrText(), "");
});

test("capture CLI turns thrown store errors into JSON and exit 1", async () => {
  const capture = output();
  const error = new Error("capture /private/path failed");
  error.code = "capture_store_failed";
  const code = await runCaptureCli(["finish", "bcp_cli123"], {
    service: {
      async finishCapture() {
        throw error;
      },
    },
    stdout: capture.stdout,
    stderr: capture.stderr,
  });

  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(capture.stdoutText()), {
    ok: false,
    status: "command_failed",
    error: {
      code: "capture_store_failed",
      message: "Capture command failed.",
    },
  });
});

test("capture CLI strips private evidence references from injected service output", async () => {
  const capture = output();
  const code = await runCaptureCli(["show", "bcp_cli123"], {
    service: {
      async getCapture() {
        return {
          ok: true,
          status: "capture_found",
          capture: {
            evidence_refs: [
              {
                kind: "screenshot",
                evidence_id: "evd_safe",
                trace_id: "trc_safe",
                content_type: "image/png",
                ref: "opaque://evd_safe",
              },
              {
                kind: "cdp",
                ref: "wss://cdp.provider.test/session",
                provider_handle: "raw-provider",
              },
            ],
          },
        };
      },
    },
    stdout: capture.stdout,
    stderr: capture.stderr,
  });

  assert.equal(code, 0);
  const parsed = JSON.parse(capture.stdoutText());
  assert.equal(parsed.capture.evidence_refs.length, 1);
  assert.equal(parsed.capture.evidence_refs[0].ref, "opaque://evd_safe");
  assert.doesNotMatch(capture.stdoutText(), /cdp\.provider|raw-provider/i);
});

test("capture CLI does not construct a browser client", async () => {
  const capture = output();
  const service = fakeService();
  let constructed;
  const code = await runCaptureCli(["start"], {
    createService(input) {
      constructed = input;
      return service;
    },
    createCaptureStore: () => ({ kind: "capture" }),
    createRecipeStore: () => ({ kind: "recipe" }),
    createClient() {
      throw new Error("must not create a browser client");
    },
    stdout: capture.stdout,
    stderr: capture.stderr,
  });

  assert.equal(code, 0);
  assert.equal(constructed.captureStore.kind, "capture");
  assert.equal(constructed.recipeStore.kind, "recipe");
  assert.equal(constructed.client.capabilities().provider, null);
});

test("capture CLI rejects missing IDs, unknown flags, and misplaced abandon with exit 2", async () => {
  for (const argv of [
    [],
    ["show"],
    ["finish", "bcp_one", "bcp_two"],
    ["start", "bcp_one"],
    ["show", "bcp_one", "--abandon"],
    ["delete", "bcp_one", "--abandon", "--abandon"],
  ]) {
    const capture = output();
    const code = await runCaptureCli(argv, {
      service: fakeService(),
      stdout: capture.stdout,
      stderr: capture.stderr,
    });
    assert.equal(code, 2, argv.join(" "));
    assert.match(capture.stderrText(), /Usage:/);
    assert.equal(capture.stdoutText(), "");
  }
});

test("capture CLI help exits 0 without constructing dependencies", async () => {
  const capture = output();
  const code = await runCaptureCli(["--help"], {
    createService() {
      throw new Error("must not construct");
    },
    stdout: capture.stdout,
    stderr: capture.stderr,
  });

  assert.equal(code, 0);
  assert.match(capture.stdoutText(), /browsey capture start/);
  assert.equal(capture.stderrText(), "");
});
