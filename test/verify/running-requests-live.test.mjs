import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runAdhoc } from "../../src/verify/adhoc.mjs";

const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
const status = equals => ({ element_text: { selector: "#status", equals } });

test("a slow save on an image-heavy page runs once and retains the whole request history", {
  skip: process.env.BROWSEY_LOCAL_E2E !== "1" && "set BROWSEY_LOCAL_E2E=1 for real Chromium",
}, async t => {
  let saves = 0;
  const images = Array.from({ length: 300 }, (_, i) => `<img src="/image/${i}">`).join("");
  const app = createServer((req, res) => {
    if (req.url === "/save") {
      saves++;
      return setTimeout(() => res.end("saved"), 800);
    }
    if (req.url.startsWith("/image/")) {
      res.setHeader("Content-Type", "image/svg+xml");
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Gallery</title><link rel="icon" href="data:,">
      <button id="save" onclick="fetch('/save',{method:'POST'}).then(r => r.text())">Save</button>${images}`);
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  const result = await runAdhoc({
    target: `http://127.0.0.1:${app.address().port}/`,
    steps: [{ click: "#save", expect: { request: { method: "POST", path: "/save", status: 200, count: 1 } } }],
    expect: ["no_failed_requests", { request: { path: "/image/0", status: 200 } },
      { request: { path: "/image/299", status: 200 } }],
  });
  assert.equal(result.cleanup.ok, true);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.coverage.network.events, 302);
  assert.equal(saves, 1);
  assert.equal(result.ok, true, JSON.stringify(result.summary));
});

test("a suite can check a loading state, and a request that never ends fails the run", {
  skip: process.env.BROWSEY_LOCAL_E2E !== "1" && "set BROWSEY_LOCAL_E2E=1 for real Chromium",
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-running-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = createServer((req, res) => {
    if (req.url === "/never") return;
    if (req.url === "/slow") return setTimeout(() => res.end("{}"), 2500);
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><html lang="en"><title>Load</title><link rel="icon" href="data:,"><p id="status">Idle</p>
      <button id="slow">Slow</button><button id="never">Never</button><script>
      for (const button of document.querySelectorAll("button")) button.onclick = async () => {
        const status = document.querySelector("#status");
        status.textContent = "Loading"; await (await fetch("/" + button.id)).text(); status.textContent = "Loaded";
      }</script></html>`);
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));

  async function verify(name, steps, ...flags) {
    const file = path.join(root, name + ".suite.json");
    await writeFile(file, JSON.stringify({ target: `http://127.0.0.1:${app.address().port}/`, expect: ["no_failed_requests"], steps }));
    return new Promise(resolve => execFile(cli, ["verify", file, ...flags], { env: { ...process.env, BROWSEY_ARTIFACT_ROOT: root },
      timeout: 60_000 }, (error, stdout) => resolve({ code: error?.code ?? 0, stdout })));
  }

  const slow = await verify("slow", [{ click: "#slow", expect: status("Loading") }, { expect: status("Loaded"), within_ms: 8000 }], "--json");
  const report = JSON.parse(slow.stdout);
  assert.equal(slow.code, 0, slow.stdout);
  assert.match(report.steps[0].coverage.network.running[0].url, /\/slow$/);
  assert.equal(report.steps[1].coverage.complete, true);
  assert.equal(report.coverage.complete, true);

  const never = [{ click: "#never", expect: status("Loading") }];
  const open = await verify("never", never, "--json");
  assert.equal(open.code, 1);
  assert.equal(JSON.parse(open.stdout).steps[0].ok, true);
  assert.equal(JSON.parse(open.stdout).coverage.network.reason, "pending_requests");
  const readable = await verify("never", never);
  assert.match(readable.stdout, /observation incomplete: pending_requests\n +still running: GET \S+\/never\n/);
  const claim = await verify("claim", [{ click: "#slow", expect: [status("Loading"), "no_failed_requests"] }], "--json");
  assert.equal(JSON.parse(claim.stdout).steps[0].ok, false, "a claim about requests needs them all to finish");
});

test("a save and the final page must agree even when the status changes before the response", {
  skip: process.env.BROWSEY_LOCAL_E2E !== "1" && "set BROWSEY_LOCAL_E2E=1 for real Chromium",
}, async t => {
  const writes = [], painted = [];
  const app = createServer((req, res) => {
    if (req.url === "/save") {
      writes.push(res);
      return;
    }
    if (req.url.startsWith("/painted/")) {
      // The app sends its rendered text before the server can acknowledge the write.
      painted.push(decodeURIComponent(req.url.slice("/painted/".length)));
      writes.at(-1).end("ok");
      return res.end("ok");
    }
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Save</title><link rel="icon" href="data:,">
      <button id="save">Save</button><p id="status">Ready</p><script>
      document.querySelector("#save").onclick = () => {
        const status = document.querySelector("#status");
        const rollback = location.pathname === "/rollback";
        status.textContent = rollback ? "Saved" : "Saving";
        fetch("/save", { method: "POST" }).then(r => r.text());
        setTimeout(() => {
          status.textContent = rollback ? "Rejected" : "Saved";
          requestAnimationFrame(() => fetch("/painted/" + status.innerText).then(r => r.text()));
        }, 1100);
      };</script>`);
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  const request = { request: { method: "POST", path: "/save", status: 200, count: 1 } };
  for (const [scope, rollback] of [["suite", true], ["suite", false], ["step", true]]) {
    const expect = [status("Saved"), request];
    const result = await runAdhoc({
      target: `http://127.0.0.1:${app.address().port}/${rollback ? "rollback" : "success"}`,
      steps: [{ click: "#save", ...(scope === "step" && { expect, within_ms: 2000 }) }],
      ...(scope === "suite" && { expect }),
    });
    assert.equal(result.coverage.complete, true);
    assert.equal(result.cleanup.ok, true);
    assert.equal(painted.at(-1), rollback ? "Rejected" : "Saved");
    const checks = scope === "suite" ? result.runChecks : result.steps[0].assertions;
    assert.equal(checks[1].ok, true);
    assert.equal(checks[0].ok, !rollback, JSON.stringify(checks));
    if (rollback) assert.equal(checks[0].details.observed, "Rejected");
    assert.equal(result.ok, !rollback);
  }
  assert.deepEqual(painted, ["Rejected", "Saved", "Rejected"]);
  assert.equal(writes.length, 3, "one write per run");
});

test("a pending save cannot consume the poll window for a delayed loading indicator", {
  skip: process.env.BROWSEY_LOCAL_E2E !== "1" && "set BROWSEY_LOCAL_E2E=1 for real Chromium",
}, async t => {
  let saves = 0;
  const app = createServer((req, res) => {
    if (req.url === "/save") {
      saves++;
      return setTimeout(() => res.end("ok"), 950);
    }
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Save</title><link rel="icon" href="data:,">
      <button id="save">Save</button><p id="status">Idle</p><script>
      document.querySelector("#save").onclick = async () => {
        const status = document.querySelector("#status");
        setTimeout(() => { status.textContent = "Saving"; }, 150);
        await fetch("/save", { method: "POST" }).then(res => res.text());
        status.textContent = "Saved";
      };</script>`);
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  const result = await runAdhoc({
    target: `http://127.0.0.1:${app.address().port}/`,
    steps: [
      { click: "#save", within_ms: 400, expect: status("Saving") },
      { within_ms: 3000, expect: status("Saved") },
    ],
    expect: [{ request: { method: "POST", path: "/save", status: 200, count: 1 } }],
  });
  assert.equal(result.ok, true, JSON.stringify(result.steps[0].assertions));
  assert.equal(result.steps[0].coverage.network.reason, "pending_requests");
  assert.equal(result.coverage.complete, true);
  assert.equal(result.cleanup.ok, true);
  assert.equal(saves, 1);
});
