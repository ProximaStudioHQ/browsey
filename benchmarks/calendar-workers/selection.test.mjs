import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { cold } from "./cold.mjs";
import { createPage } from "./page.mjs";

// Keep the visible labels and rows correct, then change just the live
// selection. The original selected HTML attribute still says the right day.
test("both readers check the live site and date even when all labels match", {
  skip: process.env.BROWSEY_RUNTIME_E2E !== "1" && "requires local Chromium",
  timeout: 90_000,
}, async t => {
  const input = { site: "ash", date: "2027-01-03" };
  let mismatch = "";
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>Calendar</title><link rel="icon" href="data:,">
      <main>
        <select id="site"><option value="ash" selected>ash</option><option value="birch">birch</option></select>
        <select id="date"><option value="2027-01-03" selected>January 3</option><option value="2027-01-01">January 1</option></select>
        <a href="#chosen">Selected ash 2027-01-03</a>
        <p id="progress">Finished</p>
        <a href="#time">Tee time ash 2027-01-03 07:30 $44</a>
        <a href="#done">Complete ash 2027-01-03 1</a>
      </main>
      <script>${mismatch ? 'document.querySelector("#' + mismatch + '").selectedIndex = 1' : ''}</script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let page;
  t.after(async () => {
    try { await page?.close(); }
    finally {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const fixture = { origin, url: () => origin + "/calendar?site=ash&date=2027-01-03" };
  // A test file runs in its own Node process. The empty CLI runtime retires
  // after the last session ends.
  const home = await mkdtemp("/tmp/bro-site-");
  process.env.BROWSEY_HOME = home;
  process.env.BROWSEY_ARTIFACT_ROOT = home;
  page = createPage(origin);
  const read = () => page.read(input, AbortSignal.timeout(15000));
  const expected = ["Selected ash 2027-01-03", "Tee time ash 2027-01-03 07:30 $44", "Complete ash 2027-01-03 1"];
  assert.deepEqual((await cold(fixture, input)).names, expected);
  assert.deepEqual((await read()).names, expected);
  for (mismatch of ["date", "site"]) {
    await assert.rejects(cold(fixture, input), /Wrong calendar controls/);
    await assert.rejects(read(), { reason: "wrong_selection" });
  }
});
