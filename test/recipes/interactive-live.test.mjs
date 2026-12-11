import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";
import { replayRecipe } from "../../src/recipes/replay.mjs";
import { computeRecipeDigest } from "../../src/recipes/schema.mjs";

const live = process.env.BROWSEY_LOCAL_E2E === "1" ? test : test.skip;

live("Recipe v4 replays one real native GET form behind the protocol guard", async () => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://fixture");
    const searched = url.searchParams.has("date");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><html><body>
      <form method="get" action="/">
        <label>Date <input name="date" type="text"></label>
        <label>Players <input name="players" type="number"></label>
        <button type="submit">Search</button>
      </form>
      ${searched ? '<section aria-label="Tee times"><a href="/slot/0730">Tee time 07:30</a></section>' : ""}
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  const recipe = liveRecipe(origin);
  const client = createBrowsey({ adapter: createLocalAdapter() });

  try {
    const receipt = await replayRecipe({
      client,
      recipe,
      inputs: { play_date: "2026-08-10", players: 2 },
    });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.deepEqual(receipt.output, { slots: [{ name: "Tee time 07:30" }] });
    assert.ok(receipt.proofs.some((proof) => proof.kind === "protocol_read_only" && proof.ok));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

live("the real protocol guard blocks an unsafe page request", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><html><body>
      <script>fetch('/mutate', { method: 'POST', body: 'x=1' }).catch(() => {});</script>
      <h1>Unsafe fixture</h1>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const client = createBrowsey({ adapter: createLocalAdapter() });

  try {
    const started = await client.start_session({
      url: origin,
      profile_writeback: false,
      network_policy: {
        mode: "protocol_read_only_v1",
        allowed_hosts: ["127.0.0.1"],
        allow_private_networks: true,
      },
    });
    assert.equal(started.ok, false, JSON.stringify(started));
    assert.equal(started.label, "protocol_policy_violation");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

function liveRecipe(origin) {
  const value = {
    schema_version: 4,
    recipe_id: "native-get-live",
    recipe_version: 1,
    digest: "sha256:placeholder",
    source_capture_id: "bcp_0123456789abcdef",
    tool: {
      name: "native_get_live",
      title: "Native GET fixture",
      description: "Collect one real native GET result.",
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
        players: { type: "integer", title: "Players", description: "Player count.", enum: [1, 2, 3, 4] },
      },
      required: ["play_date", "players"],
      additionalProperties: false,
    },
    session: { profile_key_input: null },
    nodes: [
      {
        id: "open_search",
        kind: "navigate",
        url: { origin, path: [], query: [], fragment: { path: "", query: [] } },
        proof: { kind: "url_matches_declared", ignore_query_order: true },
      },
      {
        id: "set_date",
        kind: "set_field",
        target: { role: "textbox", name: "Date", exact: true, control_type: "text" },
        value: { input: "play_date", codec: "date_v1" },
      },
      {
        id: "set_players",
        kind: "set_field",
        target: { role: "spinbutton", name: "Players", exact: true, control_type: "number" },
        value: { input: "players", codec: "uint_decimal_v1" },
      },
      {
        id: "submit_search",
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
        proof: { require_untruncated: true, min_items: 1, max_items: 10, unique_by: ["name"] },
      },
    ],
    output_contract: {
      schema_id: "native-get-live",
      schema_version: 1,
      json_schema: {
        type: "object",
        properties: {
          slots: {
            type: "array",
            minItems: 1,
            maxItems: 10,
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
  };
  value.digest = computeRecipeDigest(value);
  return value;
}

live("the read-only guard prevents a redirect from reaching an undeclared host", async t => {
  let reached = false;
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(302, { Location: "http://localhost:" + server.address().port + "/outside" });
    } else if (req.url === "/outside") reached = true;
    res.end("fixture");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = createBrowsey({ adapter: createLocalAdapter() });
  const started = await client.start_session({
    url: "http://127.0.0.1:" + server.address().port,
    profile_writeback: false,
    network_policy: { mode: "protocol_read_only_v1", allowed_hosts: ["127.0.0.1"], allow_private_networks: true },
  });
  if (started.ok) await client.stop_session({ session_id: started.session_id });
  assert.equal(reached, false, "undeclared destination was contacted");
  assert.equal(started.ok, false);
});
