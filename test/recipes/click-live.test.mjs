import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";
import { replayRecipe } from "../../src/recipes/replay.mjs";
import { computeRecipeDigest } from "../../src/recipes/schema.mjs";

const live = process.env.BROWSEY_LOCAL_E2E === "1" ? test : test.skip;

async function serve(html) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

live("Recipe v5 replays a real bounded Show-more repetition behind the protocol guard", async () => {
  const fixture = await serve(`<!doctype html><html><body>
    <ul>
      <li><a href="/s/1">Story 1</a></li>
      <li><a href="/s/2">Story 2</a></li>
    </ul>
    <button type="button" id="more">Show more</button>
    <script>
      const pending = ["Story 3", "Story 4", "Story 5", "Story 6"];
      document.getElementById("more").addEventListener("click", () => {
        for (const name of pending.splice(0, 2)) {
          const item = document.createElement("li");
          const link = document.createElement("a");
          link.href = "/s/" + name.slice(-1);
          link.textContent = name;
          item.appendChild(link);
          document.querySelector("ul").appendChild(item);
        }
        if (pending.length === 0) document.getElementById("more").remove();
      });
    </script>
  </body></html>`);
  const client = createBrowsey({ adapter: createLocalAdapter() });

  try {
    const receipt = await replayRecipe({
      client,
      recipe: liveClickRecipe(fixture.origin, {
        recipe_id: "show-more-live",
        toolName: "show_more_live",
        node: {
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
            { kind: "semantic_gone", target: { role: "button", name: "Show more", exact: true } },
          ],
        },
        minItems: 6,
      }),
      inputs: {},
    });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.deepEqual(
      receipt.output.stories.map((story) => story.name),
      ["Story 1", "Story 2", "Story 3", "Story 4", "Story 5", "Story 6"],
    );
    assert.equal(receipt.proofs.filter((proof) => proof.kind === "click_progress" && proof.ok).length, 2);
    assert.ok(receipt.proofs.some((proof) => proof.kind === "click_terminal" && proof.ok));
    assert.ok(receipt.proofs.some((proof) => proof.kind === "protocol_read_only" && proof.ok));
  } finally {
    await fixture.close();
  }
});

live("Recipe v5 replays a real one-click reveal with a closed observable result proof", async () => {
  const fixture = await serve(`<!doctype html><html><body>
    <button type="button" id="reveal">Load details</button>
    <script>
      document.getElementById("reveal").addEventListener("click", () => {
        const section = document.createElement("section");
        section.setAttribute("aria-label", "Details");
        const link = document.createElement("a");
        link.href = "/story/1";
        link.textContent = "Story 1";
        section.appendChild(link);
        document.body.appendChild(section);
      });
    </script>
  </body></html>`);
  const client = createBrowsey({ adapter: createLocalAdapter() });

  try {
    const receipt = await replayRecipe({
      client,
      recipe: liveClickRecipe(fixture.origin, {
        recipe_id: "one-click-live",
        toolName: "one_click_live",
        node: {
          id: "reveal_details",
          kind: "click_button",
          target: { role: "button", name: "Load details", exact: true },
          result_proofs: [
            { kind: "semantic_visible", target: { role: "region", name: "Details", exact: true } },
          ],
        },
        minItems: 1,
      }),
      inputs: {},
    });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.deepEqual(receipt.output.stories, [{ name: "Story 1" }]);
    assert.ok(receipt.proofs.some((proof) => proof.kind === "click_button" && proof.ok));
  } finally {
    await fixture.close();
  }
});

live("a real click that dispatches an unsafe POST is blocked and returns null output", async () => {
  const fixture = await serve(`<!doctype html><html><body>
    <button type="button" id="more">Show more</button>
    <script>
      document.getElementById("more").addEventListener("click", () => {
        fetch("/mutate", { method: "POST", body: "x=1" })
          .then(() => {
            const section = document.createElement("section");
            section.setAttribute("aria-label", "Loaded");
            document.body.appendChild(section);
          })
          .catch(() => {});
      });
    </script>
  </body></html>`);
  const client = createBrowsey({ adapter: createLocalAdapter() });

  try {
    const receipt = await replayRecipe({
      client,
      recipe: liveClickRecipe(fixture.origin, {
        recipe_id: "unsafe-click-live",
        toolName: "unsafe_click_live",
        node: {
          id: "load_more",
          kind: "click_button",
          target: { role: "button", name: "Show more", exact: true },
          result_proofs: [
            { kind: "semantic_visible", target: { role: "region", name: "Loaded", exact: true } },
          ],
        },
        minItems: 0,
      }),
      inputs: {},
    });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.output, null);
    assert.equal(receipt.failure.label, "effect_uncertain", JSON.stringify(receipt));
    assert.equal(receipt.failure.retry_hint, null);
  } finally {
    await fixture.close();
  }
});

live("a real GET form with a formmethod=post submit override is refused before dispatch", async () => {
  const fixture = await serve(`<!doctype html><html><body>
    <form method="get" action="/">
      <label>Date <input name="date" type="text"></label>
      <button type="submit" formmethod="post">Search</button>
    </form>
  </body></html>`);
  const client = createBrowsey({ adapter: createLocalAdapter() });

  try {
    const value = {
      schema_version: 4,
      recipe_id: "form-override-live",
      recipe_version: 1,
      digest: "sha256:placeholder",
      source_capture_id: "bcp_0123456789abcdef",
      tool: {
        name: "form_override_live",
        title: "Form override fixture",
        description: "Prove the submit-button override refusal.",
      },
      network_policy: {
        mode: "protocol_read_only_v1",
        allowed_hosts: ["127.0.0.1"],
        allow_private_networks: true,
      },
      entry_guards: [],
      input_schema: {
        type: "object",
        properties: {
          play_date: { type: "string", title: "Play date", description: "Date to search.", minLength: 10, maxLength: 10 },
        },
        required: ["play_date"],
        additionalProperties: false,
      },
      session: { profile_key_input: null },
      nodes: [
        {
          id: "open_search",
          kind: "navigate",
          url: { origin: fixture.origin, path: [], query: [], fragment: { path: "", query: [] } },
          proof: { kind: "url_matches_declared", ignore_query_order: true },
        },
        {
          id: "set_date",
          kind: "set_field",
          target: { role: "textbox", name: "Date", exact: true, control_type: "text" },
          value: { input: "play_date", codec: "date_v1" },
        },
        {
          id: "submit_search",
          kind: "submit_get_form",
          target: { role: "button", name: "Search", exact: true, control_type: "submit" },
          control_nodes: ["set_date"],
          result_proofs: [
            { kind: "url_query_equals_input", query_key: "date", input: "play_date" },
          ],
        },
        {
          id: "collect_anything",
          kind: "extract_page_map",
          collection: "elements",
          match: { role: "link" },
          project: ["name"],
          output_path: "stories",
          proof: { require_untruncated: true, min_items: 0, max_items: 20 },
        },
      ],
      output_contract: outputContract(0),
    };
    value.digest = computeRecipeDigest(value);
    const receipt = await replayRecipe({
      client,
      recipe: value,
      inputs: { play_date: "2026-08-10" },
    });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.output, null);
    assert.equal(receipt.failure.label, "protocol_policy_violation", JSON.stringify(receipt));
    assert.notEqual(receipt.failure.label, "effect_uncertain");
  } finally {
    await fixture.close();
  }
});

function liveClickRecipe(origin, { recipe_id: recipeId, toolName, node, minItems }) {
  const value = {
    schema_version: 5,
    recipe_id: recipeId,
    recipe_version: 1,
    digest: "sha256:placeholder",
    source_capture_id: "bcp_0123456789abcdef",
    tool: {
      name: toolName,
      title: "Click fixture",
      description: "Prove one deterministic read-only click flow.",
    },
    network_policy: {
      mode: "protocol_read_only_v1",
      allowed_hosts: ["127.0.0.1"],
      allow_private_networks: true,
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
        id: "open_page",
        kind: "navigate",
        url: { origin, path: [], query: [], fragment: { path: "", query: [] } },
        proof: { kind: "url_matches_declared", ignore_query_order: true },
      },
      node,
      {
        id: "collect_stories",
        kind: "extract_page_map",
        collection: "elements",
        match: { role: "link", name_prefix: "Story " },
        project: ["name"],
        output_path: "stories",
        proof: { require_untruncated: true, min_items: minItems, max_items: 20, unique_by: ["name"] },
      },
    ],
    output_contract: outputContract(minItems),
  };
  value.digest = computeRecipeDigest(value);
  return value;
}

function outputContract(minItems) {
  return {
    schema_id: "click-live-stories",
    schema_version: 1,
    json_schema: {
      type: "object",
      properties: {
        stories: {
          type: "array",
          minItems,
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
  };
}
