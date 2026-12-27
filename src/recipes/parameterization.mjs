import { createHash } from "node:crypto";

import { normalizeNetworkPolicy } from "../core/network-policy.mjs";
import {
  assertValidRecipe,
  computeRecipeDigest,
  validateJsonSchema,
  validateRecipe,
} from "./schema.mjs";

const SLOT_ID_PATTERN = /^rsl_[a-f0-9]{24}$/;
const INPUT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_INPUTS = 64;
const MAX_BINDINGS = 256;
const MAX_COMPONENT_TEXT = 2_048;
const MAX_SLUG = 256;
const DERIVATION_BASELINE = Symbol("browsey.recipe.derivation-baseline");

export const RECIPE_INPUT_CODECS = Object.freeze([
  "component_text_v1",
  "uint_decimal_v1",
  "slug_v1",
  "date_v1",
  "month_v1",
  "week_v1",
  "time_v1",
  "boolean_v1",
]);

export function serializeRecipeInput(codec, value) {
  if (codec === "component_text_v1") {
    if (typeof value !== "string") {
      throw new TypeError("component_text_v1 requires a string.");
    }
    const normalized = value.normalize("NFC");
    if (normalized.length === 0 || normalized.length > MAX_COMPONENT_TEXT) {
      throw new TypeError("component_text_v1 requires bounded non-empty text.");
    }
    // oxlint-disable-next-line no-control-regex -- Reject ASCII controls and DEL in user input.
    if (/[\u0000-\u001f\u007f]/u.test(normalized)) {
      throw new TypeError("component_text_v1 rejects control characters and DEL.");
    }
    return normalized;
  }

  if (codec === "uint_decimal_v1") {
    if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
      throw new TypeError("uint_decimal_v1 requires an integer from 0 through 1000000.");
    }
    return String(value);
  }

  if (codec === "slug_v1") {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > MAX_SLUG ||
      !/^[A-Za-z0-9_-]+$/.test(value)
    ) {
      throw new TypeError("slug_v1 requires a bounded ASCII slug.");
    }
    return value;
  }

  if (codec === "date_v1") {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new TypeError("date_v1 requires YYYY-MM-DD.");
    }
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) throw new TypeError("date_v1 requires a real calendar date.");
    return value;
  }

  if (codec === "month_v1") {
    if (typeof value !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) {
      throw new TypeError("month_v1 requires YYYY-MM.");
    }
    return value;
  }

  if (codec === "week_v1") {
    if (typeof value !== "string" || !/^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/.test(value)) {
      throw new TypeError("week_v1 requires an ISO week.");
    }
    return value;
  }

  if (codec === "time_v1") {
    if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      throw new TypeError("time_v1 requires HH:MM in 24-hour time.");
    }
    return value;
  }

  if (codec === "boolean_v1") {
    if (typeof value !== "boolean") {
      throw new TypeError("boolean_v1 requires a boolean.");
    }
    return value ? "true" : "false";
  }

  throw new TypeError(`Unsupported Recipe input codec: ${String(codec)}`);
}

export function enumerateEligibleRecipeSlots(recipe) {
  const source = assertValidRecipe(recipe);
  if (![1, 2].includes(source.schema_version)) {
    throw new TypeError("Eligible input slots can be inspected only on a literal Recipe v1 or v2.");
  }

  return source.nodes.flatMap((node) => {
    if (node.kind !== "navigate") return [];
    return parsedLiteralSlots(source, node).map(({ value: _value, ...slot }) => (
      Object.freeze(slot)
    ));
  });
}

/** @param {{ source?: object, spec?: object }} [options] */
export function deriveParameterizedRecipe({ source, spec } = {}) {
  const normalizedSource = assertValidRecipe(source);
  if (![1, 2].includes(normalizedSource.schema_version)) {
    throw new TypeError("Recipe derivation requires a literal Recipe v1 or v2 source.");
  }
  validateDerivationSpec(spec);

  const eligible = normalizedSource.nodes.flatMap((node) => (
    node.kind === "navigate" ? parsedLiteralSlots(normalizedSource, node) : []
  ));
  const eligibleById = new Map(eligible.map((slot) => [slot.slot_id, slot]));
  const selectedById = new Map();
  const inputDeclarations = new Map();
  const inputCodecs = new Map();
  const baselineValues = [];

  for (const binding of spec.bindings) {
    const slot = eligibleById.get(binding.slot_id);
    if (!slot) {
      throw new TypeError(`Binding ${binding.slot_id} does not identify an eligible Recipe slot.`);
    }
    if (selectedById.has(binding.slot_id)) {
      throw new TypeError(`Eligible Recipe slot ${binding.slot_id} was bound more than once.`);
    }
    if (!slot.allowed_codecs.includes(binding.codec)) {
      throw new TypeError(`${binding.codec} cannot encode the selected ${slot.component} slot.`);
    }
    validateInputDeclaration(binding.input);

    const prior = inputDeclarations.get(binding.input.name);
    const declaration = clone(binding.input);
    if (prior && canonicalJson(prior) !== canonicalJson(declaration)) {
      throw new TypeError(`Repeated input ${binding.input.name} must use one semantic declaration.`);
    }
    if (
      inputCodecs.has(binding.input.name) &&
      inputCodecs.get(binding.input.name) !== binding.codec
    ) {
      throw new TypeError(`Repeated input ${binding.input.name} must use one codec.`);
    }
    validateCodecSchema(binding.codec, binding.input.schema);
    inputDeclarations.set(binding.input.name, declaration);
    inputCodecs.set(binding.input.name, binding.codec);
    selectedById.set(binding.slot_id, {
      input: binding.input.name,
      codec: binding.codec,
      slot_id: binding.slot_id,
    });
    baselineValues.push({
      slot_id: binding.slot_id,
      input_name: binding.input.name,
      codec: binding.codec,
      canonical: serializeCapturedValue(binding.codec, slot.value),
    });
  }

  if (inputDeclarations.size > MAX_INPUTS) {
    throw new TypeError(`A Recipe may declare at most ${MAX_INPUTS} inputs.`);
  }

  const properties = clone(normalizedSource.input_schema.properties ?? {});
  const required = new Set(normalizedSource.input_schema.required ?? []);
  for (const declaration of inputDeclarations.values()) {
    if (Object.hasOwn(properties, declaration.name)) {
      throw new TypeError(`Input ${declaration.name} conflicts with an existing Recipe input.`);
    }
    properties[declaration.name] = {
      ...clone(declaration.schema),
      title: declaration.title,
      description: declaration.description,
    };
    required.add(declaration.name);
  }

  const nodes = normalizedSource.nodes.map((node) => {
    if (node.kind !== "navigate") return clone(node);
    return {
      ...clone(node),
      url: structuredUrlFromLiteral(normalizedSource, node, selectedById),
      proof: {
        kind: "url_matches_declared",
        ignore_query_order: true,
      },
    };
  });
  const navigationHosts = nodes
    .filter((node) => node.kind === "navigate")
    .map((node) => new URL(node.url.origin).hostname);
  const resourceHosts = spec.network_policy?.resource_hosts ?? [];
  const networkPolicy = normalizeNetworkPolicy({
    allowed_hosts: [...new Set([...navigationHosts, ...resourceHosts])].sort(),
    allow_private_networks: spec.network_policy?.allow_private_networks === true,
  });

  const draft = {
    schema_version: 3,
    recipe_id: normalizedSource.recipe_id,
    source_capture_id: normalizedSource.source_capture_id,
    derived_from: {
      recipe_version: normalizedSource.recipe_version,
      recipe_digest: normalizedSource.digest,
    },
    tool: clone(spec.tool),
    network_policy: {
      mode: "recipe_hosts_v1",
      allowed_hosts: [...networkPolicy.allowed_hosts],
      allow_private_networks: networkPolicy.allow_private_networks,
    },
    input_schema: {
      type: "object",
      properties,
      required: [...required],
      additionalProperties: false,
    },
    session: clone(normalizedSource.session),
    ...(normalizedSource.schema_version === 2
      ? { entry_guards: clone(normalizedSource.entry_guards ?? []) }
      : {}),
    nodes,
    output_contract: clone(normalizedSource.output_contract),
  };

  const probe = {
    ...draft,
    recipe_version: Math.min(normalizedSource.recipe_version + 1, 1_000_000),
    digest: "sha256:placeholder",
  };
  probe.digest = computeRecipeDigest(probe);
  const checked = validateRecipe(probe);
  if (!checked.ok) {
    throw invalidRecipeError(checked.errors);
  }

  Object.defineProperty(draft, DERIVATION_BASELINE, {
    value: Object.freeze(baselineValues
      .sort((left, right) => left.slot_id.localeCompare(right.slot_id))
      .map((entry) => Object.freeze({ ...entry }))),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return draft;
}

export function getDerivationBaselineValues(value) {
  const entries = value?.[DERIVATION_BASELINE];
  return Array.isArray(entries) ? entries.map((entry) => ({ ...entry })) : [];
}

export function bindParameterizedRecipe(recipe, inputs) {
  const normalized = assertValidRecipe(recipe);
  if (![3, 4, 5].includes(normalized.schema_version)) {
    throw new TypeError("Parameterized binding requires Recipe schema v3, v4, or v5.");
  }
  const inputValidation = validateJsonSchema(normalized.input_schema, inputs);
  if (!inputValidation.ok) throw invalidInputError(inputValidation.errors);

  const urls = {};
  const commitmentValues = [];
  const sensitiveValues = [];

  for (const node of normalized.nodes) {
    if (node.kind !== "navigate") continue;
    const bound = assembleStructuredUrl(node.url, inputValidation.value);
    urls[node.id] = bound.url;
    commitmentValues.push(...bound.commitment_values);
    sensitiveValues.push(...bound.sensitive_values, bound.url);
  }

  return Object.freeze({
    urls: Object.freeze(urls),
    commitment_values: Object.freeze(commitmentValues
      .sort((left, right) => left.slot_id.localeCompare(right.slot_id))
      .map((entry) => Object.freeze(entry))),
    sensitive_values: Object.freeze([...new Set(sensitiveValues.filter(Boolean))]),
  });
}

export function bindInteractiveRecipe(recipe, inputs) {
  const normalized = assertValidRecipe(recipe);
  if (![4, 5].includes(normalized.schema_version)) {
    throw new TypeError("Interactive binding requires Recipe schema v4 or v5.");
  }
  const urlBinding = bindParameterizedRecipe(normalized, inputs);
  const values = {};
  const commitments = [...urlBinding.commitment_values];
  const sensitive = [...urlBinding.sensitive_values];
  const seen = new Set(commitments.map((entry) => entry.input_name));

  for (const node of normalized.nodes) {
    const binding = ["set_field", "select_option"].includes(node.kind)
      ? node.value
      : node.kind === "set_checked" && Object.hasOwn(node.checked, "input")
        ? node.checked
        : null;
    if (binding === null) continue;
    const canonical = serializeRecipeInput(binding.codec, inputs[binding.input]);
    values[node.id] = canonical;
    sensitive.push(canonical, encodeURIComponent(canonical));
    if (!seen.has(binding.input)) {
      commitments.push({
        input_name: binding.input,
        codec: binding.codec,
        canonical,
      });
      seen.add(binding.input);
    }
  }
  for (const node of normalized.nodes) {
    if (node.kind === "set_checked" && Object.hasOwn(node.checked, "literal")) {
      values[node.id] = node.checked.literal ? "true" : "false";
    }
  }
  return Object.freeze({
    urls: urlBinding.urls,
    values: Object.freeze(values),
    commitment_values: Object.freeze(commitments.map((entry) => Object.freeze(entry))),
    sensitive_values: Object.freeze([...new Set(sensitive.filter(Boolean))]),
  });
}

export function createRecipeToolDefinition(recipe) {
  const normalized = assertValidRecipe(recipe);
  if (![3, 4, 5].includes(normalized.schema_version)) {
    throw new TypeError("Generated Recipe tools require Recipe schema v3, v4, or v5.");
  }
  return deepFreeze({
    schema_version: 1,
    name: normalized.tool.name,
    title: normalized.tool.title,
    description: normalized.tool.description,
    input_schema: clone(normalized.input_schema),
    output_schema: clone(normalized.output_contract.json_schema),
    recipe: {
      id: normalized.recipe_id,
      version: normalized.recipe_version,
      digest: normalized.digest,
    },
  });
}

function parsedLiteralSlots(recipe, node) {
  const parsed = new URL(node.url.literal);
  const duplicateQuery = duplicateNames(parsed.searchParams);
  const fragment = parseFragment(parsed.hash);
  const duplicateFragment = duplicateNames(fragment.query);
  const slots = [];
  const pathSegments = pathSegmentsFrom(parsed.pathname);

  pathSegments.forEach((value, index) => {
    const decoded = decodePathSegment(value);
    const allowed = allowedCodecs(decoded, { path: true });
    if (allowed.length === 0) return;
    slots.push(slotRecord(recipe, node, {
      component: "path",
      index,
      allowed_codecs: allowed,
      value: decoded,
    }));
  });

  for (const [name, value] of parsed.searchParams) {
    if (duplicateQuery.has(name)) continue;
    slots.push(slotRecord(recipe, node, {
      component: "query",
      name,
      allowed_codecs: allowedCodecs(value),
      value,
    }));
  }

  for (const [name, value] of fragment.query) {
    if (duplicateFragment.has(name)) continue;
    slots.push(slotRecord(recipe, node, {
      component: "fragment_query",
      name,
      allowed_codecs: allowedCodecs(value),
      value,
    }));
  }
  return slots;
}

/**
 * @returns {{
 *   slot_id: string, node_id: string, component: "path" | "query" | "fragment_query",
 *   index?: number, name?: string, allowed_codecs: string[], value: string,
 * }}
 */
function slotRecord(recipe, node, fields) {
  const locator = fields.component === "path"
    ? `${fields.component}:${fields.index}`
    : `${fields.component}:${fields.name}`;
  const digest = createHash("sha256")
    .update(`browsey-recipe-slot-v1\0${recipe.digest}\0${node.id}\0${locator}`)
    .digest("hex")
    .slice(0, 24);
  return {
    slot_id: `rsl_${digest}`,
    node_id: node.id,
    component: fields.component,
    ...(fields.component === "path" ? { index: fields.index } : { name: fields.name }),
    allowed_codecs: fields.allowed_codecs,
    value: fields.value,
  };
}

function structuredUrlFromLiteral(recipe, node, selectedById) {
  const parsed = new URL(node.url.literal);
  const slots = parsedLiteralSlots(recipe, node);
  const byLocator = new Map(slots.map((slot) => [
    slot.component === "path"
      ? `path:${slot.index}`
      : `${slot.component}:${slot.name}`,
    slot,
  ]));
  const fragment = parseFragment(parsed.hash);

  return {
    origin: parsed.origin,
    path: pathSegmentsFrom(parsed.pathname).map((literal, index) => (
      bindingOrLiteral(selectedById, byLocator.get(`path:${index}`), literal)
    )),
    query: [...parsed.searchParams].map(([name, literal]) => ({
      name,
      value: bindingOrLiteral(selectedById, byLocator.get(`query:${name}`), literal),
    })),
    fragment: {
      path: fragment.path,
      query: [...fragment.query].map(([name, literal]) => ({
        name,
        value: bindingOrLiteral(
          selectedById,
          byLocator.get(`fragment_query:${name}`),
          literal,
        ),
      })),
    },
  };
}

function bindingOrLiteral(selectedById, slot, literal) {
  const binding = slot ? selectedById.get(slot.slot_id) : null;
  return binding ? { ...binding } : { literal };
}

function assembleStructuredUrl(structured, inputs) {
  const commitmentValues = [];
  const sensitiveValues = [];
  const path = structured.path.map((part) => {
    if (Object.hasOwn(part, "literal")) return part.literal;
    const canonical = serializeRecipeInput(part.codec, inputs[part.input]);
    commitmentValues.push(commitmentEntry(part, canonical));
    rememberSensitive(sensitiveValues, part.input, canonical);
    return canonical;
  });
  const url = new URL(`${structured.origin}/${path.join("/")}`);
  url.search = "";

  for (const entry of structured.query) {
    const component = componentValue(entry.value, inputs, commitmentValues);
    url.searchParams.append(entry.name, component.canonical);
    if (component.input_name !== null) {
      rememberSensitive(
        sensitiveValues,
        component.input_name,
        component.canonical,
      );
    }
  }

  const fragmentQuery = new URLSearchParams();
  for (const entry of structured.fragment.query) {
    const component = componentValue(entry.value, inputs, commitmentValues);
    fragmentQuery.append(entry.name, component.canonical);
    if (component.input_name !== null) {
      rememberSensitive(
        sensitiveValues,
        component.input_name,
        component.canonical,
      );
    }
  }
  const fragmentSearch = fragmentQuery.toString();
  url.hash = structured.fragment.path
    ? `${structured.fragment.path}${fragmentSearch ? `?${fragmentSearch}` : ""}`
    : fragmentSearch;

  return {
    url: url.href,
    commitment_values: commitmentValues,
    sensitive_values: sensitiveValues,
  };
}

function componentValue(value, inputs, commitments) {
  if (Object.hasOwn(value, "literal")) {
    return { canonical: value.literal, input_name: null };
  }
  const canonical = serializeRecipeInput(value.codec, inputs[value.input]);
  commitments.push(commitmentEntry(value, canonical));
  return { canonical, input_name: value.input };
}

function commitmentEntry(value, canonical) {
  return {
    slot_id: value.slot_id,
    input_name: value.input,
    codec: value.codec,
    canonical,
  };
}

function rememberSensitive(output, name, canonical) {
  output.push(
    canonical,
    encodeURIComponent(canonical),
    `${name}=${canonical}`,
    new URLSearchParams([[name, canonical]]).toString(),
  );
}

function validateDerivationSpec(spec) {
  assertClosedObject(spec, ["tool", "bindings"], ["network_policy"], "derive spec");
  validateTool(spec.tool);
  if (
    !Array.isArray(spec.bindings) ||
    spec.bindings.length === 0 ||
    spec.bindings.length > MAX_BINDINGS
  ) {
    throw new TypeError(`derive bindings must contain from 1 to ${MAX_BINDINGS} entries.`);
  }
  for (const binding of spec.bindings) {
    assertClosedObject(binding, ["slot_id", "codec", "input"], [], "derive binding");
    if (typeof binding.slot_id !== "string" || !SLOT_ID_PATTERN.test(binding.slot_id)) {
      throw new TypeError("derive binding slot_id is invalid.");
    }
    if (!RECIPE_INPUT_CODECS.includes(binding.codec)) {
      throw new TypeError("derive binding codec is unsupported.");
    }
  }
  if (Object.hasOwn(spec, "network_policy")) {
    assertClosedObject(
      spec.network_policy,
      [],
      ["allow_private_networks", "resource_hosts"],
      "derive network_policy",
    );
    if (
      Object.hasOwn(spec.network_policy, "allow_private_networks") &&
      typeof spec.network_policy.allow_private_networks !== "boolean"
    ) {
      throw new TypeError("allow_private_networks must be boolean.");
    }
    if (Object.hasOwn(spec.network_policy, "resource_hosts")) {
      if (!Array.isArray(spec.network_policy.resource_hosts)) {
        throw new TypeError("resource_hosts must be an array of exact hosts.");
      }
      if (spec.network_policy.resource_hosts.length > 0) {
        normalizeNetworkPolicy({
          allowed_hosts: spec.network_policy.resource_hosts,
          allow_private_networks: false,
        });
      }
    }
  }
}

function validateTool(tool) {
  assertClosedObject(tool, ["name", "title", "description"], [], "Recipe tool");
  if (typeof tool.name !== "string" || !TOOL_NAME_PATTERN.test(tool.name)) {
    throw new TypeError("Recipe tool name must be a safe lower_snake_case identifier.");
  }
  requireText(tool.title, "Recipe tool title", 120);
  requireText(tool.description, "Recipe tool description", 500);
}

function validateInputDeclaration(input) {
  assertClosedObject(input, ["name", "title", "description", "schema"], [], "Recipe input");
  if (typeof input.name !== "string" || !INPUT_NAME_PATTERN.test(input.name)) {
    throw new TypeError("Recipe input name must be a safe identifier.");
  }
  requireText(input.title, "Recipe input title", 120);
  requireText(input.description, "Recipe input description", 500);
  if (!input.schema || Object.getPrototypeOf(input.schema) !== Object.prototype) {
    throw new TypeError("Recipe input schema must be an object.");
  }
  const probe = {
    type: "object",
    properties: { [input.name]: input.schema },
    required: [input.name],
    additionalProperties: false,
  };
  const validation = validateJsonSchema(probe, {});
  if (
    validation.errors?.some((error) => error.code === "unsupported_schema")
  ) {
    throw invalidRecipeError(validation.errors);
  }
}

function validateCodecSchema(codec, schema) {
  const expectedType = codec === "uint_decimal_v1" ? "integer" : "string";
  if (schema.type !== expectedType) {
    throw new TypeError(`${codec} requires an input schema with type ${expectedType}.`);
  }
}

function allowedCodecs(value, options = {}) {
  const codecs = [];
  if (!options.path) codecs.push("component_text_v1");
  if (/^(0|[1-9][0-9]{0,6})$/.test(value) && Number(value) <= 1_000_000) {
    codecs.push("uint_decimal_v1");
  }
  if (
    value.length > 0 &&
    value.length <= MAX_SLUG &&
    /^[A-Za-z0-9_-]+$/.test(value)
  ) {
    codecs.push("slug_v1");
  }
  return codecs;
}

function serializeCapturedValue(codec, value) {
  if (codec === "uint_decimal_v1") return serializeRecipeInput(codec, Number(value));
  return serializeRecipeInput(codec, value);
}

function parseFragment(hash) {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (raw === "") return { path: "", query: new URLSearchParams() };
  const question = raw.indexOf("?");
  if (question >= 0) {
    return {
      path: raw.slice(0, question),
      query: new URLSearchParams(raw.slice(question + 1)),
    };
  }
  if (raw.includes("=") || raw.includes("&")) {
    return { path: "", query: new URLSearchParams(raw) };
  }
  return { path: raw, query: new URLSearchParams() };
}

function duplicateNames(searchParams) {
  const seen = new Set();
  const duplicates = new Set();
  for (const [name] of searchParams) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}

function pathSegmentsFrom(pathname) {
  const withoutRoot = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  return withoutRoot === "" ? [] : withoutRoot.split("/");
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

function assertClosedObject(value, required, optional, label) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(`${label} must be a closed object.`);
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${label} contains unknown field ${key}.`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new TypeError(`${label} requires ${key}.`);
  }
}

function requireText(value, label, maxLength) {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > maxLength ||
    // oxlint-disable-next-line no-control-regex -- Reject ASCII controls and DEL in user input.
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${label} must be bounded non-empty text.`);
  }
}

function invalidRecipeError(errors) {
  /** @type {TypeError & { code?: string, errors?: unknown[] }} */
  const error = new TypeError(errors?.[0]?.message ?? "Parameterized Recipe is invalid.");
  error.code = "INVALID_RECIPE";
  error.errors = errors ?? [];
  return error;
}

function invalidInputError(errors) {
  /** @type {TypeError & { code?: string, errors?: unknown[] }} */
  const error = new TypeError("Recipe inputs did not match the declared input schema.");
  error.code = "INVALID_RECIPE_INPUTS";
  error.errors = errors ?? [];
  return error;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(",")}}`;
  }
  return JSON.stringify(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
