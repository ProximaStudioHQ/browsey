import { applyEmulation } from "../providers/local/emulation.mjs";
import { chromium } from "playwright-core";
import { publicCommandLogValues, publicCommandSensitiveValues } from "../core/commands.mjs";
import { EVENT_LIMITS, observePage } from "./native-observer.mjs";

// A typed value counts as secret unless its step says `secret: false`.
export function submittedValues(plan) {
  return [...new Set(plan.steps.flatMap(step => step.kind === "command"
    ? (step.secret === false ? [] : publicCommandSensitiveValues(step.command))
    : (step.action?.secret === false ? [] : [step.action?.value]))
    .filter(value => typeof value === "string" && value.length))];
}

// `type` presses one key at a time, so the page can also log each beginning.
export function typingValues(plan) {
  return plan.steps.flatMap(step => step.kind === "command" && step.secret !== false
    ? publicCommandLogValues(step.command).filter(value => typeof value !== "string") : []);
}

// One source owns the whole run. A mark delimits a step, while snapshot(0)
// includes startup, between-step events, and the last assertion's observation.
export function createVerificationObservation(plan, sensitiveValues, typing = typingValues(plan)) {
  const requestChecks = [...plan.runChecks, ...plan.steps.flatMap(step => step.expects)].filter(check => check.kind === "request");
  const fieldChecks = requestChecks.filter(check => check.field);
  let source;
  let browser;
  let page;
  let reason = "provider_unsupported";
  return {
    fieldChecks, requestChecks,
    get page() { return page; },
    get supported() { return Boolean(source); },
    bind(eventSource) {
      if (plan.emulation) {
        reason = "emulation_unsupported";
        throw new Error("The provider cannot apply the requested emulation.");
      }
      source = eventSource;
    },
    async connect(endpoint, timeoutMs) {
      reason = "attachment_failed";
      // A disconnected or multi-page session cannot prove which page received
      // the independent Agent Browser commands. Keep the coverage gate closed.
      browser = await chromium.connectOverCDP(endpoint, { timeout: Math.min(timeoutMs ?? 10000, 10000) });
      const contexts = browser.contexts();
      // Chromium also exposes its internal new-tab UI as a chrome:// page.
      // Only the blank application target may accept verification actions.
      const pages = contexts.length === 1 ? contexts[0].pages().filter(tab => !tab.url().startsWith("chrome://")) : [];
      if (pages.length !== 1 || pages[0].url() !== "about:blank") {
        reason = "ambiguous_page";
        throw new Error("Verification requires one initial blank page.");
      }
      page = pages[0];
      source = observePage(page, { fieldChecks, requestChecks, sensitiveValues,
        typingValues: typing, target: plan.target });
      if (plan.viewport) await page.setViewportSize(plan.viewport);
      if (plan.emulation) await applyEmulation(page, plan.viewport, plan.emulation);
    },
    mark() {
      // Zero is reserved for the entire session. Losing a boundary must
      // never let a request from startup satisfy a later click.
      const mark = source?.mark?.();
      if (!Number.isSafeInteger(mark) || mark <= 0) {
        reason = "step_boundary_unavailable";
        throw new Error("The observer could not mark a step boundary.");
      }
      return mark;
    },
    async snapshot(since = 0, drainMs) {
      if (source) {
        try {
          const report = { ...await source.snapshot(since, drainMs) };
          for (const [name, issues] of [["network", "failing"], ["console", "issues"]]) {
            const block = report[name];
            if (!block || !Array.isArray(block.entries) || !Array.isArray(block[issues])
                || block.entries.length > EVENT_LIMITS[name] || block[issues].length > EVENT_LIMITS[name]
                || (block.running !== undefined && !namedRequests(block.running))) throw new Error();
            // Validate the scope independently of a provider's watched flag.
            // In particular, a complete final step cannot attest to startup.
            const expectedWindow = since === 0 ? "session" : "step";
            // A step can be allowed to end with requests running, so any other
            // gap must win over that one.
            const gap = (reason === "step_boundary_unavailable" && reason)
              || (block.reason !== "pending_requests" && block.reason) || (block.dropped && "event_limit")
              || (![expectedWindow, "full"].includes(block.capture_window) && "partial_window") || block.reason
              || (name === "network" && (block.running?.length > 0 || block.entries.some(event => event.state === "pending"))
                && "pending_requests");
            if (gap || block.watched !== true) {
              report[name] = { ...block, watched: false, reason: gap || "unwatched" };
            }
          }
          return report;
        }
        catch { reason = "read_failed"; }
      }
      const channel = { watched: false, entries: [], capture_window: "unavailable", reason };
      return { console: { ...channel, issues: [] }, network: { ...channel, failing: [] } };
    },
    async close() {
      try { await source?.dispose?.(); }
      finally { if (browser?.isConnected()) await browser.close(); }
    },
  };
}

// Apply these on the blank tab so the first request and the app's startup
// code see the chosen environment. Retain the CDP session for the page lifetime.

function namedRequests(running) {
  return Array.isArray(running) && running.length <= EVENT_LIMITS.network
    && running.every(request => typeof request?.method === "string" && typeof request.url === "string");
}

export function observationCoverage(report) {
  function channel(block) {
    return {
      complete: block?.watched === true,
      window: block?.capture_window ?? "unavailable",
      events: block?.entries?.length ?? 0,
      ...(block?.reason ? { reason: block.reason } : {}),
      ...(block?.dropped ? { dropped: block.dropped } : {}),
    };
  }
  const network = { ...channel(report?.network), ...(report?.network?.running && { running: report.network.running }) };
  const console = channel(report?.console);
  return { complete: network.complete && console.complete, network, console };
}
