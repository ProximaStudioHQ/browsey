import assert from "node:assert/strict";
import test from "node:test";

import {
  CAPTURE_LIMITS,
  CAPTURE_REASON,
  createCaptureDocument,
  createCaptureRecord,
  computeCaptureDigest,
  verifyCaptureDigest,
} from "../../src/capture/schema.mjs";
import {
  createCaptureId,
  createCaptureRecordId,
  createRecipeRunId,
  createValidationId,
} from "../../src/core/ids.mjs";

const CAPTURE_ID = "bcp_0123456789abcdef";

test("capture, Recipe-run, and validation IDs use their closed prefixes", () => {
  const idFactory = () => "01234567-89ab-cdef-0123-456789abcdef";

  assert.equal(createCaptureId(idFactory), "bcp_0123456789abcdef0123456789abcdef");
  assert.equal(
    createCaptureRecordId(idFactory),
    "bcr_0123456789abcdef0123456789abcdef",
  );
  assert.equal(
    createRecipeRunId(idFactory),
    "bsy_run_0123456789abcdef0123456789abcdef",
  );
  assert.equal(
    createValidationId(idFactory),
    "val_0123456789abcdef0123456789abcdef",
  );
});

test("capture documents start open and contain no caller-controlled fields", () => {
  const document = createCaptureDocument({
    capture_id: CAPTURE_ID,
    now: () => "2026-07-27T10:00:00.000Z",
    metadata: { token: "must-not-survive" },
  });

  assert.deepEqual(document, {
    schema_version: 1,
    capture_id: CAPTURE_ID,
    state: "open",
    created_at: "2026-07-27T10:00:00.000Z",
    updated_at: "2026-07-27T10:00:00.000Z",
    finalized_at: null,
    operation_count: 0,
    next_sequence: 1,
    binding: { provider: null, session_id: null },
    records: [],
    final_digest: null,
  });
});

test("start records retain only safe URL and opaque profile requirement", () => {
  const secret = "SYNTHETIC_CAPTURE_SECRET";
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "start_session",
    provider: "steel",
    input: {
      url: "https://example.test/start",
      profile_key: "private-profile",
      storage_state: `/tmp/${secret}.json`,
      metadata: { authorization: secret },
      provider_handle: secret,
    },
    receipt: successfulReceipt("start_session", {
      session_id: "bsn_session",
      current_url: "https://example.test/start",
      session: {
        provider_handle: secret,
        cdp_url: `wss://example.test/${secret}`,
      },
      output: { raw: secret },
    }),
    now: () => "2026-07-27T10:00:01.000Z",
  });

  assert.equal(record.candidate.kind, "start_session");
  assert.equal(record.candidate.url, "https://example.test/start");
  assert.equal(record.candidate.profile_required, true);
  assert.equal(record.session_id, "bsn_session");
  assert.equal(record.representability.status, "representable");
  assert.doesNotMatch(JSON.stringify(record), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(record), /private-profile|storage_state|cdp_url/);
});

test("typed navigation records safe URL and passed URL proof only", () => {
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "run_action",
    provider: "local",
    input: {
      session_id: "bsn_session",
      action: { type: "navigate", url: "https://example.test/golf" },
      postcondition: { kind: "url_contains", text: "/golf" },
      metadata: { note: "drop me" },
    },
    receipt: successfulReceipt("run_action", {
      session_id: "bsn_session",
      action: {
        proof: {
          passed: true,
          items: [
            { source: "intrinsic", kind: "navigation_observed", passed: true },
            {
              source: "caller",
              kind: "url_contains",
              passed: true,
              details: { url: "https://example.test/golf" },
            },
          ],
          unknown: "drop me",
        },
      },
    }),
  });

  assert.deepEqual(record.candidate, {
    kind: "navigate",
    url: "https://example.test/golf",
    proof: { kind: "url_contains", text: "/golf" },
  });
  assert.deepEqual(record.proof, {
    passed: true,
    items: [
      { source: "intrinsic", kind: "navigation_observed", passed: true },
      { source: "caller", kind: "url_contains", passed: true },
    ],
  });
  assert.equal(record.representability.status, "representable");
});

test("redacted URLs are never retained as executable candidates", () => {
  const secret = "SYNTHETIC_URL_SECRET";
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "run_action",
    input: {
      session_id: "bsn_session",
      action: {
        type: "navigate",
        url: `https://example.test/golf?token=${secret}`,
      },
      postcondition: { kind: "url_changed" },
    },
    receipt: successfulReceipt("run_action"),
  });

  assert.equal(record.candidate, null);
  assert.deepEqual(record.representability, {
    status: "unrepresentable",
    reason: {
      code: CAPTURE_REASON.REDACTED_REQUIRED_INPUT,
      message: "The operation URL was redacted and cannot be compiled into Recipe v1.",
    },
  });
  assert.doesNotMatch(JSON.stringify(record), new RegExp(secret));
});

test("only an exact semantic link click with a URL proof is representable", () => {
  const representable = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "run_action",
    input: {
      session_id: "bsn_session",
      action: {
        type: "click",
        target: {
          ref: "e42",
          role: "link",
          name: "Friday tee times",
          exact: true,
        },
      },
      postcondition: { kind: "url_changed" },
    },
    receipt: successfulReceipt("run_action", {
      action: {
        proof: {
          passed: true,
          items: [
            { source: "caller", kind: "url_changed", passed: true },
          ],
        },
      },
    }),
  });
  assert.deepEqual(representable.candidate, {
    kind: "follow_link",
    target: { role: "link", name: "Friday tee times", exact: true },
    proof: { kind: "url_changed" },
  });
  assert.doesNotMatch(JSON.stringify(representable), /e42/);

  for (const action of [
    {
      type: "click",
      target: { role: "button", name: "Friday tee times", exact: true },
    },
    {
      type: "click",
      target: { role: "link", name: "Friday tee times", exact: false },
    },
    {
      type: "fill",
      target: { role: "textbox", name: "Email", exact: true },
      value: "private@example.test",
    },
  ]) {
    const record = createCaptureRecord({
      capture_id: CAPTURE_ID,
      operation: "run_action",
      input: {
        session_id: "bsn_session",
        action,
        postcondition: { kind: "url_changed" },
      },
      receipt: successfulReceipt("run_action"),
    });
    assert.equal(record.candidate, null);
    assert.equal(
      record.representability.reason.code,
      CAPTURE_REASON.UNSUPPORTED_ACTION,
    );
    assert.doesNotMatch(JSON.stringify(record), /private@example\.test/);
  }
});

test("page-map records strip executable and form-value fields", () => {
  const secret = "SYNTHETIC_FORM_VALUE";
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "page_map",
    input: { session_id: "bsn_session", include_selectors: true },
    receipt: successfulReceipt("page_map", {
      page_map: {
        source: "agent-browser",
        scope: "viewport",
        url: "https://example.test/availability",
        text: "Friday availability",
        content_complete: true,
        truncated: false,
        content_truncated: false,
        text_truncated: false,
        elements: [
          {
            ref: "e1",
            role: "link",
            label: "Tee time 07:30",
            text: "Reserve",
            value: secret,
            selectors: ["#secret"],
            bounds: { x: 1, y: 2 },
          },
        ],
        content: [
          {
            ref: "e2",
            role: "heading",
            text: "Friday availability",
            value: secret,
          },
        ],
      },
    }),
  });

  assert.deepEqual(record.candidate, {
    kind: "page_map",
    page_map: {
      url: "https://example.test/availability",
      text: "Friday availability",
      content_complete: true,
      elements: [
        { role: "link", name: "Tee time 07:30", text: "Reserve" },
      ],
      content: [{ role: "heading", text: "Friday availability" }],
    },
  });
  assert.equal(record.representability.status, "representable");
  assert.doesNotMatch(
    JSON.stringify(record),
    new RegExp(`${secret}|#secret|"ref"|"bounds"|"value"`),
  );
});

test("capture-side page-map bounding fails closed when it removes observations", () => {
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "page_map",
    input: { session_id: "bsn_session" },
    receipt: successfulReceipt("page_map", {
      page_map: {
        content_complete: true,
        elements: Array.from(
          { length: CAPTURE_LIMITS.MAX_PAGE_MAP_ITEMS + 1 },
          (_, index) => ({ role: "link", label: `Item ${index}` }),
        ),
        content: [],
      },
    }),
  });

  assert.equal(record.candidate.page_map.content_complete, false);
  assert.equal(
    record.representability.reason.code,
    CAPTURE_REASON.INCOMPLETE_OBSERVATION,
  );
});

test("screenshots are discovery-only and retain only normalized evidence refs", () => {
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "screenshot",
    input: { session_id: "bsn_session", path: "/secret/requested.png" },
    receipt: successfulReceipt("screenshot", {
      evidence: {
        screenshot: {
          evidence_id: "evd_123",
          trace_id: "trc_123",
          kind: "screenshot",
          content_type: "image/png",
          ref: { kind: "file", path: "/safe/evidence.png" },
          provider_handle: "private",
        },
      },
    }),
  });

  assert.equal(record.candidate, null);
  assert.equal(record.discovery_only, true);
  assert.equal(record.representability.status, "discovery_only");
  assert.deepEqual(record.evidence_refs, [
    {
      evidence_id: "evd_123",
      trace_id: "trc_123",
      kind: "screenshot",
      content_type: "image/png",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(record), /provider_handle|requested|safe\/evidence/);
});

test("capture evidence drops CDP, provider, and secret-bearing references", () => {
  const record = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "screenshot",
    input: { session_id: "bsn_session" },
    receipt: successfulReceipt("screenshot", {
      evidence: {
        unsafe: [
          { kind: "cdp", ref: "wss://cdp.provider.test/session" },
          { kind: "artifact", ref: "https://provider.test/secret" },
          { kind: "artifact", ref: "opaque://evd?token=secret" },
        ],
        safe: {
          evidence_id: "evd_safe",
          trace_id: "trc_safe",
          kind: "screenshot",
          content_type: "image/png",
          ref: "opaque://evd_safe",
        },
      },
    }),
  });

  assert.deepEqual(record.evidence_refs, [{
    evidence_id: "evd_safe",
    trace_id: "trc_safe",
    kind: "screenshot",
    content_type: "image/png",
    ref: "opaque://evd_safe",
  }]);
  assert.doesNotMatch(
    JSON.stringify(record.evidence_refs),
    /provider\.test|wss:\/\/|cdp|token=secret/i,
  );
});

test("failures and generic operations are recorded but cannot be promoted", () => {
  const failed = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "run_action",
    input: {
      session_id: "bsn_session",
      action: { type: "navigate", url: "https://example.test" },
      postcondition: { kind: "url_changed" },
    },
    receipt: {
      ...successfulReceipt("run_action"),
      ok: false,
      status: "blocked",
      label: "captcha_required",
      human_required: true,
      error: { message: "raw provider error must not survive" },
    },
  });
  assert.equal(failed.candidate, null);
  assert.equal(
    failed.representability.reason.code,
    CAPTURE_REASON.FAILED_OPERATION,
  );
  assert.deepEqual(failed.failure, {
    status: "blocked",
    label: "captcha_required",
    human_required: true,
    challenge: false,
  });

  const command = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "run_command",
    input: {
      session_id: "bsn_session",
      command: ["fill", "#password", "super-secret"],
    },
    receipt: successfulReceipt("run_command", {
      output: { stdout: "super-secret" },
    }),
  });
  assert.equal(command.candidate, null);
  assert.equal(
    command.representability.reason.code,
    CAPTURE_REASON.UNSUPPORTED_OPERATION,
  );
  assert.doesNotMatch(JSON.stringify(command), /super-secret|#password/);
});

test("final digests are canonical and verification detects record tampering", () => {
  const first = createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "stop_session",
    input: { session_id: "bsn_session" },
    receipt: successfulReceipt("stop_session", {
      session_id: "bsn_session",
      status: "stopped",
    }),
  });
  const second = JSON.parse(JSON.stringify(first));
  second.sequence = 1;
  second.record_id = "bcr_0123456789abcdef";
  second.state = "completed";
  second.reserved_at = "2026-07-27T10:00:02.000Z";
  const preimage = {
    ...createCaptureDocument({ capture_id: CAPTURE_ID }),
    binding: { provider: "local", session_id: "bsn_session" },
    records: [second],
  };
  const digest = computeCaptureDigest(preimage);
  const document = {
    ...preimage,
    state: "finalized",
    operation_count: 1,
    next_sequence: 2,
    final_digest: digest,
    finalized_at: "2026-07-27T10:00:03.000Z",
  };

  assert.equal(verifyCaptureDigest(document), true);
  document.records[0].status = "tampered";
  assert.equal(verifyCaptureDigest(document), false);
});

function successfulReceipt(operation, overrides = {}) {
  return {
    ok: true,
    operation,
    session_id: "bsn_session",
    action_id: "act_action",
    trace_id: "trc_trace",
    provider: "local",
    status: "succeeded",
    label: "task_succeeded",
    current_url: "https://example.test/",
    evidence: {},
    challenge: null,
    human_required: false,
    ...overrides,
  };
}

test("a step that names a typed value can't become part of a Recipe", () => {
  const click = (name, typed) => createCaptureRecord({
    capture_id: CAPTURE_ID,
    operation: "run_action",
    provider: "local",
    input: {
      session_id: "bsn_session",
      action: { type: "click", target: { role: "link", name, exact: true } },
      postcondition: { kind: "url_contains", text: "/account" },
    },
    receipt: successfulReceipt("run_action", {
      session_id: "bsn_session",
      action: { proof: { kind: "url_contains", passed: true } },
    }),
    typed_values: [typed],
    now: () => "2026-07-27T10:00:01.000Z",
  });

  const named = click("Account of kiln-7731", "kiln-7731");
  assert.equal(named.candidate, null);
  assert.equal(named.representability.reason.code, "redacted_required_input");
  assert.doesNotMatch(JSON.stringify(named), /kiln/);
  assert.equal(click("Account of KILN-7731", "kiln-7731").candidate, null);
  assert.equal(click("Account", "link").candidate.kind, "follow_link");
});
