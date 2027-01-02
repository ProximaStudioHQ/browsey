import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createBrowsey } from "../../src/browsey.mjs";
import { createLocalAdapter, runShell } from "../../src/providers/local/index.mjs";

const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";
const FILL_VALUE = "browsey-live@example.test";

test(
  "run_action drives a real local browser transaction and tears it down",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async (t) => {
    const fixture = await startFixture();
    const adapter = createLocalAdapter({
      runShell(code, options) {
        assert.doesNotMatch(code, /data-mode/, "selector leaked to shell arguments");
        return runShell(code, options);
      },
    });
    const browsey = createBrowsey({ adapter });
    const context = { trace: false };
    let sessionId = null;
    let stopped = false;

    try {
      const started = await browsey.start_session({
        viewport: { width: 2000, height: 1100 },
      }, context);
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

      const largeViewportText = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "click",
            target: { role: "tab", name: "02 · Kitesurf" },
          },
          postcondition: { kind: "text_visible", text: "routing rule" },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(largeViewportText, "large-viewport rendered-text click");
      assertProof(largeViewportText, "caller", "text_visible");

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

      const nestedClicked = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "click",
            target: { role: "button", name: "Nested action" },
          },
          postcondition: { kind: "text_visible", text: "Nested clicked" },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(nestedClicked, "nested scroll click");

      const delayedOverlay = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "click",
            target: { role: "button", name: "Show delayed overlay" },
          },
          postcondition: { kind: "text_visible", text: "Overlay ready" },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(delayedOverlay, "delayed overlay click");

      const cssOnly = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "click",
            target: { role: "button", name: "Toggle active state" },
          },
          postcondition: { kind: "page_changed" },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(cssOnly, "CSS-only click");

      await t.test("CSS visibility follows the indicator even when the button text stays the same", async () => {
        const events = [];
        const traced = {
          artifact_store: {
            async writeTraceEvent(_id, event) { events.push(event); },
            async writeEvidenceArtifact({ evidence_id }) { return { kind: "memory", evidence_id }; },
          },
        };
        const check = (kind, target) => browsey.run_command({
          session_id: sessionId,
          command: ["get", "title"],
          postcondition: { kind, target },
        }, traced);
        const fast = '[data-mode="fast"][title="Fast"]';
        // The word "Fast" is already visible before the indicator changes.
        assert.equal((await check("visible", fast)).label, "postcondition_failed");
        const selected = await browsey.run_action({
          session_id: sessionId,
          action: { type: "click", target: { role: "button", name: "Fast" } },
          postcondition: { kind: "visible", target: fast },
          timeout_ms: 30000,
        }, traced);
        assertSucceeded(selected, "compound attribute selector");
        assertProof(selected, "caller", "visible");
        assert.equal((await check("visible", fast)).ok, true, "selected mode");
        assert.equal((await check("gone", "css=button#mode")).label, "postcondition_failed");
        assert.equal((await check("gone", ".hidden-mode")).ok, true, "hidden element");
        assert.equal((await check("gone", "[data-mode=]")).label, "observation_failed");
        assert.ok(events.length > 0);
        assert.doesNotMatch(JSON.stringify(events), /data-mode/, "selector leaked to trace");
      });

      const map = await browsey.page_map({ session_id: sessionId }, context);
      assert.equal(map.ok, true, failure("repeated-control map", map));
      const removes = map.page_map.elements.filter(
        (candidate) => candidate.role === "button" && candidate.label === "Remove",
      );
      assert.equal(removes.length, 2);
      const pinned = await browsey.run_action(
        {
          session_id: sessionId,
          action: {
            type: "click",
            target: {
              ref: removes[1].ref,
              role: "button",
              name: "Remove",
            },
          },
          postcondition: { kind: "text_visible", text: "Removed second" },
          timeout_ms: 30000,
        },
        context,
      );
      assertSucceeded(pinned, "ref-pinned repeated control");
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
            <button id="large-viewport-tab" type="button" role="tab">02 · Kitesurf</button>
            <p id="large-viewport-status" style="text-transform: uppercase">Waiting</p>
            <p hidden>Hidden proof sentinel</p>
            <div style="height: 200vh" aria-hidden="true"></div>
            <button id="offscreen-action" type="button">Offscreen action</button>
            <p id="offscreen-status" aria-live="polite">Offscreen ready</p>
            <div id="nested-scroll" style="height: 120px; overflow: auto; border: 1px solid black">
              <div style="height: 500px" aria-hidden="true"></div>
              <button id="nested-action" type="button">Nested action</button>
            </div>
            <p id="nested-status" aria-live="polite">Nested ready</p>
            <button id="delayed-overlay-action" type="button">Show delayed overlay</button>
            <div id="delayed-overlay" role="status" hidden>Overlay ready</div>
            <button id="mode" data-mode="normal" title="Normal">Current</button>
            <button id="fast">Fast</button>
            <span class="hidden-mode" hidden>Fast</span>
            <button id="css-only-action" type="button">Toggle active state</button>
            <section id="css-only-target" class="inactive" aria-label="CSS state target"></section>
            <div>
              <button type="button" data-row="first">Remove</button>
              <button type="button" data-row="second">Remove</button>
            </div>
            <p id="remove-status" aria-live="polite">No row removed</p>
          </main>
          <script>
            document.querySelector("#offscreen-action").addEventListener("click", () => {
              document.querySelector("#offscreen-status").textContent = "Offscreen clicked";
            });
            document.querySelector("#large-viewport-tab").addEventListener("click", () => {
              document.querySelector("#large-viewport-status").textContent = "The routing rule";
            });
            document.querySelector("#nested-action").addEventListener("click", () => {
              document.querySelector("#nested-status").textContent = "Nested clicked";
            });
            document.querySelector("#delayed-overlay-action").addEventListener("click", () => {
              setTimeout(() => {
                document.querySelector("#delayed-overlay").hidden = false;
              }, 150);
            });
            document.querySelector("#fast").addEventListener("click", () => {
              const mode = document.querySelector("#mode");
              mode.dataset.mode = "fast";
              mode.title = "Fast";
            });
            document.querySelector("#css-only-action").addEventListener("click", () => {
              document.querySelector("#css-only-target").className = "active";
            });
            for (const button of document.querySelectorAll("[data-row]")) {
              button.addEventListener("click", () => {
                document.querySelector("#remove-status").textContent =
                  "Removed " + button.dataset.row;
              });
            }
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
