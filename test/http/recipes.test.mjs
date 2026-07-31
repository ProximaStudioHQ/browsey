import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createHttpServer } from "../../src/http/server.mjs";

const API_KEY = "recipe-http-secret";
const CAPTURE_ID = "bcp_01234567";

function fakeClient() {
  return {
    capabilities() {
      return { provider: "fake" };
    },
    async stop_session(input) {
      return {
        ok: true,
        operation: "stop_session",
        provider: "fake",
        session_id: input.session_id,
      };
    },
  };
}

function fakeRecipeService(overrides = {}) {
  const calls = [];
  const method = (name) => async (input) => {
    calls.push([name, input]);
    return {
      ok: true,
      status: `${name}_ok`,
      received: input ?? null,
    };
  };
  return {
    calls,
    startCapture: method("startCapture"),
    getCapture: method("getCapture"),
    finishCapture: method("finishCapture"),
    deleteCapture: method("deleteCapture"),
    promote: method("promote"),
    listRecipes: method("listRecipes"),
    inspectRecipe: method("inspectRecipe"),
    deriveRecipe: method("deriveRecipe"),
    recipeTool: method("recipeTool"),
    validateRecipeVersion: method("validateRecipeVersion"),
    activateRecipe: method("activateRecipe"),
    replayActive: method("replayActive"),
    rollbackRecipe: method("rollbackRecipe"),
    retireRecipe: method("retireRecipe"),
    ...overrides,
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function request(server, { method = "GET", path = "/", body } = {}) {
  const { port } = server.address();
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = {
    authorization: `Bearer ${API_KEY}`,
    ...(payload === undefined
      ? {}
      : {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        }),
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode,
            json: text === "" ? null : JSON.parse(text),
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test("capture and recipe nouns do not match when recipeService is omitted", async () => {
  const server = await listen(createHttpServer({
    client: fakeClient(),
    apiKey: API_KEY,
    log: () => {},
  }));
  try {
    const captures = await request(server, {
      method: "POST",
      path: "/captures",
      body: {},
    });
    const recipes = await request(server, {
      path: "/recipes",
    });
    assert.equal(captures.status, 404);
    assert.equal(captures.json.error.code, "not_found");
    assert.equal(recipes.status, 404);
    assert.equal(recipes.json.error.code, "not_found");
  } finally {
    await closeServer(server);
  }
});

test("authenticated HTTP routes mirror every capture and Recipe service noun", async () => {
  const recipeService = fakeRecipeService();
  const server = await listen(createHttpServer({
    client: fakeClient(),
    recipeService,
    apiKey: API_KEY,
    log: () => {},
  }));
  const cases = [
    {
      method: "POST",
      path: "/captures",
      body: {},
      call: ["startCapture", undefined],
    },
    {
      method: "GET",
      path: `/captures/${CAPTURE_ID}`,
      call: ["getCapture", { capture_id: CAPTURE_ID }],
    },
    {
      method: "POST",
      path: `/captures/${CAPTURE_ID}/finish`,
      body: {},
      call: ["finishCapture", { capture_id: CAPTURE_ID }],
    },
    {
      method: "DELETE",
      path: `/captures/${CAPTURE_ID}`,
      body: { capture_id: "bcp_badvalue", abandon: true },
      call: ["deleteCapture", { capture_id: CAPTURE_ID, abandon: true }],
    },
    {
      method: "POST",
      path: "/recipes/promote",
      body: { capture_id: CAPTURE_ID, spec: { recipe_id: "golf-friday" } },
      call: [
        "promote",
        { capture_id: CAPTURE_ID, spec: { recipe_id: "golf-friday" } },
      ],
    },
    {
      method: "GET",
      path: "/recipes",
      call: ["listRecipes", undefined],
    },
    {
      method: "GET",
      path: "/recipes/golf-friday",
      call: ["inspectRecipe", { recipe_id: "golf-friday" }],
    },
    {
      method: "GET",
      path: "/recipes/golf-friday/versions/7",
      call: [
        "inspectRecipe",
        { recipe_id: "golf-friday", version: 7 },
      ],
    },
    {
      method: "GET",
      path: "/recipes/golf-friday/versions/7/eligible-inputs",
      call: [
        "inspectRecipe",
        {
          recipe_id: "golf-friday",
          version: 7,
          eligible_inputs: true,
        },
      ],
    },
    {
      method: "POST",
      path: "/recipes/golf-friday/versions/7/derive",
      body: {
        tool: {
          name: "golf_daily",
          title: "Golf availability",
          description: "Collect golf availability for one day.",
        },
        bindings: [],
      },
      call: [
        "deriveRecipe",
        {
          recipe_id: "golf-friday",
          version: 7,
          spec: {
            tool: {
              name: "golf_daily",
              title: "Golf availability",
              description: "Collect golf availability for one day.",
            },
            bindings: [],
          },
        },
      ],
    },
    {
      method: "GET",
      path: "/recipes/golf-friday/tool",
      call: ["recipeTool", { recipe_id: "golf-friday" }],
    },
    {
      method: "GET",
      path: "/recipes/golf-friday/versions/7/tool",
      call: ["recipeTool", { recipe_id: "golf-friday", version: 7 }],
    },
    {
      method: "POST",
      path: "/recipes/golf-friday/versions/7/validate",
      body: { recipe_id: "wrong", version: 99, inputs: { day: "Friday" } },
      call: [
        "validateRecipeVersion",
        {
          recipe_id: "golf-friday",
          version: 7,
          inputs: { day: "Friday" },
        },
      ],
    },
    {
      method: "POST",
      path: "/recipes/golf-friday/versions/7/activate",
      body: {
        recipe_id: "wrong",
        version: 99,
        validation_id: "val_test",
        expected_active_version: null,
      },
      call: [
        "activateRecipe",
        {
          recipe_id: "golf-friday",
          version: 7,
          validation_id: "val_test",
          expected_active_version: null,
        },
      ],
    },
    {
      method: "POST",
      path: "/recipes/golf-friday/replay",
      body: { recipe_id: "wrong", inputs: {} },
      call: [
        "replayActive",
        { recipe_id: "golf-friday", inputs: {} },
      ],
    },
    {
      method: "POST",
      path: "/recipes/golf-friday/versions/7/rollback",
      body: {
        validation_id: "val_rollback",
        expected_active_version: 8,
      },
      call: [
        "rollbackRecipe",
        {
          recipe_id: "golf-friday",
          version: 7,
          validation_id: "val_rollback",
          expected_active_version: 8,
        },
      ],
    },
    {
      method: "POST",
      path: "/recipes/golf-friday/retire",
      body: { recipe_id: "wrong", expected_active_version: 7 },
      call: [
        "retireRecipe",
        { recipe_id: "golf-friday", expected_active_version: 7 },
      ],
    },
  ];

  try {
    for (const fixture of cases) {
      const response = await request(server, fixture);
      assert.equal(response.status, 200, fixture.path);
      assert.equal(response.json.ok, true, fixture.path);
      assert.deepEqual(recipeService.calls.at(-1), fixture.call, fixture.path);
    }
  } finally {
    await closeServer(server);
  }
});

test("route validation rejects malformed noun inputs before calling the service", async () => {
  const recipeService = fakeRecipeService();
  const server = await listen(createHttpServer({
    client: fakeClient(),
    recipeService,
    apiKey: API_KEY,
    log: () => {},
  }));
  try {
    const badCapture = await request(server, {
      path: "/captures/not-a-capture",
    });
    assert.equal(badCapture.status, 400);
    assert.equal(badCapture.json.error.code, "invalid_capture_id");

    const badRecipe = await request(server, {
      path: "/recipes/Not_Valid",
    });
    assert.equal(badRecipe.status, 400);
    assert.equal(badRecipe.json.error.code, "invalid_recipe_id");

    const badVersion = await request(server, {
      path: "/recipes/golf-friday/versions/0",
    });
    assert.equal(badVersion.status, 400);
    assert.equal(badVersion.json.error.code, "invalid_recipe_version");
    assert.deepEqual(recipeService.calls, []);
  } finally {
    await closeServer(server);
  }
});

test("service exceptions become bounded generic JSON and never expose exception data", async () => {
  const secret = "/Users/private/.browsey/recipes/secret.json";
  const logLines = [];
  const recipeService = fakeRecipeService({
    async listRecipes() {
      throw new Error(`Could not read ${secret}`);
    },
  });
  const server = await listen(createHttpServer({
    client: fakeClient(),
    recipeService,
    apiKey: API_KEY,
    log: (line) => logLines.push(line),
  }));
  try {
    const response = await request(server, { path: "/recipes" });
    assert.equal(response.status, 500);
    assert.deepEqual(response.json, {
      ok: false,
      error: {
        code: "recipe_service_error",
        message: "Recipe service request failed.",
      },
    });
    assert.doesNotMatch(JSON.stringify(response.json), /private|secret\.json/);
    assert.doesNotMatch(logLines.join("\n"), /private|secret\.json/);
  } finally {
    await closeServer(server);
  }
});

test("HTTP recipe egress strips private evidence references", async () => {
  const server = await listen(createHttpServer({
    client: fakeClient(),
    recipeService: fakeRecipeService({
      async replayActive() {
        return {
          ok: true,
          status: "acquisition_complete",
          evidence_refs: [
            {
              kind: "screenshot",
              evidence_id: "evd_safe",
              trace_id: "trc_safe",
              content_type: "image/png",
              ref: "opaque://evd_safe",
            },
            {
              kind: "cdp",
              ref: "wss://cdp.provider.test/session",
              provider_handle: "raw-provider",
            },
          ],
        };
      },
    }),
    apiKey: API_KEY,
    log: () => {},
  }));

  try {
    const response = await request(server, {
      method: "POST",
      path: "/recipes/golf-friday/replay",
      body: { inputs: {} },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.evidence_refs.length, 1);
    assert.equal(response.json.evidence_refs[0].ref, "opaque://evd_safe");
    assert.doesNotMatch(JSON.stringify(response.json), /cdp\.provider|raw-provider/i);
  } finally {
    await closeServer(server);
  }
});

test("enabled noun paths preserve 405 behavior for unsupported methods", async () => {
  const server = await listen(createHttpServer({
    client: fakeClient(),
    recipeService: fakeRecipeService(),
    apiKey: API_KEY,
    log: () => {},
  }));
  try {
    const response = await request(server, {
      method: "PATCH",
      path: "/recipes",
    });
    assert.equal(response.status, 405);
    assert.equal(response.json.error.code, "method_not_allowed");
  } finally {
    await closeServer(server);
  }
});
