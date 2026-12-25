import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import {
  browseyRoot,
  createFileArtifactStore,
  readEvidenceArtifact,
} from "../../src/core/artifacts.mjs";

async function tempRoot() {
  return mkdtemp(path.join(tmpdir(), "browsey-readable-artifacts-"));
}

test("file artifact store reads owned evidence by exact ID across store instances", async () => {
  const root = await tempRoot();
  const first = createFileArtifactStore({ root });
  await first.writeEvidenceArtifact({
    evidence_id: "evd_abc123",
    trace_id: "trc_fixture",
    kind: "screenshot",
    name: "screenshot",
    content_type: "image/png",
    data: Buffer.from("image-bytes"),
  });

  const second = createFileArtifactStore({ root });
  const artifact = await second.readEvidenceArtifact("evd_abc123");
  assert.equal(artifact.evidence_id, "evd_abc123");
  assert.equal(artifact.content_type, "image/png");
  assert.equal(artifact.byte_length, 11);
  assert.equal(artifact.data.toString("utf8"), "image-bytes");
  assert.equal(Object.hasOwn(artifact, "path"), false);
});

test("readEvidenceArtifact uses an injected readable store", async () => {
  const expected = Buffer.from("managed");
  const result = await readEvidenceArtifact(
    {
      artifact_store: {
        async readEvidenceArtifact(evidenceId) {
          assert.equal(evidenceId, "evd_managed1");
          return {
            evidence_id: evidenceId,
            content_type: "image/jpeg",
            data: expected,
          };
        },
      },
    },
    "evd_managed1",
  );
  assert.equal(result.data, expected);
});

test("evidence lookup rejects path-shaped and malformed IDs", async () => {
  const store = createFileArtifactStore({ root: await tempRoot() });
  for (const value of [
    "../evd_escape",
    "evd_a/b",
    "evd_UPPER",
    "trc_not_evidence",
    "",
  ]) {
    await assert.rejects(store.readEvidenceArtifact(value), /evidence id/i);
  }
  assert.equal(await store.readEvidenceArtifact("evd_missing"), null);
});


test("browseyRoot prefers artifact_root, then BROWSEY_ARTIFACT_ROOT, then BROWSEY_HOME, then ~/.browsey", () => {
  const saved = {
    BROWSEY_ARTIFACT_ROOT: process.env.BROWSEY_ARTIFACT_ROOT,
    BROWSEY_HOME: process.env.BROWSEY_HOME,
  };
  try {
    delete process.env.BROWSEY_ARTIFACT_ROOT;
    delete process.env.BROWSEY_HOME;
    assert.equal(browseyRoot(), path.join(homedir(), ".browsey"));

    process.env.BROWSEY_HOME = "/srv/browsey-home";
    assert.equal(browseyRoot(), "/srv/browsey-home");
    assert.equal(browseyRoot({ artifact_root: "/ctx/root" }), "/ctx/root");

    process.env.BROWSEY_ARTIFACT_ROOT = "/srv/artifacts";
    assert.equal(browseyRoot(), "/srv/artifacts");

    for (const blank of ["", "   "]) {
      process.env.BROWSEY_ARTIFACT_ROOT = blank;
      process.env.BROWSEY_HOME = "/srv/browsey-home";
      assert.equal(browseyRoot(), "/srv/browsey-home");
      process.env.BROWSEY_HOME = blank;
      assert.equal(browseyRoot(), path.join(homedir(), ".browsey"));
    }

    process.env.BROWSEY_HOME = "relative/home";
    assert.throws(() => browseyRoot(), /absolute path/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
