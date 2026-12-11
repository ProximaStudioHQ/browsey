import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { runAdhoc } from "../../src/verify/adhoc.mjs";

test("native coverage spans startup, resource failure and full document navigation", {
  skip: process.env.BROWSEY_LOCAL_E2E !== "1" && "set BROWSEY_LOCAL_E2E=1 for real Chromium",
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-navigation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = createServer((req, res) => {
    if (req.url === "/offline") return req.socket.destroy();
    if (req.url === "/next") { res.writeHead(302, { location: "/green" }); return res.end(); }
    res.setHeader("content-type", "text/html");
    const head = '<!doctype html><html lang="en"><title>State</title><link rel="icon" href="data:,">';
    if (req.url === "/green") return res.end(head + '<body style="background:#0f0"></body></html>');
    res.end(head + `<style>#box{position:absolute;left:10px;top:12px;width:50px;height:20px}#edge{position:absolute;left:80px;top:12px}</style>
      <button id="box" disabled>One</button><button id="edge">Two</button><label>Name<input value="Ada"></label>
      <div style="height:10px;overflow:hidden"><p id="clipped">Clipped</p></div><a style="position:absolute;top:100px" href="/next">Continue</a>
      <script>fetch('/offline').catch(()=>{});console.warn('before step one');throw new Error('startup exception')</script></html>`);
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const target = "http://127.0.0.1:" + app.address().port;
  await sharp({ create: { width: 300, height: 240, channels: 3, background: "#00ff00" } }).png().toFile(path.join(root, "green.png"));
  const result = await runAdhoc({ target, viewport: { width: 300, height: 240 }, steps: [
    { command: ["snapshot", "-i"], expect: [
      { element_box: { selector: "#box", x: 10, y: 12, width: 50, height: 20 } },
      { element_disabled: { selector: "#box" } }, { element_enabled: { selector: "#edge" } },
      { element_value: { selector: "input", equals: "Ada" } }, { accessible_label: { label: "Name" } },
      { no_overlap: { selector: "#box", other: "#edge" } }, { not_clipped: { selector: "#box" } },
      { project_check: { name: "two_buttons" } },
    ] },
    { action: { type: "click", target: { role: "link", name: "Continue" } },
      postcondition: { kind: "url_contains", text: "/green" }, expect: { screenshot_matches: { baseline: "green.png" } } },
  ], expect: [
    { request: { path: "/offline", failed: true } }, { request: { path: "/next", method: "GET", status: 302 } },
    { request: { path: "/green", status: 200 } }, "no_console_errors", "no_failed_requests",
  ] }, { baselineRoot: root, context: { artifact_root: root },
    projectChecks: { two_buttons: facts => facts.page.elements.filter(el => el.role === "button").length === 2 } });
  assert.deepEqual(result.steps.map(step => step.ok), [true, true], JSON.stringify(result.steps.map(s => [s.receipt?.label, s.assertions])));
  assert.deepEqual(result.runChecks.map(check => check.ok), [true, true, true, false, false]);
  assert.ok(result.runChecks[3].details.entries.some(issue => issue.level === "pageerror" && issue.text.includes("startup exception")));
  assert.equal(result.coverage.complete, true);
  assert.equal(result.cleanup.ok, true);
  assert.ok(result.failure.details.evidence_id);
});
