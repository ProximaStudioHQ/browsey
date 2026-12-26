// Suite format + parser.
//
// MVP on-disk format is JSON (`*.suite.json`), same field model as the impl
// spec's YAML example:
//
//   { suite, target, viewport?, session?, open_requests?, expect?, steps[] }
//
// `parseSuite(obj)` validates and normalizes to a PLAN the runner consumes:
//
//   { suite, target, viewport, session, runChecks,
//     steps: [{ kind: "command", command: [argv], expects: [...] } |
//             { kind: "action", action, postcondition, expects: [...] }] }
//
// The runner takes the normalized plan, NOT raw JSON/YAML — so a YAML loader can
// be added later (load -> object -> parseSuite) WITHOUT touching the runner.
//
// Step sugar:  { <verb>: <arg|argv>, expect?: <assertion|assertion[]> }
//   - string value  -> [verb, value]
//   - array value   -> positional arguments or an existing full command
//   - `run` is the generic argv verb (its array value is the whole command).
// Assertion sugar: a bare string (zero-arg kind) or a single-key map
//   { kind: {args} }, mirroring the runtime postcondition object.

import { parseEmulation } from "../core/emulation.mjs";
import process from "node:process";

import { validateRunActionInput } from "../actions/validation.mjs";
import { validateCommandInput } from "../core/commands.mjs";
import { ASSERTION_KINDS, isAssertionKind } from "./assertions.mjs";
import { PAGE_ASSERTION_KINDS, validatePageAssertion } from "./page-assertions.mjs";
import { validateResultAssertion } from "./result-assertions.mjs";

const RESERVED_STEP_KEYS = new Set(["expect", "postcondition", "within_ms", "checkpoint", "timeout_ms", "secret"]);
const SUITE_VALIDATION_SESSION_ID = "bsn_suite_validation";

// When an assertion's value is a bare scalar (e.g. `{ url_contains: "/x" }`),
// it maps to the kind's primary positional arg field. Mirrors the postcondition
// object's field names so a normalized assertion is field-for-field a
// postcondition object.
const PRIMARY_ARG_FIELD = Object.freeze({
  url_contains: "text",
  text_visible: "text",
  visible: "target",
  gone: "target",
  checked: "target",
  unchecked: "target",
  no_console_errors: "ignore",
  no_failed_requests: "ignore",
});

// Matches `${VAR}` (interpolate) and `$${VAR}` (escape -> literal `${VAR}`,
// env untouched). The optional inner `\$` distinguishes the two: present ->
// escape, absent -> interpolate.
const ENV_REF_PATTERN = /\$(\$?)\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

// Env-var interpolation runs before any suite validation, over the RAW parsed
// JSON, so every string anywhere in the tree (target, session, step argv,
// assertion args, ...) is covered uniformly. Missing vars are collected
// across the WHOLE tree and reported together — never substituted silently,
// since a blank credential in CI is the exact failure this guards against.
export function interpolateEnv(value, env) {
  const missing = new Set();
  const result = interpolateValue(value, env, missing);
  if (missing.size > 0) {
    throw new SuiteError(
      `Suite references undefined environment variable(s): ${[...missing].join(", ")}`,
    );
  }
  return result;
}

function interpolateValue(value, env, missing) {
  if (typeof value === "string") return interpolateString(value, env, missing);
  if (Array.isArray(value)) return value.map((item) => interpolateValue(item, env, missing));
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, val]) =>
      [key, interpolateValue(val, env, missing)]));
  }
  return value; // numbers, booleans, null, undefined pass through untouched
}

function interpolateString(str, env, missing) {
  return str.replace(ENV_REF_PATTERN, (match, escape, varName) => {
    if (escape === "$") return `\${${varName}}`;
    if (env[varName] === undefined) {
      missing.add(varName);
      return match;
    }
    return env[varName];
  });
}

export function parseSuite(obj, { env = process.env } = {}) {
  const interpolated = interpolateEnv(obj, env);

  if (!isPlainObject(interpolated)) {
    throw new SuiteError("Suite must be a plain object.");
  }

  const unknown = Object.keys(interpolated).find(key => !["suite", "target", "session", "viewport", "emulation", "open_requests", "expect", "steps"].includes(key));
  if (unknown) throw new SuiteError("Unknown suite field: " + unknown);
  const suite =
    typeof interpolated.suite === "string" && interpolated.suite.trim() !== ""
      ? interpolated.suite.trim()
      : null;
  const target = parseTarget(interpolated.target);
  const viewport = parseViewport(interpolated.viewport);
  const emulation = parseEmulation(interpolated.emulation, viewport, SuiteError);
  const session = parseSession(interpolated.session);
  const openRequests = parseOpenRequests(interpolated.open_requests);
  const runChecks = parseExpect(interpolated.expect, "suite-level expect");
  const steps = parseSteps(interpolated.steps);
  if (emulation && steps.some(step => step.command?.[0].toLowerCase() === "set")) {
    throw new SuiteError("Use a separate viewport run to preserve the declared emulation settings.");
  }
  const checkpoints = steps.map(step => step.checkpoint).filter(Boolean);
  if (new Set(checkpoints).size !== checkpoints.length || checkpoints.length > 20) {
    throw new SuiteError("Use up to 20 unique checkpoint names per suite.");
  }
  const assertions = [...runChecks, ...steps.flatMap(step => step.expects)];
  if (assertions.length > 1024) throw new SuiteError("A suite may declare at most 1024 assertions.");
  const requests = assertions.filter(a => a.kind === "request");
  if (requests.length > 128) throw new SuiteError("A suite may declare at most 128 request assertions.");
  if (requests.filter(a => a.field).length > 32) {
    throw new SuiteError("A suite may declare at most 32 response field comparisons.");
  }

  return { suite, target, viewport, ...(emulation && { emulation }), session,
    ...(openRequests && { open_requests: openRequests }), runChecks, steps };
}

function parseTarget(target) {
  if (typeof target !== "string" || target.trim() === "") {
    throw new SuiteError("Suite must declare exactly one target URL.");
  }
  let url;
  try { url = new URL(target); } catch {}
  if (!url || !["http:", "https:"].includes(url.protocol)) throw new SuiteError("Suite target must be an HTTP(S) URL.");
  return target.trim();
}


function parseViewport(viewport) {
  if (viewport === undefined) return null;
  if (!isPlainObject(viewport)) {
    throw new SuiteError("viewport must be an object.");
  }
  if (Object.keys(viewport).some((field) => !["width", "height"].includes(field))) {
    throw new SuiteError("viewport supports only width and height.");
  }
  for (const field of ["width", "height"]) {
    if (!Number.isInteger(viewport[field]) || viewport[field] < 1 || viewport[field] > 10000) {
      throw new SuiteError(`viewport.${field} must be an integer from 1 to 10000.`);
    }
  }
  return { width: viewport.width, height: viewport.height };
}

// A session is optional. When present it must carry EXACTLY ONE of
// `profile_key` or `storage_state` (XOR) — never both, never neither.
function parseSession(session) {
  if (session === undefined || session === null) return null;
  if (!isPlainObject(session)) {
    throw new SuiteError("session must be an object.");
  }

  if (Object.keys(session).some(key => !["profile_key", "storage_state"].includes(key))) {
    throw new SuiteError("Unknown session field. Use profile_key or storage_state.");
  }
  const hasProfile = typeof session.profile_key === "string" && session.profile_key.trim() !== "";
  const hasStorage = typeof session.storage_state === "string" && session.storage_state.trim() !== "";

  if (hasProfile === hasStorage) {
    throw new SuiteError(
      "session must have exactly one of profile_key or storage_state.",
    );
  }

  return hasProfile
    ? { profile_key: session.profile_key.trim() }
    : { storage_state: session.storage_state.trim() };
}

// Requests the page may leave unfinished once the server has answered. Each one
// names a single endpoint, so an exception can never cover a whole site.
function parseOpenRequests(requests) {
  if (requests === undefined) return null;
  if (!Array.isArray(requests) || !requests.length || requests.length > 16) {
    throw new SuiteError("open_requests must be an array of 1 to 16 requests.");
  }
  return requests.map((request, index) => {
    const where = `open_requests ${index}`;
    if (!isPlainObject(request) || Object.keys(request).some(key => !["method", "path", "origin", "reason"].includes(key))) {
      throw new SuiteError(`${where} supports only method, path, origin and reason.`);
    }
    const { reason, ...route } = request;
    if (typeof reason !== "string" || !reason.trim() || reason.length > 200) {
      throw new SuiteError(`${where} needs a reason of up to 200 characters.`);
    }
    if (route.method === undefined) throw new SuiteError(`${where} needs a method.`);
    try { validateResultAssertion({ ...route, kind: "request" }); }
    catch (error) { throw new SuiteError(`Invalid ${where}: ${error.message}`); }
    return { ...route, reason: reason.trim() };
  });
}

function parseSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new SuiteError("Suite must declare a non-empty steps array.");
  }
  if (steps.length > 256) throw new SuiteError("A suite may contain up to 256 steps.");
  return steps.map((step, index) => parseStep(step, index));
}

function parseStep(step, index) {
  if (!isPlainObject(step)) {
    throw new SuiteError(`Step ${index} must be an object.`);
  }

  const verbKeys = Object.keys(step).filter((key) => !RESERVED_STEP_KEYS.has(key));
  if (verbKeys.length > 1 || (!verbKeys.length && !step.expect)) {
    throw new SuiteError(
      `Step ${index} must have a single verb key (got: ${verbKeys.join(", ") || "none"}).`,
    );
  }

  const verb = verbKeys[0];
  const expects = parseExpect(step.expect, `step ${index} expect`);
  const options = {};
  if (step.checkpoint !== undefined) {
    if (typeof step.checkpoint !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(step.checkpoint)) {
      throw new SuiteError("A checkpoint needs a short name using letters, numbers, underscores or hyphens.");
    }
    options.checkpoint = step.checkpoint;
  }
  if (step.within_ms !== undefined) {
    if (!expects.length || !Number.isInteger(step.within_ms) || step.within_ms < 0 || step.within_ms > 10000) {
      throw new SuiteError(`Step ${index} within_ms requires expectations and an integer from 0 to 10000.`);
    }
    options.within_ms = step.within_ms;
  }

  if (verb === "action") {
    if (step.secret !== undefined) {
      throw new SuiteError(`Step ${index} secret belongs inside the action.`);
    }
    const validated = validateRunActionInput({
      session_id: SUITE_VALIDATION_SESSION_ID,
      action: step.action,
      postcondition: step.postcondition,
      timeout_ms: step.timeout_ms,
    });
    if (!validated.ok) {
      throw new SuiteError(
        `Step ${index} action is invalid: ${validated.receipt?.error?.message ?? "invalid action"}`,
      );
    }
    return {
      kind: "action",
      action: validated.input.action,
      postcondition: validated.input.postcondition,
      ...(step.timeout_ms !== undefined && { timeout_ms: validated.input.timeout_ms }),
      expects,
      ...options,
    };
  }

  if (step.postcondition !== undefined) {
    throw new SuiteError(`Step ${index} postcondition is only valid with an action step.`);
  }

  if (step.timeout_ms !== undefined) throw new SuiteError("timeout_ms is only supported on typed actions.");
  if (step.secret !== undefined && typeof step.secret !== "boolean") {
    throw new SuiteError(`Step ${index} secret must be a boolean.`);
  }
  if (!verb) {
    if (!expects.length) throw new SuiteError("An observation step requires at least one expectation.");
    return { kind: "observation", expects, ...options };
  }
  const command = normalizeCommand(verb, step[verb], index);
  const validated = validateCommandInput({ command });
  if (!validated.ok) throw new SuiteError("Step " + index + " is not a supported command. " + validated.message);
  if (command[0].toLowerCase() === "tab" && command.length > 1 && command[1] !== "list") {
    throw new SuiteError(`Step ${index} changes tabs. Verification currently observes one application page.`);
  }
  return { kind: "command", command, ...(step.secret === false && { secret: false }), expects, ...options };
}

// string value  -> [verb, value]
// run/command arrays are full argv. Named verbs also accept positional args.
function normalizeCommand(verb, value, index) {
  if (Array.isArray(value)) {
    if (value.length === 0 || !value.every((arg) => typeof arg === "string")) {
      throw new SuiteError(`Step ${index} argv must be a non-empty array of strings.`);
    }
    // Retain legacy full-argv suites. A verb with positional arguments
    // (e.g. { fill: ["#email", "Ada"] }) also preserves its named verb.
    if (verb === "run" || verb === "command" || value[0] === verb) {
      return [...value];
    }
    return [verb, ...value];
  }
  if (typeof value === "string") {
    return [verb, value];
  }
  throw new SuiteError(
    `Step ${index} verb "${verb}" must take a string arg or an argv array.`,
  );
}

// `expect` is absent, a single assertion, or an array of assertions. Each
// assertion is a bare string (zero-arg kind) or a single-key map { kind: {args} }.
function parseExpect(expect, where) {
  if (expect === undefined || expect === null) return [];
  const list = Array.isArray(expect) ? expect : [expect];
  return list.map((assertion) => parseAssertion(assertion, where));
}

function parseAssertion(assertion, where) {
  if (typeof assertion === "string") {
    return normalizeAssertion(assertion, {}, where);
  }
  if (isPlainObject(assertion)) {
    const keys = Object.keys(assertion);
    if (keys.length !== 1) {
      throw new SuiteError(
        `An assertion in ${where} must be a single-key map { kind: {args} }.`,
      );
    }
    const kind = keys[0];
    const value = assertion[kind];
    const args = normalizeAssertionArgs(kind, value, where);
    return normalizeAssertion(kind, args, where);
  }
  throw new SuiteError(
    `An assertion in ${where} must be a string or a single-key map.`,
  );
}

// An assertion value may be an object of named args, a bare scalar mapped to the
// kind's primary positional field, or absent (zero-arg).
function normalizeAssertionArgs(kind, value, where) {
  if (value === undefined || value === null) return {};
  if (isPlainObject(value)) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const field = PRIMARY_ARG_FIELD[kind];
    if (!field) {
      throw new SuiteError(
        `Assertion "${kind}" in ${where} does not take a positional value.`,
      );
    }
    return { [field]: value };
  }
  throw new SuiteError(`Assertion "${kind}" args in ${where} must be an object or scalar.`);
}

function normalizeAssertion(kind, args, where) {
  if (!isAssertionKind(kind)) {
    // Self-teaching parse error: list the menu from the kind registry so a typo
    // is a one-round-trip fix (never a duplicated hardcoded list).
    throw new SuiteError(
      `Unknown assertion kind "${kind}" in ${where}. Valid kinds: ${ASSERTION_KINDS.join(", ")}.`,
    );
  }
  if (Object.hasOwn(args, "kind")) throw new SuiteError(`Nested assertion kind in ${where}.`);
  const assertion = { ...args, kind };
  const primary = PRIMARY_ARG_FIELD[kind];
  if (primary) {
    if (Object.keys(args).some(key => key !== primary)
      || (primary === "ignore" ? args.ignore !== undefined && typeof args.ignore !== "string"
        : typeof args[primary] !== "string" || !args[primary].trim())) {
      throw new SuiteError(`Invalid ${kind} in ${where}. Expected a ${primary} string.`);
    }
  } else if (["page_changed", "url_changed"].includes(kind) && Object.keys(args).length) {
    throw new SuiteError(`${kind} does not take arguments.`);
  }
  if (primary === "ignore" && args.ignore !== undefined) {
    let regex;
    try { regex = new RegExp(args.ignore); } catch {}
    if (!regex || !args.ignore.trim() || args.ignore.length > 256 || regex.test("") || /^(?:\^)?\.(?:\+|\*)?\$?$/.test(args.ignore)) {
      throw new SuiteError(`Invalid ${kind} ignore pattern in ${where}. Name a specific known issue.`);
    }
  }
  try {
    if (PAGE_ASSERTION_KINDS.includes(kind)) validatePageAssertion(assertion);
    else validateResultAssertion(assertion);
  } catch (error) {
    throw new SuiteError(`Invalid ${kind} in ${where}: ${error.message}`);
  }
  return assertion;
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export class SuiteError extends Error {
  constructor(message) {
    super(message);
    this.name = "SuiteError";
  }
}

// The delivery gate checks structure. An exact assertion on a toast can
// verify that the toast appeared. For a save, the project also needs evidence
// such as the POST result and persisted state after a fresh read. Zero
// matches can support a cancellation but cannot establish success alone.
export function outcomeCount(plan) {
  const isOutcome = check =>
    (PAGE_ASSERTION_KINDS.includes(check.kind) && !(check.kind === "element_count" && check.equals === 0)) ||
    (check.kind === "request" && check.count !== 0) ||
    ["project_check", "visible", "gone", "checked", "unchecked"].includes(check.kind);
  // A setup assertion cannot verify a later submission. Trailing reads
  // preserve the last outcome, while any unknown command may mutate state.
  const lastMutation = plan.steps.findLastIndex(step => step.kind === "action" ||
    (step.kind === "command" && !["snapshot", "get", "is", "screenshot", "wait"].includes(step.command[0])));
  // A suite-level request spans startup. It can prove a page-load claim,
  // but an earlier GET must never stand in for proof of a later submission.
  const finalChecks = plan.runChecks.filter(check =>
    isOutcome(check) && (lastMutation < 0 || check.kind !== "request"));
  return finalChecks.length + plan.steps.slice(Math.max(0, lastMutation))
    .reduce((total, step) => total + step.expects.filter(isOutcome).length, 0);
}
