import { computeRecipeDigest } from "../../src/recipes/schema.mjs";

export function recipeV4(overrides = {}) {
  const value = {
    schema_version: 4,
    recipe_id: "golf-get-form",
    recipe_version: 1,
    digest: "sha256:placeholder",
    source_capture_id: "bcp_0123456789abcdef",
    tool: {
      name: "golf_get_form",
      title: "Golf availability",
      description: "Collect availability through one native GET form.",
    },
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["golf.example"],
      allow_private_networks: false,
    },
    entry_guards: [],
    input_schema: {
      type: "object",
      properties: {
        play_date: {
          type: "string",
          title: "Play date",
          description: "Calendar date to search.",
          minLength: 10,
          maxLength: 10,
        },
        players: {
          type: "integer",
          title: "Players",
          description: "Player count.",
          enum: [1, 2, 3, 4],
        },
      },
      required: ["play_date", "players"],
      additionalProperties: false,
    },
    session: { profile_key_input: null },
    nodes: [
      {
        id: "open_search",
        kind: "navigate",
        url: {
          origin: "https://golf.example",
          path: [{ literal: "search" }],
          query: [],
          fragment: { path: "", query: [] },
        },
        proof: { kind: "url_matches_declared", ignore_query_order: true },
      },
      {
        id: "set_date",
        kind: "set_field",
        target: { role: "textbox", name: "Date", exact: true, control_type: "date" },
        value: { input: "play_date", codec: "date_v1" },
      },
      {
        id: "set_players",
        kind: "set_field",
        target: { role: "spinbutton", name: "Players", exact: true, control_type: "number" },
        value: { input: "players", codec: "uint_decimal_v1" },
      },
      {
        id: "load_slots",
        kind: "submit_get_form",
        target: { role: "button", name: "Search", exact: true, control_type: "submit" },
        control_nodes: ["set_date", "set_players"],
        result_proofs: [
          { kind: "url_query_equals_input", query_key: "date", input: "play_date" },
          { kind: "semantic_visible", target: { role: "region", name: "Tee times", exact: true } },
        ],
      },
      {
        id: "collect_slots",
        kind: "extract_page_map",
        collection: "elements",
        match: { role: "link", name_prefix: "Tee time " },
        project: ["name"],
        output_path: "slots",
        proof: { require_untruncated: true, min_items: 1, max_items: 20, unique_by: ["name"] },
      },
    ],
    output_contract: {
      schema_id: "golf-availability",
      schema_version: 1,
      json_schema: {
        type: "object",
        properties: {
          slots: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
              additionalProperties: false,
            },
          },
        },
        required: ["slots"],
        additionalProperties: false,
      },
    },
    ...overrides,
  };
  value.digest = computeRecipeDigest(value);
  return value;
}
