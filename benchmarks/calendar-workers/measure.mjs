// Local comparison of fresh CLI sessions, guarded serial reuse and parallel reuse.
import { execFile } from "node:child_process";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { startCalendar, uniqueJobs, check } from "./calendar.mjs";
import { inspectReads } from "./acceptance.mjs";
import { createPool } from "./pool.mjs";
import { createPage, interpret } from "./page.mjs";

const exec = promisify(execFile);
const binary = fileURLToPath(new URL("../../bin/browsey", import.meta.url));
const home = await mkdtemp("/tmp/br-cal-");
const log = home + "/browsers";
const chrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH;
if (!chrome?.startsWith("/")) throw Error("Set AGENT_BROWSER_EXECUTABLE_PATH to an absolute path to Chrome.");
// Only browser PIDs spawned by this comparison (and their children) contribute RSS.
await writeFile(log, "");
await writeFile(home + "/chrome", '#!/bin/sh\necho $$ >> "' + log + '"\nexec ' + "'" + chrome.replaceAll("'", "'\\''") + "'" + ' "$@"\n', { mode: 0o700 });
Object.assign(process.env, { BROWSEY_HOME: home, BROWSEY_ARTIFACT_ROOT: home, AGENT_BROWSER_EXECUTABLE_PATH: home + "/chrome" });

async function rss() {
  const roots = new Set((await readFile(log, "utf8")).trim().split(/\s+/).filter(Boolean).map(Number));
  if (!roots.size) return 0;
  const { stdout } = await exec("ps", ["-ax", "-o", "pid=,ppid=,rss="], {maxBuffer: 4e6});
  const rows = stdout.trim().split("\n").map(row => row.trim().split(/\s+/).map(Number));
  for (let size = -1; size !== roots.size;) {
    size = roots.size;
    for (const [pid, parent] of rows) if (roots.has(parent)) roots.add(pid);
  }
  return rows.reduce((sum, [pid, , kb]) => sum + (roots.has(pid) ? kb || 0 : 0), 0);
}
async function cli(...args) {
  const { stdout } = await exec(binary, [...args, "--json"], { timeout: 30000, maxBuffer: 2e6 });
  const result = JSON.parse(stdout);
  if (!result.ok) throw Error(result.label);
  return result;
}
async function cold(fixture, input) {
  const url = fixture.url(input);
  const session = await cli("session", "start", "--input", JSON.stringify({
    url, profile_writeback: false, network_policy: {mode:"protocol_read_only_v1", allowed_hosts:["127.0.0.1"], allow_private_networks:true},
  }));
  try {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const {page_map: map} = await cli("page", session.session_id);
      if (map.truncated || map.url !== url) throw Error("Incomplete page");
      const names = map.elements.filter(e => e.role === "link").map(e => e.label);
      if (names.at(-1)?.startsWith("Complete ")) return interpret(input, names);
      await pause(100);
    }
    throw Error("No final observation");
  } finally { await cli("session", "stop", session.session_id); }
}
async function measure(mode, inputs) {
  const fixture = await startCalendar();
  const globalLimit = mode === "parallel" ? 2 : 1;
  const pool = ["cli", "fresh"].includes(mode) ? null : createPool({ origin: fixture.origin, globalLimit, perSiteLimit: 1 });
  let peak = 0, samples = 0, running = true;
  let sampleError;
  const watch = (async () => {
    while (running) {
      peak = Math.max(peak, await rss());
      samples++;
      await pause(200);
    }
  })().catch(error => { sampleError = error; });
  const start = performance.now();
  let last;
  const finished = [];
  async function read(input) {
    const since = Date.now();
    let output;
    if (mode === "fresh") {
      const worker = createPage(fixture.origin);
      try { output = await worker.read(input, AbortSignal.timeout(20000)); }
      finally { await worker.close(); }
    } else output = pool ? await pool.run(input, {timeoutMs:90000}) : await cold(fixture, input);
    check(input, output, { since });
    finished.push({ ...input, completed_ms: Math.round(performance.now()-start) });
  }
  try {
    if (pool) await Promise.all(inputs.map(read));
    else for (const input of inputs) await read(input);
  } finally {
    try { await pool?.close(); }
    finally { last = performance.now(); running = false; await fixture.close(); await watch; }
  }
  if (sampleError) throw sampleError;
  const elapsed = last - start;
  const bounds = inspectReads(fixture.events, { globalLimit, perSiteLimit:1 });
  if (bounds.requests !== inputs.length || !peak) throw Error("Missing read or memory sample");
  const times = finished.map(r => r.completed_ms).sort((a,b) => a-b);
  console.log(JSON.stringify({mode,...bounds, observations:finished.length, wrong:0, elapsed_ms:Math.round(elapsed),
    jobs_per_minute:+(finished.length*60000/elapsed).toFixed(1),
    median_completion_ms:times[Math.floor(times.length/2)], p95_completion_ms:times[Math.ceil(times.length*.95)-1],
    peak_browser_rss_mib:Math.round(peak/1024), samples, finished}));
}

const order = process.argv.slice(2);
try {
  for (const mode of order.length ? order : ["cli", "fresh", "serial", "parallel"]) {
    await writeFile(log, "");
    if (!["cli","fresh","serial","parallel"].includes(mode)) throw Error("Unknown mode");
    await measure(mode, uniqueJobs);
  }
} finally {
  // The cold CLI persists a daemon. Confirm ownership over the private socket.
  const { requestRuntime, runtimePaths } = await import("../../src/cli/runtime-transport.mjs");
  const paths = runtimePaths("local");
  const owner = await readFile(paths.pid_path,"utf8").then(JSON.parse, () => null);
  if (owner) {
    const health = await requestRuntime({ socket_path: paths.socket_path, path: "/health", method:"GET" });
    if (!owner.owner_token || owner.owner_token !== health.owner_token || health.active_session_count !== 0 || health.active_operation_count !== 0)
      throw Error("Fixture runtime ownership or idle state unconfirmed");
    const {stdout} = await exec("ps", ["-p", String(owner.pid), "-o", "command="]);
    if (!stdout.includes(home + "/run") || !stdout.includes("/runtime-daemon.mjs") || !stdout.includes("--owner-token " + owner.owner_token)) throw Error("Unrecognized runtime process");
    process.kill(owner.pid, "SIGTERM");
  }
}
