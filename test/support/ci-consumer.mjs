// This file is copied to a disposable application. Resolve everything from
// its installed package, including the fixture used by the project script.
import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import path from "node:path";
import { startOrderFixture } from "./node_modules/browsey/skills/browsey/examples/order-status/server.mjs";

const read = async file => JSON.parse(await readFile(file, "utf8"));
if (process.argv[2] === "start") {
  const fixture = await startOrderFixture({ port: Number(process.env.PORT), broken: process.env.BROKEN === "1" });
  assert.equal(fixture.url, process.env.APP_URL + "/");
} else {
  const healthy = await read(process.env.HEALTHY);
  assert.equal(healthy.ok, true);
  assert.deepEqual(healthy.summary, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(healthy.suites.map(row => row.file), ["cancel.suite.json", "order.suite.json"]);
  // A directory wraps the individual receipts. Keep the installed skill's
  // field paths exercised against both shapes in this consumer.
  assert.equal(Object.hasOwn(healthy, "outcome_declared"), false);
  assert.ok(healthy.suites.every(s => s.ok === true && s.outcome_declared === true));
  assert.equal(process.env.REJECTED_OUTCOME, "failure");
  const broken = await read(process.env.REJECTED);
  // Both verdicts must come from the same suite, even though the app changed.
  const orderHash = createHash("sha256").update(await readFile("verify/order.suite.json")).digest("hex");
  assert.equal(healthy.suites[1].suite_sha256, orderHash);
  assert.equal(broken.suite_sha256, orderHash);
  assert.equal(broken.ok, false);
  assert.equal(broken.outcome_declared, true);
  assert.equal(broken.cleanup.ok && broken.coverage.complete, true);
  const step = broken.steps[2];
  assert.equal(step.execution, "completed");
  assert.equal(step.phase, "assertion");
  assert.equal(step.failed_checks.find(c => c.kind === "element_text").observed, "Pending");
  const folder = path.dirname(process.env.REJECTED);
  const details = await read(path.join(folder, step.details));
  assert.equal(details.action.proof.passed, true);
  const events = await read(path.join(folder, broken.observation));
  const writes = events.requests.filter(request => request.method === "POST");
  assert.deepEqual(writes.map(request => request.status), [503]);
  assert.ok(events.console.length > 0);
  await access(path.join(folder, step.screenshot));
  for (const file of await readdir(folder)) {
    assert.match(file, /^(report\.json|evd_\w+\.verification-[a-z]+\.(json|png))$/);
    if (file.endsWith(".json")) assert.doesNotMatch(await readFile(path.join(folder, file), "utf8"), /body-canary-42/);
  }
  // The same port was used in both runs. Confirm that even the failed run
  // released it, without relying on runner VM destruction.
  const port = 3107;
  const outcome = await new Promise(resolve => {
    const socket = createConnection(port, "127.0.0.1", () => { socket.destroy(); resolve("open"); });
    socket.once("error", error => resolve(error.code));
  });
  assert.equal(outcome, "ECONNREFUSED");
  console.log("Installed action verified both suites, rejected the single 503 write and released the app port.");
}
