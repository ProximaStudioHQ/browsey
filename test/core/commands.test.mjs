import assert from "node:assert/strict";
import test from "node:test";

import {
  POSTCONDITION_KINDS,
  denyFilterCommand,
  summarizePublicCommandOutput,
  validateCommandInput,
} from "../../src/core/commands.mjs";
import { LABEL } from "../../src/core/labels.mjs";

test("pins the initial postcondition kinds", () => {
  assert.deepEqual(POSTCONDITION_KINDS, [
    "none",
    "url_contains",
    "url_matches",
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

test("accepts the closed browser-control vocabulary plus a valid postcondition", () => {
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
    ["dblclick", "@e1"],
    ["type", "@e1", "hello"],
    ["find", "text", "Save", "click"],
    ["press", "Enter"],
    ["keyboard", "type", "hello"],
    ["hover", "@e1"],
    ["focus", "@e1"],
    ["check", "@e1"],
    ["uncheck", "@e1"],
    ["select", "@e1", "one"],
    ["drag", "@e1", "@e2"],
    ["scroll", "down", "500"],
    ["scrollintoview", "@e1"],
    ["get", "url"],
    ["is", "visible", "@e1"],
    ["mouse", "move", "10", "20"],
    ["tab", "list"],
    ["wait", "--load", "networkidle"],
    ["screenshot"],
    ["page_map"],
    ["back"],
    ["forward"],
    ["reload"],
  ]) {
    assert.equal(validateCommandInput({ command }).ok, true, command.join(" "));
  }
});

test("preserves argument tokens verbatim, including spaces", () => {
  const result = validateCommandInput({ command: ["fill", "@e3", "search query"] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.input.command, ["fill", "@e3", "search query"]);
});

test("treats dash-prefixed submitted values as opaque values, not command options", () => {
  const dashValues = Object.freeze([
    "-SYNTHETIC_FILL_SECRET_21f9",
    "--session",
    "--cdp=ws://SYNTHETIC_CDP_VALUE_92ad",
  ]);
  const commands = [
    ["fill", "@e3", dashValues[0]],
    ["type", "@e3", dashValues[1]],
    ["find", "label", "Password", "fill", dashValues[1]],
    ["keyboard", "inserttext", dashValues[2]],
  ];

  for (const command of commands) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, true, command[0]);
    assert.deepEqual(result.input.command, command);
  }
});

test("rejects unsupported find type and nested find-option value collisions", () => {
  for (const command of [
    ["find", "label", "Password", "type", "ordinary"],
    ["find", "label", "Password", "fill", "--exact"],
    ["find", "label", "Password", "fill", "--name"],
    ["find", "label", "Password", "fill", "--name=secret"],
    ["find", "label", "Password", "fill", "ordinary", "--exact"],
  ]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false);
    assert.equal(result.label, LABEL.COMMAND_REJECTED);
    assert.doesNotMatch(JSON.stringify(result), /ordinary|secret/);
  }
});

test("command-policy rejection never echoes a dash-prefixed opaque value", () => {
  const secret = "-synthetic-rejected-option-secret-4c8e";
  const result = validateCommandInput({
    command: ["click", "@e1", secret],
  });

  assert.equal(result.ok, false);
  assert.equal(result.label, LABEL.COMMAND_REJECTED);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
});

test("accepts an empty string only in exact replacement-value positions", () => {
  for (const command of [
    ["fill", "@e3", ""],
    ["find", "label", "Search", "fill", ""],
    ["find", "nth", "2", "input", "fill", ""],
  ]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, true, JSON.stringify(command));
    assert.deepEqual(result.input.command, command);
  }

  for (const command of [
    [""],
    ["click", ""],
    ["fill", "", "value"],
    ["fill", "@e3", "", "extra"],
    ["select", "@e4", ""],
    ["type", "@e3", ""],
    ["find", "label", "", "fill", ""],
    ["find", "label", "Search", "", ""],
    ["find", "label", "Search", "fill", "", "extra"],
  ]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false, JSON.stringify(command));
    assert.equal(result.label, LABEL.VALIDATION_FAILED, JSON.stringify(command));
  }
});

test("value_equals accepts an empty expected string", () => {
  const result = validateCommandInput({
    command: ["fill", "@e3", ""],
    postcondition: { kind: "value_equals", target: "@e3", value: "" },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.input.postcondition, {
    kind: "value_equals",
    target: "@e3",
    value: "",
  });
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

test("closed policy rejects secret, lifecycle, connection, code, filesystem, and admin commands", () => {
  const secret = "SYNTHETIC_SECRET_7a3d";
  const commands = [
    ["cookies", "set", "foo", secret],
    ["storage", "local", "set", "foo", secret],
    ["close"],
    ["session", "list"],
    ["connect", `wss://browser.invalid/?token=${secret}`],
    ["eval", `document.cookie = ${JSON.stringify(secret)}`],
    ["node", "-e", secret],
    ["python", "-c", secret],
    ["bash", "-c", secret],
    ["sh", "-c", secret],
    ["exec", secret],
    ["require", secret],
    ["import", secret],
    ["upload", "@e1", `/tmp/${secret}`],
    ["download", "@e1", `/tmp/${secret}`],
    ["pdf", `/tmp/${secret}.pdf`],
    ["trace", "start", `/tmp/${secret}.zip`],
    ["profiler", "start", `/tmp/${secret}.json`],
    ["record", "start", `/tmp/${secret}.webm`],
    ["auth", "save", secret],
    ["network", "requests"],
    ["clipboard", "write", secret],
    ["set", "credentials", "user", secret],
    ["console"],
    ["errors"],
    ["inspect"],
    ["chat", secret],
    ["batch", secret],
    ["confirm", secret],
    ["deny", secret],
    ["dashboard", "start"],
    ["install"],
    ["upgrade"],
    ["profiles"],
    ["skills", "list"],
    ["scrape"],
    ["future-agent-browser-command", secret],
  ];

  for (const command of commands) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false, command.join(" "));
    assert.equal(result.label, LABEL.COMMAND_REJECTED, command.join(" "));
    assert.doesNotMatch(JSON.stringify(result), new RegExp(secret), command.join(" "));
  }
});

test("closed policy is case-insensitive on the verb", () => {
  for (const command of [["EVAL", "x"], ["Cookies", "get"], ["SESSION", "list"]]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false, command[0]);
    assert.equal(result.label, LABEL.COMMAND_REJECTED, command[0]);
  }
});

test("closed policy allows shell metacharacters only as argv tokens of allowed controls", () => {
  for (const command of [
    ["open", "https://x.com/?a=1&b=2"],
    ["click", "div > span"],
    ["fill", "@e3", "$HOME and `whoami`"],
    ["open", "https://x.com/$HOME;whoami"],
  ]) {
    assert.equal(denyFilterCommand(command).ok, true, command.join(" "));
    assert.equal(validateCommandInput({ command }).ok, true, command.join(" "));
  }
});

test("closed policy rejects sensitive and unknown grouped command forms", () => {
  const secret = "SYNTHETIC_NESTED_SECRET_42ac";
  for (const command of [
    ["get", "cdp-url"],
    ["get", "value", "@password"],
    ["get", "html", "body"],
    ["get", "attr", "@password", "value"],
    ["get", "box", "@e1"],
    ["get", "styles", "#settings"],
    ["get", "future-secret-source"],
    ["is", "future-state", "@e1"],
    ["keyboard", "future-operation", "x"],
    ["mouse", "future-operation", "1"],
    ["tab", "future-operation"],
    ["tab", "new", `data:text/html,<script>${secret}</script>`],
    ["tab", "new", "file:///tmp/private"],
    ["tab", "close", "all"],
    ["find", "text", "Save", "eval", secret],
    ["find", "nth", "2", "a", "eval", secret],
    ["wait", "--fn", secret],
    ["wait", "-f", secret],
    ["wait", "--download", `/tmp/${secret}`],
    ["wait", `--download=/tmp/${secret}`],
    ["snapshot", "--engine", "lightpanda"],
    ["click", "@e1", "--debug"],
    ["snapshot", "--user-agent", secret],
    ["open", `file:///tmp/${secret}`],
    ["open", `javascript:${secret}`],
    ["open", `data:text/html,<script>${secret}</script>`],
    ["open", `blob:https://example.com/${secret}`],
    ["open", "about:blank"],
    ["open", "ftp://example.com/file"],
    ["open"],
    ["screenshot", `/tmp/${secret}.png`],
  ]) {
    const result = validateCommandInput({ command });
    assert.equal(result.ok, false, command.join(" "));
    assert.equal(result.label, LABEL.COMMAND_REJECTED, command.join(" "));
    assert.doesNotMatch(JSON.stringify(result), new RegExp(secret), command.join(" "));
  }
});

test("unsupported Agent Browser geometry commands fail fast with an actionable diagnostic", () => {
  for (const command of [
    ["get", "box", "@e1"],
    ["get", "styles", "#settings"],
  ]) {
    const result = denyFilterCommand(command);
    assert.equal(result.ok, false);
    assert.equal(result.label, LABEL.COMMAND_REJECTED);
    assert.match(result.message, /does not return usable (geometry|style) data/i);
  }
});

test("value-bearing wait and tab commands suppress provider output", () => {
  const secret = "SYNTHETIC_OUTPUT_SECRET_903f";
  const output = { stdout: secret, stderr: secret, result: { secret } };
  for (const command of [
    ["wait", "--text", secret],
    ["wait", `--text=${secret}`],
    ["wait", "--url", `https://example.com/${secret}`],
    ["wait", `--url=https://example.com/${secret}`],
    ["tab", "new", `https://example.com/${secret}`],
  ]) {
    assert.doesNotMatch(
      JSON.stringify(summarizePublicCommandOutput(command, output)),
      new RegExp(secret),
      command.join(" "),
    );
  }
});

test("trusted typed-action internals can use private proof commands", () => {
  const result = validateCommandInput(
    { command: ["get", "value", "@e1"] },
    { trusted_internal: true },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.input.command, ["get", "value", "@e1"]);
});

test("closed policy rejects dangerous Agent Browser global flags anywhere in argv", () => {
  const secret = "SYNTHETIC_FLAG_SECRET_91bf";
  for (const flag of [
    "--session",
    "--session-name",
    "--cdp",
    "--profile",
    "--state",
    "--config",
    "--auto-connect",
    "--executable-path",
    "--extension",
    "--args",
    "--proxy",
    "--proxy-bypass",
    "--headers",
    "--provider",
    "-p",
    "--allow-file-access",
    "--screenshot-dir",
    "--screenshot-quality",
    "--screenshot-format",
    "--download-path",
    "--action-policy",
    "--confirm-actions",
    "--confirm-interactive",
  ]) {
    for (const command of [
      ["open", "https://example.com", flag, secret],
      ["open", "https://example.com", `${flag}=${secret}`],
    ]) {
      const result = validateCommandInput({ command });
      assert.equal(result.ok, false, command.join(" "));
      assert.equal(result.label, LABEL.COMMAND_REJECTED, command.join(" "));
      assert.doesNotMatch(JSON.stringify(result), new RegExp(secret), command.join(" "));
    }
  }
});

test("all replacement-value tokens stay opaque, including valid multi-token values", () => {
  for (const command of [
    ["fill", "#target", "--cdp"],
    ["fill", "#target", "hello", "world"],
    ["fill", "#target", "hello", "--cdp", "world"],
    ["type", "#target", "--session"],
    ["type", "#target", "hello", "world"],
    ["keyboard", "inserttext", "--profile"],
    ["keyboard", "type", "hello", "world"],
    ["find", "label", "Password", "fill", "--provider"],
    ["find", "label", "Password", "fill", "hello", "world"],
  ]) {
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
  assert.match(result.message, /postcondition\.kind/);
  assert.match(result.message, /none.*url_contains.*page_changed/);
  assert.match(result.retry_hint, /postcondition\.kind/);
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

test("echoed form values mask matching lines while preserving independent observations", async () => {
  const { scrubPublicReceiptKnownValues } = await import("../../src/core/commands.mjs");
  const text = "Order saved\nName: blue berry\nblue%2520berry\nBack";
  const receipt = {
    page_map: { text, url: "https://example.test/receipt?q=blue+berry" },
    output: { stdout: text, stderr: text },
  };
  const marker = "[redacted-command-value]";
  const safe = scrubPublicReceiptKnownValues(receipt, ["blue berry"], { textOutput: true });
  assert.equal(safe.page_map.text, ["Order saved", marker, marker, "Back"].join("\n"));
  assert.equal(safe.output.stdout, safe.page_map.text);
  assert.equal(safe.output.stderr, marker);
  assert.equal(safe.page_map.url.startsWith("https://example.test/receipt?"), true);
  assert.doesNotMatch(JSON.stringify(safe), /blue|berry/);
  assert.equal(scrubPublicReceiptKnownValues(receipt, ["blue berry"]).output.stdout, marker);
  assert.equal(scrubPublicReceiptKnownValues(receipt, ["Order saved\nName"]).page_map.text, marker);
  assert.equal(receipt.page_map.text, text);
});

test("a value the page wraps over two lines hides the whole text", async () => {
  const { scrubPublicReceiptKnownValues } = await import("../../src/core/commands.mjs");
  const receipt = { page_map: { text: "You typed blue\nberry\nOrder saved" } };
  assert.equal(
    scrubPublicReceiptKnownValues(receipt, ["blue berry"]).page_map.text,
    "[redacted-command-value]",
  );
  // Also when a shorter value already hides its first line.
  assert.equal(
    scrubPublicReceiptKnownValues(receipt, ["blue", "blue berry"]).page_map.text,
    "[redacted-command-value]",
  );
});

test("typing a word that is part of the mask hides its own line and no other", async () => {
  const { scrubPublicReceiptKnownValues } = await import("../../src/core/commands.mjs");
  const receipt = { page_map: { text: "Order form\nColor: red\nTotal: 5" } };
  assert.equal(
    scrubPublicReceiptKnownValues(receipt, ["red"]).page_map.text,
    "Order form\n[redacted-command-value]\nTotal: 5",
  );
  // The lines around a hidden one don't count as one value.
  assert.equal(
    scrubPublicReceiptKnownValues(receipt, ["red", "Order form Total: 5"]).page_map.text,
    "Order form\n[redacted-command-value]\nTotal: 5",
  );
});

test("labels from the page are scrubbed wherever they turn up, Browsey's own are kept", async () => {
  const { scrubPublicReceiptKnownValues } = await import("../../src/core/commands.mjs");
  const safe = scrubPublicReceiptKnownValues({
    label: "timeout",
    error: { label: "timeout" },
    page: { elements: [{ role: "button", label: "Sign in as timeout" }, { role: "button", label: "2 guests" }] },
  }, ["timeout", "2"]);
  assert.deepEqual([safe.label, safe.error.label], ["timeout", "timeout"]);
  assert.deepEqual(safe.page.elements.map(({ label }) => label), ["[redacted-command-value]", "2 guests"]);
});

test("a typed value counts as secret unless the caller says otherwise", () => {
  const command = ["fill", "@e3", "kiln"];
  assert.equal(validateCommandInput({ command, secret: false }).input.secret, false);
  assert.equal(Object.hasOwn(validateCommandInput({ command }).input, "secret"), false);
  assert.equal(Object.hasOwn(validateCommandInput({ command, secret: true }).input, "secret"), false);
  assert.match(validateCommandInput({ command, secret: "no" }).message, /secret must be a boolean/);
});
