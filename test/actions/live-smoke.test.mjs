import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";

const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";
const FILL_VALUE = "browsey-live@example.test";

test(
  "run_action drives a real local browser transaction and tears it down",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    const fixture = await startFixture();
    const browsey = createBrowsey({ adapter: createLocalAdapter() });
    const context = { trace: false };
    let sessionId = null;
    let stopped = false;

    try {
      const started = await browsey.start_session({}, context);
      assert.equal(started.ok, true, failure("start_session", started));
      sessionId = started.session?.session_id ?? started.session_id;
      assert.ok(sessionId, "start_session returned a session_id");

      const navigated = await browsey.run_action(
        {
          session_id: sessionId,
          action: { type: "navigate", url: fixture.url },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(navigated, "navigate");
      assert.equal(navigated.current_url, fixture.url);
      assertProof(navigated, "intrinsic", "navigation_observed");

      const renderedProbe = await browsey.run_command({
        session_id: sessionId,
        command: ["wait", "--timeout", "0", "--text", "Action fixture"],
      }, context);
      assert.equal(renderedProbe.ok, true, failure("rendered text probe", renderedProbe));

      const hiddenProbe = await browsey.run_command({
        session_id: sessionId,
        command: ["wait", "--timeout", "0", "--text", "Hidden proof sentinel"],
      }, context);
      assert.equal(hiddenProbe.ok, false, "hidden text is not rendered body text");

      const filled = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "fill",
            target: { role: "textbox", name: "Email" },
            value: FILL_VALUE,
          },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(filled, "fill");
      assertProof(filled, "intrinsic", "value_equals");
      assert.doesNotMatch(JSON.stringify(filled), new RegExp(FILL_VALUE));

      const cleared = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "fill",
            target: { role: "textbox", name: "Email" },
            value: "",
          },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(cleared, "fill to empty");
      assertProof(cleared, "intrinsic", "value_equals");

      const clicked = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "click",
            target: { role: "button", name: "Save" },
          },
          postcondition: { kind: "text_visible", text: "Saved" },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(clicked, "click");
      assertProof(clicked, "caller", "text_visible");

      const checked = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "check",
            target: { role: "checkbox", name: "Remember me" },
          },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(checked, "check");
      assert.equal(checked.action.execution.state, "completed");
      assertProof(checked, "intrinsic", "checked");

      const checkedAgain = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "check",
            target: { role: "checkbox", name: "Remember me" },
          },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(checkedAgain, "idempotent check");
      assert.equal(checkedAgain.action.execution.state, "not_needed");
      assertProof(checkedAgain, "intrinsic", "checked");

      const offscreenClicked = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "click",
            target: { role: "button", name: "Offscreen action" },
          },
          postcondition: { kind: "text_visible", text: "Offscreen clicked" },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(offscreenClicked, "offscreen click");
      assertProof(offscreenClicked, "caller", "text_visible");
    } finally {
      if (sessionId) {
        const receipt = await browsey.stop_session({ session_id: sessionId }, context);
        assert.equal(receipt.ok, true, failure("stop_session", receipt));
        stopped = true;
      }
      await fixture.close();
    }

    assert.equal(stopped, true, "the local browser session was torn down");
  },
);

function assertSucceeded(receipt, step) {
  assert.equal(receipt.ok, true, failure(step, receipt));
  assert.equal(receipt.action.phase, "complete");
  assert.equal(receipt.action.proof.passed, true);
}

function assertProof(receipt, source, kind) {
  const item = receipt.action.proof.items.find(
    (candidate) => candidate.source === source && candidate.kind === kind,
  );
  assert.deepEqual(item?.passed, true, `${source} ${kind} proof passed`);
}

function failure(step, receipt) {
  return `${step} failed: ${JSON.stringify(receipt?.error ?? receipt?.label ?? receipt)}`;
}

async function startFixture() {
  const server = createServer((request, response) => {
    const saved = request.url?.startsWith("/saved");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html>
      <html lang="en">
        <head><title>Browsey action fixture</title></head>
        <body>
          <main>
            <h1>Action fixture</h1>
            <form action="/saved" method="get">
              <label>Email <input aria-label="Email" name="email" type="email"></label>
              <button type="submit">Save</button>
            </form>
            <label><input type="checkbox"> Remember me</label>
            <p id="status" aria-live="polite">${saved ? "Saved" : "Ready"}</p>
            <p hidden>Hidden proof sentinel</p>
            <div style="height: 200vh" aria-hidden="true"></div>
            <button id="offscreen-action" type="button">Offscreen action</button>
            <p id="offscreen-status" aria-live="polite">Offscreen ready</p>
          </main>
          <script>
            document.querySelector("#offscreen-action").addEventListener("click", () => {
              document.querySelector("#offscreen-status").textContent = "Offscreen clicked";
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
