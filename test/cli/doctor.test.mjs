import assert from "node:assert/strict";
import test from "node:test";

import { runDoctorCli } from "../../src/cli/doctor.mjs";

function capture() {
  const out = [];
  const err = [];
  return {
    stdout: (value) => out.push(value),
    stderr: (value) => err.push(value),
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

test("doctor fails with the browser launch stderr when agent-browser cannot launch Chrome", async () => {
  const cap = capture();
  const calls = [];
  const run = async (_command, args) => {
    calls.push(args);
    if (args[0] === "--version") {
      return { stdout: "agent-browser 0.25.4\n", stderr: "", exit_code: 0, killed: false };
    }
    if (args[0] === "open") {
      return {
        stdout: "",
        stderr: "Auto-launch failed: Chrome not found. Checked: browser cache.",
        exit_code: 1,
        killed: false,
      };
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };

  const code = await runDoctorCli({
    ...cap,
    run,
    browseyVersion: "0.2.0",
    browseyPath: "/opt/browsey/bin/browsey",
    platform: "linux",
    arch: "arm64",
    resolveEnvironment: async ({ env }) => ({
      env,
      source: "agent-browser",
      executable_path: null,
      error: null,
    }),
  });

  assert.equal(code, 1);
  assert.match(cap.out(), /browsey:\s+0\.2\.0/);
  assert.match(cap.out(), /\/opt\/browsey\/bin\/browsey/);
  assert.match(cap.out(), /agent-browser 0\.25\.4/);
  assert.match(cap.err(), /Chrome not found/);
  assert.match(cap.err(), /playwright-core install chromium/);
  assert.ok(calls.some((args) => args[0] === "close"), "partial launch was cleaned up");
});

test("doctor reports the resolved Playwright browser after a successful launch probe", async () => {
  const cap = capture();
  const calls = [];
  const run = async (_command, args, options) => {
    calls.push({ args, options });
    return {
      stdout: args[0] === "--version" ? "agent-browser 0.25.4\n" : "",
      stderr: "",
      exit_code: 0,
      killed: false,
    };
  };

  const code = await runDoctorCli({
    ...cap,
    run,
    browseyVersion: "0.2.0",
    browseyPath: "/opt/browsey/bin/browsey",
    resolveEnvironment: async ({ env }) => ({
      env: { ...env, AGENT_BROWSER_EXECUTABLE_PATH: "/cache/chromium" },
      source: "playwright",
      executable_path: "/cache/chromium",
      error: null,
    }),
  });

  assert.equal(code, 0);
  assert.match(cap.out(), /browsey:\s+0\.2\.0/);
  assert.match(cap.out(), /browser:\s+ok - Playwright Chromium/);
  const open = calls.find((call) => call.args[0] === "open");
  assert.equal(open.options.env.AGENT_BROWSER_EXECUTABLE_PATH, "/cache/chromium");
});

test("doctor fails before browser launch when agent-browser does not match the pinned version", async () => {
  const cap = capture();
  const calls = [];
  const code = await runDoctorCli({
    ...cap,
    run: async (_command, args) => {
      calls.push(args);
      return { stdout: "agent-browser 0.31.1\n", stderr: "", exit_code: 0, killed: false };
    },
    browseyVersion: "0.2.0",
    browseyPath: "/opt/browsey/bin/browsey",
    agentBrowserVersion: "0.25.4",
  });

  assert.equal(code, 1);
  assert.match(cap.err(), /version mismatch/i);
  assert.match(cap.err(), /expected 0\.25\.4/);
  assert.match(cap.err(), /npm install/i);
  assert.deepEqual(calls, [["--version"]]);
});

test("doctor diagnoses incompatible native dependencies before launching Chromium", async () => {
  const cap = capture();
  const code = await runDoctorCli({ ...cap, run: async () => ({ stdout: "agent-browser 0.25.4", exit_code: 0 }),
    probeDependencies: async () => { throw new Error("private path"); } });
  assert.equal(code, 1);
  assert.match(cap.err(), /sharp.*playwright-core/);
  assert.doesNotMatch(cap.err(), /private path/);
});

test("doctor rejects oversized local socket paths before the browser probe", async () => {
  const cap = capture();
  const code = await runDoctorCli({
    ...cap,
    env: { BROWSEY_HOME: "/" + "é".repeat(60) },
    run: async () => ({ exit_code: 0, stdout: "agent-browser 0.25.4" }),
    resolveEnvironment: () => assert.fail("invalid runtime cannot give a green browser check"),
  });
  assert.equal(code, 1);
  assert.match(cap.err(), /socket path is too long.*BROWSEY_HOME/);
});
