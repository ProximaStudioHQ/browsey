import { computeRecipeDigest } from "../../src/recipes/schema.mjs";

export function recipeV5(overrides = {}) {
  const value = {
    schema_version: 5,
    recipe_id: "news-show-more",
    recipe_version: 1,
    digest: "sha256:placeholder",
    source_capture_id: "bcp_0123456789abcdef",
    tool: {
      name: "news_show_more",
      title: "News feed",
      description: "Collect the complete story list behind a Show more button.",
    },
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["news.example"],
      allow_private_networks: false,
    },
    entry_guards: [],
    input_schema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    session: { profile_key_input: null },
    nodes: [
      {
        id: "open_feed",
        kind: "navigate",
        url: {
          origin: "https://news.example",
          path: [{ literal: "feed" }],
          query: [],
          fragment: { path: "", query: [] },
        },
        proof: { kind: "url_matches_declared", ignore_query_order: true },
      },
      {
        id: "load_all",
        kind: "click_button",
        target: { role: "button", name: "Show more", exact: true },
        repeat: {
          max_clicks: 3,
          progress: {
            kind: "semantic_count_grows",
            match: { role: "link", name_prefix: "Story " },
          },
          terminal: { kind: "target_gone" },
        },
        result_proofs: [
          {
            kind: "semantic_gone",
            target: { role: "button", name: "Show more", exact: true },
          },
        ],
      },
      {
        id: "collect_stories",
        kind: "extract_page_map",
        collection: "elements",
        match: { role: "link", name_prefix: "Story " },
        project: ["name"],
        output_path: "stories",
        proof: { require_untruncated: true, min_items: 1, max_items: 20, unique_by: ["name"] },
      },
    ],
    output_contract: {
      schema_id: "news-stories",
      schema_version: 1,
      json_schema: {
        type: "object",
        properties: {
          stories: {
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
        required: ["stories"],
        additionalProperties: false,
      },
    },
    ...overrides,
  };
  value.digest = computeRecipeDigest(value);
  return value;
}

export function oneClickRecipeV5(overrides = {}) {
  const base = recipeV5();
  const value = {
    ...base,
    recipe_id: "news-load-details",
    tool: {
      name: "news_load_details",
      title: "News details",
      description: "Reveal and collect the details panel behind one button.",
    },
    nodes: [
      base.nodes[0],
      {
        id: "reveal_details",
        kind: "click_button",
        target: { role: "button", name: "Load details", exact: true },
        result_proofs: [
          {
            kind: "semantic_visible",
            target: { role: "region", name: "Details", exact: true },
          },
        ],
      },
      base.nodes[2],
    ],
    ...overrides,
  };
  value.digest = computeRecipeDigest(value);
  return value;
}
