// Local shell transport for the local provider adapter.
//
// The Firecrawl adapter POSTs a command string as `{ code }` to the remote
// browser execute endpoint. The local adapter runs the SAME command string
// through `/bin/sh -c` against the local agent-browser daemon. A shell is
// required (not exec of the binary directly) because the screenshot pipeline is
// a multi-command shell string.
//
// `runShell` mirrors the normalized execute output the Firecrawl client returns:
// { stdout, stderr, exit_code, killed }. It is injectable — the adapter accepts
// a runShell in options/context and defaults to this one — so tests drive a fake
// shell, mirroring how the Firecrawl client injects fetch.

import { spawn } from "node:child_process";

export function runShell(code, options = {}) {
  if (options.signal?.aborted) {
    return Promise.resolve(abortedResult());
  }

  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", String(code)], {
      env: options.env ?? process.env,
      detached: true,
    });

    let inputError;
    if (options.stdin !== undefined) {
      child.stdin.on("error", (error) => { inputError = error; });
      child.stdin.end(options.stdin);
    }

    const stdout = [];
    const stderr = [];
    let killed = false;
    let settled = false;
    let timer = null;
    let hardKillTimer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const killOnce = () => {
      if (killed) return;
      killed = true;
      killTree(child, "SIGTERM");
      hardKillTimer = setTimeout(() => killTree(child, "SIGKILL"), 500);
      hardKillTimer.unref?.();
    };

    const onAbort = () => killOnce();

    const timeoutMs = Number(options.timeout_ms);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(killOnce, timeoutMs);
      timer.unref?.();
    }

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    child.stdout?.on("data", (chunk) => stdout.push(chunk));
    child.stderr?.on("data", (chunk) => stderr.push(chunk));

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.on("close", (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (inputError && !killed && exitCode === 0) return reject(inputError);
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exit_code: typeof exitCode === "number" ? exitCode : signal ? -1 : 0,
        killed: killed || signal === "SIGKILL",
      });
    });
  });
}

function abortedResult() {
  return { stdout: "", stderr: "", exit_code: -1, killed: true };
}

// Kill the whole process group so grandchildren (e.g. `sleep` spawned by the
// shell) die promptly instead of holding the stdout pipe open until they exit.
function killTree(child, signal) {
  try {
    if (typeof child.pid === "number") {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // process group already gone; fall through to direct kill
  }
  child.kill(signal);
}
