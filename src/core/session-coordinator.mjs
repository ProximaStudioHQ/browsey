export class SessionCoordinator {
  #gates = new Map();
  #now;
  #setTimeout;
  #clearTimeout;

  constructor({
    now = Date.now,
    setTimeout = globalThis.setTimeout,
    clearTimeout = globalThis.clearTimeout,
  } = {}) {
    this.#now = () => now();
    this.#setTimeout = (callback, delay) => setTimeout(callback, delay);
    this.#clearTimeout = (timer) => clearTimeout(timer);
  }

  get activeSessionCount() {
    return this.#gates.size;
  }

  runShared(sessionId, task) {
    const gate = this.#gateFor(sessionId);

    return new Promise((resolve, reject) => {
      gate.queue.push({ kind: "shared", task, resolve, reject, state: "waiting" });
      this.#drain(sessionId, gate);
    });
  }

  runExclusive(sessionId, { deadline_at, onExpired }, task) {
    if (this.#now() >= deadline_at) {
      return Promise.resolve().then(onExpired);
    }

    const gate = this.#gateFor(sessionId);

    return new Promise((resolve, reject) => {
      const entry = {
        kind: "exclusive",
        task,
        resolve,
        reject,
        deadline_at,
        onExpired,
        state: "waiting",
        timer: null,
      };
      gate.queue.push(entry);

      const timer = this.#setTimeout(
        () => this.#expireWaiting(sessionId, gate, entry),
        Math.max(0, deadline_at - this.#now()),
      );
      if (entry.state === "waiting") {
        entry.timer = timer;
      } else {
        this.#clearTimeout(timer);
      }

      this.#drain(sessionId, gate);
    });
  }

  #gateFor(sessionId) {
    let gate = this.#gates.get(sessionId);
    if (!gate) {
      gate = { activeShared: 0, activeExclusive: false, queue: [] };
      this.#gates.set(sessionId, gate);
    }
    return gate;
  }

  #drain(sessionId, gate) {
    if (gate.activeExclusive) return;

    while (gate.queue.length > 0) {
      const entry = gate.queue[0];

      if (entry.kind === "exclusive") {
        if (gate.activeShared > 0) return;

        gate.queue.shift();
        if (this.#now() >= entry.deadline_at) {
          this.#expireWaiting(sessionId, gate, entry, false);
          continue;
        }

        entry.state = "running";
        this.#cancelDeadline(entry);
        gate.activeExclusive = true;
        this.#execute(entry, () => {
          gate.activeExclusive = false;
          this.#drain(sessionId, gate);
        });
        return;
      }

      // Start the whole contiguous shared prefix. Shared entries after an
      // exclusive stay queued, so they cannot barge ahead of it.
      while (gate.queue[0]?.kind === "shared") {
        const shared = gate.queue.shift();
        shared.state = "running";
        gate.activeShared += 1;
        this.#execute(shared, () => {
          gate.activeShared -= 1;
          this.#drain(sessionId, gate);
        });
      }

      if (gate.activeShared > 0) return;
    }

    this.#deleteIfIdle(sessionId, gate);
  }

  #execute(entry, release) {
    Promise.resolve()
      .then(entry.task)
      .then(
        (value) => {
          release();
          entry.resolve(value);
        },
        (error) => {
          release();
          entry.reject(error);
        },
      );
  }

  #expireWaiting(sessionId, gate, entry, shouldDrain = true) {
    if (entry.state !== "waiting") return;

    entry.state = "expired";
    this.#cancelDeadline(entry);
    const index = gate.queue.indexOf(entry);
    if (index !== -1) gate.queue.splice(index, 1);

    Promise.resolve().then(entry.onExpired).then(entry.resolve, entry.reject);

    if (shouldDrain) this.#drain(sessionId, gate);
  }

  #cancelDeadline(entry) {
    if (entry.timer === null) return;
    this.#clearTimeout(entry.timer);
    entry.timer = null;
  }

  #deleteIfIdle(sessionId, gate) {
    if (
      gate.activeShared === 0 &&
      !gate.activeExclusive &&
      gate.queue.length === 0 &&
      this.#gates.get(sessionId) === gate
    ) {
      this.#gates.delete(sessionId);
    }
  }
}
