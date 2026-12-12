// The demo is a consumer of the same CLI and suite that an agent can inspect.
// Only the fixture changes between runs. Keep a failed setup distinct from
// detecting the deliberately rejected write.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { startOrderFixture } from "../../skills/browsey/examples/order-status/server.mjs";
import { resolveLocalBrowserEnvironment } from "../providers/local/browser-runtime.mjs";
import { redactEvidenceString } from "../core/evidence.mjs";

const verify = fileURLToPath(new URL("./verify.mjs", import.meta.url));
const suite = fileURLToPath(new URL("../../skills/browsey/examples/order-status/order.suite.json", import.meta.url));
const usage = "Usage: browsey demo [--json]\n";

export async function runDemo(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage);
    return 0;
  }
  if (argv.some(arg => arg !== "--json")) {
    process.stderr.write(usage);
    return 2;
  }
  const json = argv.includes("--json");
  const progress = line => { if (!json) console.error(line); };
  const result = { ok: false, operation: "demo" };
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    const base = path.resolve(process.env.BROWSEY_ARTIFACT_ROOT || path.join(homedir(), ".browsey"), "demo");
    await mkdir(base, { recursive: true, mode: 0o700 });
    result.directory = await mkdtemp(path.join(base, "order-"));
    // Short paths also leave room for agent-browser's Unix socket name.
    const scratch = await mkdtemp("/tmp/browsey-demo-");
    try {
      progress("Both apps show “Approval submitted”. Did the order actually save?");
      // Resolve the user's Playwright cache before switching to a disposable home.
      const browser = await resolveLocalBrowserEnvironment();
      if (browser.error) throw new Error(browser.error);
      const context = { scratch, directory: result.directory, signal: controller.signal, browser };
      progress("1. Testing a working save…");
      result.working = await sample(false, context);
      progress("   POST 200. The approval survived reload.");
      progress("2. Testing the same flow with a rejected save…");
      result.rejected = await sample(true, context);
      if (result.working.suite_sha256 !== result.rejected.suite_sha256) {
        throw new Error("The two runs used different suites.");
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    controller.signal.throwIfAborted();
    result.ok = true;
  } catch (error) {
    result.error = redactEvidenceString(error.message ?? String(error));
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
  if (json) console.log(JSON.stringify(result));
  else {
    if (result.ok) console.log("   Caught the bug. POST 503. Expected Approved, observed Pending.\nBoth browser sessions closed.");
    else console.error("Demo failed. " + result.error);
    if (result.directory) console.log("Reports and screenshots: " + result.directory);
  }
  return result.ok ? 0 : 1;
}

async function sample(broken, { scratch, directory, signal, browser }) {
  signal.throwIfAborted();
  const fixture = await startOrderFixture({ broken });
  const reportPath = path.join(directory, broken ? "rejected.json" : "approved.json");
  try {
    // Do not inherit personal profiles, remote providers or application secrets.
    const env = {
      PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, ORDER_URL: fixture.url,
      AGENT_BROWSER_SOCKET_DIR: scratch, BROWSEY_ARTIFACT_ROOT: directory,
      AGENT_BROWSER_EXECUTABLE_PATH: browser.executable_path ?? undefined,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
    };
    const args = [verify, suite, "--require-outcome", "--brief", "--target-origin", new URL(fixture.url).origin];
    const run = await promisify(execFile)(process.execPath, args, {
      cwd: scratch, env, signal, timeout: 90_000,
    }).catch(error => error);
    signal.throwIfAborted();
    if (!run.stdout) throw new Error("Verification did not return a report. Stop on security prompts. Otherwise run Browsey doctor.");
    await writeFile(reportPath, run.stdout, { mode: 0o600 });
    const report = JSON.parse(run.stdout);
    const action = report.steps?.[2];
    if ((run.code ?? 0) !== (broken ? 1 : 0) || report.ok !== !broken ||
        !report.suite_sha256 || report.outcome_declared !== true ||
        report.coverage?.complete !== true || report.cleanup?.ok !== true) {
      throw new Error("Unexpected verdict or incomplete browser run. Check " + reportPath + ". Stop on security prompts.");
    }
    const events = JSON.parse(await readFile(report.observation, "utf8"));
    const writes = events.requests.filter(request => request.method === "POST");
    if (writes.length !== 1 || writes[0].status !== (broken ? 503 : 200)) {
      throw new Error("Unexpected order request. Check " + reportPath);
    }
    if (broken) {
      const text = action?.failed_checks?.find(check => check.kind === "element_text");
      if (action?.phase !== "assertion" || action.execution !== "completed" ||
          text?.expected !== "Approved" || text.observed !== "Pending" ||
          !action.screenshot || !(await stat(action.screenshot)).size) {
        throw new Error("The failed run did not demonstrate the rejected save. Check " + reportPath);
      }
    }
    return { suite_sha256: report.suite_sha256, status: writes[0].status, report: reportPath,
      screenshot: action?.screenshot ?? action?.image, cleanup: report.cleanup.ok };
  } finally {
    await fixture.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await runDemo(process.argv.slice(2));
}
