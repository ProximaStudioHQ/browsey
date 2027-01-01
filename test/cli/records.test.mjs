import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import fs, { access, lstat, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createBrowsey } from "../../src/browsey.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";
import { createFileArtifactStore, readLocalScreenshot } from "../../src/core/artifacts.mjs";
import { writeEvidenceArtifact, sanitizePublicEvidenceOutput } from "../../src/core/evidence.mjs";
import { localStore, prune } from "../../src/cli/records.mjs";
import { runRuntimeCli } from "../../src/cli/runtime.mjs";
import { runInspectCli } from "../../src/cli/inspect.mjs";
import { runVerifyCli } from "../../src/cli/verify.mjs";
import { bindTestObservation } from "../support/verify-observation.mjs";
import { PAGE_INSTRUMENTATION } from "../../src/providers/page-instrumentation.mjs";

const override = process.env.BROWSEY_ARTIFACT_ROOT;
delete process.env.BROWSEY_ARTIFACT_ROOT;
test.after(() => { if (override !== undefined) process.env.BROWSEY_ARTIFACT_ROOT = override; });

const day = 86400000;
const past = Date.now() - 20 * day;
const missing = file => assert.rejects(access(file), { code: "ENOENT" });
const shot = (id, trace = id) => ({
  trace_id: "trc_" + trace, session_id: "bsn_demo", evidence_id: "evd_" + id,
  name: "screenshot", kind: "screenshot", data: Buffer.from("sample"), content_type: "image/png",
});

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "browsey-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "recordings.json");
  const dir = join(root, "recordings");
  await writeFile(config, JSON.stringify({ enabled: true, ...options }));
  const list = join(dir, new Date(past).toISOString().slice(0, 10) + ".jsonl");
  const store = await localStore(root, { now: () => past, auto: false });
  const cli = (...args) => promisify(execFile)("./bin/browsey", ["--home", root, "records", ...args],
    { env: { ...process.env, BROWSEY_ARTIFACT_ROOT: "" } });
  return { root, config, dir, store, list, cli };
}

test("age, dry-run, and two cleaners only affect registered records alongside an older store", async t => {
  const { root, store, cli } = await fixture(t);
  const old = createFileArtifactStore({ root });
  const legacy = await old.writeEvidenceArtifact(shot("legacy", "shared"));
  const current = await store.writeEvidenceArtifact(shot("current", "shared"));
  assert.equal((await old.readEvidenceArtifact("evd_current")).data.toString(), "sample");
  const trace = await store.writeTraceEvent("trc_shared", { type: "command.end", session_id: "bsn_demo" });
  assert.match((await cli("prune", "--dry-run")).stdout, /3 files/);
  await access(current.path);
  await Promise.all([cli("prune"), cli("prune")]);
  await missing(current.path);
  await missing(trace.path);
  await missing(join(root, "evidence/.index/evd_current.json"));
  await access(legacy.path);
  assert.equal((await old.readEvidenceArtifact("evd_legacy")).data.toString(), "sample");
});

test("a new device number after remount is safe only when the root and file move together", async t => {
  const { root, store, dir } = await fixture(t);
  const trace = await store.writeTraceEvent("trc_remount", { type: "command.end" });
  const original = fs.lstat;
  let remounted = false;
  const mock = t.mock.method(fs, "lstat", async (path, options) => {
    const info = await original(path, options);
    if (options?.bigint && (remounted || path === trace.path)) info.dev += 1n;
    return info;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(await prune(root, true), { removed: 0, skipped: 1 });
  remounted = true;
  assert.deepEqual(await prune(root), { removed: 1, skipped: 0 });
  await missing(trace.path);
  await missing(join(dir, ".signing"));
});

test("a live PID protects a fresh lock but cannot hold an abandoned lock forever", async t => {
  const { dir, store, cli } = await fixture(t);
  const trace = await store.writeTraceEvent("trc_locked", { type: "command.end" });
  const lock = join(dir, ".lock");
  await writeFile(lock, JSON.stringify({ owner: process.pid + "-old" }));
  await cli("prune");
  await access(trace.path);
  await utimes(lock, new Date(past), new Date(past));
  await cli("prune");
  await missing(trace.path);
});

test("overdue sweeps warn only with managed days, including before the first completion", async t => {
  const { dir, store, cli, root } = await fixture(t);
  const last = join(dir, ".last");
  await writeFile(last, "");
  await utimes(last, new Date(past), new Date(past));
  assert.equal((await cli("prune", "--dry-run")).stderr, "");
  await store.writeEvidenceArtifact(shot("late"));
  assert.match((await cli("prune", "--dry-run")).stderr, /cleanup.*two days/i);
  await unlink(last);
  assert.match((await cli("keep", "evd_late", "--out", join(root, "copy.png"))).stderr, /cleanup.*two days/i);
  await writeFile(last, "");
  assert.equal((await cli("prune", "--dry-run")).stderr, "");
});

test("editing list paths, IDs or dates never authorizes deletion", async t => {
  const { root, store, list, dir } = await fixture(t);
  const other = await createFileArtifactStore({ root }).writeEvidenceArtifact(shot("other", "shared"));
  const mine = await store.writeEvidenceArtifact(shot("owned", "shared"));
  const text = await readFile(list, "utf8");
  assert.match(text, /evd_owned/);
  await writeFile(list, ["evd_other", "../evd_other", other.path].map(x => text.replaceAll("evd_owned", x)).join("") + "{");
  await writeFile(join(dir, "2001-01-01.jsonl"), text);
  await prune(root);
  for (const entry of [mine, other]) await access(entry.path);
  await access(list);
});

test("neither an unrecognized list nor a symlink to the real list can be pruned", async t => {
  const { root, store, list } = await fixture(t);
  const shotRef = await store.writeEvidenceArtifact(shot("linked"));
  await rename(list, list + ".bak");
  await symlink(list + ".bak", list);
  await prune(root);
  await access(list);
  await access(shotRef.path);
});

test("a background sweep expires old registrations and leaves the current day available", async t => {
  const { root, store, dir } = await fixture(t);
  const old = await store.writeEvidenceArtifact(shot("past"));
  const current = await (await localStore(root)).writeEvidenceArtifact(shot("today"));
  for (let i = 0; i < 200 && !(await readdir(dir)).includes(".last"); i++) await delay(25);
  await access(join(dir, ".last"));
  await missing(old.path);
  await access(current.path);
});

test("replaced files, symlinks and linked directories are outside cleanup", async t => {
  const { root, store, cli } = await fixture(t);
  const entries = await Promise.all(["one", "two", "three", "four"].map(id => store.writeEvidenceArtifact(shot(id))));
  await writeFile(entries[0].path, "edited");
  await unlink(entries[1].path);
  await symlink(entries[0].path, entries[1].path);
  const parent = dirname(entries[2].path);
  await rename(parent, join(root, "outside"));
  await symlink(join(root, "outside"), parent);
  await rename(entries[3].path, entries[3].path + ".saved");
  await writeFile(entries[3].path, "sample");
  const missingTrace = await store.writeTraceEvent("trc_missing", { type: "command.end" });
  await unlink(missingTrace.path);
  for (const args of [["--dry-run"], []]) assert.match((await cli("prune", ...args)).stdout, /4 .*skipped/);
  for (const entry of entries) await access(entry.path);
});

test("pressure removes oldest days first and never enters the protected window", async t => {
  const { root, store } = await fixture(t, { max_gb: 0.000001, keep_free_gb: 0 });
  const older = await store.writeEvidenceArtifact(shot("ancient"));
  const previous = await (await localStore(root, { now: () => Date.now() - 5 * day, auto: false })).writeEvidenceArtifact(shot("old"));
  const young = await (await localStore(root, { now: () => Date.now() - day, auto: false })).writeEvidenceArtifact(shot("new"));
  await prune(root);
  await missing(older.path);
  await missing(previous.path);
  await access(young.path);
});

test("the size limit stops after enough days and the free-space limit respects minimum_days", async t => {
  const { root, config } = await fixture(t);
  const traces = [];
  for (const age of [9, 6, 2]) {
    const store = await localStore(root, { now: () => Date.now() - age * day, auto: false });
    traces.push((await store.writeTraceEvent("trc_" + age, { type: "command.end" })).path);
  }
  const bytes = (await lstat(traces[0])).blocks * 512;
  await writeFile(config, JSON.stringify({ enabled: true, max_gb: 2.5 * bytes / 1e9, keep_free_gb: 0 }));
  assert.deepEqual(await prune(root), { removed: 1, skipped: 0 });
  await missing(traces[0]);
  await access(traces[1]);
  await writeFile(config, JSON.stringify({ enabled: true, keep_free_gb: 1e9 }));
  const warn = t.mock.method(console, "warn", () => {});
  assert.deepEqual(await prune(root), { removed: 1, skipped: 0 });
  assert.equal(warn.mock.callCount(), 1);
  await missing(traces[1]);
  await access(traces[2]);
});

test("an interrupted cleanup resumes from the same list", async t => {
  const { root, store, list, cli } = await fixture(t);
  const files = [];
  for (let i = 0; i < 160; i++) files.push((await store.writeTraceEvent("trc_" + i, { type: "command.end" })).path);
  const worker = spawn(process.execPath, ["src/cli/records.mjs", "prune"],
    { env: { ...process.env, BROWSEY_HOME: root, BROWSEY_ARTIFACT_ROOT: "" } });
  const closed = once(worker, "close");
  while (worker.exitCode === null && await access(files[0]).then(() => true, () => false)) await delay(1);
  worker.kill("SIGKILL");
  const [, signal] = await closed;
  assert.equal(signal, "SIGKILL");
  await missing(files[0]);
  await access(list);
  await access(files.at(-1));
  await cli("prune");
  await missing(files.at(-1));
  await missing(list);
});

test("keep exports an image, a trace with evidence, or the session independently of expiration", async t => {
  const { root, store, cli } = await fixture(t);
  await store.writeEvidenceArtifact(shot("one"));
  const tomorrow = await localStore(root, { now: () => past + day, auto: false });
  await tomorrow.writeEvidenceArtifact(shot("two"));
  await store.writeTraceEvent("trc_one", { type: "command.end", session_id: "bsn_demo" });
  const out = join(root, "permanent.png");
  await cli("keep", "evd_one", "--out", out);
  await assert.rejects(cli("keep", "evd_two", "--out", out));
  for (const id of ["trc_one", "bsn_demo"]) await cli("keep", id, "--out", join(root, id));
  await cli("prune");
  assert.equal(await readFile(out, "utf8"), "sample");
  for (const id of ["trc_one", "bsn_demo"]) {
    await access(join(root, id, "traces/trc_one.jsonl"));
    const archive = createFileArtifactStore({ root: join(root, id) });
    assert.ok(await archive.readEvidenceArtifact("evd_one"));
    assert.equal(Boolean(await archive.readEvidenceArtifact("evd_two")), id === "bsn_demo");
  }
  await assert.rejects(cli("keep", "evd_one", "--out", out + ".new"), /no managed recording/i);
  const unmanaged = await createFileArtifactStore({ root }).writeEvidenceArtifact(shot("unmanaged"));
  await assert.rejects(cli("keep", "evd_unmanaged", "--out", out + ".new"), /original path/i);
  await access(unmanaged.path);
});

test("disabling management stops pruning and leaves previously managed images exportable", async t => {
  const { root, config, store, cli } = await fixture(t);
  const ref = await store.writeEvidenceArtifact(shot("retained"));
  await writeFile(config, '{"enabled":false}');
  await cli("prune");
  await access(ref.path);
  await cli("keep", "evd_retained", "--out", join(root, "retained.png"));
  await writeFile(config, "{");
  assert.match((await cli("prune")).stderr, /recordings\.json/);
  await access(ref.path);
  await unlink(config);
  await cli("prune");
  await access(ref.path);
});

test("merged output stays one JSON document with recording warnings only when needed", async t => {
  const { root, dir, config } = await fixture(t);
  const previous = process.env.BROWSEY_HOME;
  process.env.BROWSEY_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSEY_HOME;
    else process.env.BROWSEY_HOME = previous;
  });
  const target = "https://example.test/";
  const file = join(root, "sample.suite.json");
  const suite = JSON.stringify({ target, steps: [{ expect: { url_contains: "example.test" } }] });
  await writeFile(file, suite);
  await writeFile(join(root, "second.suite.json"), suite);
  const start = { ok: true, operation: "start_session", session_id: "bsn_demo", current_url: target };
  const createClient = () => ({
    async start_session(_, context) {
      if (context[PAGE_INSTRUMENTATION]) bindTestObservation(context);
      return start;
    },
    async page_map() { return { ok: true, page_map: { url: target, elements: [] } }; },
    async stop_session() { return { ok: true }; },
  });
  let output;
  const merged = text => { output += text; };
  t.mock.method(console, "warn", merged);
  const deps = { createClient, stdout: merged, stderr: merged,
    ensureRuntime: async () => ({ socket_path: "/run/demo.sock" }),
    requestRuntime: async () => start, writeSessionRoute: async () => {} };
  for (const [mode, pattern] of [["normal", null], ["pressure", /storage limit/i], ["broken", /recordings\.json/]]) {
    await writeFile(join(dir, ".last"), mode === "pressure" ? "!" : "");
    if (mode === "broken") await writeFile(config, "{");
    for (const [run, args] of [
      [runRuntimeCli, ["session", "start", target, "--json"]],
      [runInspectCli, [target, "--settle", "0", "--json"]],
      [runVerifyCli, [file, "--json"]], [runVerifyCli, [file, "--brief"]], [runVerifyCli, [root, "--brief"]],
    ]) {
      output = "";
      assert.equal(await run(args, deps), 0, output);
      const result = JSON.parse(output);
      assert.equal(result.ok, true);
      if (!pattern) assert.equal(Object.hasOwn(result, "recording_warnings"), false);
      else {
        assert.equal(result.recording_warnings.length, 1);
        assert.match(result.recording_warnings[0], pattern);
      }
    }
  }
  const fail = async () => { throw new Error("Cannot start browser"); };
  await writeFile(file, JSON.stringify({ target, steps: [{ expect: { url_contains: "missing" } }] }));
  for (const [run, args, overrides] of [
    [runRuntimeCli, ["session", "start", "--json"], { ensureRuntime: fail }],
    [runInspectCli, [target, "--json"], { createClient: () => ({ start_session: fail }) }],
    [runVerifyCli, [file, "--brief"], {}],
  ]) {
    output = "";
    assert.equal(await run(args, { ...deps, ...overrides }), 1, output);
    const result = JSON.parse(output);
    assert.equal(result.ok, false);
    assert.match(result.recording_warnings[0], /recordings\.json/);
  }
});

test("disabled, missing and invalid settings leave the file store alone and invalid settings warn", async t => {
  const root = await mkdtemp(join(tmpdir(), "browsey-off-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warn = t.mock.method(console, "warn", () => {});
  for (const [i, settings] of [null, '{"enabled":false}', "{", '{"enabled":true,"minimum_days":-1}'].entries()) {
    if (settings) await writeFile(join(root, "recordings.json"), settings);
    const store = await localStore(root);
    const input = shot("off" + i);
    const ref = await writeEvidenceArtifact({ artifact_store: store }, input);
    const event = { type: "command.end", session_id: input.session_id };
    const trace = await store.writeTraceEvent(input.trace_id, event);
    const paths = [trace.path, ref.ref.path, join(root, "evidence/.index", input.evidence_id + ".json")];
    const snapshot = () => Promise.all(paths.map(path => readFile(path)));
    const before = await snapshot();
    await Promise.all(paths.map(path => unlink(path)));
    const original = createFileArtifactStore({ root });
    assert.deepEqual(await writeEvidenceArtifact({ artifact_store: original }, input), ref);
    assert.deepEqual(await original.writeTraceEvent(input.trace_id, event), trace);
    assert.deepEqual(await snapshot(), before);
    assert.equal(Object.hasOwn(ref, "expires_by"), false);
    assert.equal((await readFile(ref.ref.path)).toString(), "sample");
    assert.ok(!(await readdir(root)).includes("recordings"));
  }
  assert.equal(warn.mock.callCount(), 2);
  for (const call of warn.mock.calls) assert.match(call.arguments.join(" "), /recordings\.json/);
});

test("local screenshot metadata survives public redaction and local lookup", async t => {
  const { root, store } = await fixture(t);
  const old = process.env.BROWSEY_ARTIFACT_ROOT;
  process.env.BROWSEY_ARTIFACT_ROOT = root;
  t.after(() => { if (old === undefined) delete process.env.BROWSEY_ARTIFACT_ROOT; else process.env.BROWSEY_ARTIFACT_ROOT = old; });
  const screenshot = await writeEvidenceArtifact({ artifact_store: store }, shot("image"));
  const ref = sanitizePublicEvidenceOutput({ evidence: { screenshot } }).evidence.screenshot;
  assert.equal(ref.expires_by, new Date((Math.floor(past / day) + 15) * day).toISOString());
  assert.equal((await readLocalScreenshot(ref)).path, screenshot.ref.path);
});

test("the provider boundary preserves the local screenshot retention date", async t => {
  const { store } = await fixture(t);
  const runShell = async code => ({
    stdout: code.includes("base64") ? Buffer.from("sample").toString("base64") : "",
    exit_code: 0, stderr: "", killed: false,
  });
  const client = createBrowsey({ adapter: createLocalAdapter({ runShell }) });
  const context = { artifact_store: store };
  const { session_id } = await client.start_session({}, context);
  const receipt = await client.run_command({ session_id, command: ["screenshot"] }, context);
  assert.equal(receipt.evidence.screenshot.expires_by, new Date((Math.floor(past / day) + 15) * day).toISOString());
  await client.stop_session({ session_id }, context);
});

test("failed verification keeps its masked image and both event channels after successful dispatch", async t => {
  const { store, root } = await fixture(t);
  const { runAdhoc } = await import("../../src/verify/adhoc.mjs");
  const { emptyWindow } = await import("../support/verify-observation.mjs");
  const report = emptyWindow();
  report.console.entries.push({ level: "error", text: "rejected" });
  report.network.entries.push({ method: "POST", url: "https://example.test/save", status: 503 });
  const client = {
    async start_session(_, context) {
      const observer = context[PAGE_INSTRUMENTATION];
      observer.bind({ mark: () => 1, snapshot: () => report });
      Object.defineProperty(observer, "page", { value: {
        evaluate: async () => 64, locator: () => "private",
        screenshot: async ({ mask }) => Buffer.from(mask.includes("private") ? "masked" : "raw"),
      } });
      return { ok: true, session_id: "bsn_demo" };
    },
    async run_command() { return { ok: true }; },
    async page_map() { return { ok: true, page_map: { url: "https://example.test/failed", elements: [] } }; },
    async stop_session() { return { ok: true }; },
  };
  const target = "https://example.test/";
  const result = await runAdhoc({ target, steps: [{ open: target, expect: { url_contains: "/success" } }] },
    { client, context: { artifact_store: store } });
  assert.equal(result.steps[0].failure.phase, "assertion");
  const { screenshot, details } = result.steps[0].failure;
  assert.ok(screenshot.expires_by);
  const saved = createFileArtifactStore({ root });
  const read = async ref => (await saved.readEvidenceArtifact(ref.evidence_id)).data.toString();
  assert.equal(await read(screenshot), "masked");
  const diagnostic = JSON.parse(await read(details));
  assert.equal(diagnostic.console.entries[0].text, "rejected");
  assert.equal(diagnostic.network.entries[0].status, 503);
  assert.equal(JSON.parse(await read(result.observation)).requests[0].status, 503);
});
