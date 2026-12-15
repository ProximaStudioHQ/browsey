import assert from "node:assert/strict";

export function checkResults({ cases, backoffMs }) {
  const reasons = cases.filter(row => !row.ok).map(row => row.reason);
  for (const reason of ["cancelled", "timeout", "rate_limited", "policy_violation"]) {
    assert.ok(reasons.includes(reason), "Missing expected outcome: " + reason);
  }

  // Retry-After is one second. Cleanup may consume the entire interval.
  // Count elapsed time at the server and require exactly one successful retry.
  assert.ok(backoffMs >= 995, "The retry reached the calendar too early");
  const retries = cases.filter(row => row.input.site === "birch" && row.input.date === "2027-01-01");
  assert.ok(retries.length === 1 || retries.length === 2);
  if (retries.length === 2) {
    assert.equal(retries[0].ok, false);
    assert.equal(retries[0].reason, "backoff");
  }
  assert.equal(retries.at(-1).ok, true);
  assert.equal(cases.length - retries.length, 25);
}
