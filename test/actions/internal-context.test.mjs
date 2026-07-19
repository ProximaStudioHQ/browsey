import assert from "node:assert/strict";
import test from "node:test";

import {
  createInternalActionContext,
  getInternalActionContext,
  scrubInternalActionValue,
} from "../../src/actions/internal-context.mjs";

test("internal action context is symbol-keyed and preserves public context", () => {
  const context = createInternalActionContext(
    { trace_id: "trc_1" },
    { mode: "dispatch", sensitive_values: ["private-value"] },
  );

  assert.equal(context.trace_id, "trc_1");
  assert.deepEqual(Object.keys(context), ["trace_id"]);
  assert.deepEqual(getInternalActionContext(context), {
    mode: "dispatch",
    suppress_raw_evidence: true,
    sensitive_values: ["private-value"],
  });
});

test("scrubs known transaction values recursively without mutating input", () => {
  const input = {
    stderr: "provider echoed private-value",
    nested: ["private-value", { safe: "visible" }],
  };
  const context = createInternalActionContext({}, {
    mode: "observation",
    sensitive_values: ["private-value", "", null],
  });
  const scrubbed = scrubInternalActionValue(input, context);

  assert.deepEqual(scrubbed, {
    stderr: "provider echoed [redacted-action-value]",
    nested: ["[redacted-action-value]", { safe: "visible" }],
  });
  assert.equal(input.stderr, "provider echoed private-value");
});
