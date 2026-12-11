// Compare two *reviewed fixture* matrices. A missing state or incomplete
// observation is a failure, even if every reported control matches.
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

async function readMatrix(file) {
  const lines = (await readFile(file, "utf8")).trim().split("\n");
  const states = new Map();
  for (const line of lines) {
    const row = JSON.parse(line);
    if (!row.key || states.has(row.key) || !row.ok || !row.suite_ok || !row.coverage || !row.cleanup
      || !Array.isArray(row.controls)) throw new Error("Invalid or incomplete state in " + file);
    states.set(row.key, row.controls);
  }
  return states;
}

const baseline = await readMatrix(process.argv[2]);
const candidate = await readMatrix(process.argv[3]);
for (const key of new Set([...baseline.keys(), ...candidate.keys()])) {
  const expected = baseline.get(key) ?? null;
  const observed = candidate.get(key) ?? null;
  if (isDeepStrictEqual(expected, observed)) continue;
  console.error(JSON.stringify({ key, expected, observed }));
  process.exitCode = 1;
}
