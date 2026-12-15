import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runRuntimeDaemon } from "../../src/cli/runtime-daemon.mjs";
import { runtimePaths } from "../../src/cli/runtime-transport.mjs";

const cli = fileURLToPath(new URL("../../bin/browsey", import.meta.url));

test("shared runtime tracks a real mobile session, receipts and idle cleanup", {
  skip: process.env.BROWSEY_RUNTIME_E2E === "1" ? false : "requires local Chrome",
  timeout: 90000,
}, async t => {
  const root = await mkdtemp("/tmp/browsey-live-");
  const env = { ...process.env, BROWSEY_HOME: root, BROWSEY_ARTIFACT_ROOT: root };
  // The in-process server resolves its file store from the host environment.
  const previousRoot = process.env.BROWSEY_ARTIFACT_ROOT;
  process.env.BROWSEY_ARTIFACT_ROOT = root;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.BROWSEY_ARTIFACT_ROOT;
    else process.env.BROWSEY_ARTIFACT_ROOT = previousRoot;
  });
  const seen = [];
  const server = createServer((req, res) => {
    seen.push([req.url, req.headers["user-agent"]]);
    res.setHeader("Content-Type", "text/html");
    const fixture = req.url.startsWith("/next")
      ? `<iframe srcdoc="<button onclick='parent.document.title=123;this.textContent=321'>Nested</button>"></iframe>`
      : `<button id="covered">Covered button</button><div id="over"></div>
      <button id="free">Free button</button><a href="/next?secret=CANARY#anchor" id="product">Product</a>
      <output id="facts"></output><output id="hits">0</output>
      <input id="composer" aria-label="Message" oninput="document.getElementById('echo').textContent=this.value">
      <div id="reply"><p id="echo"></p><p>Delivery confirmed</p></div>
      <span id="save-label">Save</span>
      <button aria-labelledby="save-label" onclick="document.querySelector('#outcome').textContent='Stored'">OK</button>
      <output id="outcome"></output><button id="decoy" aria-hidden="true">Save</button><div id="cover-decoy"></div>
      <style>
        #covered,#over,#decoy,#cover-decoy{position:absolute;top:320px;left:10px;width:120px;height:50px}
        #decoy,#cover-decoy{left:150px}
      </style>
      <script>
      document.addEventListener("pointerdown", () => document.querySelector("#hits").textContent++);
      document.querySelector("#facts").textContent = [innerWidth, devicePixelRatio, navigator.maxTouchPoints,
        matchMedia("(pointer: coarse)").matches, matchMedia("(prefers-reduced-motion: reduce)").matches].join("|");
      </script>`;
    res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Mobile</title>' + fixture);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const paths = runtimePaths("local", env);
  await mkdir(paths.run_dir, { mode: 0o700 });
  const daemon = await runRuntimeDaemon(["--provider", "local", "--socket", paths.socket_path,
    "--pid-file", paths.pid_path, "--owner-token", "session-live-test-owner"], {
    env, signalTarget: new EventEmitter(), idleMs: 1500, processLike: { pid: process.pid },
  });
  t.after(async () => {
    server.close();
    await daemon.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  async function run(args, expected = 0) {
    const r = await promisify(execFile)(cli, ["--home", root, ...args], { env, timeout: 30000 }).catch(e => e);
    assert.equal(r.code ?? 0, expected, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  }
  const viewport = { width: 390, height: 844 };
  const settings = { userAgent: "MobileTest/1", isMobile: true, hasTouch: true, reducedMotion: "reduce", deviceScaleFactor: 2 };
  const start = await run(["session", "start", "--input", JSON.stringify({ url, viewport, ...settings }), "--json"]);
  const id = start.session_id;
  assert.ok(id);
  const read = (...args) => run(["command", id, "--json", "--lean", "--", "get", ...args]);
  const click = selector => run(["command", id, "--json", "--", "click", selector]);
  const act = (target, postcondition, expected) => run(["action", id, "--input", JSON.stringify({
    action: { type: "click", target }, postcondition, timeout_ms: 10000,
  }), "--json"], expected);
  assert.equal(seen[0][1], settings.userAgent);
  const facts = await read("text", "#facts");
  assert.equal(facts.output.stdout.trim(), "390|2|1|true|true");
  assert.equal(facts.evidence.network.watched, false);
  assert.equal(facts.evidence.console.reason, "lean_read");
  await run(["command", id, "--lean", "--json", "--", "click", "#covered"], 1);
  await run(["command", id, "--json", "--", "set", "viewport", "1024", "768"], 1);
  await wait(1600);
  assert.ok(daemon.server.listening);
  const blocked = await act({ role: "button", name: "Covered button" }, { kind: "text_visible", text: "Never" }, 1);
  assert.equal(blocked.label, "target_not_actionable", JSON.stringify(blocked));
  assert.match(blocked.retry_hint, /covered by DIV/);
  assert.equal((await read("text", "#hits")).output.stdout.trim(), "0");
  assert.deepEqual((await click("#covered")).evidence.pointer, { on_target: false, tag: "DIV" });
  assert.deepEqual((await click("#free")).evidence.pointer, { on_target: true, tag: "BUTTON" });
  // A covered, inaccessible lookalike must never veto the actual Save button.
  await act({ role: "button", name: "Save" }, { kind: "text_visible", text: "Stored" }, 0);
  assert.equal((await read("text", "#outcome")).output.stdout.trim(), "Stored");
  const screenshot = await run(["screenshot", id, "--out", root + "/snapshot.png", "--json"]);
  const ref = screenshot.evidence.screenshot;
  assert.ok(ref.width && ref.height);
  assert.deepEqual(await readFile(root + "/snapshot.png"), await readFile(ref.local_path));
  await run(["command", id, "--json", "--", "fill", "#composer", "private-test-input"]);
  const reply = await read("text", "#reply");
  const afterFill = await run(["page", id, "--json"]);
  assert.doesNotMatch(JSON.stringify([reply, afterFill]), /private-test-input/);
  assert.match(reply.output.stdout, /Delivery confirmed/);
  assert.match(afterFill.page_map.text, /Delivery confirmed/);
  await click("#product");
  const status = await run(["session", "status", id, "--json"]);
  const list = await run(["session", "list", "--json"]);
  assert.equal(status.start_url, url);
  assert.equal(status.current_url, url + "next");
  assert.equal(list.sessions[0].current_url, status.current_url);
  assert.doesNotMatch(JSON.stringify([status, list]), /CANARY|anchor/);
  const map = await run(["page", id, "--json"]);
  const nested = map.page_map.elements.find(row => row.label === "Nested");
  assert.match(nested.frame_path[0], /^e\d+$/);
  await act({ ref: nested.ref, role: nested.role, name: nested.label }, { kind: "text_visible", text: "321" }, 0);
  assert.equal((await read("title")).output.stdout.trim(), "123");
  const closed = once(daemon.server, "close");
  await run(["session", "stop", id, "--json"]);
  await closed;
  assert.equal((await daemon.shutdown()).paths_cleaned, true);
});
