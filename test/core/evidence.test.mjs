import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  redactEvidenceData,
  redactEvidenceString,
  redactKnownValues,
  redactPublicUrl,
  writeEvidenceArtifact,
} from "../../src/core/evidence.mjs";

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
  assert.equal((await stat(result.ref.path)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(result.ref.path))).mode & 0o777, 0o700);
});

test("redactEvidenceString scrubs secret-shaped substrings beyond Bearer/fc-", () => {
  const cases = [
    ["https://api/x?token=eyJabc.def.ghi", "eyJabc.def.ghi"],
    ["https://api/y?api_key=AKIA-super-secret", "AKIA-super-secret"],
    ["fetch https://user:hunter2@host/z failed", "hunter2"],
    ['logged {"token":"eyJabc.def.ghi"}', "eyJabc.def.ghi"],
    ["document.cookie value=topsecretcookie123", "topsecretcookie123"],
  ];
  for (const [input, secret] of cases) {
    const out = redactEvidenceString(input);
    assert.ok(!out.includes(secret), `secret survived: ${secret} in ${out}`);
  }
});

test("redactEvidenceData redacts sensitive object keys and string secrets together", () => {
  const out = redactEvidenceData({
    url: "https://api/x?token=eyJabc.def.ghi",
    cookie: "abc",
    nested: { authorization: "Bearer zzz", note: "plain text" },
  });
  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes("eyJabc.def.ghi"), "query token scrubbed");
  assert.equal(out.cookie, "[redacted]", "sensitive key redacted structurally");
  assert.equal(out.nested.authorization, "[redacted]", "nested sensitive key redacted");
  assert.equal(out.nested.note, "plain text", "benign text preserved");
});

test("redactPublicUrl removes userinfo and sensitive query values", () => {
  const url = redactPublicUrl(
    "https://person:password@example.test/path?token=secret&safe=visible&sessionid=abc#Bearer xyz",
  );

  assert.doesNotMatch(url, /person|password|secret|sessionid=abc|Bearer xyz/);
  assert.match(url, /safe=visible/);
  assert.match(url, /redacted/);
});

test("redactKnownValues follows encoded echoes through free text and URL components", () => {
  const value = "tenant/a";
  const redacted = redactKnownValues({
    text: "copied tenant%2Fa",
    current_url: "https://tenant-a.example.test/echo/tenant%2Fa?q=tenant%2Fa",
  }, [value]);

  assert.equal(redacted.text, "[redacted-command-value]");
  assert.doesNotMatch(JSON.stringify(redacted), /tenant%2Fa/);
  assert.match(redacted.current_url, /^https:\/\//);
  assert.match(redacted.current_url, /redacted-command-value/);

  const hostname = redactKnownValues(
    { current_url: "https://tenant.example.test/account" },
    ["tenant"],
  );
  assert.equal(hostname.current_url, "https://[redacted-command-value]");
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
