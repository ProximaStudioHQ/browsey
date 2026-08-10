import assert from "node:assert/strict";
import test from "node:test";

import { LABEL, LABELS } from "../../src/core/labels.mjs";
import { STATUSES, STATUS } from "../../src/core/statuses.mjs";

const NATIVE_CAPABILITY_KEYS = Object.freeze([
  "captcha_solving",
  "command",
  "page_map",
  "provider",
  "residential_proxy",
  "schema_version",
  "session_prompt",
  "sessionless_prompt",
  "start_options",
]);

const START_OPTION_KEYS = Object.freeze([
      "initial_url",
      "live_view",
      "network_policy",
      "profile_key",
  "storage_state",
  "viewport",
]);

export function registerProviderConformance(factory) {
  const prefix = `provider conformance: ${factory.provider}`;

  test(`${prefix} exposes the exact immutable native capability descriptor`, () => {
    const { adapter, client } = factory.createHarness();
    const native = adapter.capabilities();
    assert.deepEqual(Object.keys(native).sort(), NATIVE_CAPABILITY_KEYS);
    assert.deepEqual(Object.keys(native.start_options).sort(), START_OPTION_KEYS);
    assert.deepEqual(native, factory.native_capabilities);
    assert.equal(native.provider, factory.provider);
    assert.equal(native.schema_version, 1);
    assert.equal(native.session_prompt, false);
    assert.equal(native.sessionless_prompt, false);
    assert.ok(native.command === false || native.command === "raw_passthrough");
    assert.equal(typeof native.page_map, "boolean");
    assert.equal(typeof native.residential_proxy, "boolean");
    assert.equal(typeof native.captcha_solving, "boolean");
    assert.ok(Object.isFrozen(native));
    assert.ok(Object.isFrozen(native.start_options));

    const final = client.capabilities();
    assert.equal(final.provider, factory.provider);
    assert.deepEqual(
      Object.keys(final).sort(),
      [
        ...NATIVE_CAPABILITY_KEYS,
        "action_transaction",
        "batch_execution",
        "prompt_loop",
        "protocol_read_only",
      ].sort(),
    );
    assert.ok(Object.isFrozen(final));
    assert.ok(Object.isFrozen(final.action_transaction));
    assert.ok(Object.isFrozen(final.batch_execution));
    assert.ok(Object.isFrozen(final.protocol_read_only));
    assert.equal(final.prompt_loop, true);
    assert.deepEqual(final.action_transaction.actions, [
      "navigate",
      "click",
      "fill",
      "select",
      "check",
      "uncheck",
    ]);
    assert.deepEqual(
      final.batch_execution.click_strategies,
      factory.batch_click_strategies,
    );
  });

  test(`${prefix} labels invalid public input with configured identity before transport`, async () => {
    const harness = factory.createHarness();
    const before = harness.operationCalls("provider");
    const invalid = await harness.client.run_command(null, harness.context());

    assertReceipt(invalid, {
      operation: "run_command",
      provider: factory.provider,
      ok: false,
      label: LABEL.VALIDATION_FAILED,
    });
    assert.equal(harness.operationCalls("provider"), before);
  });

  test(`${prefix} runs the public start/command/map/stop lifecycle coherently`, async () => {
    const harness = factory.createHarness();
    const context = harness.context();
    const started = await harness.client.start_session(factory.valid_start_input, context);
    assertReceipt(started, {
      operation: "start_session",
      provider: factory.provider,
      ok: true,
    });
    assert.match(started.session_id, /^bsn_[a-z0-9]+$/);
    assert.equal(started.session.session_id, started.session_id);
    assert.equal(started.session.provider, factory.provider);
    assert.deepEqual(started.session.capabilities, harness.client.capabilities());

    const command = await harness.client.run_command(
      factory.command_input(started.session_id),
      harness.context(),
    );
    assertReceipt(command, {
      operation: "run_command",
      provider: factory.provider,
      session_id: started.session_id,
      ok: true,
    });

    const map = await harness.client.page_map(
      factory.page_map_input(started.session_id),
      harness.context(),
    );
    assertReceipt(map, {
      operation: "page_map",
      provider: factory.provider,
      session_id: started.session_id,
      ok: true,
    });
    assert.ok(map.page_map && typeof map.page_map === "object");

    const prompt = await harness.client.run_prompt(
      { session_id: started.session_id, goal: "prove the derived prompt loop", max_steps: 1 },
      {
        ...harness.context(),
        brain: async () => ({ action: "done", summary: "conformant" }),
      },
    );
    assertReceipt(prompt, {
      operation: "run_prompt",
      provider: factory.provider,
      session_id: started.session_id,
      ok: true,
    });

    const action = await harness.client.run_action(
      navigationAction(started.session_id),
      harness.context(),
    );
    assertReceipt(action, {
      operation: "run_action",
      provider: factory.provider,
      session_id: started.session_id,
      ok: true,
    });

    const stopped = await harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assertReceipt(stopped, {
      operation: "stop_session",
      provider: factory.provider,
      session_id: started.session_id,
      ok: true,
      status: STATUS.STOPPED,
    });

    const cleanupCalls = harness.operationCalls("cleanup");
    for (const sessionId of [started.session_id, "bsn_unknown"]) {
      const idempotent = await harness.client.stop_session(
        { session_id: sessionId, timeout_ms: 5_000 },
        harness.context(),
      );
      assertReceipt(idempotent, {
        operation: "stop_session",
        provider: factory.provider,
        session_id: sessionId,
        ok: true,
        status: STATUS.STOPPED,
      });
    }
    assert.equal(harness.operationCalls("cleanup"), cleanupCalls);

    const callsAfterStop = harness.operationCalls("provider");
    const expiredCommand = await harness.client.run_command(
      factory.command_input(started.session_id),
      harness.context(),
    );
    assertReceipt(expiredCommand, {
      operation: "run_command",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.SESSION_EXPIRED,
    });

    const expiredMap = await harness.client.page_map(
      factory.page_map_input(started.session_id),
      harness.context(),
    );
    assertReceipt(expiredMap, {
      operation: "page_map",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.SESSION_EXPIRED,
    });

    const expiredAction = await harness.client.run_action(
      navigationAction(started.session_id),
      harness.context(),
    );
    assertReceipt(expiredAction, {
      operation: "run_action",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.SESSION_EXPIRED,
    });

    const noBrain = await harness.client.run_prompt(
      { session_id: started.session_id, goal: "no brain precedence" },
      harness.context(),
    );
    assertReceipt(noBrain, {
      operation: "run_prompt",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.BRAIN_REQUIRED,
    });

    const expiredPromptChild = await harness.client.run_prompt(
      { session_id: started.session_id, goal: "expired child", max_steps: 1 },
      {
        ...harness.context(),
        brain: async () => ({ action: "done", summary: "must not run" }),
      },
    );
    assertReceipt(expiredPromptChild, {
      operation: "run_prompt",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.SESSION_EXPIRED,
    });

    const nativePrompt = await harness.adapter.run_prompt(
      { session_id: started.session_id, goal: "native precedence" },
      harness.context(),
    );
    assertDirectReceipt(nativePrompt, "run_prompt", factory.provider);
    assert.equal(nativePrompt.label, LABEL.UNSUPPORTED_CAPABILITY);
    assert.equal(harness.operationCalls("provider"), callsAfterStop);
    assertNoSentinels(
      {
        started,
        command,
        map,
        prompt,
        action,
        stopped,
        expiredCommand,
        expiredMap,
        expiredAction,
        noBrain,
        expiredPromptChild,
        nativePrompt,
        artifacts: harness.artifacts,
      },
      factory.secret_sentinels,
    );
    assertArtifactIdentity(harness.artifacts, factory.provider);
  });

  test(`${prefix} exposes provider-correct direct adapter receipts before masking`, async () => {
    const harness = factory.createHarness();
    const started = await harness.adapter.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    assertDirectReceipt(started, "start_session", factory.provider);
    assert.equal(started.session.provider, factory.provider);
    assert.deepEqual(started.session.capabilities, factory.native_capabilities);

    const prompt = await harness.adapter.run_prompt(
      { session_id: started.session_id, goal: "direct seam" },
      harness.context(),
    );
    assertDirectReceipt(prompt, "run_prompt", factory.provider);
    assert.equal(prompt.label, LABEL.UNSUPPORTED_CAPABILITY);

    const command = await harness.adapter.run_command(
      factory.command_input(started.session_id),
      harness.context(),
    );
    assertDirectReceipt(command, "run_command", factory.provider);

    const map = await harness.adapter.page_map(
      factory.page_map_input(started.session_id),
      harness.context(),
    );
    assertDirectReceipt(map, "page_map", factory.provider);

    const stopped = await harness.adapter.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assertDirectReceipt(stopped, "stop_session", factory.provider);
    assert.equal(stopped.status, STATUS.STOPPED);

    const unknown = await harness.adapter.run_command(
      factory.command_input("bsn_unknown"),
      harness.context(),
    );
    assertDirectReceipt(unknown, "run_command", factory.provider);
    assert.equal(unknown.label, LABEL.SESSION_EXPIRED);
  });

  test(`${prefix} direct provider failure retains configured identity`, async () => {
    const harness = factory.createHarness();
    const started = await harness.adapter.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    harness.injectProviderFailure();
    const failed = await harness.adapter.run_command(
      factory.command_input(started.session_id),
      harness.context(),
    );
    assertDirectReceipt(failed, "run_command", factory.provider);
    assert.equal(failed.ok, false);
    assert.equal(failed.label, LABEL.PROVIDER_FAILED);
  });

  test(`${prefix} reports cleanup failure honestly and retries retained cleanup`, async () => {
    const harness = factory.createHarness();
    const started = await harness.client.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    harness.injectCleanupFailure();

    const failed = await harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assertReceipt(failed, {
      operation: "stop_session",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.PROVIDER_FAILED,
    });

    const gatedCalls = harness.operationCalls("provider");
    const gated = await harness.client.page_map(
      factory.page_map_input(started.session_id),
      harness.context(),
    );
    assert.equal(gated.label, LABEL.SESSION_EXPIRED);
    assert.equal(harness.operationCalls("provider"), gatedCalls);

    const retried = await harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assertReceipt(retried, {
      operation: "stop_session",
      provider: factory.provider,
      session_id: started.session_id,
      ok: true,
      status: STATUS.STOPPED,
    });
    assert.ok(harness.operationCalls("cleanup") >= 2);
  });

  test(`${prefix} stop is a fair same-session exclusive barrier`, async () => {
    const harness = factory.createHarness();
    const started = await harness.client.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    const olderGate = harness.deferOperation("command");
    const older = harness.client.run_command(
      factory.command_input(started.session_id),
      harness.context(),
    );
    await olderGate.entered;

    const stopping = harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    const settled = new Set();
    const track = (name, promise) => promise.finally(() => settled.add(name));
    const laterCommand = track("command", harness.client.run_command(
      factory.command_input(started.session_id),
      harness.context(),
    ));
    const laterMap = track("map", harness.client.page_map(
      factory.page_map_input(started.session_id),
      harness.context(),
    ));
    const laterAction = track("action", harness.client.run_action(
      navigationAction(started.session_id),
      harness.context(),
    ));
    const laterPrompt = track("prompt", harness.client.run_prompt(
      { session_id: started.session_id, goal: "wait behind stop", max_steps: 1 },
      {
        ...harness.context(),
        brain: async () => ({ action: "done", summary: "must not run" }),
      },
    ));
    const laterStop = track("stop", harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    ));
    await Promise.resolve();
    assert.equal(harness.operationCalls("cleanup"), 0);
    assert.deepEqual([...settled], []);

    olderGate.resolve();
    assert.equal((await older).ok, true);
    const stopped = await stopping;
    assert.equal(stopped.status, STATUS.STOPPED);
    const [afterCommand, afterMap, afterAction, afterPrompt, afterStop] = await Promise.all([
      laterCommand,
      laterMap,
      laterAction,
      laterPrompt,
      laterStop,
    ]);
    for (const after of [afterCommand, afterMap, afterAction, afterPrompt]) {
      assert.equal(after.label, LABEL.SESSION_EXPIRED);
    }
    assert.equal(afterStop.status, STATUS.STOPPED);
  });

  test(`${prefix} queued stop timeout is removed without cleanup or terminal state`, async () => {
    const harness = factory.createHarness();
    const started = await harness.client.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    const olderGate = harness.deferOperation("command");
    const older = harness.client.run_command(
      factory.command_input(started.session_id),
      harness.context(),
    );
    await olderGate.entered;

    const stopping = harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 1_000 },
      harness.context(),
    );
    harness.advance(1_000);
    const timedOut = await stopping;
    assert.equal(timedOut.label, LABEL.TIMEOUT);
    assert.equal(harness.operationCalls("cleanup"), 0);

    olderGate.resolve();
    assert.equal((await older).ok, true);
    const stillActive = await harness.client.page_map(
      factory.page_map_input(started.session_id),
      harness.context(),
    );
    assert.equal(stillActive.ok, true);
    const stopped = await harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assert.equal(stopped.status, STATUS.STOPPED);
  });

  test(`${prefix} owned cleanup timeout aborts and quiesces before lane release`, async () => {
    const harness = factory.createHarness();
    const started = await harness.client.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    const cleanupGate = harness.deferOperation("cleanup");
    const stopping = harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 1_000 },
      harness.context(),
    );
    await cleanupGate.entered;
    assert.equal(harness.cleanupHasSettled(), false);

    harness.advance(1_000);
    const timedOut = await stopping;
    assertReceipt(timedOut, {
      operation: "stop_session",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.TIMEOUT,
    });
    assert.equal(harness.cleanupWasAborted(), true);
    assert.equal(harness.cleanupHasSettled(), true);
    assert.equal(harness.activeOperationCount(), 0);

    const retried = await harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assert.equal(retried.status, STATUS.STOPPED);
  });

  test(`${prefix} confirmed cleanup remains stopped when the deadline wins`, async () => {
    const harness = factory.createHarness();
    const started = await harness.client.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    harness.confirmCleanupOnAbort();
    const cleanupGate = harness.deferOperation("cleanup");
    const stopping = harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 1_000 },
      harness.context(),
    );
    await cleanupGate.entered;

    harness.advance(1_000);
    const timedOut = await stopping;
    assertReceipt(timedOut, {
      operation: "stop_session",
      provider: factory.provider,
      session_id: started.session_id,
      ok: false,
      label: LABEL.TIMEOUT,
    });
    assert.equal(harness.cleanupWasAborted(), true);
    assert.equal(harness.cleanupHasSettled(), true);
    assert.equal(harness.activeOperationCount(), 0);

    const confirmedCleanupCalls = harness.operationCalls("cleanup");
    const idempotent = await harness.client.stop_session(
      { session_id: started.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assert.equal(idempotent.status, STATUS.STOPPED);
    assert.equal(harness.operationCalls("cleanup"), confirmedCleanupCalls);

    const providerCalls = harness.operationCalls("provider");
    const expired = await harness.client.page_map(
      factory.page_map_input(started.session_id),
      harness.context(),
    );
    assert.equal(expired.label, LABEL.SESSION_EXPIRED);
    assert.equal(harness.operationCalls("provider"), providerCalls);
  });

  test(`${prefix} pending cleanup does not block a different session`, async () => {
    const harness = factory.createHarness();
    const first = await harness.client.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    const second = await harness.client.start_session(
      factory.valid_start_input,
      harness.context(),
    );
    const cleanupGate = harness.deferOperation("cleanup");
    const stopping = harness.client.stop_session(
      { session_id: first.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    await cleanupGate.entered;

    const independent = await harness.client.page_map(
      factory.page_map_input(second.session_id),
      harness.context(),
    );
    assert.equal(independent.ok, true);

    cleanupGate.resolve();
    assert.equal((await stopping).status, STATUS.STOPPED);
    const secondStop = await harness.client.stop_session(
      { session_id: second.session_id, timeout_ms: 5_000 },
      harness.context(),
    );
    assert.equal(secondStop.status, STATUS.STOPPED);
  });

  test(`${prefix} executes every declared supported start option`, async () => {
    assert.ok(Array.isArray(factory.supported_start_inputs));
    assert.ok(factory.supported_start_inputs.length > 0);

    const harness = factory.createHarness();
    for (const input of factory.supported_start_inputs) {
      const started = await harness.client.start_session(input, harness.context());
      assertReceipt(started, {
        operation: "start_session",
        provider: factory.provider,
        ok: true,
      });
      assert.deepEqual(started.session.capabilities, harness.client.capabilities());

      const stopped = await harness.client.stop_session(
        { session_id: started.session_id, timeout_ms: 5_000 },
        harness.context(),
      );
      assert.equal(stopped.status, STATUS.STOPPED);
    }
  });

  test(`${prefix} rejects a declared unsupported start option before transport`, async () => {
    const unsupported = factory.unsupported_start_input;
    if (!unsupported) return;

    const harness = factory.createHarness();
    const before = harness.operationCalls("provider");
    const receipt = await harness.client.start_session(unsupported, harness.context());
    assertReceipt(receipt, {
      operation: "start_session",
      provider: factory.provider,
      ok: false,
      label: LABEL.UNSUPPORTED_CAPABILITY,
    });
    assert.equal(harness.operationCalls("provider"), before);
  });
}

function navigationAction(sessionId) {
  return {
    session_id: sessionId,
    action: { type: "navigate", url: "https://example.com/" },
    timeout_ms: 5_000,
  };
}

export function assertReceipt(receipt, expected) {
  assert.ok(receipt && Object.getPrototypeOf(receipt) === Object.prototype);
  assert.equal(typeof receipt.ok, "boolean");
  assert.equal(receipt.operation, expected.operation);
  assert.equal(receipt.provider, expected.provider);
  if (Object.hasOwn(expected, "session_id")) {
    assert.equal(receipt.session_id, expected.session_id);
  }
  assert.ok(STATUSES.includes(receipt.status), `known status: ${receipt.status}`);
  assert.ok(LABELS.includes(receipt.label), `known label: ${receipt.label}`);
  assert.match(receipt.trace_id, /^trc_[a-z0-9]+$/);
  assert.match(receipt.action_id, /^act_[a-z0-9]+$/);
  assert.equal(receipt.ok, expected.ok);
  if (Object.hasOwn(expected, "status")) assert.equal(receipt.status, expected.status);
  if (Object.hasOwn(expected, "label")) assert.equal(receipt.label, expected.label);

  if (receipt.ok) {
    assert.equal(receipt.label, LABEL.TASK_SUCCEEDED);
    assert.equal(receipt.error, null);
    assert.equal(receipt.challenge, null);
    assert.equal(receipt.human_required, false);
  } else if (receipt.status === STATUS.BLOCKED) {
    assert.equal(receipt.challenge.label, receipt.label);
    assert.equal(receipt.human_required, true);
    assert.equal(receipt.error, null);
  } else {
    assert.equal(receipt.error.label, receipt.label);
    assert.equal(receipt.challenge, null);
    assert.equal(receipt.human_required, false);
  }
}

function assertDirectReceipt(receipt, operation, provider) {
  assert.ok(receipt && Object.getPrototypeOf(receipt) === Object.prototype);
  assert.equal(receipt.operation, operation);
  assert.equal(receipt.provider, provider);
  assert.ok(STATUSES.includes(receipt.status));
  assert.ok(LABELS.includes(receipt.label));
}

function assertNoSentinels(value, sentinels) {
  const serialized = JSON.stringify(value);
  for (const sentinel of sentinels ?? []) {
    assert.equal(
      serialized.includes(sentinel),
      false,
      `public result/artifact leaked sentinel: ${sentinel}`,
    );
  }
}

function assertArtifactIdentity(records, provider) {
  const traceEvents = records
    .filter((record) => record?.type === "trace")
    .map((record) => record.event);
  assert.ok(traceEvents.length > 0, "conformance lifecycle produced trace events");
  for (const event of traceEvents) assert.equal(event.provider, provider);

  const evidence = records
    .filter((record) => record?.type === "evidence")
    .map((record) => record.artifact);
  for (const artifact of evidence) {
    assert.equal(artifact.metadata.provider, provider);
  }
}
