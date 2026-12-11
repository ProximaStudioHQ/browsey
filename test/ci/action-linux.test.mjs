// Exercise the actual package shell on the supported hosted OS. Each case
// owns its listener, scratch space and process group. No shared browser kill.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const action = fileURLToPath(new URL("../../github-action/", import.meta.url));
const app = `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
console.error("private-app-log-canary");
if (process.env.TEST_APP === 'startup') {
  process.stderr.write("private-app-log-canary ".repeat(10000) + "ERR_MODULE_NOT_FOUND private-data", () => process.exit(42));
}
if (process.env.TEST_APP === 'stuck') process.on('SIGTERM', () => {});
createServer((req, res) => {
  if (req.url === '/truncated') {
    res.writeHead(200, { 'content-length': '1000' });
    return res.end('not ready');
  }
  if (req.url === '/redirect') return res.writeHead(302, { location: '/login' }).end();
  if (req.url === '/page') {
    writeFileSync('visited', 'yes');
    if (process.env.TEST_APP === 'crash') res.on('finish', () => setTimeout(() => process.exit(42), 150));
  }
  res.writeHead(200, {'content-type':'text/html'}).end('<p>Waiting</p>');
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

async function fixture(t, { occupied = false, ...overrides } = {}) {
  const root = await mkdtemp("/tmp/browsey-ci-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer(socket => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  if (occupied) t.after(() => server.close());
  else await new Promise(resolve => server.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  await writeFile(path.join(root, "server.mjs"), app);
  await writeFile(path.join(root, "package.json"), JSON.stringify({ private: true, scripts: { start: "node server.mjs" } }));
  const expectReady = ["crash", "stuck"].includes(overrides.TEST_APP);
  await writeFile(path.join(root, "wait.suite.json"), JSON.stringify({
    target: origin + "/page", steps: [{ expect: { element_text: { selector: "p", equals: expectReady ? "Waiting" : "Ready" } }, within_ms: 10000 }],
  }));
  const child = spawn("bash", [path.join(action, "run.sh")], {
    cwd: root, env: { ...process.env, RUNNER_TEMP: root, GITHUB_ACTION_PATH: action,
      GITHUB_OUTPUT: path.join(root, "output"), GITHUB_STEP_SUMMARY: path.join(root, "summary"),
      APP_URL: origin, READY_PATH: "/", READY_TIMEOUT: "10", VERIFY_TIMEOUT: "25",
      START_SCRIPT: "start", SUITES: "wait.suite.json", ALLOW_IGNORES: "false", EXPECTED_SUITES: "1", ...overrides },
    timeout: 35_000,
  });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM"); });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  const done = once(child, "close").then(([code]) => ({ code, output }));
  return { root, origin, child, done, server };
}

async function readReport(root) {
  const dir = (await readdir(root)).find(name => name.startsWith("browsey."));
  return JSON.parse(await readFile(path.join(root, dir, "report/report.json"), "utf8"));
}

test("invalid URL and script inputs cannot start the app", async t => {
  for (const options of [{ APP_URL: "https://example.org" }, { START_SCRIPT: "bad script" }]) {
    const { done, root } = await fixture(t, options);
    assert.equal((await done).code, 2);
    assert.ok(!(await readdir(root)).includes("visited"));
  }
});

for (const [mode, phase] of [["startup", "startup"], ["crash", "application"], ["stuck", "teardown"]]) {
  test(mode + " app failure retains a safe report and never passes the job", async t => {
    const { done, root, origin } = await fixture(t, { TEST_APP: mode });
    const result = await done;
    assert.equal(result.code, 1, result.output);
    const report = await readReport(root);
    assert.equal(report.ok, false);
    assert.equal(report.ci_failure.phase, phase);
    assert.doesNotMatch(result.output + JSON.stringify(report), /private-app-log-canary/);
    if (mode === "startup") {
      assert.equal(report.ci_failure.verification_ok, null);
      assert.match(result.output, /exited before readiness.*ERR_MODULE_NOT_FOUND/);
      assert.doesNotMatch(result.output + JSON.stringify(report), /private-data/);
      const dir = path.join(root, (await readdir(root)).find(name => name.startsWith("browsey.")));
      assert.equal((await readFile(path.join(dir, "app-error"), "utf8")).trim(), "ERR_MODULE_NOT_FOUND");
      assert.ok(!(await readdir(dir)).includes("app.log"));
    } else {
      assert.equal(report.ci_failure.verification_ok, true);
      assert.equal(report.cleanup.ok, true);
      assert.ok(report.observation);
    }
    await assert.rejects(fetch(origin), err => err.cause?.code === "ECONNREFUSED");
  });
}

test("a pre-existing listener is refused and remains running", async t => {
  const { done, server } = await fixture(t, { occupied: true });
  const result = await done;
  assert.equal(result.code, 1);
  assert.match(result.output, /already in use/);
  assert.equal(server.listening, true);
});

test("a redirect cannot satisfy readiness and timeout releases the port", async t => {
  const { done, origin } = await fixture(t, { READY_TIMEOUT: "3", READY_PATH: "/redirect" });
  const result = await done;
  assert.equal(result.code, 1);
  assert.match(result.output, /Readiness timed out.*302/);
  await assert.rejects(fetch(origin), err => err.cause?.code === "ECONNREFUSED");
});

test("a truncated HTTP 200 cannot satisfy readiness", async t => {
  const { done, root } = await fixture(t, { READY_TIMEOUT: "4", READY_PATH: "/truncated" });
  const result = await done;
  assert.equal(result.code, 1);
  assert.match(result.output, /Readiness timed out.*incomplete transfer/);
  assert.equal((await readReport(root)).ci_failure.phase, "readiness");
});

for (const trigger of ["SIGTERM", "SIGINT", "timeout"]) {
  test(trigger + " during a pending assertion closes the app and the exact session", async t => {
    const options = trigger === "timeout" ? { VERIFY_TIMEOUT: "5" } : {};
    await verifyInterruption(await fixture(t, options), trigger);
  });
}

async function verifyInterruption({ root, origin, child, done }, trigger) {
  // Wait for a request made by Chromium, not the shell's readiness probe.
  for (let n = 0; n < 200 && child.exitCode === null; n++) {
    if ((await readdir(root)).includes("visited")) break;
    await delay(100);
  }
  if (!(await readdir(root)).includes("visited")) assert.fail((await done).output);
  const scratch = path.join(root, (await readdir(root)).find(name => name.startsWith("browsey.")));
  const sockets = path.join(scratch, "sockets");
  const pids = (await readdir(sockets)).filter(name => name.endsWith(".pid"));
  assert.equal(pids.length, 1);
  const pid = Number((await readFile(path.join(sockets, pids[0]), "utf8")).trim());
  assert.ok(Number.isInteger(pid) && pid > 1);
  process.kill(pid, 0);
  await delay(500);
  if (trigger !== "timeout") child.kill(trigger);
  const result = await done;
  const exit = { SIGTERM: 143, SIGINT: 130, timeout: 1 };
  assert.equal(result.code, exit[trigger], result.output);
  if (trigger === "timeout") {
    assert.match(result.output, /Verification timed out/);
    const report = JSON.parse(await readFile(path.join(scratch, "report/report.json"), "utf8"));
    assert.equal(report.ok, false);
    assert.equal(report.ci_failure.phase, "verification");
  }
  const receipt = JSON.parse(await readFile(path.join(scratch, "result.json"), "utf8"));
  assert.equal(receipt.ok, false);
  assert.equal(receipt.cleanup.ok, true);
  // The close response precedes process exit. Require both within the
  // existing daemon-reap test budget, without killing the process ourselves.
  const start = Date.now();
  while (Date.now() - start < 6000) {
    try { process.kill(pid, 0); } catch (error) {
      if (error.code !== "ESRCH") throw error;
      break;
    }
    await delay(50);
  }
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.ok(!(await readdir(sockets)).includes(pids[0]));
  console.log(trigger, "daemon exit observed after", Date.now() - start, "ms");
  await assert.rejects(fetch(origin), err => err.cause?.code === "ECONNREFUSED");
}
