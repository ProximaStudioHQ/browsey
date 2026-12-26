import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
const status = equals => ({ element_text: { selector: "#status", equals } });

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
