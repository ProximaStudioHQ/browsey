import assert from "node:assert/strict";
import { runAcceptance } from "./acceptance.mjs";
import { createPool } from "./pool.mjs";

const result = await runAcceptance(createPool, { probeWrite: true, evidenceDisabled: true });
const reasons = result.cases.filter(row => !row.ok).map(row => row.reason);
assert.ok(reasons.includes("cancelled"));
assert.ok(reasons.includes("timeout"));
assert.ok(reasons.includes("rate_limited"));
assert.ok(reasons.includes("backoff"));
assert.equal(result.cases.length, 27);
console.log(JSON.stringify(result));
