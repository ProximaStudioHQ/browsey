import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";
import { runPlan } from "../../src/verify/runner.mjs";
import { parseSuite } from "../../src/verify/suite.mjs";

const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";

test(
  "verification suite applies a real mobile viewport and tears down",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    const fixture = await startFixture();
    try {
      const plan = parseSuite({
        suite: "truthful-live-verification",
        target: fixture.url,
        viewport: { width: 390, height: 844 },
        steps: [
          { run: ["wait", "--timeout", "0", "--text", "Mobile layout active"] },
          {
            click: "#nested-action",
            expect: { text_visible: "Nested clicked" },
          },
          {
            action: {
              type: "click",
              target: { role: "link", name: "Open issue" },
            },
            postcondition: { kind: "url_contains", text: "/issues/ISS-29" },
          },
          {
            run: ["wait", "--timeout", "0", "--text", "Issue dossier"],
            expect: { url_contains: "/issues/ISS-29" },
          },
        ],
      });
      const client = createBrowsey({ adapter: createLocalAdapter() });
      const result = await runPlan(plan, { client, context: { trace: false } });

      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.steps[0].ok, true);
      assert.equal(result.cleanup.ok, true);
    } finally {
      await fixture.close();
    }
  },
);

async function startFixture() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html>
      <html lang="en">
        <head>
          <title>Browsey responsive fixture</title>
          <style>
            #mobile { display: none; }
            #desktop { display: block; }
            @media (max-width: 500px) {
              #mobile { display: block; }
              #desktop { display: none; }
            }
            #nested-scroll { height: 100px; overflow: auto; }
          </style>
        </head>
        <body>
          <p id="mobile">Mobile layout active</p>
          <p id="desktop">Desktop layout active</p>
          <div id="nested-scroll">
            <div style="height: 400px" aria-hidden="true"></div>
            <button id="nested-action" type="button">Nested action</button>
          </div>
          <p id="nested-status" aria-live="polite">Nested ready</p>
          <a id="spa-action" href="/issues/ISS-29">Open issue</a>
          <h2 id="issue-heading">Issue list</h2>
          <script>
            document.querySelector("#nested-action").addEventListener("click", () => {
              document.querySelector("#nested-status").textContent = "Nested clicked";
            });
            document.querySelector("#spa-action").addEventListener("click", (event) => {
              event.preventDefault();
              history.pushState({}, "", "/issues/ISS-29");
              document.querySelector("#issue-heading").textContent = "Issue dossier";
            });
          </script>
        </body>
      </html>`);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
