import { LABEL } from "./labels.mjs";
import { redactKnownValues } from "./evidence.mjs";

export const POSTCONDITION_KINDS = Object.freeze([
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

const POSTCONDITION_KIND_VALUES = POSTCONDITION_KINDS.join(" | ");
const POSTCONDITION_KIND_RETRY_HINT =
  `Set postcondition.kind to one of: ${POSTCONDITION_KIND_VALUES}.`;

const TARGET_POSTCONDITIONS = new Set([
  "visible",
  "gone",
  "value_equals",
  "checked",
  "unchecked",
]);

// Public run_command is a bounded browser-control escape hatch. Keep this
// vocabulary closed: newly-added Agent Browser commands must be reviewed here
// before callers can dispatch them through a provider.
const ALLOWED_VERBS = new Set([
  "open",
  "click",
  "dblclick",
  "type",
  "fill",
  "press",
  "keyboard",
  "hover",
  "focus",
  "check",
  "uncheck",
  "select",
  "drag",
  "scroll",
  "scrollintoview",
  "wait",
  "screenshot",
  "snapshot",
  "back",
  "forward",
  "reload",
  "get",
  "is",
  "find",
  "mouse",
  "tab",
  "page_map",
]);

const ALLOWED_GROUPED_COMMANDS = new Map([
  ["get", new Set(["text", "title", "url", "count"])],
  ["is", new Set(["visible", "enabled", "checked"])],
  ["keyboard", new Set(["type", "inserttext"])],
  ["mouse", new Set(["move", "down", "up", "wheel"])],
]);

const ALLOWED_FIND_LOCATORS = new Set([
  "role",
  "text",
  "label",
  "placeholder",
  "alt",
  "title",
  "testid",
  "first",
  "last",
  "nth",
]);
const ALLOWED_FIND_ACTIONS = new Set([
  "click",
  "fill",
  "hover",
  "focus",
  "check",
  "uncheck",
  "text",
]);
const ALLOWED_OPEN_PROTOCOLS = new Set(["http:", "https:"]);

// These global options can retarget execution, load local state/code, expose
// credentials, or escape Browsey's session ownership. Agent Browser accepts
// global flags in multiple syntactic positions, so inspect every option token.
// Submitted fill/type values are not option tokens. Dash-leading values are
// lowered through Agent Browser's JSON batch input so they remain argv data.
const BLOCKED_GLOBAL_OPTIONS = new Set([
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
  "--download",
  "--action-policy",
  "--confirm-actions",
  "--confirm-interactive",
  "--fn",
  "-f",
]);

const ALLOWED_COMMAND_OPTIONS = new Map([
  ["find", new Set(["--name", "--exact"])],
  ["snapshot", new Set(["-i", "--interactive", "-c", "--compact", "-d", "--depth", "-s", "--selector"])],
  ["wait", new Set(["--url", "--load", "--text", "-t", "--state", "--timeout"])],
]);

export function denyFilterCommand(command) {
  if (!isArgv(command)) {
    return reject(LABEL.COMMAND_REJECTED, "command must be a non-empty argv array.");
  }

  const verb = command[0].toLowerCase();
  // Retain the authenticated session when inspecting responsive layouts.
  // This exact shape admits no other provider settings or global flags.
  if (verb === "set" && command[1] === "viewport" && command.length === 4
      && command.slice(2).every(n => /^[1-9]\d{0,4}$/.test(n) && Number(n) <= 10000)) {
    return { ok: true };
  }
  if (verb === "mouse" && command[1] === "down" && command[2] === "--target"
      && command.length === 4 && command[3].length <= 256 && !command[3].startsWith("-")) {
    return { ok: true };
  }
  if (!ALLOWED_VERBS.has(verb)) {
    return reject(
      LABEL.COMMAND_REJECTED,
      "Command verb is not part of the public browser-control vocabulary.",
    );
  }

  if (!hasValidValueBearingShape(command, verb)) {
    return reject(
      LABEL.COMMAND_REJECTED,
      "Command form is not part of the public browser-control vocabulary.",
    );
  }

  if (verb === "get" && ["box", "styles"].includes(String(command[1] ?? "").toLowerCase())) {
    return reject(
      LABEL.COMMAND_REJECTED,
      String(command[1]).toLowerCase() === "box"
        ? "Agent Browser does not return usable geometry data for get box; use Browsey page or screenshot evidence instead."
        : "Agent Browser does not return usable style data for get styles; use Browsey screenshot evidence instead.",
    );
  }

  const optionTokens = commandOptionTokens(command, verb);
  const blockedOption = optionTokens.find(({ token }) => isBlockedGlobalOption(token));
  if (blockedOption) {
    return reject(
      LABEL.COMMAND_REJECTED,
      `Agent Browser global option is not allowed: ${optionName(blockedOption.token)}`,
    );
  }

  const unknownOption = optionTokens.find(({ token }) => !isAllowedCommandOption(verb, token));
  if (unknownOption) {
    return reject(
      LABEL.COMMAND_REJECTED,
      "Command option is not part of the public browser-control vocabulary.",
    );
  }

  const grouped = ALLOWED_GROUPED_COMMANDS.get(verb);
  if (grouped && !grouped.has(String(command[1] ?? "").toLowerCase())) {
    return reject(
      LABEL.COMMAND_REJECTED,
      `Command form is not part of the public browser-control vocabulary: ${verb}`,
    );
  }

  if (verb === "tab" && !isAllowedTabCommand(command)) {
    return reject(
      LABEL.COMMAND_REJECTED,
      "Command form is not part of the public browser-control vocabulary: tab",
    );
  }

  if (verb === "find" && !isAllowedFindCommand(command)) {
    return reject(
      LABEL.COMMAND_REJECTED,
      command[3]?.startsWith("--")
        ? "Put the action before find options. Example: find role button click --name Save"
        : "Command form is not part of the public browser-control vocabulary: find",
    );
  }

  if (verb === "open" && !isAllowedOpenTarget(command[1])) {
    return reject(
      LABEL.COMMAND_REJECTED,
      "Public open targets must be absolute HTTP(S) URLs.",
    );
  }

  if (verb === "screenshot" && command.length !== 1) {
    return reject(
      LABEL.COMMAND_REJECTED,
      "Public screenshots use Browsey's managed evidence destination.",
    );
  }

  return { ok: true };
}

export function summarizePublicCommandOutput(command, output) {
  if (!isValueBearingCommand(command) || isSummarizedCommandOutput(output)) {
    return output;
  }

  return {
    ...output,
    stdout: `[command-output:${String(output?.stdout ?? "").length}]`,
    stderr: `[command-error-output:${String(output?.stderr ?? "").length}]`,
    result: null,
  };
}

// Return only values that a command writes into page state. Locator text,
// public URLs, key names, and wait predicates are intentionally excluded: they
// have their own URL/trace shaping and are not submitted field values.
export function publicCommandSensitiveValues(command) {
  return typedBy(command).values;
}

// `type` presses one key at a time, so a page can log "Pas", "Pass", "Passw" and
// so on while it runs. In that command's own logs those count too.
export function publicCommandLogValues(command) {
  const { verb, values } = typedBy(command);
  return verb === "type"
    ? [...values, ...values.map((value) => ({ typing: value }))]
    : values;
}

function typedBy(command) {
  if (!isArgv(command)) return { verb: null, values: [] };
  const [first, second] = command.map((token) => token.toLowerCase());

  if (["type", "fill", "select"].includes(first)) {
    return { verb: first, values: command.slice(2) };
  }
  if (first === "keyboard" && ["type", "inserttext"].includes(second)) {
    return { verb: second, values: command.slice(2) };
  }
  if (first === "find") {
    const actionIndex = second === "nth" ? 4 : 3;
    const action = command[actionIndex]?.toLowerCase();
    if (["fill", "type"].includes(action)) {
      return { verb: action, values: command.slice(actionIndex + 1) };
    }
  }
  return { verb: null, values: [] };
}

// The provider boundary removes raw provider handles and performs generic
// secret-shape redaction. This second pass is provenance-aware: it prevents a
// custom adapter from returning a submitted field value in evidence or an
// error message even when that value has no recognizable secret syntax.
export function scrubPublicCommandReceipt(receipt, command) {
  return scrubPublicReceiptKnownValues(receipt, publicCommandSensitiveValues(command));
}

export function scrubPublicReceiptKnownValues(receipt, sensitiveValues = [], { textOutput = false } = {}) {
  if (sensitiveValues.length === 0 || !receipt || typeof receipt !== "object") {
    return receipt;
  }
  const safe = scrubReceiptGraph(receipt, sensitiveValues);
  // A form can echo a submitted value alongside unrelated status text.
  // Keep whole matching lines masked, including encoded copies. For a
  // multiline submission we cannot safely split the observation at all.
  if (!sensitiveValues.some(value => /[\r\n]/.test(value))) {
    const redactLines = (text) => {
      const lines = text.split("\n");
      const hides = (part, value) => redactKnownValues(part, [value]) !== part;
      // A page can wrap a value with a space in it over two lines. Look for each
      // value in the lines that don't hold all of it.
      const wrapped = sensitiveValues.some(value =>
        hides(lines.map(line => hides(line, value) ? "\u0000" : line).join("\n"), value));
      return wrapped ? "[redacted-command-value]"
        : lines.map(line => redactKnownValues(line, sensitiveValues)).join("\n");
    };
    if (safe.page_map?.text === "[redacted-command-value]" && typeof receipt.page_map.text === "string") {
      safe.page_map.text = redactLines(receipt.page_map.text);
    }
    if (textOutput && safe.output?.stdout === "[redacted-command-value]" && typeof receipt.output.stdout === "string") {
      safe.output.stdout = redactLines(receipt.output.stdout);
    }
  }
  return safe;
}

const RECEIPT_IDENTITY_KEYS = new Set([
  "action_id",
  "content_type",
  "evidence_id",
  "kind",
  "label",
  "operation",
  "provider",
  "session_id",
  "status",
  "trace_id",
]);

// These parts of a receipt repeat what the page says, so a `label` in there is
// the name of a button or field and not one of Browsey's own. One or two
// characters don't count there: after typing "2" for two guests, a caller still
// has to tell the buttons apart.
const PAGE_WRITTEN_KEYS = new Set(["console", "details", "network", "page_map", "result"]);

// Only the label of a receipt, or of its error, belongs to Browsey. Any other
// label is page text, wherever it turns up.
function isPageWritten(parentKey, key, depth) {
  return PAGE_WRITTEN_KEYS.has(key) || (key === "label" && depth > 0 && parentKey !== "error");
}

function scrubReceiptGraph(value, sensitiveValues, key = "", pageWritten = false, depth = 0) {
  if (typeof value === "string") {
    if (!RECEIPT_IDENTITY_KEYS.has(key)) return redactKnownValues(value, sensitiveValues, key);
    return pageWritten
      ? redactKnownValues(value, sensitiveValues.filter((typed) => typed.length >= 3), key)
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubReceiptGraph(item, sensitiveValues, key, pageWritten, depth + 1));
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        scrubReceiptGraph(
          childValue,
          sensitiveValues,
          childKey,
          pageWritten || isPageWritten(key, childKey, depth),
          depth + 1,
        ),
      ]),
    );
  }
  return value;
}

export function validateCommandInput(input, options = {}) {
  if (!isPlainObject(input)) {
    return reject(LABEL.VALIDATION_FAILED, "Command input must be an object.");
  }

  if (!isArgv(input.command)) {
    return reject(
      LABEL.VALIDATION_FAILED,
      "command must be a non-empty argv array of strings with non-empty structural tokens.",
    );
  }

  const command = input.command;

  if (options.trusted_internal !== true) {
    const denied = denyFilterCommand(command);
    if (!denied.ok) return denied;
  }

  const postcondition = normalizePostcondition(input.postcondition);
  if (!postcondition.ok) return postcondition;

  // A typed value counts as secret unless the caller says `secret: false` (#91).
  if (input.secret !== undefined && typeof input.secret !== "boolean") {
    return reject(LABEL.VALIDATION_FAILED, "secret must be a boolean.");
  }

  return {
    ok: true,
    input: {
      command,
      postcondition: postcondition.value,
      ...(input.secret === false ? { secret: false } : {}),
    },
  };
}

function isArgv(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((token, index) => (
      typeof token === "string" &&
      (token !== "" || isEmptyReplacementValue(value, index))
    ))
  );
}

function isEmptyReplacementValue(command, index) {
  if (index !== command.length - 1) return false;

  const verb = String(command[0] ?? "").toLowerCase();
  if (verb === "fill") {
    return command.length === 3 && index === 2;
  }
  if (verb !== "find") return false;

  const locator = String(command[1] ?? "").toLowerCase();
  const actionIndex = locator === "nth" ? 4 : 3;
  return (
    command.length === actionIndex + 2 &&
    index === actionIndex + 1 &&
    String(command[actionIndex] ?? "").toLowerCase() === "fill"
  );
}

function isBlockedGlobalOption(token) {
  const normalized = String(token).toLowerCase();
  return [...BLOCKED_GLOBAL_OPTIONS].some(
    (option) => normalized === option || normalized.startsWith(`${option}=`),
  );
}

function isValueBearingCommand(command) {
  const verb = String(command?.[0] ?? "").toLowerCase();
  if (["open", "type", "fill", "select"].includes(verb)) return true;
  if (verb === "keyboard") {
    return ["type", "inserttext"].includes(String(command?.[1] ?? "").toLowerCase());
  }
  if (verb === "find") {
    const locator = String(command?.[1] ?? "").toLowerCase();
    const actionIndex = locator === "nth" ? 4 : 3;
    return ["fill", "type"].includes(String(command?.[actionIndex] ?? "").toLowerCase());
  }
  if (verb === "wait") {
    return command.slice(1).some((token) => {
      const normalized = String(token).toLowerCase();
      return normalized === "--text" || normalized === "-t" || normalized === "--url" ||
        normalized.startsWith("--text=") || normalized.startsWith("-t=") ||
        normalized.startsWith("--url=");
    });
  }
  if (verb === "tab") {
    return String(command?.[1] ?? "").toLowerCase() === "new" && command.length > 2;
  }
  return false;
}

function isSummarizedCommandOutput(output) {
  return (
    output?.result === null &&
    /^\[command-output:\d+\]$/.test(String(output?.stdout ?? "")) &&
    /^\[command-error-output:\d+\]$/.test(String(output?.stderr ?? ""))
  );
}

function optionName(token) {
  return String(token).toLowerCase().split("=", 1)[0];
}

function commandOptionTokens(command, verb) {
  const opaqueIndexes = opaqueCommandValueIndexes(command, verb);
  return command
    .map((token, index) => ({ token, index }))
    .filter(({ token, index }) => (
      index > 0 &&
      !opaqueIndexes.has(index) &&
      String(token).startsWith("-")
    ));
}

function opaqueCommandValueIndexes(command, verb) {
  const indexes = new Set();

  if (verb === "fill" || verb === "type") {
    for (let index = 2; index < command.length; index += 1) indexes.add(index);
  } else if (
    verb === "keyboard" &&
    ["type", "inserttext"].includes(String(command[1] ?? "").toLowerCase())
  ) {
    for (let index = 2; index < command.length; index += 1) indexes.add(index);
  } else if (verb === "find") {
    const actionIndex = String(command[1] ?? "").toLowerCase() === "nth" ? 4 : 3;
    if (["fill", "type"].includes(String(command[actionIndex] ?? "").toLowerCase())) {
      for (let index = actionIndex + 1; index < command.length; index += 1) {
        indexes.add(index);
      }
    }
  }
  return indexes;
}

function hasValidValueBearingShape(command, verb) {
  if (verb === "fill" || verb === "type") {
    return command.length >= 3;
  }
  if (
    verb === "keyboard" &&
    ["type", "inserttext"].includes(String(command[1] ?? "").toLowerCase())
  ) {
    return command.length >= 3;
  }
  if (verb !== "find") return true;

  const actionIndex = String(command[1] ?? "").toLowerCase() === "nth" ? 4 : 3;
  if (String(command[actionIndex] ?? "").toLowerCase() !== "fill") {
    return true;
  }
  const values = command.slice(actionIndex + 1);
  return (
    values.length > 0 &&
    !values.some((value) => {
      const token = String(value).toLowerCase();
      return (
        token === "--exact" ||
        token === "--name" ||
        token.startsWith("--name=")
      );
    })
  );
}

function isAllowedCommandOption(verb, token) {
  const allowed = ALLOWED_COMMAND_OPTIONS.get(verb);
  if (!allowed) return false;
  const normalized = String(token).toLowerCase();
  return [...allowed].some((option) => (
    normalized === option || normalized.startsWith(`${option}=`)
  ));
}

function isAllowedTabCommand(command) {
  const operation = command[1];
  if (operation === undefined) return command.length === 1;
  const normalized = String(operation).toLowerCase();
  if (/^\d+$/.test(normalized)) return command.length === 2;
  if (normalized === "list") return command.length === 2;
  if (normalized === "close") {
    return command.length === 2 || (command.length === 3 && /^\d+$/.test(command[2]));
  }
  if (normalized === "new") {
    return command.length === 2 || (command.length === 3 && isAllowedOpenTarget(command[2]));
  }
  return false;
}

function isAllowedFindCommand(command) {
  const locator = String(command[1] ?? "").toLowerCase();
  if (!ALLOWED_FIND_LOCATORS.has(locator)) return false;
  const actionIndex = locator === "nth" ? 4 : 3;
  return ALLOWED_FIND_ACTIONS.has(String(command[actionIndex] ?? "").toLowerCase());
}

function isAllowedOpenTarget(value) {
  if (typeof value !== "string" || value.trim() === "") return false;
  try {
    return ALLOWED_OPEN_PROTOCOLS.has(new URL(value).protocol.toLowerCase());
  } catch {
    return false;
  }
}

export function normalizePostcondition(postcondition) {
  if (postcondition === undefined || postcondition === null) {
    return { ok: true, value: { kind: "none" } };
  }

  if (!isPlainObject(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, "postcondition must be an object.");
  }

  const kind = postcondition.kind;
  if (kind === undefined) {
    return {
      ...reject(
        LABEL.VALIDATION_FAILED,
        `postcondition.kind is required. Accepted values: ${POSTCONDITION_KIND_VALUES}.`,
      ),
      retry_hint: POSTCONDITION_KIND_RETRY_HINT,
    };
  }
  if (typeof kind !== "string" || !POSTCONDITION_KINDS.includes(kind)) {
    return {
      ...reject(
        LABEL.VALIDATION_FAILED,
        `postcondition.kind must be one of: ${POSTCONDITION_KIND_VALUES}.`,
      ),
      retry_hint: POSTCONDITION_KIND_RETRY_HINT,
    };
  }

  if ((kind === "url_contains" || kind === "text_visible") && !hasText(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, `${kind} postcondition requires text.`);
  }
  if (kind === "url_matches" && !hasUrlMatch(postcondition)) {
    return reject(
      LABEL.VALIDATION_FAILED,
      "url_matches postcondition requires a canonical HTTP(S) url and boolean ignore_query_order.",
    );
  }

  if (TARGET_POSTCONDITIONS.has(kind) && !hasTarget(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, `${kind} postcondition requires target as a non-empty string (for example a control name or ref).`);
  }

  if (kind === "value_equals" && !hasValue(postcondition)) {
    return reject(LABEL.VALIDATION_FAILED, "value_equals postcondition requires value.");
  }

  return { ok: true, value: { ...postcondition, kind } };
}

function hasText(postcondition) {
  return typeof postcondition.text === "string" && postcondition.text.trim() !== "";
}

function hasTarget(postcondition) {
  return typeof postcondition.target === "string" && postcondition.target.trim() !== "";
}

function hasUrlMatch(postcondition) {
  if (
    typeof postcondition.url !== "string" ||
    typeof postcondition.ignore_query_order !== "boolean"
  ) return false;
  try {
    const parsed = new URL(postcondition.url);
    return ["http:", "https:"].includes(parsed.protocol) && parsed.href === postcondition.url;
  } catch {
    return false;
  }
}

function hasValue(postcondition) {
  return typeof postcondition.value === "string";
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function reject(label, message) {
  return { ok: false, label, message };
}
