import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createLocalAdapter } from "../../../src/providers/local/index.mjs";
import { readProfile } from "../../../src/core/profiles.mjs";

// Opt-in: launches a REAL local agent-browser Chromium. Skipped in fast checks.
const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";
// Cookies need a real host and localStorage a non-opaque origin; a `data:` page
// has an opaque origin where NEITHER applies, so the live round-trip uses a real
// https origin (same choice as live-smoke.test.mjs).
const TARGET = process.env.BROWSEY_LOCAL_E2E_URL || "https://example.com/";
const HOST = new URL(TARGET).hostname;

function ids() {
  let n = 0;
  return () => `live-${++n}`;
}

test(
  "storage_state capture + reseed round-trips against a real agent-browser",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "browsey-live-ss-"));
    const stamp = Date.now();
    const COOKIE_NAME = "browsey_live_ck";
    const COOKIE_VALUE = `ck_roundtrip_${stamp}`;
    const LS_NAME = "browsey_live_ls";
    const LS_VALUE = `ls_roundtrip_${stamp}`;

    try {
      // --- Session A: set values, capture on stop, persist profile ----------
      const adapterA = createLocalAdapter();
      const ctxA = { artifact_root: root, idFactory: ids() };
      const a = await adapterA.start_session({ url: TARGET, profile_key: "live" }, ctxA);
      assert.equal(a.ok, true, `A start_session: ${JSON.stringify(a.error ?? a.label)}`);
      const aId = a.session?.session_id ?? a.session_id;

      const setCk = await adapterA.run_command(
        {
          session_id: aId,
          command: ["cookies", "set", COOKIE_NAME, COOKIE_VALUE, "--domain", HOST, "--path", "/", "--sameSite", "Lax"],
        },
        ctxA,
      );
      assert.equal(setCk.ok, true, `A cookies set: ${JSON.stringify(setCk.error ?? setCk.label)}`);
      const setLs = await adapterA.run_command(
        { session_id: aId, command: ["storage", "local", "set", LS_NAME, LS_VALUE] },
        ctxA,
      );
      assert.equal(setLs.ok, true, `A storage local set: ${JSON.stringify(setLs.error ?? setLs.label)}`);

      const stopA = await adapterA.stop_session({ session_id: aId }, ctxA);
      assert.equal(stopA.ok, true, "A stop_session");

      // Capture proof: the profile persisted (=> ok && non-degenerate) and holds
      // the exact values we set on the live page.
      const persisted = await readProfile({ artifact_root: root }, "live");
      assert.ok(persisted, "profile persisted on stop (capture was ok && non-degenerate)");
      const capturedCk = (persisted.cookies ?? []).find((c) => c.name === COOKIE_NAME);
      const capturedLs = (persisted.origins ?? [])
        .flatMap((o) => o.localStorage ?? [])
        .find((e) => e.name === LS_NAME);
      assert.ok(capturedCk, `captured cookie present: ${JSON.stringify(persisted.cookies)}`);
      assert.equal(capturedCk.value, COOKIE_VALUE, "captured cookie value matches");
      assert.ok(capturedLs, `captured localStorage present: ${JSON.stringify(persisted.origins)}`);
      assert.equal(capturedLs.value, LS_VALUE, "captured localStorage value matches");
      const nonDegenerate = (persisted.cookies?.length ?? 0) > 0 && (persisted.origins?.length ?? 0) > 0;
      assert.equal(nonDegenerate, true, "capture is non-degenerate");
      t.diagnostic(
        `CAPTURE non-degenerate=${nonDegenerate} cookie ${COOKIE_NAME}=${capturedCk.value} localStorage ${LS_NAME}=${capturedLs.value}`,
      );

      // --- Session B: reseed the persisted profile, read values back --------
      const adapterB = createLocalAdapter();
      const ctxB = { artifact_root: root, idFactory: ids() };
      const b = await adapterB.start_session({ url: TARGET, profile_key: "live" }, ctxB);
      assert.equal(b.ok, true, `B start_session: ${JSON.stringify(b.error ?? b.label)}`);
      const bId = b.session?.session_id ?? b.session_id;

      const readCk = await adapterB.run_command({ session_id: bId, command: ["--json", "cookies", "get"] }, ctxB);
      assert.equal(readCk.ok, true, `B cookies get: ${JSON.stringify(readCk.error ?? readCk.label)}`);
      const readLs = await adapterB.run_command(
        { session_id: bId, command: ["--json", "storage", "local", "get"] },
        ctxB,
      );
      assert.equal(readLs.ok, true, `B storage local get: ${JSON.stringify(readLs.error ?? readLs.label)}`);

      const ckBack = JSON.parse(readCk.output.stdout).data.cookies.find((c) => c.name === COOKIE_NAME);
      const lsBack = JSON.parse(readLs.output.stdout).data.data[LS_NAME];
      assert.ok(ckBack, `reseeded cookie read back on a fresh session: ${readCk.output.stdout}`);
      assert.equal(ckBack.value, COOKIE_VALUE, "reseeded cookie value round-trips");
      assert.equal(lsBack, LS_VALUE, "reseeded localStorage value round-trips");
      t.diagnostic(`RESEED-READBACK cookie ${COOKIE_NAME}=${ckBack.value} localStorage ${LS_NAME}=${lsBack}`);

      await adapterB.stop_session({ session_id: bId }, ctxB);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
