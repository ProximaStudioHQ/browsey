import assert from "node:assert/strict";
import test from "node:test";

import { createBrowsey } from "../../../src/browsey.mjs";
import { createSteelAdapter } from "../../../src/providers/steel/index.mjs";

const runLive =
  process.env.BROWSEY_STEEL_E2E === "1" &&
  typeof process.env.STEEL_API_KEY === "string" &&
  process.env.STEEL_API_KEY !== "";

test(
  "Steel arms and attests a real protocol-read-only browser session",
  { skip: runLive ? false : "set BROWSEY_STEEL_E2E=1 and STEEL_API_KEY to run live" },
  async () => {
    const client = createBrowsey({
      adapter: createSteelAdapter({ apiKey: process.env.STEEL_API_KEY }),
    });
    let sessionId = null;
    let stopped = null;
    try {
      const started = await client.start_session({
        url: "https://example.com/",
        profile_writeback: false,
        network_policy: {
          mode: "protocol_read_only_v1",
          allowed_hosts: ["example.com"],
          allow_private_networks: false,
        },
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      sessionId = started.session_id;

      const page = await client.page_map({ session_id: sessionId });
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.equal(new URL(page.page_map.url).hostname, "example.com");
    } finally {
      if (sessionId !== null) {
        stopped = await client.stop_session({ session_id: sessionId });
      }
    }

    assert.equal(stopped?.ok, true, JSON.stringify(stopped));
    const attestation = stopped.output.protocol_read_only;
    assert.deepEqual({
      mode: attestation.mode,
      complete: attestation.complete,
      active: attestation.active,
      violated: attestation.violated,
      violation_kind: attestation.violation_kind,
      dispatch_observed: attestation.dispatch_observed,
      blocked_requests: attestation.blocked_requests,
    }, {
      mode: "protocol_read_only_v1",
      complete: true,
      active: false,
      violated: false,
      violation_kind: null,
      dispatch_observed: false,
      blocked_requests: 0,
    });
    assert.ok(Number.isInteger(attestation.allowed_requests));
    assert.ok(attestation.allowed_requests >= 1);
  },
);
