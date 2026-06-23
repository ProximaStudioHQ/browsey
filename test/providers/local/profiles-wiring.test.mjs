import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createLocalAdapter } from "../../../src/providers/local/index.mjs";
import { writeProfile, readProfile } from "../../../src/core/profiles.mjs";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

function createShell(overrides = {}) {
  const calls = [];
  const shell = async (code) => {
    calls.push(code);
    for (const [match, response] of Object.entries(overrides)) {
      if (code.includes(match)) {
        return { stdout: "", stderr: "", exit_code: 0, killed: false, ...response };
      }
    }
    if (code.includes("--json snapshot")) {
      return {
        stdout: JSON.stringify({ data: { origin: "https://app.local/", refs: {}, snapshot: "" } }),
        stderr: "",
        exit_code: 0,
        killed: false,
      };
    }
    if (code.includes("__BROWSEY_BROWSER_OBSERVER__")) {
      return { stdout: JSON.stringify({ console: [], network: [] }), stderr: "", exit_code: 0, killed: false };
    }
    return { stdout: "", stderr: "", exit_code: 0, killed: false };
  };
  shell.calls = calls;
  return shell;
}

async function withTempRoot(run) {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-local-profile-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const SAVED_STATE = {
  cookies: [{ name: "session", value: "secret", domain: "app.local", path: "/" }],
  origins: [{ origin: "http://app.local", localStorage: [{ name: "k", value: "v" }] }],
};

test("start_session reseeds an existing profile after open via cookies/storage set", async () => {
  await withTempRoot(async (root) => {
    const context = { artifact_root: root, idFactory: ids() };
    await writeProfile({ artifact_root: root }, "user", SAVED_STATE);

    const shell = createShell();
    const adapter = createLocalAdapter({ runShell: shell });
    await adapter.start_session({ url: "https://app.local", profile_key: "user" }, context);

    const cookieSet = shell.calls.find((c) => c.includes("cookies") && c.includes("set"));
    const storageSet = shell.calls.find((c) => c.includes("storage") && c.includes("set"));
    assert.ok(cookieSet, "reseeded cookies via `agent-browser cookies set`");
    assert.ok(storageSet, "reseeded localStorage via `agent-browser storage local set`");

    // reseed must happen AFTER the navigation (open) for the page to keep them
    const openIdx = shell.calls.findIndex((c) => c.includes("'open'"));
    const cookieIdx = shell.calls.findIndex((c) => c.includes("cookies") && c.includes("set"));
    assert.ok(openIdx >= 0 && cookieIdx > openIdx, "reseed runs after open");
  });
});

test("start_session does not reseed when no profile file exists", async () => {
  await withTempRoot(async (root) => {
    const shell = createShell();
    const adapter = createLocalAdapter({ runShell: shell });
    await adapter.start_session(
      { url: "https://app.local", profile_key: "absent" },
      { artifact_root: root, idFactory: ids() },
    );
    assert.ok(!shell.calls.some((c) => c.includes("cookies") && c.includes("set")));
  });
});

test("stop_session captures storage_state and persists the profile before closing", async () => {
  await withTempRoot(async (root) => {
    const shell = createShell({
      "cookies get": { stdout: JSON.stringify(SAVED_STATE.cookies) },
      "storage local get": { stdout: JSON.stringify(SAVED_STATE.origins[0].localStorage) },
    });
    const adapter = createLocalAdapter({ runShell: shell });
    const context = { artifact_root: root, idFactory: ids() };
    const start = await adapter.start_session(
      { url: "https://app.local", profile_key: "user" },
      context,
    );

    await adapter.stop_session({ session_id: start.session_id }, context);

    const captureIdx = shell.calls.findIndex((c) => c.includes("cookies get"));
    const closeIdx = shell.calls.findIndex((c) => c.includes("close"));
    assert.ok(captureIdx >= 0 && closeIdx > captureIdx, "capture runs before close");

    const persisted = await readProfile({ artifact_root: root }, "user");
    assert.ok(persisted, "profile persisted on stop");
    assert.deepEqual(persisted.cookies, SAVED_STATE.cookies);
  });
});

// --- finding 1: never overwrite a good profile with degenerate capture -----

test("stop_session does NOT overwrite an existing profile when capture is empty", async () => {
  await withTempRoot(async (root) => {
    await writeProfile({ artifact_root: root }, "user", SAVED_STATE);

    // Both capture commands succeed but return empty arrays (e.g. the page had
    // navigated away / nothing to read). Degenerate -> must not persist.
    const shell = createShell({
      "cookies get": { stdout: "[]" },
      "storage local get": { stdout: "[]" },
    });
    const adapter = createLocalAdapter({ runShell: shell });
    const context = { artifact_root: root, idFactory: ids() };
    const start = await adapter.start_session(
      { url: "https://app.local", profile_key: "user" },
      context,
    );

    const stop = await adapter.stop_session({ session_id: start.session_id }, context);
    assert.equal(stop.ok, true);

    const persisted = await readProfile({ artifact_root: root }, "user");
    assert.deepEqual(persisted, SAVED_STATE, "existing good profile left intact");
  });
});

test("stop_session does NOT overwrite an existing profile when a capture command fails", async () => {
  await withTempRoot(async (root) => {
    await writeProfile({ artifact_root: root }, "user", SAVED_STATE);

    // cookies get fails (non-zero exit). Even though localStorage returns data,
    // a failed capture must not clobber the saved profile.
    const shell = createShell({
      "cookies get": { stdout: "", stderr: "nope", exit_code: 1 },
      "storage local get": { stdout: JSON.stringify([{ name: "k", value: "v" }]) },
    });
    const adapter = createLocalAdapter({ runShell: shell });
    const context = { artifact_root: root, idFactory: ids() };
    const start = await adapter.start_session(
      { url: "https://app.local", profile_key: "user" },
      context,
    );

    await adapter.stop_session({ session_id: start.session_id }, context);

    const persisted = await readProfile({ artifact_root: root }, "user");
    assert.deepEqual(persisted, SAVED_STATE, "failed capture left the profile intact");
  });
});

test("stop_session does NOT overwrite when a capture command times out", async () => {
  await withTempRoot(async (root) => {
    await writeProfile({ artifact_root: root }, "user", SAVED_STATE);

    const shell = createShell({
      "storage local get": { stdout: "", killed: true, exit_code: -1 },
      "cookies get": { stdout: JSON.stringify(SAVED_STATE.cookies) },
    });
    const adapter = createLocalAdapter({ runShell: shell });
    const context = { artifact_root: root, idFactory: ids() };
    const start = await adapter.start_session(
      { url: "https://app.local", profile_key: "user" },
      context,
    );

    await adapter.stop_session({ session_id: start.session_id }, context);

    const persisted = await readProfile({ artifact_root: root }, "user");
    assert.deepEqual(persisted, SAVED_STATE, "timed-out capture left the profile intact");
  });
});

// --- finding 2: structural redaction of reseed payloads into the trace -----

test("a cookie value containing a single quote leaks zero payload bytes into the trace", async () => {
  await withTempRoot(async (root) => {
    const SECRET_TAIL = "TAIL_SECRET_0123456789abcdef";
    // A value with a single quote: shellQuote turns it into '\'' which would
    // truncate a positional /'[^']*'/ regex, leaking the tail. Structural
    // redaction must record a placeholder so no payload byte reaches the trace.
    const stateWithQuote = {
      cookies: [
        { name: "session", value: `head'${SECRET_TAIL}`, domain: "app.local", path: "/" },
      ],
      origins: [{ origin: "http://app.local", localStorage: [{ name: "tok", value: SECRET_TAIL }] }],
    };
    await writeProfile({ artifact_root: root }, "user", stateWithQuote);

    const traceEvents = [];
    const shell = createShell();
    const adapter = createLocalAdapter({ runShell: shell });
    const context = {
      artifact_root: root,
      idFactory: ids(),
      artifact_store: {
        async writeEvidenceArtifact(a) {
          return { kind: "memory", evidence_id: a.evidence_id };
        },
        async writeTraceEvent(traceId, event) {
          traceEvents.push(event);
        },
      },
      trace_id: "trc_leak",
    };

    await adapter.start_session({ url: "https://app.local", profile_key: "user" }, context);

    const serialized = JSON.stringify(traceEvents);
    assert.ok(serialized.length > 0, "traces were recorded");
    assert.ok(!serialized.includes(SECRET_TAIL), "no cookie/localStorage payload byte in the trace");
    assert.ok(serialized.includes("[storage-state]"), "reseed command recorded as a placeholder");
  });
});
