import assert from "node:assert/strict";
import test from "node:test";

import { createBrowsey } from "../../../src/browsey.mjs";
import { createLocalAdapter } from "../../../src/providers/local/index.mjs";

// Opt-in: launches a REAL local agent-browser Chromium. Skipped in fast checks.
const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";
const TARGET = process.env.BROWSEY_LOCAL_E2E_URL || "https://example.com/";

test(
  "local provider drives a real agent-browser session end-to-end",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async (t) => {
    const browsey = createBrowsey({ adapter: createLocalAdapter() });
    let sessionId = null;

    try {
      const started = await browsey.start_session({ url: TARGET });
      assert.equal(
        started.ok,
        true,
        `start_session failed: ${JSON.stringify(started.error ?? started.label)}`,
      );
      sessionId = started.session?.session_id ?? started.session_id;
      assert.ok(sessionId, "start_session returned a session_id");
      t.diagnostic(`session ${sessionId} @ ${started.current_url}`);

      const map = await browsey.page_map({ session_id: sessionId });
      assert.equal(
        map.ok,
        true,
        `page_map failed: ${JSON.stringify(map.error ?? map.label)}`,
      );
      assert.ok(Array.isArray(map.page_map?.elements), "page_map returned elements[]");
      t.diagnostic(`page_map: ${map.page_map.elements.length} elements`);

      const cmd = await browsey.run_command({
        session_id: sessionId,
        command: ["get", "url"],
        postcondition: { kind: "url_contains", text: "example" },
      });
      assert.equal(
        cmd.ok,
        true,
        `run_command + postcondition failed: ${JSON.stringify(cmd.error ?? cmd.label)}`,
      );
      // console/network capture is a soft observation (example.com emits none).
      t.diagnostic(
        `console/network summary: ${JSON.stringify({
          console: cmd.evidence?.console ?? null,
          network: cmd.evidence?.network ?? null,
        })}`,
      );

      const shot = await browsey.run_command({
        session_id: sessionId,
        command: ["screenshot"],
      });
      assert.equal(
        shot.ok,
        true,
        `screenshot failed: ${JSON.stringify(shot.error ?? shot.label)}`,
      );
      assert.ok(shot.evidence?.screenshot, "screenshot produced an evidence ref");
      t.diagnostic(`screenshot evidence: ${JSON.stringify(shot.evidence.screenshot)}`);

      // --- observation hardening: console + network capture, attested -------
      // A page that emits a console.error at load, and fires a failing fetch on
      // click (post-injection, so the network observer sees it). Port 9
      // (discard) refuses connections, so the fetch rejects fast and locally.
      const noisyPage =
        "data:text/html,<html><body><h1>noisy</h1>" +
        '<button id="go" onclick="fetch(\'http://127.0.0.1:9/browsey-dead-route\').catch(function(){})">go</button>' +
        "<script>console.error('browsey-smoke-console-error')</script></body></html>";

      const opened = await browsey.run_command({
        session_id: sessionId,
        command: ["open", noisyPage],
      });
      assert.equal(
        opened.ok,
        true,
        `open noisy page failed: ${JSON.stringify(opened.error ?? opened.label)}`,
      );
      t.diagnostic(`noisy-page console evidence: ${JSON.stringify(opened.evidence?.console)}`);
      assert.equal(opened.evidence?.console?.watched, true, "console channel attested watched");
      assert.ok(
        opened.evidence.console.issues.some((e) => /browsey-smoke-console-error/.test(e.text)),
        "the page's console.error was captured",
      );

      const clicked = await browsey.run_command({
        session_id: sessionId,
        command: ["click", "#go"],
      });
      assert.equal(
        clicked.ok,
        true,
        `click failed: ${JSON.stringify(clicked.error ?? clicked.label)}`,
      );
      // LOAD-BEARING settle step (the documented end-of-suite settle contract):
      // the rejected fetch lands asynchronously, and entries produced after the
      // last step's evidence read are unseen — the trailing wait gives the
      // async failure an observed step to land in.
      const settled = await browsey.run_command({
        session_id: sessionId,
        command: ["wait", "750"],
      });
      t.diagnostic(`open network capture_window: ${opened.evidence?.network?.capture_window}`);
      t.diagnostic(`click network evidence: ${JSON.stringify(clicked.evidence?.network)}`);
      t.diagnostic(`wait network evidence: ${JSON.stringify(settled.evidence?.network)}`);
      assert.equal(clicked.evidence?.network?.watched, true, "network channel attested watched");
      assert.equal(settled.evidence?.network?.watched, true, "network still watched on the next step");
      assert.equal(
        opened.evidence?.network?.capture_window,
        "post-load",
        "open step discloses the post-load window",
      );
      assert.equal(
        clicked.evidence?.network?.capture_window,
        "full",
        "in-page step discloses a full window",
      );
      const failing = [
        ...(clicked.evidence?.network?.failing ?? []),
        ...(settled.evidence?.network?.failing ?? []),
      ];
      assert.ok(
        failing.some((e) => e.url?.includes("browsey-dead-route")),
        `the failing fetch was captured (failing: ${JSON.stringify(failing)})`,
      );
    } finally {
      if (sessionId) {
        const stopped = await browsey.stop_session({ session_id: sessionId });
        assert.equal(
          stopped.ok,
          true,
          `stop_session failed: ${JSON.stringify(stopped.error ?? stopped.label)}`,
        );
      }
    }
  },
);
