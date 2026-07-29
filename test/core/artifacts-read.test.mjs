import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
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

