import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
const beacon = { method: "POST", path: "/beacon", reason: "The page never reads this answer." };
const stream = { method: "GET", path: "/events", reason: "Live updates." };

test("a page can leave a named request open, and any other one fails the run", {
  skip: process.env.BROWSEY_LOCAL_E2E !== "1" && "set BROWSEY_LOCAL_E2E=1 for real Chromium",
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-open-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = createServer((req, res) => {
    const type = { "/": "text/html", "/events": "text/event-stream" }[req.url] ?? "application/json";
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    if (req.url === "/events") return res.write("data: ready\n\n");
    res.end(req.url === "/" ? `<!doctype html><html lang="en"><title>Open</title><link rel="icon" href="data:,"><h1>Ready</h1>
      <script>fetch("/beacon", { method: "POST" }); new EventSource("/events")</script></html>` : "{}");
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));

  async function verify(name, open_requests, ...flags) {
    const file = path.join(root, name + ".suite.json");
    await writeFile(file, JSON.stringify({ target: `http://127.0.0.1:${app.address().port}/`, expect: ["no_failed_requests"],
      steps: [{ wait: "300", expect: { element_text: { selector: "h1", equals: "Ready" } } }], ...(open_requests && { open_requests }) }));
    return new Promise(resolve => execFile(cli, ["verify", file, ...flags], { env: { ...process.env, BROWSEY_ARTIFACT_ROOT: root },
      timeout: 60_000 }, (error, stdout) => resolve({ code: error?.code ?? 0, stdout })));
  }

  const both = JSON.parse((await verify("both", [beacon, stream], "--json")).stdout);
  assert.equal(both.ok, true, JSON.stringify(both.coverage));
  assert.deepEqual(both.coverage.network.open.map(({ reason, count }) => [reason, count]).sort(), [[stream.reason, 1], [beacon.reason, 1]]);
  assert.match((await verify("readable", [beacon, stream])).stdout, /still open, allowed by the suite: 1 × POST \S+\/beacon 200 \(The page never/);
  for (const [name, allowed] of [["one", [beacon]], ["none", undefined]]) {
    const run = await verify(name, allowed, "--json");
    assert.equal(run.code, 1);
    assert.equal(JSON.parse(run.stdout).coverage.network.reason, "pending_requests");
  }
});
