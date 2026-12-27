import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  containsKnownValueInAnyCase,
  redactEvidenceData,
  redactEvidenceString,
  redactKnownValues,
  redactPublicUrl,
  sanitizePublicEvidenceOutput,
  sanitizePublicEvidenceRef,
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
  assert.match(result.ref.path, /\/evidence\/trc_local\/evd_fixed1\.after_click\.json$/);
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

test("a random ID ending in fc keeps its evidence path through redaction", async () => {
  const artifact = await writeEvidenceArtifact({
    artifact_root: await tempArtifactRoot(),
    idFactory: () => "b681386432c44b35a47f02ec29f70bfc",
  }, { name: "verification-failure", content_type: "image/png", data: Buffer.from("image") });
  const safe = redactEvidenceData({ path: artifact.ref.path, note: "key fc-secret" });
  assert.equal(safe.path, artifact.ref.path);
  assert.equal(await readFile(safe.path, "utf8"), "image");
  assert.equal(safe.note, "key [redacted-firecrawl-key]");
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

test("public evidence refs admit opaque handles and reject local, provider, CDP, and secret refs", () => {
  assert.equal(sanitizePublicEvidenceRef("opaque://evd_fixture"), "opaque://evd_fixture");
  assert.equal(sanitizePublicEvidenceRef("evidence/evd_fixture"), "evidence/evd_fixture");

  for (const value of [
    "/Users/private/evidence.png",
    "C:\\private\\evidence.png",
    "../private/evidence.png",
    "file:///private/evidence.png",
    "wss://cdp.provider.test/session",
    "https://provider.test/evidence/handle",
    "provider://raw-handle",
    "opaque://evd_fixture?token=secret",
    "Bearer secret",
  ]) {
    assert.equal(sanitizePublicEvidenceRef(value), null, value);
  }
});

test("public evidence output projects evidence refs to the provider-neutral closed fields", () => {
  const output = sanitizePublicEvidenceOutput({
    evidence_refs: [
      {
        kind: "screenshot",
        evidence_id: "evd_fixture",
        trace_id: "trc_fixture",
        content_type: "image/png",
        ref: { kind: "file", path: "/private/evidence.png" },
        provider_handle: "raw-provider-id",
        cdp_url: "wss://provider.test/cdp",
      },
      {
        kind: "artifact",
        evidence_id: "evd_safe",
        trace_id: "trc_fixture",
        content_type: "application/json",
        ref: "opaque://evd_safe",
      },
      {
        kind: "screenshot",
        evidence_id: "evd_idonly",
        content_type: "image/png",
      },
    ],
    evidence: {
      local: {
        kind: "screenshot",
        evidence_id: "evd_nested",
        trace_id: "trc_fixture",
        content_type: null,
        byte_length: 345,
        width: 640,
        height: 360,
        format: "jpeg",
        detail: "low",
        annotated: true,
        ref: { kind: "file", path: "/private/nested.png" },
      },
      provider: {
        kind: "cdp",
        ref: "wss://cdp.provider.test/session",
      },
    },
  });

  assert.deepEqual(output.evidence_refs, [
    {
      evidence_id: "evd_fixture",
      trace_id: "trc_fixture",
      kind: "screenshot",
      content_type: "image/png",
      ref: "evidence:evd_fixture",
    },
    {
      evidence_id: "evd_safe",
      trace_id: "trc_fixture",
      kind: "artifact",
      content_type: "application/json",
      ref: "opaque://evd_safe",
    },
    {
      evidence_id: "evd_idonly",
      kind: "screenshot",
      content_type: "image/png",
      ref: "evidence:evd_idonly",
    },
  ]);
  assert.deepEqual(output.evidence, {
    local: {
      evidence_id: "evd_nested",
      trace_id: "trc_fixture",
      kind: "screenshot",
      content_type: null,
      byte_length: 345,
      width: 640,
      height: 360,
      format: "jpeg",
      detail: "low",
      annotated: true,
      ref: "evidence:evd_nested",
    },
  });
  assert.doesNotMatch(JSON.stringify(output), /private|provider|cdp/i);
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

test("redactKnownValues recognizes a value however JSON, HTML or an address writes it", () => {
  const value = 'Zq"9\\x & <b>v';
  const inJson = JSON.stringify(value);
  const inHtml = "Zq&quot;9\\x &amp; &#60;b&#x3e;v";
  for (const text of [
    value,
    inJson,
    JSON.stringify({ nested: inJson }),
    inHtml,
    JSON.stringify(inHtml),
    encodeURIComponent(value),
    `?q=${encodeURIComponent(inJson)}`,
    inJson.replaceAll("<", "\\u003c").replaceAll("&", "\\x26"),
  ]) {
    assert.equal(redactKnownValues(`typed ${text}!`, [value]), "[redacted-command-value]", text);
  }
  assert.equal(redactKnownValues("a page\n shows  it", ["shows it "]), "[redacted-command-value]");
  for (const text of ["Zq 9x", 'a \\ and a "quote" &amp; more', "100% &unknown; \\u00"]) {
    assert.equal(redactKnownValues(text, [value]), text);
  }
});

test("redactKnownValues leaves no value behind in any part of an address", () => {
  const hidden = (url, value) => redactKnownValues({ url }, [value]).url;
  for (const url of [
    "https://a.test/x?Quillon-7731",
    "https://a.test/x?q=1&Quillon-7731=2",
    "mailto:Quillon-7731",
    "data:text/plain,Quillon-7731",
  ]) {
    assert.doesNotMatch(hidden(url, "Quillon-7731"), /Quillon/, url);
  }
  assert.equal(
    hidden("https://a.test:81/x?q=one&two#three", "one&two#three"),
    "https://a.test:81/[redacted-command-value]",
  );
  assert.equal(hidden("https://a.test/x?q=1", "red"), "https://a.test/x?q=1");
  assert.match(hidden("https://a.test/x?q=red&p=2", "red"), /x\?q=%5Bredacted.*&p=2$/);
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

test("redactKnownValues reads a value through every layer around it", () => {
  const value = "a+b&c";
  const layered = 'x+y %252520 \\\\\\\\" &amp;amp;amp; ' +
    encodeURIComponent(encodeURIComponent(value)).replaceAll("%", "&#37;");
  assert.equal(redactKnownValues(layered, [value]), "[redacted-command-value]");
  assert.equal(redactKnownValues(layered.slice(0, 30), [value]), layered.slice(0, 30));
  assert.doesNotMatch(
    // Synthetic URL used to verify credential handling.
    // secretlint-disable-next-line @secretlint/secretlint-rule-basicauth
    redactKnownValues({ url: "https://kiln:glaze@a.test/x" }, ["kiln:glaze"]).url,
    /kiln|glaze/,
  );
  assert.equal(redactKnownValues({ url: "https://a.test/x" }, [":"]).url, "https://a.test/x");
  assert.equal(containsKnownValueInAnyCase("https://a.test/%4d%79SECRET", ["MySecret"]), true);
});

test("redactKnownValues doesn't hide text over one or two letters of a padded value", () => {
  assert.equal(redactKnownValues("a page about tea", ["  a  "]), "a page about tea");
  assert.equal(redactKnownValues("[  a  ]", ["  a  "]), "[redacted-command-value]");
});

test("redactKnownValues recognizes a value while it is being typed", () => {
  const typing = [{ typing: "comments (3)" }];
  for (const text of ["com", "now: comm", '{"text":"comments"}', "?q=comments%20(", "comments (3)"]) {
    assert.equal(redactKnownValues(text, typing), "[redacted-command-value]", text);
  }
  for (const text of ["co", "component mounted", "Request complete", "telecom ready"]) {
    assert.equal(redactKnownValues(text, typing), text);
  }
  // Typing can pause at a space, with the page's own words right after it.
  const passphrase = [{ typing: "correct horse battery" }];
  for (const text of ["correct is weak", "correct horse is weak"]) {
    assert.equal(redactKnownValues(text, passphrase), "[redacted-command-value]", text);
  }
  assert.equal(redactKnownValues("corrected", passphrase), "corrected");
  assert.equal(redactKnownValues("now Qu", [{ typing: "  Qu  illon" }]), "now Qu");
  assert.equal(redactKnownValues("now Qu i", [{ typing: "  Qu  illon" }]), "[redacted-command-value]");
  const url = (value) => redactKnownValues({ url: value }, typing).url;
  assert.equal(url("https://api.example.com/component.js"), "https://api.example.com/component.js");
  assert.doesNotMatch(url("https://api.example.com/search?q=comme"), /comme/);
});
