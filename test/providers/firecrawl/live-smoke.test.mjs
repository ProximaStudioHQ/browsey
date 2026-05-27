import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { createBrowsey } from "browsey";

const RUN_LIVE = process.env.BROWSEY_FIRECRAWL_E2E === "1";

test(
  "live Firecrawl smoke starts, navigates, and stops a Browser Sandbox session",
  { skip: RUN_LIVE ? false : "set BROWSEY_FIRECRAWL_E2E=1 to run live" },
  async (t) => {
    const apiKey = await firecrawlApiKey();
    if (!apiKey) {
      t.skip("FIRECRAWL_API_KEY is required for live Firecrawl smoke");
      return;
    }

    const evidenceWrites = [];
    const browsey = createBrowsey({ firecrawl: { apiKey } });
    const context = {
      trace: false,
      artifact_store: {
        async writeEvidenceArtifact(artifact) {
          evidenceWrites.push(artifact);
          return {
            kind: "memory",
            id: artifact.evidence_id,
            content_type: artifact.content_type,
          };
        },
      },
    };
    let sessionId = null;

    try {
      const start = await browsey.start_session(
        { live_view: false, timeout_ms: 60000 },
        context,
      );
      assert.equal(start.ok, true);
      assert.equal(start.provider, "firecrawl");
      sessionId = start.session_id;

      const navigate = await browsey.run_command(
        {
          session_id: sessionId,
          command: "navigate",
          url: "https://example.com/",
          postcondition: { kind: "url_contains", text: "example.com" },
          timeout_ms: 60000,
        },
        context,
      );
      assert.equal(navigate.ok, true);
      assert.equal(navigate.current_url, "https://example.com/");

      const scroll = await browsey.run_command(
        {
          session_id: sessionId,
          command: "scroll",
          value: "down 500",
          timeout_ms: 60000,
        },
        context,
      );
      assert.equal(scroll.ok, true);

      const inspect = await browsey.run_command(
        {
          session_id: sessionId,
          command: "inspect",
          timeout_ms: 60000,
        },
        context,
      );
      assert.equal(inspect.ok, true);

      const screenshot = await browsey.run_command(
        {
          session_id: sessionId,
          command: "screenshot",
          timeout_ms: 60000,
        },
        context,
      );
      assert.equal(screenshot.ok, true);
      assert.equal(screenshot.evidence.screenshot.content_type, "image/png");
      assert.equal(evidenceWrites.length, 1);
      assert.equal(evidenceWrites[0].kind, "screenshot");
      assert.equal(evidenceWrites[0].content_type, "image/png");
    } finally {
      if (sessionId) {
        const stopped = await browsey.stop_session(
          { session_id: sessionId, timeout_ms: 60000 },
          context,
        );
        assert.equal(stopped.ok, true);
      }
    }
  },
);

async function firecrawlApiKey() {
  if (process.env.FIRECRAWL_API_KEY) return process.env.FIRECRAWL_API_KEY;

  try {
    const env = await readFile(".env", "utf8");
    for (const line of env.split(/\r?\n/)) {
      const match = line.match(/^\s*FIRECRAWL_API_KEY\s*=\s*(.+?)\s*$/);
      if (!match) continue;
      return match[1].replace(/^['"]|['"]$/g, "");
    }
  } catch {
    return null;
  }

  return null;
}
