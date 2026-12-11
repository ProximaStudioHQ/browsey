import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import test from "node:test";

import { createBrowsey } from "../../../src/browsey.mjs";
import { createFileBatchLedgerStore } from "../../../src/batches/ledger-store.mjs";
import { readEvidenceArtifact } from "../../../src/core/artifacts.mjs";
import { createLocalAdapter } from "../../../src/providers/local/index.mjs";

// Opt-in: launches a REAL local agent-browser Chromium. Skipped in fast checks.
const RUN_LIVE = process.env.BROWSEY_LOCAL_E2E === "1";
// Default to two distinct loopback pages. Browser acceptance tests should
// exercise session isolation without depending on public sites or DNS.
let TARGET, TARGET_A, TARGET_B, smokeServer;
test.before(async () => {
  if (!RUN_LIVE) return;
  smokeServer = createServer((req, res) => {
    const title = req.url === "/example-b" ? "Second example" : "First example";
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>${title}</title><link rel="icon" href="data:,"><h1>${title}</h1>`);
  });
  await new Promise(resolve => smokeServer.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${smokeServer.address().port}`;
  TARGET = process.env.BROWSEY_LOCAL_E2E_URL || origin + "/example";
  TARGET_A = process.env.BROWSEY_LOCAL_E2E_URL_A || origin + "/example-a";
  TARGET_B = process.env.BROWSEY_LOCAL_E2E_URL_B || origin + "/example-b";
});
test.after(async () => {
  if (smokeServer) await new Promise(resolve => smokeServer.close(resolve));
});

test(
  "local page maps expose compact structure, semantic drill-down, and active-dialog priority",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    const fixture = await startPageMapFixture();
    const browsey = createBrowsey({ adapter: createLocalAdapter() });
    let sessionId = null;
    try {
      const started = await browsey.start_session({ url: fixture.url });
      assert.equal(started.ok, true, JSON.stringify(started.error ?? started.label));
      sessionId = started.session_id;

      const structure = await browsey.page_map({
        session_id: sessionId,
        detail: "structure",
      });
      assert.equal(structure.ok, true, JSON.stringify(structure.error ?? structure.label));
      assert.equal(
        structure.page_map.structure.some((entry) =>
          entry.role === "dialog" && entry.name === "Confirm booking"),
        true,
      );

      const scoped = await browsey.page_map({
        session_id: sessionId,
        within: {
          role: "dialog",
          name: "Confirm booking",
          exact: true,
          occurrence: 1,
        },
      });
      assert.equal(scoped.ok, true, JSON.stringify(scoped.error ?? scoped.label));
      assert.equal(scoped.page_map.scope.selected, true);
      assert.deepEqual(
        scoped.page_map.elements.map((element) => element.label),
        ["Confirm", "Switch mode"],
      );

      const bounded = await browsey.page_map({ session_id: sessionId, max_elements: 1 });
      assert.deepEqual(bounded.page_map.active_surface, {
        role: "dialog",
        name: "Confirm booking",
      });
      assert.equal(bounded.page_map.elements[0].label, "Confirm");

      const switched = await browsey.run_action({
        session_id: sessionId,
        action: {
          type: "click",
          target: { role: "button", name: "Switch mode", exact: true },
        },
        postcondition: { kind: "text_visible", text: "ARIA confirm" },
      });
      assert.equal(switched.ok, true, JSON.stringify(switched.error ?? switched.label));
      const ariaModal = await browsey.page_map({ session_id: sessionId, max_elements: 1 });
      assert.deepEqual(ariaModal.page_map.active_surface, {
        role: "dialog",
        name: "Confirm booking",
      });
      assert.equal(ariaModal.page_map.elements[0].label, "ARIA confirm");
    } finally {
      if (sessionId) await browsey.stop_session({ session_id: sessionId });
      await fixture.close();
    }
  },
);

test(
  "local Agent Browser daemon reaps its exact session when the SDK owner disappears",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    // Agent Browser's default socket directory varies by host. Read only
    // the session created by this test, independent of XDG_RUNTIME_DIR.
    const root = process.platform === "darwin" ? "/private/tmp" : tmpdir();
    const socketDir = await mkdtemp(path.join(root, "browsey-idle-"));
    const seed = `browseyidlereap${process.pid}${Date.now()}`;
    let next = 0;
    const idFactory = () => `${seed}${++next}`;
    const sessionName = `abx_${seed}2`;
    const adapter = createLocalAdapter({
      env: {
        ...process.env,
        AGENT_BROWSER_IDLE_TIMEOUT_MS: "1000",
        AGENT_BROWSER_SOCKET_DIR: socketDir,
      },
    });
    let sessionId = null;
    let daemonPid = null;

    try {
      const started = await adapter.start_session(
        { url: TARGET, timeout_ms: 15_000 },
        { idFactory, trace: false },
      );
      assert.equal(started.ok, true, JSON.stringify(started.error ?? started.label));
      sessionId = started.session_id;

      const pidPath = path.join(socketDir, `${sessionName}.pid`);
      daemonPid = Number((await readFile(pidPath, "utf8")).trim());
      assert.equal(processAlive(daemonPid), true, "session daemon is alive after start");

      const reaped = await waitUntil(
        () => !processAlive(daemonPid),
        { timeoutMs: 6_000, intervalMs: 50 },
      );
      assert.equal(reaped, true, "idle timeout reaped the exact session daemon");
      await assert.rejects(access(pidPath), /ENOENT/);
    } finally {
      if (sessionId && (!daemonPid || processAlive(daemonPid))) {
        await adapter.stop_session({ session_id: sessionId }, { trace: false });
      }
      await rm(socketDir, { recursive: true, force: true });
    }
  },
);

test(
  "local provider keeps two real Agent Browser sessions isolated through teardown",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    const browsey = createBrowsey({ adapter: createLocalAdapter() });
    let sessionA = null;
    let sessionB = null;

    try {
      const startedA = await browsey.start_session({ url: TARGET_A });
      assert.equal(startedA.ok, true, JSON.stringify(startedA.error ?? startedA.label));
      sessionA = startedA.session_id;

      const startedB = await browsey.start_session({ url: TARGET_B });
      assert.equal(startedB.ok, true, JSON.stringify(startedB.error ?? startedB.label));
      sessionB = startedB.session_id;

      const mapA = await browsey.page_map({ session_id: sessionA });
      const mapB = await browsey.page_map({ session_id: sessionB });
      assert.equal(mapA.page_map?.url, new URL(TARGET_A).href);
      assert.equal(mapB.page_map?.url, new URL(TARGET_B).href);

      const shotA = await browsey.run_command({ session_id: sessionA, command: ["screenshot"] });
      const shotB = await browsey.run_command({ session_id: sessionB, command: ["screenshot"] });
      assert.equal(shotA.ok, true, JSON.stringify(shotA.error ?? shotA.label));
      assert.equal(shotB.ok, true, JSON.stringify(shotB.error ?? shotB.label));
      const imageA = (await readEvidenceArtifact(
        {},
        shotA.evidence.screenshot.evidence_id,
      )).data;
      const imageB = (await readEvidenceArtifact(
        {},
        shotB.evidence.screenshot.evidence_id,
      )).data;
      assert.notDeepEqual(imageA, imageB, "each screenshot belongs to its requested session");

      const stoppedA = await browsey.stop_session({ session_id: sessionA });
      assert.equal(stoppedA.ok, true, JSON.stringify(stoppedA.error ?? stoppedA.label));
      sessionA = null;

      const mapBAfterAStops = await browsey.page_map({ session_id: sessionB });
      assert.equal(mapBAfterAStops.ok, true, JSON.stringify(mapBAfterAStops.error ?? mapBAfterAStops.label));
      assert.equal(mapBAfterAStops.page_map?.url, new URL(TARGET_B).href);
    } finally {
      if (sessionA) await browsey.stop_session({ session_id: sessionA });
      if (sessionB) await browsey.stop_session({ session_id: sessionB });
    }
  },
);

test(
  "local provider drives a real agent-browser session end-to-end",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async (t) => {
    const browsey = createBrowsey({ adapter: createLocalAdapter() });
    let sessionId = null;
    let noisyFixture = null;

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
      // console/network capture is a soft observation (the default fixture emits none).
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

      const typedShot = await browsey.screenshot({
        session_id: sessionId,
        detail: "low",
        target: "body",
        format: "jpeg",
        quality: 60,
      });
      assert.equal(
        typedShot.ok,
        true,
        `typed screenshot failed: ${JSON.stringify(typedShot.error ?? typedShot.label)}`,
      );
      assert.equal(typedShot.evidence.screenshot.content_type, "image/jpeg");
      assert.equal(typedShot.evidence.screenshot.format, "jpeg");
      assert.equal(typedShot.evidence.screenshot.detail, "low");
      assert.ok(
        typedShot.evidence.screenshot.width * typedShot.evidence.screenshot.height <= 500_000,
      );
      assert.match(typedShot.evidence.screenshot.ref, /^evidence:evd_/);
      const typedArtifact = await readEvidenceArtifact(
        {},
        typedShot.evidence.screenshot.evidence_id,
      );
      assert.equal((await sharp(typedArtifact.data).metadata()).format, "jpeg");

      const annotatedFullShot = await browsey.screenshot({
        session_id: sessionId,
        detail: "standard",
        full_page: true,
        annotate: true,
        format: "png",
      });
      assert.equal(
        annotatedFullShot.ok,
        true,
        `annotated full-page screenshot failed: ${
          JSON.stringify(annotatedFullShot.error ?? annotatedFullShot.label)
        }`,
      );
      assert.equal(annotatedFullShot.evidence.screenshot.format, "png");
      assert.equal(annotatedFullShot.evidence.screenshot.detail, "standard");
      assert.equal(annotatedFullShot.evidence.screenshot.annotated, true);
      assert.ok(
        annotatedFullShot.evidence.screenshot.width *
          annotatedFullShot.evidence.screenshot.height <= 2_000_000,
      );

      // --- observation hardening: console + network capture, attested -------
      // A page that emits a console.error at load, and fires a failing fetch on
      // click (post-injection, so the network observer sees it). Port 9
      // (discard) refuses connections, so the fetch rejects fast and locally.
      noisyFixture = await startNoisyFixture();

      const opened = await browsey.run_command({
        session_id: sessionId,
        command: ["open", noisyFixture.url],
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
      if (noisyFixture) await noisyFixture.close();
    }
  },
);

test(
  "submitted values reflected by page code stay out of live receipts and artifacts",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    const secret = "BROWSEY_BARE_VALUE_CANARY_9f71";
    const fixture = await startValueEchoFixture();
    const browsey = createBrowsey({ adapter: createLocalAdapter() });
    const artifacts = [];
    const context = {
      artifact_store: {
        async writeEvidenceArtifact(artifact) {
          artifacts.push(artifact);
          return { kind: "memory", evidence_id: artifact.evidence_id };
        },
        async appendTraceEvent() {},
      },
    };
    let sessionId = null;

    try {
      const started = await browsey.start_session({ url: fixture.url }, context);
      assert.equal(started.ok, true, JSON.stringify(started.error ?? started.label));
      sessionId = started.session_id;

      const receipt = await browsey.run_command({
        session_id: sessionId,
        command: ["fill", "#secret", secret],
        postcondition: { kind: "page_changed" },
      }, context);

      assert.equal(receipt.ok, true, JSON.stringify(receipt.error ?? receipt.label));
      assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
      assert.doesNotMatch(JSON.stringify(artifacts), new RegExp(secret));
      assert.equal(receipt.current_url.startsWith(fixture.origin), true);
      assert.match(receipt.current_url, /redacted-command-value/);

      const laterMap = await browsey.page_map({ session_id: sessionId }, context);
      assert.equal(laterMap.ok, true, JSON.stringify(laterMap.error ?? laterMap.label));
      assert.doesNotMatch(JSON.stringify(laterMap), new RegExp(secret));
      assert.match(laterMap.current_url, /redacted-command-value/);
    } finally {
      if (sessionId) await browsey.stop_session({ session_id: sessionId }, context);
      await fixture.close();
    }
  },
);

test(
  "local provider executes and idempotently replays one real bounded batch",
  { skip: RUN_LIVE ? false : "set BROWSEY_LOCAL_E2E=1 to run live" },
  async () => {
    const fixture = await startBatchFixture();
    const ledgerRoot = await mkdtemp(path.join(tmpdir(), "browsey-live-batch-"));
    const browsey = createBrowsey({
      adapter: createLocalAdapter(),
      batchLedgerStore: createFileBatchLedgerStore({ root: ledgerRoot }),
      batchRandom: () => 0,
      batchDelay: async () => {},
    });
    let sessionId = null;
    const plan = {
      schema_version: 1,
      batch_id: "local-live-confirm",
      run_key: `run-${process.pid}-${Date.now()}`,
      entry_guards: [{
        id: "right-page",
        proof: { kind: "url_contains", text: "127.0.0.1" },
        failure_label: "page_drifted",
      }, {
        id: "blocking-spinner-gone",
        proof: { kind: "gone", target: ".blocking-spinner" },
        failure_label: "page_drifted",
      }],
      collection: {
        container_selector: ".item",
        key: {
          selector: "[data-key]",
          source: "attribute",
          attribute: "data-key",
        },
      },
      steps: [{
        id: "confirm",
        action: "click",
        target: { scope: "item", selector: "button" },
        proof: {
          kind: "visible",
          target: { scope: "item", selector: ".confirmed" },
        },
      }],
      policy: {
        max_items: 3,
        max_failures: 1,
        between_items_ms: { min: 0, max: 0 },
        settle_ms: 0,
        click_strategy: "direct",
      },
    };

    try {
      const started = await browsey.start_session({ url: fixture.url });
      assert.equal(started.ok, true, JSON.stringify(started.error ?? started.label));
      sessionId = started.session_id;

      const first = await browsey.run_batch({ session_id: sessionId, plan });
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(first.summary.confirmed, 3);
      assert.equal(first.summary.skipped_confirmed, 0);
      assert.equal(first.summary.stop_reason, "completed");

      const second = await browsey.run_batch({ session_id: sessionId, plan });
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal(second.summary.confirmed, 0);
      assert.equal(second.summary.skipped_confirmed, 3);
      assert.equal(second.ledger_id, first.ledger_id);
    } finally {
      if (sessionId) await browsey.stop_session({ session_id: sessionId });
      await fixture.close();
      await rm(ledgerRoot, { recursive: true, force: true });
    }
  },
);

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate, { timeoutMs, intervalMs }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

async function startNoisyFixture() {
  const html = "<!doctype html><html><body><h1>noisy</h1>" +
    '<button id="go" onclick="fetch(\'http://127.0.0.1:9/browsey-dead-route\').catch(function(){})">go</button>' +
    "<script>console.error('browsey-smoke-console-error')</script></body></html>";
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function startValueEchoFixture() {
  const html = "<!doctype html><html><body><label>Secret <input id=\"secret\"></label>" +
    "<script>document.querySelector('#secret').addEventListener('input', function(event) {" +
    "console.log(event.target.value);" +
    "history.replaceState(null, '', '/echo?q=' + encodeURIComponent(event.target.value));" +
    "});</script></body></html>";
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    url: `${origin}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function startBatchFixture() {
  const item = (key) =>
    `<article class="item"><span data-key="${key}">${key}</span>` +
    `<button onclick="this.nextElementSibling.hidden=false">Confirm</button>` +
    `<span class="confirmed" hidden>Confirmed</span></article>`;
  const html = `<!doctype html><html><body><h1>Batch fixture</h1>${
    ["one", "two", "three"].map(item).join("")
  }</body></html>`;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function startPageMapFixture() {
  const html = "<!doctype html><html><body><main><h1>Book a tee time</h1>" +
    '<section role="region" aria-label="Morning tee times"><button>08:10</button></section>' +
    '<dialog aria-label="Confirm booking"><button>Confirm</button><button id="switch-mode">Switch mode</button></dialog>' +
    '<div role="dialog" aria-label="Confirm booking"><button>Nonmodal action</button></div>' +
    "<script>" +
    "const nativeDialog=document.querySelector('dialog');nativeDialog.showModal();" +
    "document.getElementById('switch-mode').addEventListener('click',()=>{" +
    "nativeDialog.close();nativeDialog.remove();" +
    "const ariaDialog=document.querySelector('[role=dialog]');" +
    "ariaDialog.setAttribute('aria-modal','true');" +
    "ariaDialog.querySelector('button').textContent='ARIA confirm';" +
    "});" +
    "</script></main></body></html>";
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
