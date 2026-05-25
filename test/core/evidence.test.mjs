import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { writeEvidenceArtifact } from "../../src/core/evidence.mjs";

function ids() {
  let next = 0;
  return () => `fixed-${++next}`;
}

async function tempArtifactRoot() {
  return mkdtemp(path.join(tmpdir(), "browsey-evidence-test-"));
}

test("writes JSON evidence to the local file artifact store by default", async () => {
  const artifactRoot = await tempArtifactRoot();

  const result = await writeEvidenceArtifact(
    {
      artifact_root: artifactRoot,
      trace_id: "trc_local",
      action_id: "act_local",
      idFactory: ids(),
    },
    {
      kind: "page_map",
      name: "after click",
      session_id: "bsn_1",
      data: {
        url: "https://example.com/account",
        value: "super-secret",
        note: "Bearer abc123 and fc_test_secret",
      },
    },
  );

  assert.equal(result.evidence_id, "evd_fixed1");
  assert.equal(result.trace_id, "trc_local");
  assert.equal(result.action_id, "act_local");
  assert.equal(result.session_id, "bsn_1");
  assert.equal(result.kind, "page_map");
  assert.equal(result.name, "after click");
  assert.equal(result.content_type, "application/json");
  assert.equal(result.ref.kind, "file");
  assert.match(result.ref.path, /\/evidence\/trc_local\/evd_fixed1-after_click\.json$/);
  assert.equal(Object.hasOwn(result, "data"), false);

  const content = JSON.parse(await readFile(result.ref.path, "utf8"));
  assert.deepEqual(content, {
    url: "https://example.com/account",
    value: "[redacted]",
    note: "[redacted-bearer-token] and [redacted-firecrawl-key]",
  });
});

test("writes evidence through an injected managed artifact store", async () => {
  const writes = [];
  const artifactStore = {
    async writeEvidenceArtifact(artifact) {
      writes.push(artifact);
      return {
        kind: "managed",
        id: artifact.evidence_id,
        url: `https://dexter.test/evidence/${artifact.evidence_id}`,
      };
    },
  };

  const result = await writeEvidenceArtifact(
    {
      artifact_store: artifactStore,
      trace_id: "trc_managed",
      action_id: "act_managed",
      idFactory: ids(),
    },
    {
      kind: "observation",
      name: "snapshot",
      data: "Visible text with fc-live-secret",
      metadata: {
        access_token: "access-secret",
      },
    },
  );

  assert.equal(writes.length, 1);
  assert.equal(writes[0].evidence_id, "evd_fixed1");
  assert.equal(writes[0].content_type, "text/plain");
  assert.equal(writes[0].data, "Visible text with [redacted-firecrawl-key]");
  assert.deepEqual(writes[0].metadata, { access_token: "[redacted]" });
  assert.deepEqual(result.ref, {
    kind: "managed",
    id: "evd_fixed1",
    url: "https://dexter.test/evidence/evd_fixed1",
  });
  assert.equal(Object.hasOwn(result, "data"), false);
});
