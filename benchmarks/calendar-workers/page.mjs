import { chromium } from "playwright-core";
import { createBrowsey } from "../../src/browsey.mjs";
import { createLocalAdapter } from "../../src/providers/local/index.mjs";
import { PAGE_INSTRUMENTATION } from "../../src/providers/page-instrumentation.mjs";
import { PROTOCOL_GUARD_CONTROL } from "../../src/providers/local/protocol-guard.mjs";

const fault = reason => Object.assign(Error(reason), { reason });

export function interpret({ site, date }, names) {
  const key = site + " " + date;
  if (names[0] !== "Selected " + key) throw fault("wrong_selection");
  const rows = names.slice(1, -1);
  if (names.length < 2 || names.at(-1) !== "Complete " + key + " " + rows.length) throw fault("incomplete");
  // Within this fixture one site and date have at most one price per time.
  // A repeated time can conceal a missing listing even when the count agrees.
  const times = new Set();
  const prefix = "Tee time " + key + " ";
  for (const value of rows) {
    if (!value.startsWith(prefix)) throw fault("wrong_row");
    const match = /^((?:[01]\d|2[0-3]):[0-5]\d) \$(\d+)$/.exec(value.slice(prefix.length));
    if (!match || !Number.isSafeInteger(Number(match[2]))) throw fault("wrong_row");
    if (times.has(match[1])) throw fault("duplicate_time");
    times.add(match[1]);
  }
  return Object.freeze({ ok: true, names: Object.freeze(names), observed_at: new Date().toISOString(), channel_evidence: "disabled" });
}

export function createPage(origin) {
  const adapter = createLocalAdapter();
  const client = createBrowsey({ adapter });
  let session, connection, page, status, retry, disconnected;
  const hook = {
    async connect(endpoint) {
      connection = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
      const pages = connection.contexts().flatMap(c => c.pages()).filter(p => p.url() === "about:blank");
      if (pages.length !== 1) throw fault("ambiguous_target");
      page = pages[0];
      page.on("crash", () => { disconnected = true; });
      page.on("response", response => {
        if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
        status = response.status();
        if (status === 429) retry = response.headers()["retry-after"];
      });
    },
  };
  const check = () => adapter[PROTOCOL_GUARD_CONTROL]({ session_id: session, operation: "status" });
  async function read(job, signal) {
    const url = origin + "/calendar?site=" + job.site + "&date=" + job.date;
    const abort = () => { void page?.close().catch(() => {}); };
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    status = retry = null;
    try {
      if (!session) {
        const start = await client.start_session({
          url, timeout_ms: 10000, profile_writeback: false,
          network_policy: { mode: "protocol_read_only_v1", allowed_hosts: ["127.0.0.1"], allow_private_networks: true },
        }, { trace: false, signal, [PAGE_INSTRUMENTATION]: hook });
        session = start.session_id;
        if (!start.ok || !session) throw fault("launch_failed");
      } else {
        await check();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10000 });
      }
      signal.throwIfAborted();
      if (status === 429) {
        const retryMs = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        throw Object.assign(fault("rate_limited"), { retryMs: Number.isFinite(retryMs) ? retryMs : 1000 });
      }
      if (status !== 200 || page.url() !== url) throw fault("navigation_failed");
      // A matching address is insufficient. Read the controls, rows and
      // completion marker in one browser turn after the response arrives.
      await page.locator("#progress").filter({ hasText: /^Finished$/ }).waitFor({ timeout: 6500 });
      const snapshot = await page.evaluate(() => ({
        complete: document.querySelector("#progress")?.innerText === "Finished",
        url: location.href, site: document.querySelector("#site")?.value,
        date: document.querySelector("#date")?.value,
        names: Array.from(document.querySelectorAll("main a"), a => a.innerText),
      }));
      await check();
      signal.throwIfAborted();
      if (disconnected || snapshot.url !== url || snapshot.site !== job.site || snapshot.date !== job.date) throw fault("wrong_selection");
      if (!snapshot.complete) throw fault("incomplete");
      return interpret(job, snapshot.names);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async function close() {
    try {
      if (session) {
        const receipt = await client.stop_session({ session_id: session }, { trace: false });
        if (!receipt.ok && !receipt.cleanup?.close_confirmed) throw fault("cleanup_failed");
      }
    } finally {
      if (connection?.isConnected()) await connection.close();
    }
  }
  async function crash() {
    // Only fault the dedicated local browser while it holds the crash case.
    const pages = connection.contexts().flatMap(context => context.pages())
      .filter(tab => !tab.url().startsWith("chrome://"));
    if (page.url() !== origin + "/calendar?site=cedar&date=2027-01-14" ||
        pages.length !== 1 || pages[0] !== page) {
      throw fault("unexpected_crash_target");
    }
    const cdp = await connection.newBrowserCDPSession();
    const lost = new Promise(resolve => connection.once("disconnected", resolve));
    // An abrupt termination normally disconnects before CDP can acknowledge it.
    const request = cdp.send("Browser.crash").catch(error => {
      if (connection.isConnected() && !/closed|disconnected/i.test(error.message)) throw error;
    });
    await Promise.all([request, lost]);
  }
  return { read, close, crash };
}
