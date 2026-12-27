import { createHash } from "node:crypto";

import { validateEntryGuards } from "../batches/schema.mjs";
import { redactPublicUrl } from "../core/evidence.mjs";

const RECIPE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const NODE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const INPUT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const OUTPUT_PATH_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CAPTURE_ID_PATTERN = /^bcp_[a-z0-9]{8,64}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const SLOT_ID_PATTERN = /^rsl_[a-f0-9]{24}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_ERRORS = 50;
const MAX_NODES = 100;
const MAX_INPUTS = 64;
const MAX_URL_COMPONENTS = 256;
const MAX_RECIPE_VERSION = 1_000_000;
const MAX_CAPTURE_SEQUENCE = 512;
const MAX_EXTRACTION_ITEMS = 200;
const MAX_STRING_LENGTH = 16_384;

const GRAPH_LIMITS = Object.freeze({
  maxDepth: 32,
  maxNodes: 5_000,
  maxKeys: 10_000,
  maxStringChars: 500_000,
  maxArrayLength: 1_000,
});

const SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const SCHEMA_FIELDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "enum",
  "title",
  "description",
]);

const MATCH_FIELDS = new Set([
  "role",
  "name",
  "name_prefix",
  "name_contains",
  "text",
  "text_prefix",
  "text_contains",
]);

const TEXT_PREDICATES = Object.freeze([
  "name",
  "name_prefix",
  "name_contains",
  "text",
  "text_prefix",
  "text_contains",
]);

const PROJECT_FIELDS = new Set(["role", "name", "text"]);

export const RECIPE_NODE_KINDS = Object.freeze([
  "navigate",
  "follow_link",
  "extract_page_map",
  "set_field",
  "select_option",
  "set_checked",
  "submit_get_form",
  "await_state",
  "click_button",
]);

const V4_NODE_KINDS = new Set([
  "navigate",
  "follow_link",
  "extract_page_map",
  "set_field",
  "select_option",
  "set_checked",
  "submit_get_form",
  "await_state",
]);
const V5_NODE_KINDS = new Set([...V4_NODE_KINDS, "click_button"]);
const LEGACY_NODE_KINDS = new Set([
  "navigate",
  "follow_link",
  "extract_page_map",
]);
const MAX_REPEAT_CLICKS = 25;
const PLAYWRIGHT_SEMANTIC_ROLES = new Set([
  "alert", "alertdialog", "application", "article", "banner", "blockquote",
  "button", "caption", "cell", "checkbox", "code", "columnheader",
  "combobox", "complementary", "contentinfo", "definition", "deletion",
  "dialog", "directory", "document", "emphasis", "feed", "figure", "form",
  "generic", "grid", "gridcell", "group", "heading", "img", "insertion",
  "link", "list", "listbox", "listitem", "log", "main", "marquee", "math",
  "meter", "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio",
  "navigation", "none", "note", "option", "paragraph", "presentation",
  "progressbar", "radio", "radiogroup", "region", "row", "rowgroup",
  "rowheader", "scrollbar", "search", "searchbox", "separator", "slider",
  "spinbutton", "status", "strong", "subscript", "superscript", "switch",
  "tab", "table", "tablist", "tabpanel", "term", "textbox", "time", "timer",
  "toolbar", "tooltip", "tree", "treegrid", "treeitem",
]);

export function validateRecipe(value, options = {}) {
  const graph = cloneJsonGraph(value);
  if (!graph.ok) return invalidResult([graph.error]);

  const recipe = graph.value;
  const errors = [];
  const optionalRecipeFields = [2, 3, 4, 5].includes(recipe?.schema_version)
    ? ["entry_guards"]
    : [];
  const requiredRecipeFields = [
    "schema_version",
    "recipe_id",
    "recipe_version",
    "digest",
    "source_capture_id",
    ...(recipe?.schema_version === 3
      ? ["derived_from", "tool", "network_policy"]
      : [4, 5].includes(recipe?.schema_version)
        ? ["tool", "network_policy"]
      : []),
    "input_schema",
    "session",
    "nodes",
    "output_contract",
  ];
  if (!expectClosedObject(
    recipe,
    requiredRecipeFields,
    optionalRecipeFields,
    "$",
    errors,
  )) {
    return invalidResult(errors);
  }

  if (![1, 2, 3, 4, 5].includes(recipe.schema_version)) {
    addError(
      errors,
      "$.schema_version",
      "unsupported_schema_version",
      "schema_version must be 1, 2, 3, 4, or 5.",
    );
  }
  if ([2, 3, 4, 5].includes(recipe.schema_version)) {
    validateEntryGuards(recipe.entry_guards ?? [], "$.entry_guards", errors);
  }
  if (recipe.schema_version === 3) {
    validateDerivedFrom(recipe.derived_from, "$.derived_from", errors);
    validateTool(recipe.tool, "$.tool", errors);
    validateNetworkPolicy(recipe.network_policy, "$.network_policy", errors, 3);
  }
  if ([4, 5].includes(recipe.schema_version)) {
    validateTool(recipe.tool, "$.tool", errors);
    validateNetworkPolicy(
      recipe.network_policy,
      "$.network_policy",
      errors,
      recipe.schema_version,
    );
  }
  requirePattern(
    recipe.recipe_id,
    RECIPE_ID_PATTERN,
    "$.recipe_id",
    "invalid_recipe_id",
    "recipe_id must be a path-safe lowercase identifier.",
    errors,
  );
  requireBoundedPositiveInteger(
    recipe.recipe_version,
    MAX_RECIPE_VERSION,
    "$.recipe_version",
    errors,
  );
  requirePattern(
    recipe.digest,
    DIGEST_PATTERN,
    "$.digest",
    "invalid_digest",
    "digest must be a sha256 digest.",
    errors,
  );
  requirePattern(
    recipe.source_capture_id,
    CAPTURE_ID_PATTERN,
    "$.source_capture_id",
    "invalid_capture_id",
    "source_capture_id must be a capture ID.",
    errors,
  );

  validateInputSchema(recipe.input_schema, "$.input_schema", errors);
  validateSession(recipe.session, recipe.input_schema, "$.session", errors);

  if (!Array.isArray(recipe.nodes) || recipe.nodes.length === 0 || recipe.nodes.length > MAX_NODES) {
    addError(
      errors,
      "$.nodes",
      "invalid_nodes",
      `nodes must contain from 1 to ${MAX_NODES} entries.`,
    );
  } else {
    const nodeIds = new Set();
    const outputPaths = new Set();
    for (let index = 0; index < recipe.nodes.length; index += 1) {
      const node = recipe.nodes[index];
      const path = `$.nodes[${index}]`;
      validateRecipeNode(
        node,
        recipe.input_schema,
        recipe.schema_version,
        path,
        errors,
      );

      if (isPlainObject(node) && typeof node.id === "string") {
        if (nodeIds.has(node.id)) {
          addError(errors, `${path}.id`, "duplicate_node_id", "Recipe node IDs must be unique.");
        }
        nodeIds.add(node.id);
      }
      if (
        isPlainObject(node) &&
        node.kind === "extract_page_map" &&
        typeof node.output_path === "string"
      ) {
        if (outputPaths.has(node.output_path)) {
          addError(
            errors,
            `${path}.output_path`,
            "duplicate_output_path",
            "Extraction output paths must be unique.",
          );
        }
        outputPaths.add(node.output_path);
      }
    }
  }

  validateOutputContract(recipe.output_contract, "$.output_contract", errors);
  if ([3, 4, 5].includes(recipe.schema_version)) {
    validateRecipeHosts(recipe, errors);
  }
  if (recipe.schema_version === 3) {
    validateParameterizedBindings(recipe, errors);
  }
  if ([4, 5].includes(recipe.schema_version)) {
    validateInteractiveBindings(recipe, errors);
  }

  if (
    errors.length === 0 &&
    options.verifyDigest !== false &&
    recipe.digest !== computeRecipeDigest(recipe)
  ) {
    addError(
      errors,
      "$.digest",
      "digest_mismatch",
      "digest does not match the canonical Recipe.",
    );
  }

  return errors.length > 0 ? invalidResult(errors) : { ok: true, value: recipe };
}

export function assertValidRecipe(value, options = {}) {
  const result = validateRecipe(value, options);
  if (result.ok) return result.value;

  /** @type {TypeError & { code?: string, errors?: unknown[] }} */
  const error = new TypeError(
    result.errors[0]?.message ?? "Recipe validation failed.",
  );
  error.code = "INVALID_RECIPE";
  error.errors = result.errors;
  throw error;
}

export function computeRecipeDigest(value) {
  const graph = cloneJsonGraph(value);
  if (!graph.ok || !isPlainObject(graph.value)) {
    throw new TypeError(graph.error?.message ?? "Recipe must be a plain JSON object.");
  }

  delete graph.value.digest;
  const canonical = canonicalJson(graph.value);
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function validatePromotionInput(value) {
  const graph = cloneJsonGraph(value);
  if (!graph.ok) return invalidResult([graph.error]);

  const input = graph.value;
  if ([4, 5].includes(input?.schema_version)) {
    return validateInteractivePromotionInput(input);
  }
  const errors = [];
  if (!expectClosedObject(
    input,
    ["recipe_id", "extractions", "output_contract"],
    ["entry_guards"],
    "$",
    errors,
  )) {
    return invalidResult(errors);
  }

  requirePattern(
    input.recipe_id,
    RECIPE_ID_PATTERN,
    "$.recipe_id",
    "invalid_recipe_id",
    "recipe_id must be a path-safe lowercase identifier.",
    errors,
  );

  if (Object.hasOwn(input, "entry_guards")) {
    validateEntryGuards(input.entry_guards, "$.entry_guards", errors);
  }

  if (!Array.isArray(input.extractions) || input.extractions.length > MAX_NODES) {
    addError(
      errors,
      "$.extractions",
      "invalid_extractions",
      `extractions must be an array with at most ${MAX_NODES} entries.`,
    );
  } else {
    const sequences = new Set();
    const paths = new Set();
    input.extractions.forEach((extraction, index) => {
      const path = `$.extractions[${index}]`;
      if (!expectClosedObject(
        extraction,
        [
          "page_map_sequence",
          "collection",
          "match",
          "project",
          "output_path",
          "proof",
        ],
        [],
        path,
        errors,
      )) return;

      requireBoundedPositiveInteger(
        extraction.page_map_sequence,
        MAX_CAPTURE_SEQUENCE,
        `${path}.page_map_sequence`,
        errors,
      );
      if (sequences.has(extraction.page_map_sequence)) {
        addError(
          errors,
          `${path}.page_map_sequence`,
          "duplicate_extraction_sequence",
          "Only one extraction may target a page-map sequence.",
        );
      }
      sequences.add(extraction.page_map_sequence);

      validateExtractionShape(extraction, path, errors, { hasNodeFields: false });
      if (paths.has(extraction.output_path)) {
        addError(
          errors,
          `${path}.output_path`,
          "duplicate_output_path",
          "Extraction output paths must be unique.",
        );
      }
      paths.add(extraction.output_path);
    });
  }

  validateOutputContract(input.output_contract, "$.output_contract", errors);

  if (errors.length > 0) return invalidResult(errors);
  return {
    ok: true,
    value: {
      recipe_id: input.recipe_id,
      ...(Object.hasOwn(input, "entry_guards")
        ? { entry_guards: input.entry_guards }
        : {}),
      extractions: input.extractions,
      output_contract: input.output_contract,
    },
  };
}

function validateInteractivePromotionInput(input) {
  const errors = [];
  if (!expectClosedObject(
    input,
    [
      "schema_version",
      "recipe_id",
      "tool",
      "network_policy",
      "input_schema",
      "session",
      "nodes",
      "output_contract",
    ],
    ["entry_guards"],
    "$",
    errors,
  )) return invalidResult(errors);
  if (!Array.isArray(input.nodes) || input.nodes.length === 0 || input.nodes.length > MAX_NODES) {
    addError(errors, "$.nodes", "invalid_nodes", `nodes must contain from 1 to ${MAX_NODES} entries.`);
    return invalidResult(errors);
  }
  const sequences = new Set();
  const nodes = input.nodes.map((node, index) => {
    const path = `$.nodes[${index}]`;
    if (!isPlainObject(node) || !Object.hasOwn(node, "capture_sequence")) {
      addError(errors, path, "missing_capture_sequence", "Every interactive promotion node requires capture_sequence.");
      return node;
    }
    requireBoundedPositiveInteger(node.capture_sequence, MAX_CAPTURE_SEQUENCE, `${path}.capture_sequence`, errors);
    if (sequences.has(node.capture_sequence)) {
      addError(errors, `${path}.capture_sequence`, "duplicate_capture_sequence", "Capture sequence references must be unique.");
    }
    sequences.add(node.capture_sequence);
    const { capture_sequence: _captureSequence, ...recipeNode } = node;
    return recipeNode;
  });
  if (errors.length > 0) return invalidResult(errors);

  const candidate = {
    schema_version: input.schema_version,
    recipe_id: input.recipe_id,
    recipe_version: 1,
    digest: "sha256:placeholder",
    source_capture_id: "bcp_0123456789abcdef",
    tool: input.tool,
    network_policy: input.network_policy,
    ...(Object.hasOwn(input, "entry_guards") ? { entry_guards: input.entry_guards } : {}),
    input_schema: input.input_schema,
    session: input.session,
    nodes,
    output_contract: input.output_contract,
  };
  candidate.digest = computeRecipeDigest(candidate);
  const checked = validateRecipe(candidate);
  if (!checked.ok) return invalidResult(checked.errors);
  return {
    ok: true,
    value: {
      ...input,
      nodes: input.nodes,
    },
  };
}

export function validateJsonSchema(schema, value) {
  const schemaGraph = cloneJsonGraph(schema);
  if (!schemaGraph.ok) return invalidResult([schemaGraph.error]);
  const valueGraph = cloneJsonGraph(value);
  if (!valueGraph.ok) return invalidResult([valueGraph.error]);

  const errors = [];
  validateJsonSchemaDocument(schemaGraph.value, "$schema", errors);
  if (errors.length === 0) {
    validateJsonValue(schemaGraph.value, valueGraph.value, "$", errors);
  }
  return errors.length > 0
    ? invalidResult(errors)
    : { ok: true, value: valueGraph.value };
}

export function validateRecipeInputs(recipe, inputs) {
  const checked = validateRecipe(recipe);
  if (!checked.ok) return checked;
  return validateJsonSchema(checked.value.input_schema, inputs);
}

export function validateRecipeOutput(recipe, output) {
  const checked = validateRecipe(recipe);
  if (!checked.ok) return checked;
  return validateJsonSchema(checked.value.output_contract.json_schema, output);
}

export function validateExtractionNode(value) {
  const graph = cloneJsonGraph(value);
  if (!graph.ok) return invalidResult([graph.error]);
  const errors = [];
  validateExtractionShape(graph.value, "$", errors, { hasNodeFields: true });
  return errors.length > 0
    ? invalidResult(errors)
    : { ok: true, value: graph.value };
}

function validateRecipeNode(node, inputSchema, schemaVersion, path, errors) {
  if (!isPlainObject(node)) {
    addError(errors, path, "invalid_type", "Recipe nodes must be objects.");
    return;
  }

  const allowedKinds = schemaVersion === 5
    ? V5_NODE_KINDS
    : schemaVersion === 4 ? V4_NODE_KINDS : LEGACY_NODE_KINDS;
  if (!allowedKinds.has(node.kind)) {
    addError(
      errors,
      `${path}.kind`,
      "unsupported_node_kind",
      [4, 5].includes(schemaVersion)
        ? `kind is not supported by Recipe schema v${schemaVersion}.`
        : "kind must be navigate, follow_link, or extract_page_map.",
    );
    return;
  }

  requirePattern(
    node.id,
    NODE_ID_PATTERN,
    `${path}.id`,
    "invalid_node_id",
    "Node id must be a safe identifier.",
    errors,
  );

  if (node.kind === "navigate") {
    if (!expectClosedObject(node, ["id", "kind", "url", "proof"], [], path, errors)) return;
    if ([3, 4, 5].includes(schemaVersion)) {
      validateStructuredUrl(node.url, inputSchema, `${path}.url`, errors);
      validateDeclaredUrlProof(node.proof, `${path}.proof`, errors);
    } else {
      validateUrlBinding(node.url, `${path}.url`, errors);
      validateUrlProof(node.proof, `${path}.proof`, errors, { allowChanged: true });
    }
    return;
  }

  if (node.kind === "follow_link") {
    if (!expectClosedObject(node, ["id", "kind", "target", "proof"], [], path, errors)) return;
    validateLinkTarget(node.target, `${path}.target`, errors);
    validateUrlProof(node.proof, `${path}.proof`, errors, { allowChanged: true });
    return;
  }

  if (node.kind !== "extract_page_map") {
    validateInteractiveNode(node, inputSchema, path, errors);
    return;
  }

  validateExtractionShape(node, path, errors, { hasNodeFields: true });
}

function validateInteractiveNode(node, inputSchema, path, errors) {
  if (node.kind === "set_field") {
    if (!expectClosedObject(node, ["id", "kind", "target", "value"], [], path, errors)) return;
    validateInteractiveTarget(node.target, `${path}.target`, errors, {
      roles: ["textbox", "searchbox", "spinbutton"],
      controlTypes: ["text", "search", "date", "month", "week", "time", "number"],
    });
    validateInteractiveInputBinding(node.value, inputSchema, `${path}.value`, errors, [
      "component_text_v1",
      "uint_decimal_v1",
      "date_v1",
      "month_v1",
      "week_v1",
      "time_v1",
    ]);
    return;
  }

  if (node.kind === "select_option") {
    if (!expectClosedObject(node, ["id", "kind", "target", "value"], [], path, errors)) return;
    validateInteractiveTarget(node.target, `${path}.target`, errors, {
      roles: ["combobox"],
      controlTypes: ["select-one"],
    });
    validateInteractiveInputBinding(
      node.value,
      inputSchema,
      `${path}.value`,
      errors,
      ["component_text_v1"],
    );
    return;
  }

  if (node.kind === "set_checked") {
    if (!expectClosedObject(node, ["id", "kind", "target", "checked"], [], path, errors)) return;
    validateInteractiveTarget(node.target, `${path}.target`, errors, {
      roles: ["checkbox"],
      controlTypes: ["checkbox"],
    });
    if (isPlainObject(node.checked) && Object.hasOwn(node.checked, "literal")) {
      if (!expectClosedObject(node.checked, ["literal"], [], `${path}.checked`, errors)) return;
      if (typeof node.checked.literal !== "boolean") {
        addError(errors, `${path}.checked.literal`, "invalid_binding", "checked literal must be boolean.");
      }
    } else {
      validateInteractiveInputBinding(
        node.checked,
        inputSchema,
        `${path}.checked`,
        errors,
        ["boolean_v1"],
      );
    }
    return;
  }

  if (node.kind === "click_button") {
    if (!expectClosedObject(
      node,
      ["id", "kind", "target", "result_proofs"],
      ["repeat"],
      path,
      errors,
    )) return;
    validateSemanticButtonTarget(node.target, `${path}.target`, errors);
    if (Object.hasOwn(node, "repeat")) {
      validateClickRepeat(node.repeat, `${path}.repeat`, errors);
    }
    validateResultProofs(node.result_proofs, inputSchema, `${path}.result_proofs`, errors);
    return;
  }

  if (node.kind === "submit_get_form") {
    if (!expectClosedObject(
      node,
      ["id", "kind", "target", "control_nodes", "result_proofs"],
      [],
      path,
      errors,
    )) return;
    validateInteractiveTarget(node.target, `${path}.target`, errors, {
      roles: ["button"],
      controlTypes: ["submit"],
    });
    if (!Array.isArray(node.control_nodes) || node.control_nodes.length === 0 || node.control_nodes.length > 32) {
      addError(errors, `${path}.control_nodes`, "invalid_controls", "control_nodes must contain from 1 to 32 node IDs.");
    } else {
      const seen = new Set();
      node.control_nodes.forEach((id, index) => {
        requirePattern(id, NODE_ID_PATTERN, `${path}.control_nodes[${index}]`, "invalid_node_id", "Control node ID is invalid.", errors);
        if (seen.has(id)) addError(errors, `${path}.control_nodes[${index}]`, "duplicate_node_id", "Control node IDs must be unique.");
        seen.add(id);
      });
    }
    validateResultProofs(node.result_proofs, inputSchema, `${path}.result_proofs`, errors);
    return;
  }

  if (!expectClosedObject(node, ["id", "kind", "result_proofs", "timeout_ms", "poll_interval_ms"], [], path, errors)) return;
  validateResultProofs(node.result_proofs, inputSchema, `${path}.result_proofs`, errors);
  requireBoundedPositiveInteger(node.timeout_ms, 60_000, `${path}.timeout_ms`, errors);
  requireBoundedPositiveInteger(node.poll_interval_ms, 5_000, `${path}.poll_interval_ms`, errors);
  if (
    Number.isInteger(node.timeout_ms) &&
    Number.isInteger(node.poll_interval_ms) &&
    node.poll_interval_ms > node.timeout_ms
  ) {
    addError(errors, `${path}.poll_interval_ms`, "invalid_bound", "poll_interval_ms cannot exceed timeout_ms.");
  }
}

function validateInteractiveTarget(value, path, errors, { roles, controlTypes }) {
  if (!expectClosedObject(value, ["role", "name", "exact", "control_type"], [], path, errors)) return;
  if (!roles.includes(value.role)) {
    addError(errors, `${path}.role`, "invalid_target", `role must be one of: ${roles.join(", ")}.`);
  }
  requireBoundedText(value.name, `${path}.name`, errors, 500);
  if (value.exact !== true) {
    addError(errors, `${path}.exact`, "invalid_target", "Interactive targets must be exact.");
  }
  if (!controlTypes.includes(value.control_type)) {
    addError(errors, `${path}.control_type`, "invalid_target", `control_type must be one of: ${controlTypes.join(", ")}.`);
  }
}

function validateSemanticButtonTarget(value, path, errors) {
  if (!expectClosedObject(value, ["role", "name", "exact"], [], path, errors)) return;
  if (value.role !== "button") {
    addError(errors, `${path}.role`, "invalid_target", 'click_button role must be "button".');
  }
  requireBoundedText(value.name, `${path}.name`, errors, 500);
  if (value.exact !== true) {
    addError(errors, `${path}.exact`, "invalid_target", "click_button targets must be exact.");
  }
}

function validateClickRepeat(value, path, errors) {
  if (!expectClosedObject(
    value,
    ["max_clicks", "progress", "terminal"],
    [],
    path,
    errors,
  )) return;
  requireBoundedPositiveInteger(
    value.max_clicks,
    MAX_REPEAT_CLICKS,
    `${path}.max_clicks`,
    errors,
  );
  if (expectClosedObject(
    value.progress,
    ["kind", "match"],
    [],
    `${path}.progress`,
    errors,
  )) {
    if (value.progress.kind !== "semantic_count_grows") {
      addError(
        errors,
        `${path}.progress.kind`,
        "invalid_proof",
        "Repeat progress kind must be semantic_count_grows.",
      );
    }
    validateSemanticCountMatch(value.progress.match, `${path}.progress.match`, errors);
  }
  if (expectClosedObject(value.terminal, ["kind"], [], `${path}.terminal`, errors)) {
    if (value.terminal.kind !== "target_gone") {
      addError(
        errors,
        `${path}.terminal.kind`,
        "invalid_proof",
        "Repeat terminal kind must be target_gone.",
      );
    }
  }
}

function validateSemanticCountMatch(value, path, errors) {
  if (!expectClosedObject(
    value,
    ["role"],
    ["name", "name_prefix", "name_contains"],
    path,
    errors,
  )) return;
  requireBoundedText(value.role, `${path}.role`, errors, 64);
  if (
    typeof value.role === "string" &&
    !PLAYWRIGHT_SEMANTIC_ROLES.has(value.role)
  ) {
    addError(
      errors,
      `${path}.role`,
      "invalid_target",
      "Progress role must be supported by Browsey's semantic locator.",
    );
  }
  const predicates = ["name", "name_prefix", "name_contains"]
    .filter((field) => Object.hasOwn(value, field));
  if (predicates.length > 1) {
    addError(
      errors,
      path,
      "invalid_match",
      "Progress matching may use at most one accessible-name predicate.",
    );
  }
  for (const field of predicates) {
    requireBoundedText(value[field], `${path}.${field}`, errors, 1_000);
  }
}

function validateInteractiveInputBinding(value, inputSchema, path, errors, codecs) {
  if (!expectClosedObject(value, ["input", "codec"], [], path, errors)) return;
  requirePattern(value.input, INPUT_NAME_PATTERN, `${path}.input`, "invalid_input_name", "Input must use a safe name.", errors);
  if (!codecs.includes(value.codec)) {
    addError(errors, `${path}.codec`, "invalid_codec", `codec must be one of: ${codecs.join(", ")}.`);
  }
  if (typeof value.input === "string" && !schemaHasProperty(inputSchema, value.input)) {
    addError(errors, `${path}.input`, "unknown_input", "Binding must name an input_schema property.");
  }
  if (typeof value.input === "string" && !inputSchema?.required?.includes(value.input)) {
    addError(errors, `${path}.input`, "optional_interactive_input", "Interactive inputs must be required.");
  }
}

function validateResultProofs(value, inputSchema, path, errors) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    addError(errors, path, "invalid_proof", "result_proofs must contain from 1 to 8 proofs.");
    return;
  }
  value.forEach((proof, index) => {
    const proofPath = `${path}[${index}]`;
    if (!isPlainObject(proof)) {
      addError(errors, proofPath, "invalid_proof", "Result proof must be an object.");
      return;
    }
    if (proof.kind === "url_query_equals_input") {
      if (!expectClosedObject(proof, ["kind", "query_key", "input"], [], proofPath, errors)) return;
      requireUrlComponentText(proof.query_key, `${proofPath}.query_key`, errors, 256);
      requirePattern(proof.input, INPUT_NAME_PATTERN, `${proofPath}.input`, "invalid_input_name", "Proof input must use a safe name.", errors);
      if (typeof proof.input === "string" && !schemaHasProperty(inputSchema, proof.input)) {
        addError(errors, `${proofPath}.input`, "unknown_input", "Proof input must name an input_schema property.");
      }
      return;
    }
    if (["semantic_visible", "semantic_gone"].includes(proof.kind)) {
      if (!expectClosedObject(proof, ["kind", "target"], [], proofPath, errors)) return;
      if (!expectClosedObject(proof.target, ["role", "name", "exact"], [], `${proofPath}.target`, errors)) return;
      requireBoundedText(proof.target.role, `${proofPath}.target.role`, errors, 64);
      requireBoundedText(proof.target.name, `${proofPath}.target.name`, errors, 500);
      if (proof.target.exact !== true) addError(errors, `${proofPath}.target.exact`, "invalid_target", "Proof targets must be exact.");
      return;
    }
    addError(errors, `${proofPath}.kind`, "invalid_proof", "Unsupported interactive result proof.");
  });
}

function validateStructuredUrl(value, inputSchema, path, errors) {
  if (!expectClosedObject(
    value,
    ["origin", "path", "query", "fragment"],
    [],
    path,
    errors,
  )) return;

  validateFixedOrigin(value.origin, `${path}.origin`, errors);
  if (
    !Array.isArray(value.path) ||
    value.path.length > MAX_URL_COMPONENTS
  ) {
    addError(
      errors,
      `${path}.path`,
      "invalid_url_binding",
      `path must contain at most ${MAX_URL_COMPONENTS} structured segments.`,
    );
  } else {
    value.path.forEach((segment, index) => {
      validateUrlValue(
        segment,
        inputSchema,
        `${path}.path[${index}]`,
        errors,
        { pathSegment: true },
      );
    });
  }
  validateStructuredQuery(value.query, inputSchema, `${path}.query`, errors);
  if (!expectClosedObject(
    value.fragment,
    ["path", "query"],
    [],
    `${path}.fragment`,
    errors,
  )) return;
  validateFragmentPath(value.fragment.path, `${path}.fragment.path`, errors);
  validateStructuredQuery(
    value.fragment.query,
    inputSchema,
    `${path}.fragment.query`,
    errors,
  );
}

function validateFixedOrigin(value, path, errors) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    addError(errors, path, "unsafe_url", "origin must be a bounded HTTP(S) origin.");
    return;
  }
  try {
    const parsed = new URL(value);
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.origin !== value ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new TypeError();
    }
  } catch {
    addError(errors, path, "unsafe_url", "origin must be one canonical HTTP(S) origin.");
  }
}

function validateStructuredQuery(value, inputSchema, path, errors) {
  if (!Array.isArray(value) || value.length > MAX_URL_COMPONENTS) {
    addError(
      errors,
      path,
      "invalid_url_binding",
      `query must contain at most ${MAX_URL_COMPONENTS} entries.`,
    );
    return;
  }
  const names = new Set();
  value.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!expectClosedObject(entry, ["name", "value"], [], entryPath, errors)) return;
    requireUrlComponentText(entry.name, `${entryPath}.name`, errors, 256);
    if (names.has(entry.name)) {
      addError(
        errors,
        `${entryPath}.name`,
        "duplicate_query_name",
        "Structured query names must be unique.",
      );
    }
    names.add(entry.name);
    validateUrlValue(entry.value, inputSchema, `${entryPath}.value`, errors);
  });
}

function validateUrlValue(value, inputSchema, path, errors, options = {}) {
  if (!isPlainObject(value)) {
    addError(errors, path, "invalid_url_binding", "URL values must be structured objects.");
    return;
  }
  if (Object.hasOwn(value, "literal")) {
    if (!expectClosedObject(value, ["literal"], [], path, errors)) return;
    requireUrlComponentText(value.literal, `${path}.literal`, errors, 2_048, {
      allowEmpty: true,
      pathSegment: options.pathSegment === true,
    });
    return;
  }
  if (!expectClosedObject(
    value,
    ["input", "codec", "slot_id"],
    [],
    path,
    errors,
  )) return;
  requirePattern(
    value.input,
    INPUT_NAME_PATTERN,
    `${path}.input`,
    "invalid_input_name",
    "URL input must use a safe input name.",
    errors,
  );
  requirePattern(
    value.slot_id,
    SLOT_ID_PATTERN,
    `${path}.slot_id`,
    "invalid_slot_id",
    "URL input must retain its eligible slot ID.",
    errors,
  );
  const codecs = options.pathSegment
    ? ["slug_v1", "uint_decimal_v1"]
    : ["component_text_v1", "slug_v1", "uint_decimal_v1"];
  if (!codecs.includes(value.codec)) {
    addError(
      errors,
      `${path}.codec`,
      "invalid_codec",
      `codec must be one of: ${codecs.join(", ")}.`,
    );
  }
  if (
    typeof value.input === "string" &&
    !schemaHasProperty(inputSchema, value.input)
  ) {
    addError(
      errors,
      `${path}.input`,
      "unknown_input",
      "URL input must name a property in input_schema.",
    );
  }
  if (
    typeof value.input === "string" &&
    !inputSchema?.required?.includes(value.input)
  ) {
    addError(
      errors,
      `${path}.input`,
      "optional_url_input",
      "URL inputs must be required by input_schema.",
    );
  }
}

function validateDeclaredUrlProof(proof, path, errors) {
  if (!expectClosedObject(
    proof,
    ["kind", "ignore_query_order"],
    [],
    path,
    errors,
  )) return;
  if (proof.kind !== "url_matches_declared" || proof.ignore_query_order !== true) {
    addError(
      errors,
      path,
      "invalid_proof",
      "Parameterized navigation must prove the declared URL with query-order tolerance.",
    );
  }
}

function validateUrlBinding(binding, path, errors) {
  if (!isPlainObject(binding)) {
    addError(errors, path, "invalid_url_binding", "url must be a literal or named input.");
    return;
  }
  const keys = Object.keys(binding);
  if (keys.length !== 1 || keys[0] !== "literal") {
    addError(errors, path, "invalid_url_binding", "url must contain exactly one safe literal.");
    return;
  }

  validateSafeUrl(binding.literal, `${path}.literal`, errors);
}

function validateSafeUrl(value, path, errors) {
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192) {
    addError(errors, path, "unsafe_url", "URL literal must be a bounded HTTP(S) URL.");
    return;
  }

  try {
    const parsed = new URL(value);
    const canonical = parsed.href;
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      canonical !== value ||
      redactPublicUrl(canonical) !== canonical ||
      canonical.includes("[redacted]")
    ) {
      throw new TypeError();
    }
  } catch {
    addError(
      errors,
      path,
      "unsafe_url",
      "URL literal must be canonical HTTP(S), contain no userinfo, and require no redaction.",
    );
  }
}

function validateLinkTarget(target, path, errors) {
  if (!expectClosedObject(target, ["role", "name", "exact"], [], path, errors)) return;
  if (target.role !== "link") {
    addError(errors, `${path}.role`, "invalid_target", 'follow_link role must be "link".');
  }
  requireBoundedText(target.name, `${path}.name`, errors, 500);
  if (target.exact !== true) {
    addError(errors, `${path}.exact`, "invalid_target", "follow_link target must be exact.");
  }
}

function validateUrlProof(proof, path, errors, { allowChanged }) {
  if (!isPlainObject(proof)) {
    addError(errors, path, "invalid_proof", "URL proof must be an object.");
    return;
  }

  if (proof.kind === "url_contains") {
    if (!expectClosedObject(proof, ["kind", "text"], [], path, errors)) return;
    requireBoundedText(proof.text, `${path}.text`, errors, 2_048);
    return;
  }
  if (allowChanged && proof.kind === "url_changed") {
    expectClosedObject(proof, ["kind"], [], path, errors);
    return;
  }
  addError(
    errors,
    `${path}.kind`,
    "invalid_proof",
    "URL proof kind must be url_contains or url_changed.",
  );
}

function validateExtractionShape(value, path, errors, { hasNodeFields }) {
  const required = hasNodeFields
    ? ["id", "kind", "collection", "match", "project", "output_path", "proof"]
    : ["page_map_sequence", "collection", "match", "project", "output_path", "proof"];

  if (!expectClosedObject(value, required, [], path, errors)) return;
  if (hasNodeFields) {
    if (value.kind !== "extract_page_map") {
      addError(
        errors,
        `${path}.kind`,
        "unsupported_node_kind",
        "Extraction node kind must be extract_page_map.",
      );
    }
    requirePattern(
      value.id,
      NODE_ID_PATTERN,
      `${path}.id`,
      "invalid_node_id",
      "Node id must be a safe identifier.",
      errors,
    );
  }

  if (!["elements", "content"].includes(value.collection)) {
    addError(
      errors,
      `${path}.collection`,
      "invalid_collection",
      "collection must be elements or content.",
    );
  }

  validateMatch(value.match, value.collection, `${path}.match`, errors);
  validateProject(value.project, value.collection, `${path}.project`, errors);
  requirePattern(
    value.output_path,
    OUTPUT_PATH_PATTERN,
    `${path}.output_path`,
    "invalid_output_path",
    "output_path must be one top-level safe key.",
    errors,
  );
  validateExtractionProof(value.proof, value.project, `${path}.proof`, errors);
}

function validateMatch(match, collection, path, errors) {
  if (!expectClosedObject(match, ["role"], [...TEXT_PREDICATES], path, errors, MATCH_FIELDS)) {
    return;
  }
  requireBoundedText(match.role, `${path}.role`, errors, 64);

  const predicates = TEXT_PREDICATES.filter((field) => Object.hasOwn(match, field));
  if (predicates.length > 1) {
    addError(
      errors,
      path,
      "invalid_match",
      "match may contain at most one exact, prefix, or contains text predicate.",
    );
  }
  for (const field of predicates) {
    requireBoundedText(match[field], `${path}.${field}`, errors, 1_000);
    if (collection === "content" && field.startsWith("name")) {
      addError(
        errors,
        `${path}.${field}`,
        "invalid_match",
        "content matching cannot use accessible name.",
      );
    }
  }
}

function validateProject(project, collection, path, errors) {
  if (!Array.isArray(project) || project.length === 0 || project.length > 3) {
    addError(errors, path, "invalid_project", "project must contain from 1 to 3 fields.");
    return;
  }
  const seen = new Set();
  for (let index = 0; index < project.length; index += 1) {
    const field = project[index];
    if (
      !PROJECT_FIELDS.has(field) ||
      (collection === "content" && field === "name")
    ) {
      addError(
        errors,
        `${path}[${index}]`,
        "invalid_project",
        "project fields are limited to role, name, and text.",
      );
    }
    if (seen.has(field)) {
      addError(errors, `${path}[${index}]`, "invalid_project", "project fields must be unique.");
    }
    seen.add(field);
  }
}

function validateExtractionProof(proof, project, path, errors) {
  if (!expectClosedObject(
    proof,
    ["require_untruncated", "min_items", "max_items"],
    ["unique_by"],
    path,
    errors,
  )) return;

  if (proof.require_untruncated !== true) {
    addError(
      errors,
      `${path}.require_untruncated`,
      "invalid_proof",
      "require_untruncated must be true.",
    );
  }
  if (
    !Number.isInteger(proof.min_items) ||
    proof.min_items < 0 ||
    proof.min_items > MAX_EXTRACTION_ITEMS
  ) {
    addError(
      errors,
      `${path}.min_items`,
      "invalid_bound",
      `min_items must be an integer from 0 to ${MAX_EXTRACTION_ITEMS}.`,
    );
  }
  if (
    !Number.isInteger(proof.max_items) ||
    proof.max_items < 1 ||
    proof.max_items > MAX_EXTRACTION_ITEMS
  ) {
    addError(
      errors,
      `${path}.max_items`,
      "invalid_bound",
      `max_items must be an integer from 1 to ${MAX_EXTRACTION_ITEMS}.`,
    );
  }
  if (
    Number.isInteger(proof.min_items) &&
    Number.isInteger(proof.max_items) &&
    proof.min_items > proof.max_items
  ) {
    addError(
      errors,
      path,
      "invalid_bound",
      "min_items must be less than or equal to max_items.",
    );
  }

  if (Object.hasOwn(proof, "unique_by")) {
    if (
      !Array.isArray(proof.unique_by) ||
      proof.unique_by.length === 0 ||
      proof.unique_by.length > 3
    ) {
      addError(
        errors,
        `${path}.unique_by`,
        "invalid_unique_by",
        "unique_by must contain from 1 to 3 projected fields.",
      );
    } else {
      const fields = new Set();
      for (let index = 0; index < proof.unique_by.length; index += 1) {
        const field = proof.unique_by[index];
        if (!PROJECT_FIELDS.has(field) || !project?.includes(field) || fields.has(field)) {
          addError(
            errors,
            `${path}.unique_by[${index}]`,
            "invalid_unique_by",
            "unique_by fields must be unique projected fields.",
          );
        }
        fields.add(field);
      }
    }
  }
}

function validateInputSchema(schema, path, errors) {
  validateJsonSchemaDocument(schema, path, errors);
  if (!isPlainObject(schema)) return;
  if (schema.type !== "object" || schema.additionalProperties !== false) {
    addError(
      errors,
      path,
      "invalid_input_schema",
      "input_schema must be a closed object schema.",
    );
  }
  if (
    isPlainObject(schema.properties) &&
    Object.keys(schema.properties).length > MAX_INPUTS
  ) {
    addError(
      errors,
      `${path}.properties`,
      "invalid_input_schema",
      `input_schema may declare at most ${MAX_INPUTS} inputs.`,
    );
  }
}

function validateSession(session, inputSchema, path, errors) {
  if (!expectClosedObject(session, ["profile_key_input"], [], path, errors)) return;
  if (session.profile_key_input === null) return;
  requirePattern(
    session.profile_key_input,
    INPUT_NAME_PATTERN,
    `${path}.profile_key_input`,
    "invalid_input_name",
    "profile_key_input must be null or a safe input name.",
    errors,
  );
  if (
    typeof session.profile_key_input === "string" &&
    !schemaHasStringProperty(inputSchema, session.profile_key_input)
  ) {
    addError(
      errors,
      `${path}.profile_key_input`,
      "unknown_input",
      "profile_key_input must name a string property in input_schema.",
    );
  }
}

function validateOutputContract(contract, path, errors) {
  if (!expectClosedObject(
    contract,
    ["schema_id", "schema_version", "json_schema"],
    [],
    path,
    errors,
  )) return;

  requirePattern(
    contract.schema_id,
    RECIPE_ID_PATTERN,
    `${path}.schema_id`,
    "invalid_schema_id",
    "schema_id must be a path-safe lowercase identifier.",
    errors,
  );
  requirePositiveInteger(contract.schema_version, `${path}.schema_version`, errors);
  validateJsonSchemaDocument(contract.json_schema, `${path}.json_schema`, errors);
}

function validateDerivedFrom(value, path, errors) {
  if (!expectClosedObject(
    value,
    ["recipe_version", "recipe_digest"],
    [],
    path,
    errors,
  )) return;
  requireBoundedPositiveInteger(
    value.recipe_version,
    MAX_RECIPE_VERSION,
    `${path}.recipe_version`,
    errors,
  );
  requirePattern(
    value.recipe_digest,
    DIGEST_PATTERN,
    `${path}.recipe_digest`,
    "invalid_digest",
    "derived_from.recipe_digest must be a sha256 digest.",
    errors,
  );
}

function validateTool(value, path, errors) {
  if (!expectClosedObject(
    value,
    ["name", "title", "description"],
    [],
    path,
    errors,
  )) return;
  requirePattern(
    value.name,
    TOOL_NAME_PATTERN,
    `${path}.name`,
    "invalid_tool_name",
    "tool.name must be a safe lower_snake_case identifier.",
    errors,
  );
  requireBoundedText(value.title, `${path}.title`, errors, 120);
  requireBoundedText(value.description, `${path}.description`, errors, 500);
}

function validateNetworkPolicy(value, path, errors, schemaVersion) {
  if (!expectClosedObject(
    value,
    ["mode", "allowed_hosts", "allow_private_networks"],
    [],
    path,
    errors,
  )) return;
  const expectedMode = [4, 5].includes(schemaVersion)
    ? "protocol_read_only_v1"
    : "recipe_hosts_v1";
  if (value.mode !== expectedMode) {
    addError(
      errors,
      `${path}.mode`,
      "invalid_network_policy",
      `network policy mode must be ${expectedMode}.`,
    );
  }
  if (
    !Array.isArray(value.allowed_hosts) ||
    value.allowed_hosts.length === 0 ||
    value.allowed_hosts.length > MAX_NODES
  ) {
    addError(
      errors,
      `${path}.allowed_hosts`,
      "invalid_network_policy",
      `allowed_hosts must contain from 1 to ${MAX_NODES} exact hosts.`,
    );
  } else {
    const seen = new Set();
    value.allowed_hosts.forEach((host, index) => {
      if (!isCanonicalHost(host)) {
        addError(
          errors,
          `${path}.allowed_hosts[${index}]`,
          "invalid_network_policy",
          "allowed_hosts entries must be canonical exact hosts without wildcards.",
        );
      }
      if (seen.has(host)) {
        addError(
          errors,
          `${path}.allowed_hosts[${index}]`,
          "invalid_network_policy",
          "allowed_hosts entries must be unique.",
        );
      }
      seen.add(host);
    });
    if (value.allowed_hosts.join("\0") !== [...value.allowed_hosts].sort().join("\0")) {
      addError(
        errors,
        `${path}.allowed_hosts`,
        "invalid_network_policy",
        "allowed_hosts must be sorted as one canonical set.",
      );
    }
  }
  if (typeof value.allow_private_networks !== "boolean") {
    addError(
      errors,
      `${path}.allow_private_networks`,
      "invalid_network_policy",
      "allow_private_networks must be boolean.",
    );
  }
}

function validateRecipeHosts(recipe, errors) {
  const origins = recipe.nodes
    .filter((node) => node?.kind === "navigate" && typeof node?.url?.origin === "string")
    .map((node) => {
      try {
        return new URL(node.url.origin).hostname;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const expected = [...new Set(origins)].sort();
  const declared = Array.isArray(recipe.network_policy?.allowed_hosts)
    ? [...new Set(recipe.network_policy.allowed_hosts)].sort()
    : [];
  if (expected.some((host) => !declared.includes(host))) {
    addError(
      errors,
      "$.network_policy.allowed_hosts",
      "invalid_network_policy",
      "allowed_hosts must include every fixed Recipe navigation origin.",
    );
  }
}

function validateParameterizedBindings(recipe, errors) {
  const seenSlots = new Set();
  const inputCodecs = new Map();
  let bindingCount = 0;

  for (let nodeIndex = 0; nodeIndex < recipe.nodes.length; nodeIndex += 1) {
    const node = recipe.nodes[nodeIndex];
    if (node?.kind !== "navigate" || !isPlainObject(node.url)) continue;
    const values = [
      ...(Array.isArray(node.url.path) ? node.url.path : []),
      ...(Array.isArray(node.url.query)
        ? node.url.query.map((entry) => entry?.value)
        : []),
      ...(Array.isArray(node.url.fragment?.query)
        ? node.url.fragment.query.map((entry) => entry?.value)
        : []),
    ];
    for (const value of values) {
      if (!isPlainObject(value) || !Object.hasOwn(value, "input")) continue;
      bindingCount += 1;
      const path = `$.nodes[${nodeIndex}].url`;
      if (seenSlots.has(value.slot_id)) {
        addError(
          errors,
          path,
          "duplicate_slot_id",
          "Each parameterized URL slot ID may appear only once.",
        );
      }
      seenSlots.add(value.slot_id);

      const priorCodec = inputCodecs.get(value.input);
      if (priorCodec !== undefined && priorCodec !== value.codec) {
        addError(
          errors,
          path,
          "inconsistent_input_codec",
          "Repeated Recipe inputs must use one codec.",
        );
      }
      inputCodecs.set(value.input, value.codec);

      const schema = recipe.input_schema?.properties?.[value.input];
      const expectedType = value.codec === "uint_decimal_v1"
        ? "integer"
        : "string";
      if (!isPlainObject(schema) || schema.type !== expectedType) {
        addError(
          errors,
          `$.input_schema.properties.${quotePath(value.input)}`,
          "invalid_input_codec",
          `${value.codec} requires a ${expectedType} input schema.`,
        );
      }
      if (
        !isPlainObject(schema) ||
        typeof schema.title !== "string" ||
        typeof schema.description !== "string"
      ) {
        addError(
          errors,
          `$.input_schema.properties.${quotePath(value.input)}`,
          "missing_input_semantics",
          "Parameterized inputs require a title and description.",
        );
      }
    }
  }

  if (bindingCount === 0) {
    addError(
      errors,
      "$.nodes",
      "missing_parameter_binding",
      "Recipe schema v3 requires at least one parameterized URL slot.",
    );
  }
}

function validateInteractiveBindings(recipe, errors) {
  const nodesById = new Map();
  let interactiveCount = 0;
  const inputCodecs = new Map();

  for (let index = 0; index < recipe.nodes.length; index += 1) {
    const node = recipe.nodes[index];
    if (!isPlainObject(node)) continue;
    if (["set_field", "select_option", "set_checked"].includes(node.kind)) {
      interactiveCount += 1;
      const binding = node.kind === "set_checked" ? node.checked : node.value;
      if (isPlainObject(binding) && typeof binding.input === "string") {
        const prior = inputCodecs.get(binding.input);
        if (prior !== undefined && prior !== binding.codec) {
          addError(errors, `$.nodes[${index}]`, "inconsistent_input_codec", "Repeated Recipe inputs must use one codec.");
        }
        inputCodecs.set(binding.input, binding.codec);
        const schema = recipe.input_schema?.properties?.[binding.input];
        const expectedType = binding.codec === "uint_decimal_v1"
          ? "integer"
          : binding.codec === "boolean_v1" ? "boolean" : "string";
        if (!isPlainObject(schema) || schema.type !== expectedType) {
          addError(errors, `$.input_schema.properties.${quotePath(binding.input)}`, "invalid_input_codec", `${binding.codec} requires a ${expectedType} input schema.`);
        }
        if (!isPlainObject(schema) || typeof schema.title !== "string" || typeof schema.description !== "string") {
          addError(errors, `$.input_schema.properties.${quotePath(binding.input)}`, "missing_input_semantics", "Interactive inputs require a title and description.");
        }
      }
    }
    if (node.kind === "submit_get_form") {
      interactiveCount += 1;
      for (const controlId of Array.isArray(node.control_nodes) ? node.control_nodes : []) {
        const prior = nodesById.get(controlId);
        if (!prior || !["set_field", "select_option", "set_checked"].includes(prior.kind)) {
          addError(errors, `$.nodes[${index}].control_nodes`, "invalid_control_reference", "GET-form controls must reference earlier state-setting nodes.");
        }
      }
    }
    if (["await_state", "click_button"].includes(node.kind)) interactiveCount += 1;
    nodesById.set(node.id, node);
  }

  if (interactiveCount === 0) {
    addError(errors, "$.nodes", "missing_interactive_node", `Recipe schema v${recipe.schema_version} requires at least one interactive node.`);
  }
  if (recipe.nodes[0]?.kind !== "navigate") {
    addError(errors, "$.nodes[0]", "missing_initial_navigation", `Recipe schema v${recipe.schema_version} must begin with a declared navigation.`);
  }
  for (let index = 0; index < recipe.nodes.length; index += 1) {
    const proofs = recipe.nodes[index]?.result_proofs;
    if (!Array.isArray(proofs)) continue;
    for (const proof of proofs) {
      if (
        proof?.kind === "url_query_equals_input" &&
        typeof proof.input === "string" &&
        !inputCodecs.has(proof.input)
      ) {
        addError(errors, `$.nodes[${index}].result_proofs`, "unbound_proof_input", "URL query proofs must reference an input bound to an earlier control node.");
      }
    }
  }
}

function validateJsonSchemaDocument(schema, path, errors, depth = 0) {
  if (errors.length >= MAX_ERRORS) return;
  if (!isPlainObject(schema)) {
    addError(errors, path, "unsupported_schema", "JSON Schema must be an object.");
    return;
  }
  if (depth > 16) {
    addError(errors, path, "unsupported_schema", "JSON Schema nesting is too deep.");
    return;
  }

  for (const key of Object.keys(schema)) {
    if (!SCHEMA_FIELDS.has(key)) {
      addError(
        errors,
        `${path}.${quotePath(key)}`,
        "unsupported_schema",
        `Unsupported JSON Schema keyword: ${key}`,
      );
    }
  }

  for (const field of ["title", "description"]) {
    if (Object.hasOwn(schema, field)) {
      requireBoundedText(
        schema[field],
        `${path}.${field}`,
        errors,
        field === "title" ? 120 : 500,
      );
    }
  }

  if (Object.hasOwn(schema, "type") && !SCHEMA_TYPES.has(schema.type)) {
    addError(errors, `${path}.type`, "unsupported_schema", "JSON Schema type is unsupported.");
  }

  if (Object.hasOwn(schema, "properties")) {
    if (!isPlainObject(schema.properties)) {
      addError(errors, `${path}.properties`, "unsupported_schema", "properties must be an object.");
    } else {
      for (const [key, child] of Object.entries(schema.properties)) {
        if (key.length === 0 || key.length > 128) {
          addError(
            errors,
            `${path}.properties`,
            "unsupported_schema",
            "Property names must be bounded.",
          );
        }
        validateJsonSchemaDocument(
          child,
          `${path}.properties.${quotePath(key)}`,
          errors,
          depth + 1,
        );
      }
    }
  }

  if (Object.hasOwn(schema, "required")) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((key) => typeof key !== "string") ||
      new Set(schema.required).size !== schema.required.length
    ) {
      addError(errors, `${path}.required`, "unsupported_schema", "required must contain unique strings.");
    } else if (
      isPlainObject(schema.properties) &&
      schema.required.some((key) => !Object.hasOwn(schema.properties, key))
    ) {
      addError(
        errors,
        `${path}.required`,
        "unsupported_schema",
        "required keys must be declared in properties.",
      );
    }
  }

  if (
    Object.hasOwn(schema, "additionalProperties") &&
    typeof schema.additionalProperties !== "boolean"
  ) {
    addError(
      errors,
      `${path}.additionalProperties`,
      "unsupported_schema",
      "additionalProperties must be a boolean.",
    );
  }

  if (Object.hasOwn(schema, "items")) {
    validateJsonSchemaDocument(schema.items, `${path}.items`, errors, depth + 1);
  }

  for (const [minimum, maximum] of [
    ["minItems", "maxItems"],
    ["minLength", "maxLength"],
  ]) {
    for (const field of [minimum, maximum]) {
      if (
        Object.hasOwn(schema, field) &&
        (!Number.isInteger(schema[field]) || schema[field] < 0 || schema[field] > 10_000)
      ) {
        addError(
          errors,
          `${path}.${field}`,
          "unsupported_schema",
          `${field} must be a bounded non-negative integer.`,
        );
      }
    }
    if (
      Number.isInteger(schema[minimum]) &&
      Number.isInteger(schema[maximum]) &&
      schema[minimum] > schema[maximum]
    ) {
      addError(
        errors,
        path,
        "unsupported_schema",
        `${minimum} must be less than or equal to ${maximum}.`,
      );
    }
  }

  if (Object.hasOwn(schema, "enum")) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0 || schema.enum.length > 100) {
      addError(
        errors,
        `${path}.enum`,
        "unsupported_schema",
        "enum must contain from 1 to 100 JSON values.",
      );
    } else {
      const canonicalValues = schema.enum.map(canonicalJson);
      if (new Set(canonicalValues).size !== canonicalValues.length) {
        addError(errors, `${path}.enum`, "unsupported_schema", "enum values must be unique.");
      }
    }
  }
}

function validateJsonValue(schema, value, path, errors) {
  if (errors.length >= MAX_ERRORS) return;

  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((candidate) => canonicalJson(candidate) === canonicalJson(value))
  ) {
    addError(errors, path, "schema_mismatch", "Value is not one of the allowed enum values.");
    return;
  }

  if (schema.type && !matchesSchemaType(value, schema.type)) {
    addError(errors, path, "schema_mismatch", `Expected ${schema.type}.`);
    return;
  }

  if (schema.type === "object") {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) {
        addError(
          errors,
          `${path}.${quotePath(required)}`,
          "schema_mismatch",
          "Required property is missing.",
        );
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        validateJsonValue(properties[key], child, `${path}.${quotePath(key)}`, errors);
      } else if (schema.additionalProperties === false) {
        addError(
          errors,
          `${path}.${quotePath(key)}`,
          "schema_mismatch",
          "Additional property is not allowed.",
        );
      }
    }
  }

  if (schema.type === "array") {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) {
      addError(errors, path, "schema_mismatch", "Array contains too few items.");
    }
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) {
      addError(errors, path, "schema_mismatch", "Array contains too many items.");
    }
    if (schema.items) {
      value.forEach((item, index) => {
        validateJsonValue(schema.items, item, `${path}[${index}]`, errors);
      });
    }
  }

  if (schema.type === "string") {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) {
      addError(errors, path, "schema_mismatch", "String is shorter than minLength.");
    }
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) {
      addError(errors, path, "schema_mismatch", "String is longer than maxLength.");
    }
  }

}

function matchesSchemaType(value, type) {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function schemaHasStringProperty(schema, name) {
  return (
    isPlainObject(schema) &&
    isPlainObject(schema.properties) &&
    isPlainObject(schema.properties[name]) &&
    schema.properties[name].type === "string"
  );
}

function schemaHasProperty(schema, name) {
  return (
    isPlainObject(schema) &&
    isPlainObject(schema.properties) &&
    isPlainObject(schema.properties[name])
  );
}

function requireUrlComponentText(
  value,
  path,
  errors,
  maxLength,
  options = {},
) {
  if (
    typeof value !== "string" ||
    (!options.allowEmpty && value.length === 0) ||
    value.length > maxLength ||
    // oxlint-disable-next-line no-control-regex -- Reject ASCII controls and DEL in user input.
    /[\u0000-\u001f\u007f]/u.test(value) ||
    (options.pathSegment === true && /[/?#]/u.test(value))
  ) {
    addError(
      errors,
      path,
      "invalid_url_component",
      "URL component must be bounded text without controls or structural delimiters.",
    );
  }
}

function validateFragmentPath(value, path, errors) {
  if (
    typeof value !== "string" ||
    value.length > 2_048 ||
    // oxlint-disable-next-line no-control-regex -- Reject ASCII controls and DEL in user input.
    /[\u0000-\u001f\u007f?]/u.test(value)
  ) {
    addError(
      errors,
      path,
      "invalid_url_component",
      "fragment path must be bounded fixed text without controls or query delimiters.",
    );
  }
}

function isCanonicalHost(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 253 ||
    value.includes("*") ||
    value !== value.toLowerCase()
  ) return false;
  try {
    const parsed = new URL(`https://${value}/`);
    return parsed.hostname === value && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

function expectClosedObject(
  value,
  required,
  optional,
  path,
  errors,
  explicitAllowed = null,
) {
  if (!isPlainObject(value)) {
    addError(errors, path, "invalid_type", "Expected an object.");
    return false;
  }
  const allowed = explicitAllowed ?? new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      addError(
        errors,
        `${path}.${quotePath(key)}`,
        "unknown_field",
        `Unsupported field: ${key}`,
      );
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      addError(errors, `${path}.${key}`, "missing_field", `Required field is missing: ${key}`);
    }
  }
  return true;
}

function requirePositiveInteger(value, path, errors) {
  if (!Number.isInteger(value) || value < 1) {
    addError(errors, path, "invalid_integer", "Expected a positive integer.");
  }
}

function requireBoundedPositiveInteger(value, maximum, path, errors) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    addError(
      errors,
      path,
      "invalid_integer",
      `Expected a positive integer no greater than ${maximum}.`,
    );
  }
}

function requirePattern(value, pattern, path, code, message, errors) {
  if (typeof value !== "string" || !pattern.test(value)) {
    addError(errors, path, code, message);
  }
}

function requireBoundedText(value, path, errors, limit = MAX_STRING_LENGTH) {
  if (typeof value !== "string" || value.length === 0 || value.length > limit) {
    addError(errors, path, "invalid_string", `Expected a non-empty string up to ${limit} characters.`);
  }
}

function addError(errors, path, code, message) {
  if (errors.length >= MAX_ERRORS) return;
  errors.push({ path, code, message });
}

function invalidResult(errors) {
  return { ok: false, errors: errors.slice(0, MAX_ERRORS) };
}

function quotePath(key) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
    ? key
    : `[${JSON.stringify(key)}]`;
}

function cloneJsonGraph(value) {
  const state = {
    active: new WeakSet(),
    nodes: 0,
    keys: 0,
    stringChars: 0,
  };

  try {
    return { ok: true, value: cloneJsonNode(value, "$", 0, state) };
  } catch (error) {
    return {
      ok: false,
      error: {
        path: error.path ?? "$",
        code: error.code ?? "invalid_graph",
        message: error.message ?? "Value must be a bounded plain JSON graph.",
      },
    };
  }
}

function cloneJsonNode(value, path, depth, state) {
  if (depth > GRAPH_LIMITS.maxDepth) {
    throw graphError(path, "graph_limit", "JSON graph nesting is too deep.");
  }
  state.nodes += 1;
  if (state.nodes > GRAPH_LIMITS.maxNodes) {
    throw graphError(path, "graph_limit", "JSON graph contains too many values.");
  }

  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw graphError(path, "invalid_number", "JSON numbers must be finite.");
    }
    return value;
  }
  if (typeof value === "string") {
    state.stringChars += value.length;
    if (value.length > MAX_STRING_LENGTH || state.stringChars > GRAPH_LIMITS.maxStringChars) {
      throw graphError(path, "graph_limit", "JSON strings exceed the allowed bounds.");
    }
    return value;
  }
  if (typeof value !== "object") {
    throw graphError(path, "invalid_graph", "Only JSON values are supported.");
  }

  if (state.active.has(value)) {
    throw graphError(path, "invalid_graph", "Cycles are unsupported.");
  }
  state.active.add(value);

  if (Array.isArray(value)) {
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > GRAPH_LIMITS.maxArrayLength
    ) {
      throw graphError(path, "graph_limit", "Array shape exceeds the allowed bounds.");
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const ownKeys = Reflect.ownKeys(descriptors).filter((key) => key !== "length");
    if (
      ownKeys.length !== value.length ||
      ownKeys.some((key) => typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key))
    ) {
      throw graphError(path, "invalid_graph", "Arrays must be dense plain arrays.");
    }
    const output = Array.from({ length: value.length }, (_, index) => {
      const descriptor = descriptors[String(index)];
      if (
        !descriptor ||
        !Object.hasOwn(descriptor, "value") ||
        descriptor.enumerable !== true
      ) {
        throw graphError(`${path}[${index}]`, "invalid_graph", "Accessors are unsupported.");
      }
      return cloneJsonNode(descriptor.value, `${path}[${index}]`, depth + 1, state);
    });
    state.active.delete(value);
    return output;
  }

  if (Object.getPrototypeOf(value) !== Object.prototype) {
    throw graphError(path, "invalid_graph", "Objects must use the default prototype.");
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  state.keys += keys.length;
  if (state.keys > GRAPH_LIMITS.maxKeys) {
    throw graphError(path, "graph_limit", "JSON graph contains too many keys.");
  }

  const output = {};
  for (const key of keys) {
    const descriptor = Reflect.get(descriptors, key);
    if (
      typeof key !== "string" ||
      !descriptor ||
      !Object.hasOwn(descriptor, "value") ||
      descriptor.enumerable !== true
    ) {
      throw graphError(path, "invalid_graph", "Symbols, accessors, and hidden fields are unsupported.");
    }
    Object.defineProperty(output, key, {
      value: cloneJsonNode(
        descriptor.value,
        `${path}.${quotePath(key)}`,
        depth + 1,
        state,
      ),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  state.active.delete(value);
  return output;
}

function graphError(path, code, message) {
  /** @type {TypeError & { path?: string, code?: string }} */
  const error = new TypeError(message);
  error.path = path;
  error.code = code;
  return error;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
