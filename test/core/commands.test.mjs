import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED_COMMANDS,
  POSTCONDITION_KINDS,
  isAllowedCommand,
  validateCommandInput,
} from "../../src/core/commands.mjs";
import { LABEL } from "../../src/core/labels.mjs";

test("pins the v0 command allowlist", () => {
  assert.deepEqual(ALLOWED_COMMANDS, [
    "navigate",
    "observe",
    "click",
    "fill",
    "type",
    "press",
    "scroll",
    "wait",
    "screenshot",
    "inspect",
    "page_map",
  ]);
  assert.equal(isAllowedCommand("click"), true);
  assert.equal(isAllowedCommand("evaluate"), false);
});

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

test("accepts command-specific required fields", () => {
  assert.deepEqual(
    validateCommandInput({
      command: "fill",
      target: 'textbox "Email"',
      value: "person@example.com",
      postcondition: { kind: "text_visible", text: "Saved" },
    }),
    {
      ok: true,
      input: {
        command: "fill",
        target: 'textbox "Email"',
        value: "person@example.com",
        url: null,
        postcondition: { kind: "text_visible", text: "Saved" },
      },
    },
  );

  assert.equal(validateCommandInput({ command: "page_map" }).ok, true);
  assert.equal(validateCommandInput({ command: "press", value: "Enter" }).ok, true);
  assert.equal(validateCommandInput({ command: "scroll" }).ok, true);
});

test("rejects unknown and public code-execution commands", () => {
  for (const command of ["evaluate", "javascript", "playwright", "shell"]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false);
    assert.equal(result.label, LABEL.COMMAND_REJECTED);
  }
});

test("rejects missing command-specific fields", () => {
  assert.match(
    validateCommandInput({ command: "navigate" }).message,
    /url is required/,
  );
  assert.match(
    validateCommandInput({ command: "fill", target: "Email" }).message,
    /value is required/,
  );
  assert.match(
    validateCommandInput({ command: "click" }).message,
    /target is required/,
  );
  assert.match(
    validateCommandInput({ command: "press" }).message,
    /value is required/,
  );
});

test("rejects unknown postcondition kinds before provider work", () => {
  const result = validateCommandInput({
    command: "click",
    target: 'button "Save"',
    postcondition: { kind: "custom_script" },
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, LABEL.VALIDATION_FAILED);
  assert.match(result.message, /Unsupported postcondition/);
});
