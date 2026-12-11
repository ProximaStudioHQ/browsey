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
createServer((req, res) => {
  if (req.url === '/redirect') return res.writeHead(302, { location: '/login' }).end();
  if (req.url === '/page') writeFileSync('visited', 'yes');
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
  await writeFile(path.join(root, "wait.suite.json"), JSON.stringify({
    target: origin + "/page", steps: [{ expect: { element_text: { selector: "p", equals: "Ready" } }, within_ms: 10000 }],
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

test("cancellation during a pending assertion closes the app and the exact browser session", async t => {
  const { root, origin, child, done } = await fixture(t);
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
  child.kill("SIGTERM");
  const result = await done;
  assert.equal(result.code, 143, result.output);
  const receipt = JSON.parse(await readFile(path.join(scratch, "result.json"), "utf8"));
  assert.equal(receipt.ok, false);
  assert.equal(receipt.cleanup.ok, true);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await assert.rejects(fetch(origin), err => err.cause?.code === "ECONNREFUSED");
});
