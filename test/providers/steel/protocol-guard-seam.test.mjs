import assert from "node:assert/strict";
import test from "node:test";

import { PROTOCOL_GUARD_CONTROL } from "../../../src/providers/local/protocol-guard.mjs";
import { createSteelAdapter } from "../../../src/providers/steel/index.mjs";

// Steel reuses the LocalAdapter verbatim, so the protocol-read-only guard
// vocabulary — including the v1.7 click inspection and semantic counting — is
// one shared code path. The Local live fixtures prove the behavior; this test
// pins the seam so a Steel-specific fork cannot silently drop it. Credentialed
// end-to-end enforcement evidence stays behind the existing opt-in live gate
// in protocol-live.test.mjs.
test("Steel exposes the shared protocol guard control seam without credentials", async () => {
  const adapter = createSteelAdapter({ client: {} });
  assert.equal(typeof adapter[PROTOCOL_GUARD_CONTROL], "function");
  assert.equal(adapter.capabilities().start_options.network_policy, true);
  await assert.rejects(
    adapter[PROTOCOL_GUARD_CONTROL]({ session_id: "bsn_missing", operation: "status" }),
    /unavailable/i,
  );
});
