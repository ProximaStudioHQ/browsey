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
