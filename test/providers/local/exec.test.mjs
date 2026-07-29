import assert from "node:assert/strict";
import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runShell } from "../../../src/providers/local/exec.mjs";

test("runShell runs a command through /bin/sh and returns stdout + exit_code", async () => {
  const result = await runShell("printf 'hello'");
  assert.equal(result.stdout, "hello");
  assert.equal(result.stderr, "");
  assert.equal(result.exit_code, 0);
  assert.equal(result.killed, false);
});

test("runShell captures stderr and a non-zero exit code", async () => {
  const result = await runShell("printf 'oops' 1>&2; exit 3");
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "oops");
  assert.equal(result.exit_code, 3);
  assert.equal(result.killed, false);
});

test("runShell evaluates a multi-command shell pipeline", async () => {
  const result = await runShell("a=1; b=2; printf '%s' \"$((a + b))\"");
  assert.equal(result.stdout, "3");
  assert.equal(result.exit_code, 0);
});

test("runShell kills a command that exceeds the timeout", async () => {
  const result = await runShell("sleep 5", { timeout_ms: 50 });
  assert.equal(result.killed, true);
  assert.notEqual(result.exit_code, 0);
});

test("runShell does not spawn a command for an already-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();

  const result = await runShell("printf 'must-not-run'", { signal: controller.signal });

  assert.deepEqual(result, {
    stdout: "",
    stderr: "",
    exit_code: -1,
    killed: true,
  });
});

test("runShell abort kills the process group and settles promptly", async () => {
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = runShell("sleep 5", { signal: controller.signal });
  setTimeout(() => controller.abort(), 30);

  const result = await pending;

  assert.equal(result.killed, true);
  assert.notEqual(result.exit_code, 0);
  assert.ok(Date.now() - startedAt < 1000, "aborted shell command settled promptly");
});

test("runShell gives an interrupted shell time to remove sensitive temporary files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-shell-cleanup-"));
  const sensitive = path.join(root, "screenshot.png");
  const command = [
    `tmp='${sensitive}'`,
    'cleanup(){ rm -f "$tmp"; }',
    "trap cleanup EXIT HUP INT TERM",
    'printf sensitive > "$tmp"',
    "sleep 5",
  ].join("; ");

  const result = await runShell(command, { timeout_ms: 50 });

  assert.equal(result.killed, true);
  await assert.rejects(access(sensitive), (error) => error?.code === "ENOENT");
});
