import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createLocalAdapter } from "../../../src/providers/local/index.mjs";
import { readProfile } from "../../../src/core/profiles.mjs";

// Opt-in: launches a REAL local agent-browser Chromium. Skipped in fast checks.
const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";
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
    const fixture = await startFixture({
      cookieName: COOKIE_NAME,
      cookieValue: COOKIE_VALUE,
      storageName: LS_NAME,
      storageValue: LS_VALUE,
    });
    let adapterA = null;
    let adapterB = null;
    let aId = null;
    let bId = null;

    try {
      // --- Session A: the app sets ordinary browser state; stop captures it --
      adapterA = createLocalAdapter();
      const ctxA = { artifact_root: root, idFactory: ids() };
      const a = await adapterA.start_session({ url: fixture.seedUrl, profile_key: "live" }, ctxA);
      assert.equal(a.ok, true, `A start_session: ${JSON.stringify(a.error ?? a.label)}`);
      aId = a.session?.session_id ?? a.session_id;

      const stopA = await adapterA.stop_session({ session_id: aId }, ctxA);
      assert.equal(stopA.ok, true, "A stop_session");
      aId = null;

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
      adapterB = createLocalAdapter();
      const ctxB = { artifact_root: root, idFactory: ids() };
      const b = await adapterB.start_session({ url: fixture.readUrl, profile_key: "live" }, ctxB);
      assert.equal(b.ok, true, `B start_session: ${JSON.stringify(b.error ?? b.label)}`);
      bId = b.session?.session_id ?? b.session_id;

      // Reseed happens after the initial open. Reload lets the fixture render
      // what the application sees, without exposing cookie/storage admin verbs
      // on Browsey's public command rail.
      const reload = await adapterB.run_command({ session_id: bId, command: ["reload"] }, ctxB);
      assert.equal(reload.ok, true, `B reload: ${JSON.stringify(reload.error ?? reload.label)}`);
      const map = await adapterB.page_map({ session_id: bId }, ctxB);
      assert.equal(map.ok, true, `B page_map: ${JSON.stringify(map.error ?? map.label)}`);
      const visible = JSON.stringify(map.page_map);
      assert.match(visible, new RegExp(COOKIE_VALUE), "reseeded cookie is visible to the app");
      assert.match(visible, new RegExp(LS_VALUE), "reseeded localStorage is visible to the app");
      t.diagnostic(`RESEED-READBACK cookie=${COOKIE_VALUE} localStorage=${LS_VALUE}`);

      await adapterB.stop_session({ session_id: bId }, ctxB);
      bId = null;
    } finally {
      if (aId) await adapterA.stop_session({ session_id: aId }, { artifact_root: root }).catch(() => {});
      if (bId) await adapterB.stop_session({ session_id: bId }, { artifact_root: root }).catch(() => {});
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

async function startFixture({ cookieName, cookieValue, storageName, storageValue }) {
  const server = createServer((request, response) => {
    const seed = request.url?.startsWith("/seed");
    if (seed) {
      response.setHeader("set-cookie", `${cookieName}=${cookieValue}; Path=/; SameSite=Lax`);
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><html><body>
      <h1>${seed ? "Seeded" : "Profile readback"}</h1>
      <p id="state"></p>
      <script>
        ${seed ? `localStorage.setItem(${JSON.stringify(storageName)}, ${JSON.stringify(storageValue)});` : ""}
        document.getElementById("state").textContent =
          "Cookie " + document.cookie + " Storage " + localStorage.getItem(${JSON.stringify(storageName)});
      </script>
    </body></html>`);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    seedUrl: `${base}/seed`,
    readUrl: `${base}/read`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
