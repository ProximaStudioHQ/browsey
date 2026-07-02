import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

// Real agent-browser `--json` capture payloads (probed live against v0.25.4):
//   `--json cookies get`       -> { success, data: { cookies: [...] }, error }
//   `--json storage local get` -> { success, data: { data: { <k>: <v> } }, error }
// localStorage is an OBJECT map at data.data, NOT an array; expires is a float.
const REAL_COOKIES_GET = JSON.stringify({
  success: true,
  data: {
    cookies: [
      {
        domain: "app.local",
        expires: -1.0,
        httpOnly: true,
        name: "session",
        path: "/",
        sameSite: "Lax",
        secure: true,
        session: true,
        size: 20,
        value: "secret",
      },
    ],
  },
  error: null,
});

const REAL_STORAGE_GET = JSON.stringify({
  success: true,
  data: { data: { k: "v" } },
  error: null,
});

// The Playwright cookie the capture path must synthesize from REAL_COOKIES_GET.
const CAPTURED_COOKIE = {
  name: "session",
  value: "secret",
  domain: "app.local",
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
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

test("start_session consumes an injected storage_state file and reseeds after open", async () => {
  await withTempRoot(async (root) => {
    const statePath = path.join(root, "auth.storage.json");
    await writeFile(statePath, JSON.stringify(SAVED_STATE), "utf8");

    const shell = createShell();
    const adapter = createLocalAdapter({ runShell: shell });
    await adapter.start_session(
      { url: "https://app.local", storage_state: statePath },
      { artifact_root: root, idFactory: ids() },
    );

    const cookieSet = shell.calls.find((c) => c.includes("cookies") && c.includes("set"));
    const storageSet = shell.calls.find((c) => c.includes("storage") && c.includes("set"));
    assert.ok(cookieSet, "reseeded cookies from the storage_state file");
    assert.ok(storageSet, "reseeded localStorage from the storage_state file");

    const openIdx = shell.calls.findIndex((c) => c.includes("'open'"));
    const cookieIdx = shell.calls.findIndex((c) => c.includes("cookies") && c.includes("set"));
    assert.ok(openIdx >= 0 && cookieIdx > openIdx, "reseed runs after open");
  });
});

test("start_session storage_state reseed shows only the [storage-state] placeholder in the trace", async () => {
  await withTempRoot(async (root) => {
    const statePath = path.join(root, "auth.storage.json");
    await writeFile(statePath, JSON.stringify(SAVED_STATE), "utf8");

    const events = [];
    const artifactStore = {
      async writeEvidenceArtifact(artifact) {
        return { kind: "memory", evidence_id: artifact.evidence_id };
      },
      async writeTraceEvent(traceId, event) {
        events.push(event);
      },
    };
    const shell = createShell();
    const adapter = createLocalAdapter({ runShell: shell });
    await adapter.start_session(
      { url: "https://app.local", storage_state: statePath },
      { artifact_root: root, idFactory: ids(), artifact_store: artifactStore, trace_id: "trc_ss" },
    );

    const serialized = JSON.stringify(events);
    assert.ok(serialized.includes("[storage-state]"), "reseed recorded as a placeholder");
    // No cookie/localStorage payload bytes reach the trace.
    assert.ok(!serialized.includes("secret"), "cookie value never in the trace");
    assert.ok(!serialized.includes('"name":"k"'), "localStorage payload never in the trace");
  });
});

test("start_session does not reseed when an injected storage_state file is missing", async () => {
  await withTempRoot(async (root) => {
    const shell = createShell();
    const adapter = createLocalAdapter({ runShell: shell });
    await adapter.start_session(
      { url: "https://app.local", storage_state: path.join(root, "nope.json") },
      { artifact_root: root, idFactory: ids() },
    );
    assert.ok(!shell.calls.some((c) => c.includes("cookies") && c.includes("set")));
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
    // REAL wrapped `--json` payloads: cookies at data.cookies (array),
    // localStorage at data.data (object map).
    const shell = createShell({
      "--json cookies get": { stdout: REAL_COOKIES_GET },
      "--json storage local get": { stdout: REAL_STORAGE_GET },
    });
    const adapter = createLocalAdapter({ runShell: shell });
    const context = { artifact_root: root, idFactory: ids() };
    const start = await adapter.start_session(
      { url: "https://app.local", profile_key: "user" },
      context,
    );

    await adapter.stop_session({ session_id: start.session_id }, context);

    // capture uses the --json commands, and runs before close
    const captureIdx = shell.calls.findIndex((c) => c.includes("--json cookies get"));
    const closeIdx = shell.calls.findIndex((c) => c.includes("close"));
    assert.ok(captureIdx >= 0, "capture uses `--json cookies get`");
    assert.ok(closeIdx > captureIdx, "capture runs before close");

    const persisted = await readProfile({ artifact_root: root }, "user");
    assert.ok(persisted, "profile persisted on stop");
    assert.deepEqual(persisted.cookies, [CAPTURED_COOKIE], "mapped Playwright cookie shape");
    assert.deepEqual(
      persisted.origins,
      [{ origin: "https://app.local", localStorage: [{ name: "k", value: "v" }] }],
      "origins built from the data.data object map at the page origin",
    );
  });
});

// --- finding 1: never overwrite a good profile with degenerate capture -----

test("stop_session does NOT overwrite an existing profile when capture is empty", async () => {
  await withTempRoot(async (root) => {
    await writeProfile({ artifact_root: root }, "user", SAVED_STATE);

    // Both capture commands SUCCEED but carry no cookies / an empty localStorage
    // map (e.g. the page had navigated away). Degenerate -> must not persist.
    const shell = createShell({
      "--json cookies get": { stdout: JSON.stringify({ success: true, data: { cookies: [] }, error: null }) },
      "--json storage local get": { stdout: JSON.stringify({ success: true, data: { data: {} }, error: null }) },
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
      "--json cookies get": { stdout: "", stderr: "nope", exit_code: 1 },
      "--json storage local get": { stdout: REAL_STORAGE_GET },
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
      "--json storage local get": { stdout: "", killed: true, exit_code: -1 },
      "--json cookies get": { stdout: REAL_COOKIES_GET },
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

// --- the exact regression: plain `name=value` stdout is NOT a valid capture ---

test("stop_session capture treats plain `name=value` (non-JSON) stdout as a failed capture", async () => {
  await withTempRoot(async (root) => {
    await writeProfile({ artifact_root: root }, "user", SAVED_STATE);
    // `agent-browser cookies get` WITHOUT --json prints `name=value` lines — this
    // is exactly why capture used to get nothing. The fix uses `--json`; a plain
    // stdout is unparseable JSON, so the WHOLE capture is ok:false. localStorage
    // is deliberately a VALID payload here: if plain-text cookies were misread as
    // a successful-but-empty list, the capture would be ok:true + non-degenerate
    // (localStorage has data) and would CLOBBER the good profile. ok:false must
    // leave it intact. This is the exact plain-text-vs-json regression guard.
    const shell = createShell({
      "--json cookies get": { stdout: "session=secret\ncsrf=tok\n" },
      "--json storage local get": { stdout: REAL_STORAGE_GET },
    });
    const adapter = createLocalAdapter({ runShell: shell });
    const context = { artifact_root: root, idFactory: ids() };
    const start = await adapter.start_session(
      { url: "https://app.local", profile_key: "user" },
      context,
    );
    await adapter.stop_session({ session_id: start.session_id }, context);

    const persisted = await readProfile({ artifact_root: root }, "user");
    assert.deepEqual(persisted, SAVED_STATE, "plain-text capture is a failure, not a clobber");
  });
});

// --- reseed emits one command per cookie / entry, never a JSON blob ----------

test("start_session reseed emits one `cookies set` per cookie and one `storage local set` per entry", async () => {
  await withTempRoot(async (root) => {
    const state = {
      cookies: [
        { name: "session", value: "secret", domain: "app.local", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
        { name: "csrf", value: "tok2", domain: "app.local", path: "/api", expires: 1893456000 },
      ],
      origins: [
        { origin: "https://app.local", localStorage: [{ name: "k", value: "v" }, { name: "k2", value: "v2" }] },
      ],
    };
    await writeProfile({ artifact_root: root }, "user", state);

    const shell = createShell();
    const adapter = createLocalAdapter({ runShell: shell });
    await adapter.start_session(
      { url: "https://app.local", profile_key: "user" },
      { artifact_root: root, idFactory: ids() },
    );

    const cookieSets = shell.calls.filter((c) => c.includes("cookies set"));
    assert.equal(cookieSets.length, 2, "one `cookies set` per cookie");
    assert.ok(
      cookieSets[0].includes(
        "cookies set 'session' 'secret' --domain 'app.local' --path '/' --httpOnly --secure --sameSite 'Lax'",
      ),
      `first cookie command shape: ${cookieSets[0]}`,
    );
    assert.ok(!cookieSets[0].includes("--expires"), "a session cookie (-1) omits --expires");
    assert.ok(
      cookieSets[1].includes(
        "cookies set 'csrf' 'tok2' --domain 'app.local' --path '/api' --expires '1893456000'",
      ),
      `second cookie command shape: ${cookieSets[1]}`,
    );
    assert.ok(
      !cookieSets[1].includes("--httpOnly") && !cookieSets[1].includes("--secure"),
      "absent flags are omitted",
    );

    const storageSets = shell.calls.filter((c) => c.includes("storage local set"));
    assert.equal(storageSets.length, 2, "one `storage local set` per entry");
    assert.ok(storageSets[0].includes("storage local set 'k' 'v'"), storageSets[0]);
    assert.ok(storageSets[1].includes("storage local set 'k2' 'v2'"), storageSets[1]);

    // never a JSON array blob (the old, meaningless shape)
    assert.ok(!shell.calls.some((c) => c.includes("set '[{")), "no JSON blob sent to set commands");
  });
});

// --- capture-shape -> profile -> reseed round-trip ---------------------------

test("capture-shape -> profile -> reseed reconstructs the same cookies/localStorage", async () => {
  await withTempRoot(async (root) => {
    // Session A: capture from the real agent-browser payloads and persist.
    const shellA = createShell({
      "--json cookies get": { stdout: REAL_COOKIES_GET },
      "--json storage local get": { stdout: REAL_STORAGE_GET },
    });
    const adapterA = createLocalAdapter({ runShell: shellA });
    const ctxA = { artifact_root: root, idFactory: ids() };
    const a = await adapterA.start_session({ url: "https://app.local", profile_key: "user" }, ctxA);
    await adapterA.stop_session({ session_id: a.session_id }, ctxA);

    const persisted = await readProfile({ artifact_root: root }, "user");
    assert.deepEqual(persisted.cookies, [CAPTURED_COOKIE]);
    assert.deepEqual(
      persisted.origins,
      [{ origin: "https://app.local", localStorage: [{ name: "k", value: "v" }] }],
    );

    // Session B: reseed the persisted profile; the emitted commands must carry
    // the captured values verbatim.
    const shellB = createShell();
    const adapterB = createLocalAdapter({ runShell: shellB });
    await adapterB.start_session(
      { url: "https://app.local", profile_key: "user" },
      { artifact_root: root, idFactory: ids() },
    );

    const cookieSet = shellB.calls.find((c) => c.includes("cookies set"));
    const storageSet = shellB.calls.find((c) => c.includes("storage local set"));
    assert.ok(
      cookieSet.includes(
        "cookies set 'session' 'secret' --domain 'app.local' --path '/' --httpOnly --secure --sameSite 'Lax'",
      ),
      cookieSet,
    );
    assert.ok(storageSet.includes("storage local set 'k' 'v'"), storageSet);
  });
});
