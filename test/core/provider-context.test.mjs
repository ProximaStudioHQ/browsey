import assert from "node:assert/strict";
import test from "node:test";

import {
  createOperationRuntimeContext,
  createProviderContext,
  createSessionLeaseRuntimeContext,
  createStartRuntimeContext,
  createStopRuntimeContext,
  getOperationRuntimeContext,
  getProviderContext,
  getSessionLeaseRuntimeContext,
  getStartRuntimeContext,
  getStopRuntimeContext,
} from "../../src/core/provider-context.mjs";

test("provider context ignores ordinary caller identity and does not mutate input", () => {
  const caller = { provider: "hostile", trace: false };
  const context = createProviderContext(caller, "  steel  ");

  assert.notEqual(context, caller);
  assert.equal(context.provider, "hostile");
  assert.equal(getProviderContext(caller), null);
  assert.equal(getProviderContext(context), "steel");
});

test("start and stop runtime records are frozen and preserve valid siblings", () => {
  const controller = new AbortController();
  const withProvider = createProviderContext({}, "local");
  const withOperation = createOperationRuntimeContext(withProvider, {
    signal: controller.signal,
  });
  const withLease = createSessionLeaseRuntimeContext(withOperation, {
    idle_ms: 10_000,
    hard_ms: 20_000,
  });
  const withStart = createStartRuntimeContext(withLease, { session_id: "bsn_expected" });
  const complete = createStopRuntimeContext(withStart, {
    signal: controller.signal,
    deadline_at: 1234,
  });

  assert.equal(getProviderContext(complete), "local");
  assert.deepEqual(getOperationRuntimeContext(complete), { signal: controller.signal });
  assert.deepEqual(getSessionLeaseRuntimeContext(complete), {
    idle_ms: 10_000,
    hard_ms: 20_000,
  });
  assert.deepEqual(getStartRuntimeContext(complete), { session_id: "bsn_expected" });
  assert.deepEqual(getStopRuntimeContext(complete), {
    signal: controller.signal,
    deadline_at: 1234,
  });
  assert.equal(Object.isFrozen(getStartRuntimeContext(complete)), true);
  assert.equal(Object.isFrozen(getStopRuntimeContext(complete)), true);
  assert.equal(Object.isFrozen(getOperationRuntimeContext(complete)), true);
  assert.equal(Object.isFrozen(getSessionLeaseRuntimeContext(complete)), true);

  const rebound = createProviderContext(complete, "steel");
  assert.equal(getProviderContext(rebound), "steel");
  assert.equal(getOperationRuntimeContext(rebound).signal, controller.signal);
  assert.equal(getSessionLeaseRuntimeContext(rebound).idle_ms, 10_000);
  assert.equal(getStartRuntimeContext(rebound).session_id, "bsn_expected");
  assert.equal(getStopRuntimeContext(rebound).signal, controller.signal);
});

test("ordinary start and stop properties cannot impersonate internal runtime records", () => {
  const hostile = {
    session_id: "provider_raw_123",
    signal: { aborted: true },
    deadline_at: 0,
    lease: { idle_ms: 10_000, hard_ms: 20_000 },
  };

  assert.equal(getStartRuntimeContext(hostile), null);
  assert.equal(getSessionLeaseRuntimeContext(hostile), null);
  assert.equal(getStopRuntimeContext(hostile), null);
  assert.equal(getOperationRuntimeContext(hostile), null);
});

test("context creators reject malformed internal records", () => {
  const controller = new AbortController();

  assert.throws(() => createProviderContext({}, " "), TypeError);
  assert.throws(
    () => createSessionLeaseRuntimeContext({}, { idle_ms: 0, hard_ms: 1 }),
    TypeError,
  );
  assert.throws(
    () => createSessionLeaseRuntimeContext({}, { idle_ms: 1, hard_ms: Infinity }),
    TypeError,
  );
  assert.throws(() => createStartRuntimeContext({}, { session_id: "" }), TypeError);
  assert.throws(() => createOperationRuntimeContext({}, { signal: {} }), TypeError);
  assert.throws(
    () => createStopRuntimeContext({}, { signal: controller.signal, deadline_at: Infinity }),
    TypeError,
  );
  assert.throws(
    () => createStopRuntimeContext({}, { signal: {}, deadline_at: 1 }),
    TypeError,
  );
});
