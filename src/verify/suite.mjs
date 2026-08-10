// Suite format + parser.
//
// MVP on-disk format is JSON (`*.suite.json`), same field model as the impl
// spec's YAML example:
//
//   { suite, target, viewport?, session?, expect?, steps[] }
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
//   - array value   -> raw argv passthrough (the value already IS the argv)
//   - `run` is the generic argv verb (its array value is the whole command).
// Assertion sugar: a bare string (zero-arg kind) or a single-key map
//   { kind: {args} }, mirroring the runtime postcondition object.

import process from "node:process";

import { validateRunActionInput } from "../actions/validation.mjs";
import { ASSERTION_KINDS, isAssertionKind } from "./assertions.mjs";

const RESERVED_STEP_KEYS = new Set(["expect", "postcondition"]);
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
    const result = {};
    for (const [key, val] of Object.entries(value)) {
      result[key] = interpolateValue(val, env, missing);
    }
    return result;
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

  const suite =
    typeof interpolated.suite === "string" && interpolated.suite.trim() !== ""
      ? interpolated.suite.trim()
      : null;
  const target = parseTarget(interpolated.target);
  const viewport = parseViewport(interpolated.viewport);
  const session = parseSession(interpolated.session);
  const runChecks = parseExpect(interpolated.expect, "suite-level expect");
  const steps = parseSteps(interpolated.steps);

  return { suite, target, viewport, session, runChecks, steps };
}

function parseTarget(target) {
  if (typeof target !== "string" || target.trim() === "") {
    throw new SuiteError("Suite must declare exactly one target URL.");
  }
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

function parseSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new SuiteError("Suite must declare a non-empty steps array.");
  }
  return steps.map((step, index) => parseStep(step, index));
}

function parseStep(step, index) {
  if (!isPlainObject(step)) {
    throw new SuiteError(`Step ${index} must be an object.`);
  }

  const verbKeys = Object.keys(step).filter((key) => !RESERVED_STEP_KEYS.has(key));
  if (verbKeys.length !== 1) {
    throw new SuiteError(
      `Step ${index} must have a single verb key (got: ${verbKeys.join(", ") || "none"}).`,
    );
  }

  const verb = verbKeys[0];
  const expects = parseExpect(step.expect, `step ${index} expect`);

  if (verb === "action") {
    const validated = validateRunActionInput({
      session_id: SUITE_VALIDATION_SESSION_ID,
      action: step.action,
      postcondition: step.postcondition,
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
      expects,
    };
  }

  if (step.postcondition !== undefined) {
    throw new SuiteError(`Step ${index} postcondition is only valid with an action step.`);
  }

  const command = normalizeCommand(verb, step[verb], index);
  return { kind: "command", command, expects };
}

// string value  -> [verb, value]
// array value   -> raw argv passthrough (the value already is the full argv)
function normalizeCommand(verb, value, index) {
  if (Array.isArray(value)) {
    if (value.length === 0 || !value.every((arg) => typeof arg === "string")) {
      throw new SuiteError(`Step ${index} argv must be a non-empty array of strings.`);
    }
    return [...value];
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
  return { kind, ...args };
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
