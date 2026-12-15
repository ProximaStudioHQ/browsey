// A local experiment. A worker owns a single page. Callers of an in-flight
// read share that observation but have independent cancellation and deadlines.
import { createPage } from "./page.mjs";

const failed = reason => Object.freeze({ ok: false, names: null, observed_at: null, reason, channel_evidence: "disabled" });

export function createPool({ origin, globalLimit = 2, perSiteLimit = 1, backoffMs = 1000 }, openPage = createPage) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || new URL(origin).origin !== origin) throw Error("Local fixture required");
  if (![globalLimit, perSiteLimit].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 8)
    || !Number.isSafeInteger(backoffMs) || backoffMs < 0 || backoffMs > 60000) throw Error("Invalid bounds");
  const slots = Array.from({ length: globalLimit }, () => ({ page: null, job: null }));
  const pending = new Map();
  const active = new Map();
  const cooldown = new Map();
  const tasks = new Set();
  let closing;
  let cleanupFailure;
  const keyOf = ({ site, date }) => site + "/" + date;

  function pump() {
    if (closing || cleanupFailure) return;
    for (const slot of slots) {
      if (slot.job) continue;
      for (const queued of pending.values()) {
        if (!queued.started && cooldown.get(queued.site) > Date.now()) finish(queued, failed("backoff"));
      }
      const job = [...pending.values()].find(j => !j.started && (active.get(j.site) ?? 0) < perSiteLimit);
      if (!job) return;
      job.started = true;
      slot.job = job;
      active.set(job.site, (active.get(job.site) ?? 0) + 1);
      const task = work(slot, job);
      tasks.add(task);
      task.finally(() => {
        tasks.delete(task);
        slot.job = null;
        active.set(job.site, active.get(job.site) - 1);
        pump();
      });
    }
  }

  function finish(job, result) {
    if (pending.get(job.key) === job) pending.delete(job.key);
    for (const done of job.waiters) done(result);
  }

  async function discard(slot) {
    try { await slot.page?.close(); }
    catch {
      // Do not replace a browser until we know its resources were released.
      cleanupFailure = new Error("Browser cleanup was not confirmed");
      for (const other of pending.values()) {
        if (!other.started) finish(other, failed("cleanup_failed"));
      }
    }
    slot.page = null;
  }

  async function work(slot, job) {
    let result;
    try {
      slot.page ??= openPage(origin);
      result = await slot.page.read(job, job.controller.signal);
    } catch (error) {
      if (error?.retryMs != null) {
        const until = Date.now() + Math.max(backoffMs, error.retryMs);
        cooldown.set(job.site, Math.max(cooldown.get(job.site) ?? 0, until));
      }
      result = failed(error?.reason ?? (error?.name === "TimeoutError" ? "timeout"
        : error?.code === "PROTOCOL_POLICY_VIOLATION" ? "policy_violation" : "browser_unavailable"));
    }
    if (!result.ok || job.controller.signal.aborted) await discard(slot);
    finish(job, cleanupFailure ? failed("cleanup_failed") : result);
  }

  function run(input, { signal, timeoutMs = 20000 } = {}) {
    if (closing || cleanupFailure) return Promise.resolve(failed("unavailable"));
    const { site, date } = input ?? {};
    if (!input || Object.getPrototypeOf(input) !== Object.prototype || !Object.hasOwn(input, "site") || !Object.hasOwn(input, "date")
      || Object.keys(input).length !== 2 || (signal != null && !(signal instanceof AbortSignal))
      || !["ash", "birch", "cedar"].includes(site) || typeof date !== "string" || !/^2027-01-(0[1-9]|1[0-8])$/.test(date)
      || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000) return Promise.resolve(failed("invalid_input"));
    if (signal?.aborted) return Promise.resolve(failed("cancelled"));
    const key = keyOf({ site, date });
    const existing = pending.get(key);
    // A rate-limited read stays in flight until cleanup completes. A second
    // subscriber joins it without making a request during the cooldown.
    if (!existing && cooldown.get(site) > Date.now()) return Promise.resolve(failed("backoff"));
    const job = existing ?? { key, site, date, waiters: new Set(), controller: new AbortController() };
    pending.set(key, job);
    return new Promise(resolve => {
      const timer = setTimeout(() => cancel("timeout"), timeoutMs);
      const abort = () => cancel("cancelled");
      function done(value) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        job.waiters.delete(done);
        resolve(value);
      }
      function cancel(reason) {
        done(failed(reason));
        if (!job.waiters.size && pending.get(key) === job) {
          pending.delete(key);
          job.controller.abort();
        }
      }
      job.waiters.add(done);
      signal?.addEventListener("abort", abort, { once: true });
      pump();
    });
  }

  function close() {
    closing ??= Promise.resolve().then(async () => {
      for (const job of pending.values()) {
        job.controller.abort();
        finish(job, failed("closed"));
      }
      await Promise.all([...tasks]);
      await Promise.all(slots.map(discard));
      if (cleanupFailure) throw cleanupFailure;
    });
    return closing;
  }

  // Fault injection uses only the session that owns this fixture job.
  async function crash(input) {
    const slot = slots.find(s => s.job?.key === keyOf(input));
    if (!slot?.page) throw Error("Job is not active");
    await slot.page.crash();
  }
  return { run, close, crash };
}
