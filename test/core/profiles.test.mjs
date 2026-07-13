import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  emptyStorageState,
  readProfile,
  writeProfile,
} from "../../src/core/profiles.mjs";
import { createFileArtifactStore } from "../../src/core/artifacts.mjs";

async function withTempRoot(run) {
  const root = await mkdtemp(path.join(tmpdir(), "browsey-profiles-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const SAMPLE_STATE = {
  cookies: [
    { name: "session", value: "abc123", domain: "app.local", path: "/" },
  ],
  origins: [
    {
      origin: "http://app.local",
      localStorage: [{ name: "flag", value: "1" }],
    },
  ],
};

test("writeProfile then readProfile round-trips storage_state under the artifact root", async () => {
  await withTempRoot(async (root) => {
    const context = { artifact_root: root };
    const written = await writeProfile(context, "clerk-dev-user", SAMPLE_STATE);
    assert.equal(written.profile_key, "clerk-dev-user");
    assert.match(written.path, /profiles[/\\]clerk-dev-user\.json$/);

    const read = await readProfile(context, "clerk-dev-user");
    assert.deepEqual(read, SAMPLE_STATE);
  });
});

test("writeProfile writes raw cookie values without redaction", async () => {
  await withTempRoot(async (root) => {
    const context = { artifact_root: root };
    await writeProfile(context, "auth", SAMPLE_STATE);
    const onDisk = JSON.parse(
      await readFile(path.join(root, "profiles", "auth.json"), "utf8"),
    );
    // The decisive property: writeEvidenceArtifact would redact the cookie
    // value (a "value" key) to [redacted]. Profiles must NOT.
    assert.equal(onDisk.cookies[0].value, "abc123");
    assert.equal(onDisk.origins[0].localStorage[0].value, "1");
    assert.equal((await stat(path.join(root, "profiles", "auth.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(root, "profiles"))).mode & 0o777, 0o700);
  });
});

test("readProfile returns null for an unknown profile key", async () => {
  await withTempRoot(async (root) => {
    const result = await readProfile({ artifact_root: root }, "missing");
    assert.equal(result, null);
  });
});

test("profile keys with unsafe characters are sanitized into the filename", async () => {
  await withTempRoot(async (root) => {
    const context = { artifact_root: root };
    await writeProfile(context, "team/user:1", SAMPLE_STATE);
    const read = await readProfile(context, "team/user:1");
    assert.deepEqual(read, SAMPLE_STATE);
  });
});

test("emptyStorageState is a valid empty Playwright storage_state", () => {
  assert.deepEqual(emptyStorageState(), { cookies: [], origins: [] });
});

test("createFileArtifactStore exposes additive readProfile/writeProfile methods", async () => {
  await withTempRoot(async (root) => {
    const store = createFileArtifactStore({ root });
    assert.equal(typeof store.writeProfile, "function");
    assert.equal(typeof store.readProfile, "function");

    await store.writeProfile("via-store", SAMPLE_STATE);
    const read = await store.readProfile("via-store");
    assert.deepEqual(read, SAMPLE_STATE);
  });
});

test("readProfile/writeProfile route through a managed store when present", async () => {
  const calls = [];
  const managedStore = {
    async writeEvidenceArtifact() {},
    async writeTraceEvent() {},
    async writeProfile(key, state) {
      calls.push({ op: "write", key, state });
      return { profile_key: key, path: `mem://${key}` };
    },
    async readProfile(key) {
      calls.push({ op: "read", key });
      return SAMPLE_STATE;
    },
  };
  const context = { artifact_store: managedStore };

  await writeProfile(context, "k", SAMPLE_STATE);
  const read = await readProfile(context, "k");
  assert.deepEqual(read, SAMPLE_STATE);
  assert.deepEqual(
    calls.map((c) => c.op),
    ["write", "read"],
  );
});
