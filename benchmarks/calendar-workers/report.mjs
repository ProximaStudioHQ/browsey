import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { uniqueJobs } from "./calendar.mjs";

const data = await readFile(process.argv[2] ?? new URL("./measurements.jsonl", import.meta.url), "utf8");
const batches = data.trim().split("\n").map(line => JSON.parse(line));
const modes = ["cli", "fresh", "serial", "parallel"];
const key = row => row.site + "/" + row.date;
const expected = uniqueJobs.map(key).sort();

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
}

assert.equal(batches.length, 16);
for (let round = 0; round < 4; round++) {
  const order = batches.slice(round * 4, round * 4 + 4).map(row => row.mode);
  assert.deepEqual(order, [...modes.slice(round), ...modes.slice(0, round)]);
}
for (const mode of modes) {
  const rows = batches.filter(row => row.mode === mode);
  for (const row of rows) {
    assert.equal(row.wrong, 0);
    assert.equal(row.observations, uniqueJobs.length);
    assert.equal(row.requests, uniqueJobs.length);
    assert.deepEqual(row.finished.map(key).sort(), expected);
    assert.ok(row.peak_browser_rss_mib > 0 && row.samples > 0);
    assert.ok(row.peak <= (mode === "parallel" ? 2 : 1));
  }
  const times = rows.flatMap(r => r.finished.map(v => v.completed_ms)).sort((a, b) => a - b);
  const seconds = ms => (ms / 1000).toFixed(2);
  console.log(JSON.stringify({
    mode, observations: times.length,
    batch: seconds(median(rows.map(r => r.elapsed_ms))),
    perMinute: median(rows.map(r => r.jobs_per_minute)).toFixed(1),
    median: seconds(median(times)),
    p95: seconds(times[Math.ceil(times.length * 0.95) - 1]),
    memoryMiB: Math.round(median(rows.map(r => r.peak_browser_rss_mib))),
  }));
}
