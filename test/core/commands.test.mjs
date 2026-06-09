import assert from "node:assert/strict";
import test from "node:test";

import {
  POSTCONDITION_KINDS,
  denyFilterCommand,
  validateCommandInput,
} from "../../src/core/commands.mjs";
import { LABEL } from "../../src/core/labels.mjs";

test("pins the initial postcondition kinds", () => {
  assert.deepEqual(POSTCONDITION_KINDS, [
    "none",
    "url_contains",
    "url_changed",
    "text_visible",
    "visible",
    "gone",
    "value_equals",
    "checked",
    "unchecked",
    "page_changed",
  ]);
});

test("accepts a non-empty argv array plus a valid postcondition", () => {
  assert.deepEqual(
    validateCommandInput({
      command: ["fill", "@e3", "person@example.com"],
      postcondition: { kind: "text_visible", text: "Saved" },
    }),
    {
      ok: true,
      input: {
        command: ["fill", "@e3", "person@example.com"],
        postcondition: { kind: "text_visible", text: "Saved" },
      },
    },
  );

  for (const command of [
    ["open", "https://example.com"],
    ["snapshot", "-i"],
    ["click", "@e1"],
    ["find", "text", "Save", "click"],
    ["press", "Enter"],
    ["scroll", "down", "500"],
    ["get", "url"],
    ["wait", "--load", "networkidle"],
    ["screenshot"],
    ["page_map"],
    ["scrape"],
  ]) {
    assert.equal(validateCommandInput({ command }).ok, true, command.join(" "));
  }
});

test("preserves argument tokens verbatim, including spaces", () => {
  const result = validateCommandInput({ command: ["fill", "@e3", "search query"] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.input.command, ["fill", "@e3", "search query"]);
});

test("non-argv command values fail validation", () => {
  for (const command of [
    "click @e1",
    [],
    ["click", ""],
    ["click", 42],
    [""],
    42,
    null,
    undefined,
    {},
  ]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false, JSON.stringify(command));
    assert.equal(result.label, LABEL.VALIDATION_FAILED, JSON.stringify(command));
  }
});

test("deny-filter rejects code-execution verbs", () => {
  for (const verb of [
    "eval",
    "node",
    "python",
    "python3",
    "bash",
    "sh",
    "exec",
    "require",
    "import",
  ]) {
    const result = validateCommandInput({ command: [verb, "something"] });
    assert.equal(result.ok, false, verb);
    assert.equal(result.label, LABEL.COMMAND_REJECTED, verb);
  }
});

test("deny-filter is case-insensitive on the verb", () => {
  for (const command of [["EVAL", "x"], ["Node", "y"], ["PYTHON3", "z"]]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false, command[0]);
    assert.equal(result.label, LABEL.COMMAND_REJECTED, command[0]);
  }
});

test("deny-filter allows tokens that contain shell metacharacters", () => {
  for (const command of [
    ["open", "https://x.com/?a=1&b=2"],
    ["click", "div > span"],
    ["fill", "@e3", "$HOME and `whoami`"],
    ["open", "https://x.com; rm -rf /"],
    ["evaluate-something", "@e1"],
  ]) {
    assert.equal(denyFilterCommand(command).ok, true, command.join(" "));
    assert.equal(validateCommandInput({ command }).ok, true, command.join(" "));
  }
});

test("denyFilterCommand is exported and usable in isolation", () => {
  assert.equal(denyFilterCommand(["click", "@e1"]).ok, true);

  const verb = denyFilterCommand(["node", "app.js"]);
  assert.equal(verb.ok, false);
  assert.equal(verb.label, LABEL.COMMAND_REJECTED);

  const notArgv = denyFilterCommand("click @e1");
  assert.equal(notArgv.ok, false);
  assert.equal(notArgv.label, LABEL.COMMAND_REJECTED);
});

test("rejects unknown postcondition kinds before provider work", () => {
  const result = validateCommandInput({
    command: ["click", "@e1"],
    postcondition: { kind: "custom_script" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, LABEL.VALIDATION_FAILED);
  assert.match(result.message, /Unsupported postcondition/);
});

test("validates postcondition required fields", () => {
  assert.match(
    validateCommandInput({
      command: ["click", "@e1"],
      postcondition: { kind: "text_visible" },
    }).message,
    /requires text/,
  );
  assert.match(
    validateCommandInput({
      command: ["click", "@e1"],
      postcondition: { kind: "visible" },
    }).message,
    /requires target/,
  );
});
