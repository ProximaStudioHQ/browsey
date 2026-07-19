import assert from "node:assert/strict";
import test from "node:test";

import { SessionCoordinator } from "../../src/core/session-coordinator.mjs";

test("shared work overlaps while an older exclusive blocks later shared work", async () => {
  const coordinator = new SessionCoordinator();
  const firstRelease = deferred();
  const secondRelease = deferred();
  const exclusiveRelease = deferred();
  const events = [];

  const first = coordinator.runShared("session-a", async () => {
    events.push("shared-1:start");
    await firstRelease.promise;
    events.push("shared-1:end");
  });
  const second = coordinator.runShared("session-a", async () => {
    events.push("shared-2:start");
    await secondRelease.promise;
    events.push("shared-2:end");
  });
  const exclusive = coordinator.runExclusive(
    "session-a",
    { deadline_at: Date.now() + 10_000, onExpired: () => "expired" },
    async () => {
      events.push("exclusive:start");
      await exclusiveRelease.promise;
      events.push("exclusive:end");
    },
  );
  const laterShared = coordinator.runShared("session-a", async () => {
    events.push("shared-3:start");
  });

  await flushTasks();
  assert.deepEqual(events, ["shared-1:start", "shared-2:start"]);

  firstRelease.resolve();
  await first;
  await flushTasks();
  assert.equal(events.includes("exclusive:start"), false);

  secondRelease.resolve();
  await second;
  await flushTasks();
  assert.equal(events.at(-1), "exclusive:start");
  assert.equal(events.includes("shared-3:start"), false);

  exclusiveRelease.resolve();
  await exclusive;
  await laterShared;
  assert.deepEqual(events.slice(-3), ["exclusive:start", "exclusive:end", "shared-3:start"]);
});

test("exclusive work is ordered by acceptance while different keys overlap", async () => {
  const coordinator = new SessionCoordinator();
  const firstRelease = deferred();
  const events = [];
  const options = { deadline_at: Date.now() + 10_000, onExpired: () => "expired" };

  const first = coordinator.runExclusive("session-a", options, async () => {
    events.push("a-1:start");
    await firstRelease.promise;
    events.push("a-1:end");
  });
  const second = coordinator.runExclusive("session-a", options, async () => {
    events.push("a-2:start");
  });
  const otherSession = coordinator.runExclusive("session-b", options, async () => {
    events.push("b-1:start");
  });

  await otherSession;
  assert.deepEqual(events, ["a-1:start", "b-1:start"]);

  firstRelease.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["a-1:start", "b-1:start", "a-1:end", "a-2:start"]);
});

test("shared and exclusive ownership release when tasks throw", async () => {
  const coordinator = new SessionCoordinator();
  const sharedError = new Error("shared failed");
  const exclusiveError = new Error("exclusive failed");
  const options = { deadline_at: Date.now() + 10_000, onExpired: () => "expired" };
  const events = [];

  const failedShared = coordinator.runShared("session-a", async () => {
    events.push("shared:start");
    throw sharedError;
  });
  const afterShared = coordinator.runExclusive("session-a", options, async () => {
    events.push("exclusive-after-shared:start");
  });

  await assert.rejects(failedShared, sharedError);
  await afterShared;

  const failedExclusive = coordinator.runExclusive("session-a", options, async () => {
    events.push("exclusive:start");
    throw exclusiveError;
  });
  const afterExclusive = coordinator.runShared("session-a", async () => {
    events.push("shared-after-exclusive:start");
  });

  await assert.rejects(failedExclusive, exclusiveError);
  await afterExclusive;
  assert.deepEqual(events, [
    "shared:start",
    "exclusive-after-shared:start",
    "exclusive:start",
    "shared-after-exclusive:start",
  ]);
});

test("idle keyed gate state is deleted", async () => {
  const coordinator = new SessionCoordinator();
  const release = deferred();

  const running = coordinator.runShared("session-a", () => release.promise);
  await flushTasks();
  assert.equal(coordinator.activeSessionCount, 1);

  release.resolve();
  await running;
  assert.equal(coordinator.activeSessionCount, 0);
});

test("a waiting exclusive resolves at its deadline and never runs later", async () => {
  const clock = manualClock(100);
  const coordinator = new SessionCoordinator(clock.dependencies);
  const sharedRelease = deferred();
  const laterExclusiveRelease = deferred();
  const events = [];
  let expiredCalls = 0;

  const shared = coordinator.runShared("session-a", async () => {
    events.push("shared:start");
    await sharedRelease.promise;
    events.push("shared:end");
  });
  const expired = coordinator.runExclusive(
    "session-a",
    {
      deadline_at: 150,
      onExpired: async () => {
        expiredCalls += 1;
        await Promise.resolve();
        return { status: "timeout" };
      },
    },
    async () => {
      events.push("expired-exclusive:ran");
    },
  );
  const laterExclusive = coordinator.runExclusive(
    "session-a",
    { deadline_at: 1_000, onExpired: () => "later expired" },
    async () => {
      events.push("later-exclusive:start");
      await laterExclusiveRelease.promise;
      events.push("later-exclusive:end");
    },
  );
  const laterShared = coordinator.runShared("session-a", async () => {
    events.push("later-shared:start");
  });

  await flushTasks();
  clock.advanceTo(150);
  assert.deepEqual(await expired, { status: "timeout" });
  assert.equal(expiredCalls, 1);
  assert.deepEqual(events, ["shared:start"]);

  clock.advanceTo(500);
  sharedRelease.resolve();
  await shared;
  await flushTasks();
  assert.deepEqual(events, ["shared:start", "shared:end", "later-exclusive:start"]);
  assert.equal(events.includes("expired-exclusive:ran"), false);

  laterExclusiveRelease.resolve();
  await laterExclusive;
  await laterShared;
  assert.equal(events.includes("expired-exclusive:ran"), false);
  assert.equal(expiredCalls, 1);
});

test("an exclusive whose turn arrives at the deadline expires without running", async () => {
  let now = 10;
  const coordinator = new SessionCoordinator({
    now: () => now,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  const sharedRelease = deferred();
  let ran = false;
  let expiredCalls = 0;

  const shared = coordinator.runShared("session-a", () => sharedRelease.promise);
  const exclusive = coordinator.runExclusive(
    "session-a",
    {
      deadline_at: 20,
      onExpired: () => {
        expiredCalls += 1;
        return "timeout";
      },
    },
    async () => {
      ran = true;
    },
  );

  await flushTasks();
  now = 20;
  sharedRelease.resolve();
  await shared;
  assert.equal(await exclusive, "timeout");
  assert.equal(ran, false);
  assert.equal(expiredCalls, 1);
  assert.equal(coordinator.activeSessionCount, 0);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushTasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function manualClock(start) {
  let current = start;
  let nextId = 1;
  const timers = new Map();

  return {
    dependencies: {
      now: () => current,
      setTimeout(callback, delay) {
        const id = nextId;
        nextId += 1;
        timers.set(id, { callback, at: current + Math.max(0, delay) });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    advanceTo(target) {
      current = target;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= current)
          .sort((left, right) => left[1].at - right[1].at || left[0] - right[0]);
        if (due.length === 0) return;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.callback();
      }
    },
  };
}
