import assert from "node:assert/strict";
import test from "node:test";

import { runActionTransaction } from "../../src/actions/runner.mjs";
import { getInternalActionContext } from "../../src/actions/internal-context.mjs";
import { LABEL } from "../../src/core/labels.mjs";

const CAPABILITIES = {
  action_transaction: {
    actions: ["navigate", "click", "fill", "select", "check", "uncheck"],
  },
};

function element(overrides = {}) {
  const role = overrides.role ?? "button";
  const valueObserved = ["textbox", "combobox"].includes(role);
  const checkedObserved = ["checkbox", "radio", "switch"].includes(role);
  return {
    ref: overrides.ref ?? "e1",
    role,
    label: overrides.label ?? "Save",
    text: overrides.text ?? overrides.label ?? "Save",
    value: overrides.value ?? (valueObserved ? "" : null),
    visible: overrides.visible ?? true,
    enabled: overrides.enabled ?? true,
    checked: overrides.checked ?? (checkedObserved ? false : null),
    observed: {
      visible: true,
      enabled: true,
      checked: checkedObserved,
      value: valueObserved,
      ...overrides.observed,
    },
  };
}

function observation(overrides = {}) {
  const elements = overrides.elements ?? [];
  const text = overrides.text ?? "Ready";
  return {
    url: overrides.url ?? "https://example.test/start",
    url_observed: true,
    text,
    text_observed: true,
    text_truncated: false,
    content: overrides.content ?? [{ role: "status", text, visible: true }],
    content_complete: true,
    elements,
    enumeration_complete: true,
    ...overrides,
  };
}

function target(role, name, options = {}) {
  return { role, name, exact: true, ...options };
}

function input(action, postcondition = { kind: "none" }) {
  return {
    session_id: "bsn_1",
    action,
    postcondition,
    timeout_ms: 5000,
    metadata: {},
  };
}

function harness(initialState, options = {}) {
  let state = structuredClone(initialState);
  const calls = [];
  const contexts = [];
  const phases = [];
  let currentTime = 0;

  return {
    calls,
    contexts,
    phases,
    now: () => currentTime,
    setTime(value) {
      currentTime = value;
    },
    async delay(milliseconds) {
      currentTime += milliseconds;
    },
    async observe(observeInput, context) {
      calls.push(["observe", observeInput]);
      contexts.push(getInternalActionContext(context));
      if (options.observe) return options.observe({ state, observeInput, context });
      return { ok: true, state: structuredClone(state) };
    },
    async command(commandInput, context) {
      const argv = commandInput.command;
      calls.push(["command", argv, commandInput.timeout_ms]);
      contexts.push(getInternalActionContext(context));
      if (options.command) {
        const overridden = await options.command({ state, argv, commandInput, context });
        if (overridden !== undefined) return overridden;
      }
      if (argv[0] === "is") {
        const field = argv[1];
        const found = state.elements.find((candidate) => `@${candidate.ref}` === argv[2]);
        return { ok: true, output: { stdout: String(found?.[field]) } };
      }
      if (argv[0] === "get" && argv[1] === "value") {
        const found = state.elements.find((candidate) => `@${candidate.ref}` === argv[2]);
        return { ok: true, output: { stdout: `${found?.value ?? ""}\n` } };
      }
      if (argv[0] === "open") state.url = argv[1];
      if (argv[0] === "click") {
        state.text = "Saved";
        state.content = [{ role: "status", text: "Saved", visible: true }];
      }
      if (["fill", "select"].includes(argv[0])) {
        const found = state.elements.find((candidate) => `@${candidate.ref}` === argv[1]);
        found.value = argv[2];
        found.observed.value = true;
      }
      if (["check", "uncheck"].includes(argv[0])) {
        const found = state.elements.find((candidate) => `@${candidate.ref}` === argv[1]);
        found.checked = argv[0] === "check";
        found.observed.checked = true;
      }
      return { ok: true };
    },
    recordPhase(phase) {
      phases.push(phase);
    },
  };
}

async function run(actionInput, h, overrides = {}) {
  return runActionTransaction({
    input: actionInput,
    provider: "fake",
    capabilities: CAPABILITIES,
    observe: h.observe,
    command: h.command,
    context: { action_id: "act_1", trace_id: "trc_1", trace: false },
    deadline_at: overrides.deadline_at ?? 5000,
    now: h.now,
    delay: h.delay,
    recordPhase: h.recordPhase,
    ...overrides,
  });
}

test("unsupported actions return the exact initialized transaction without provider work", async () => {
  const h = harness(observation());
  const receipt = await run(
    input({ type: "navigate", url: "https://example.test/next" }),
    h,
    { capabilities: { action_transaction: { actions: [] } } },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.UNSUPPORTED_CAPABILITY);
  assert.equal(receipt.action.phase, "validation");
  assert.equal(receipt.action.execution.state, "not_attempted");
  assert.deepEqual(Object.keys(receipt.action), [
    "schema_version", "type", "target", "phase", "execution", "resolution",
    "proof", "effects", "before", "after",
  ]);
  assert.deepEqual(receipt.action.resolution, {
    strategy: "not_applicable", match_count: null, ref: null, re_resolved: false,
  });
  assert.deepEqual(h.calls, []);
});

test("navigate dispatches once, proves the final URL, and redacts public URLs", async () => {
  const h = harness(observation());
  const receipt = await run(
    input({
      type: "navigate",
      url: "https://person:password@example.test/next?token=private&safe=yes",
    }),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.phase, "complete");
  assert.equal(receipt.action.execution.state, "completed");
  assert.equal(receipt.action.proof.items[0].kind, "navigation_observed");
  assert.equal(receipt.action.proof.items[0].passed, true);
  assert.equal(receipt.action.effects.navigation.state, "observed");
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "open").length, 1);
  assert.doesNotMatch(JSON.stringify(receipt), /person|password|token=private/);
});

test("all targeted mutation actions resolve, prove outcomes, and never echo values", async (t) => {
  const cases = [
    {
      name: "click",
      action: { type: "click", target: target("button", "Save") },
      postcondition: { kind: "text_visible", text: "Saved" },
      initial: observation({ elements: [element()] }),
      mutation: "click",
    },
    {
      name: "fill",
      action: {
        type: "fill",
        target: target("textbox", "Email"),
        value: "private-fill-value",
      },
      initial: observation({
        elements: [element({ role: "textbox", label: "Email", value: "" })],
      }),
      mutation: "fill",
      proof: "value_equals",
      secret: "private-fill-value",
    },
    {
      name: "select",
      action: {
        type: "select",
        target: target("combobox", "Country"),
        value: "private-select-value",
      },
      initial: observation({
        elements: [element({ role: "combobox", label: "Country", value: "old" })],
      }),
      mutation: "select",
      proof: "selected_value_equals",
      secret: "private-select-value",
    },
    {
      name: "check",
      action: { type: "check", target: target("checkbox", "Terms") },
      initial: observation({
        elements: [element({ role: "checkbox", label: "Terms", checked: false })],
      }),
      mutation: "check",
      proof: "checked",
    },
    {
      name: "uncheck",
      action: { type: "uncheck", target: target("checkbox", "Terms") },
      initial: observation({
        elements: [element({ role: "checkbox", label: "Terms", checked: true })],
      }),
      mutation: "uncheck",
      proof: "unchecked",
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const h = harness(scenario.initial);
      const receipt = await run(input(scenario.action, scenario.postcondition), h);
      assert.equal(receipt.ok, true);
      assert.equal(receipt.action.execution.state, "completed");
      assert.equal(
        h.calls.filter(([, argv]) => argv?.[0] === scenario.mutation).length,
        1,
      );
      if (scenario.proof) {
        assert.equal(receipt.action.proof.items[0].kind, scenario.proof);
        assert.equal(receipt.action.proof.items[0].passed, true);
      }
      if (scenario.secret) {
        assert.doesNotMatch(JSON.stringify(receipt), new RegExp(scenario.secret));
      }
      assert.ok(h.contexts.every((value) => value?.suppress_raw_evidence === true));
    });
  }
});

test("page_changed proves a CSS-only mutation with a value-safe page signature", async () => {
  let clicked = false;
  const h = harness(observation({ elements: [element()] }), {
    command: ({ argv }) => {
      if (argv[0] === "eval") {
        return {
          ok: true,
          output: { stdout: JSON.stringify(clicked ? "v1:4:bbbb" : "v1:4:aaaa") + "\n" },
        };
      }
      if (argv[0] === "click") {
        clicked = true;
        return { ok: true };
      }
      return undefined;
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "page_changed" },
    ),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.proof.passed, true);
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "click").length, 1);
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "eval").length, 2);
});

test("read-only rendered body text can positively attest text_visible", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "Saved now", visible: null }],
    elements: [element()],
  }), {
    command({ argv }) {
      if (argv[0] === "click") return { ok: true };
      if (argv[0] === "eval") return { ok: true, output: { stdout: "true\n" } };
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "saved now" },
    ),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.proof.items[0].passed, true);
  assert.ok(h.calls.some(([, argv]) => (
    Array.isArray(argv) &&
    argv.length === 2 &&
    argv[0] === "eval" &&
    argv[1].includes("document.body.innerText") &&
    argv[1].includes('"saved now"')
  )));
  assert.doesNotMatch(JSON.stringify(receipt), /Action fixture/);
});

test("text_visible proves normalized rendered text browser-side without serializing a large body", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "The routing rule", visible: null }],
    elements: [element()],
  }), {
    command({ argv }) {
      if (argv[0] === "click") return { ok: true };
      if (argv.join(" ") === "get text body") {
        return { ok: false, label: LABEL.TIMEOUT };
      }
      if (argv[0] === "eval") {
        assert.equal(argv.length, 2);
        assert.match(argv[1], /document\.body\.innerText/);
        assert.match(argv[1], /routing rule/);
        return { ok: true, output: { stdout: "true\n" } };
      }
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "routing rule" },
    ),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.proof.passed, true);
  assert.equal(h.calls.filter(([, argv]) => Array.isArray(argv) && argv.join(" ") === "get text body").length, 0);
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "eval").length, 1);
});

test("a rendered body text miss remains a proved mismatch", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "Ready", visible: null }],
    elements: [element()],
  }), {
    command({ argv }) {
      if (argv[0] === "click") return { ok: true };
      if (argv[0] === "eval") return { ok: true, output: { stdout: "false\n" } };
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "Saved" },
    ),
    h,
    { deadline_at: 1300 },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(receipt.action.proof.passed, false);
  assert.ok(h.calls.some(([, argv]) => argv?.[0] === "eval"));
});

test("rendered body text can override an accessibility mismatch", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "Ready", visible: true }],
    elements: [element()],
  }), {
    command({ argv }) {
      if (argv[0] === "click") return { ok: true };
      if (argv[0] === "eval") return { ok: true, output: { stdout: "true\n" } };
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "rendered saved" },
    ),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.proof.passed, true);
  assert.ok(h.calls.some(([, argv]) => Array.isArray(argv) && argv[0] === "eval"));
});

test("hidden textContent fallback preserves an accessibility mismatch", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "Hidden Saved", visible: false }],
    elements: [element()],
  }), {
    command({ argv }) {
      if (argv[0] === "click") return { ok: true };
      if (argv[0] === "eval") {
        assert.equal(argv.length, 2);
        assert.match(argv[1], /document\.body\.innerText/);
        assert.match(argv[1], /hidden saved/);
        return { ok: true, output: { stdout: "false\n" } };
      }
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "hidden saved" },
    ),
    h,
    { deadline_at: 1300 },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(receipt.action.proof.passed, false);
  assert.ok(h.calls.some(([, argv]) => Array.isArray(argv) && argv[0] === "eval"));
});

test("rendered text equal to an Agent Browser global flag stays inert data", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "--json", visible: null }],
    elements: [element()],
  }), {
    command({ argv }) {
      if (argv[0] === "click") return { ok: true };
      if (argv[0] === "eval") {
        assert.equal(argv.length, 2);
        assert.match(argv[1], /document\.body\.innerText/);
        assert.match(argv[1], /--json/);
        return { ok: true, output: { stdout: "true\n" } };
      }
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "--json" },
    ),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.proof.passed, true);
});

test("check already satisfied succeeds as not_needed without mutation dispatch", async () => {
  const h = harness(observation({
    elements: [element({ role: "checkbox", label: "Terms", checked: true })],
  }));
  const receipt = await run(
    input({ type: "check", target: target("checkbox", "Terms") }),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.execution.state, "not_needed");
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "check").length, 0);
});

test("ambiguous targets and near-deadline calls never dispatch", async () => {
  const ambiguous = harness(observation({ elements: [element(), element({ ref: "e2" })] }));
  const ambiguousReceipt = await run(
    input({ type: "click", target: target("button", "Save") }, {
      kind: "text_visible", text: "Saved",
    }),
    ambiguous,
  );
  assert.equal(ambiguousReceipt.label, LABEL.TARGET_AMBIGUOUS);
  assert.equal(ambiguousReceipt.action.execution.state, "not_attempted");
  assert.equal(ambiguous.calls.filter(([kind]) => kind === "command").length, 0);

  const expired = harness(observation());
  expired.setTime(501);
  const expiredReceipt = await run(
    input({ type: "navigate", url: "https://example.test/next" }),
    expired,
    { deadline_at: 1500 },
  );
  assert.equal(expiredReceipt.label, LABEL.TIMEOUT);
  assert.deepEqual(expired.calls, []);
});

test("a generic failure after dispatch begins is uncertain and has no retry hint", async () => {
  const h = harness(observation(), {
    command({ argv }) {
      if (argv[0] === "open") {
        return {
          ok: false,
          label: LABEL.PROVIDER_FAILED,
          retry_hint: "blind retry",
        };
      }
    },
  });
  const receipt = await run(
    input({ type: "navigate", url: "https://example.test/next" }),
    h,
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.action.phase, "dispatch");
  assert.equal(receipt.action.execution.state, "uncertain");
  assert.equal(receipt.retry_hint, null);
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "open").length, 1);
});

test("observed proof mismatch differs from unavailable proof", async () => {
  const mismatch = harness(observation({
    elements: [element({ role: "textbox", label: "Email", value: "" })],
  }), {
    command({ argv }) {
      if (argv[0] === "fill") return { ok: true };
      if (argv[0] === "get") return { ok: true, output: { stdout: "different\n" } };
    },
  });
  const mismatchReceipt = await run(
    input({
      type: "fill",
      target: target("textbox", "Email"),
      value: "expected-secret",
    }),
    mismatch,
    { deadline_at: 1300 },
  );
  assert.equal(mismatchReceipt.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(mismatchReceipt.action.proof.passed, false);
  assert.doesNotMatch(JSON.stringify(mismatchReceipt), /expected-secret|different/);

  const unavailable = harness(observation({
    elements: [element({ role: "textbox", label: "Email", value: "" })],
  }), {
    command({ argv }) {
      if (argv[0] === "fill") return { ok: true };
      if (argv[0] === "get") return { ok: true, output: {} };
    },
  });
  const unavailableReceipt = await run(
    input({
      type: "fill",
      target: target("textbox", "Email"),
      value: "expected-secret",
    }),
    unavailable,
    { deadline_at: 1300 },
  );
  assert.equal(unavailableReceipt.label, LABEL.OBSERVATION_FAILED);
  assert.equal(unavailableReceipt.action.proof.passed, null);
});

test("a dispatch challenge preserves blocked handoff fields and uncertainty", async () => {
  const h = harness(observation(), {
    command({ argv }) {
      if (argv[0] === "open") {
        return {
          ok: false,
          status: "blocked",
          label: LABEL.CAPTCHA_REQUIRED,
          human_required: true,
          challenge: {
            label: LABEL.CAPTCHA_REQUIRED,
            description: "Captcha required",
          },
        };
      }
    },
  });
  const receipt = await run(
    input({ type: "navigate", url: "https://example.test/next" }),
    h,
  );

  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.human_required, true);
  assert.equal(receipt.challenge.label, LABEL.CAPTCHA_REQUIRED);
  assert.equal(receipt.action.phase, "challenge");
  assert.equal(receipt.action.execution.state, "uncertain");
});

test("an observation that lands on a challenge page returns a blocked receipt", async () => {
  let navigated = false;
  const h = harness(observation(), {
    observe({ state }) {
      if (!navigated) return { ok: true, state: structuredClone(state) };
      return {
        ok: false,
        label: LABEL.CAPTCHA_REQUIRED,
        message: "The page is a Cloudflare bot-check interstitial; a human must pass it.",
      };
    },
    command({ argv }) {
      if (argv[0] === "open") navigated = true;
    },
  });
  const receipt = await run(
    input({ type: "navigate", url: "https://example.test/next" }),
    h,
  );

  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.label, LABEL.CAPTCHA_REQUIRED);
  assert.equal(receipt.human_required, true);
  assert.equal(receipt.challenge.label, LABEL.CAPTCHA_REQUIRED);
  assert.match(receipt.challenge.description, /Cloudflare/);
  assert.equal(receipt.action.phase, "challenge");
});

test("provider calls never start below 1000ms when the clock advances between reads", async () => {
  const h = harness(observation());
  const readings = [0, 1001];
  const receipt = await run(
    input({ type: "navigate", url: "https://example.test/next" }),
    h,
    {
      deadline_at: 2000,
      now: () => readings.shift() ?? 1001,
    },
  );

  assert.equal(receipt.label, LABEL.TIMEOUT);
  assert.deepEqual(h.calls, []);
});

test("a matching proof that arrives after the absolute deadline cannot succeed", async () => {
  let observations = 0;
  let h;
  h = harness(observation(), {
    observe({ state }) {
      observations += 1;
      if (observations > 1) {
        state.url = "https://example.test/next";
        h.setTime(6000);
      }
      return { ok: true, state: structuredClone(state) };
    },
  });
  const receipt = await run(
    input({ type: "navigate", url: "https://example.test/next" }),
    h,
    { deadline_at: 5000 },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.TIMEOUT);
  assert.equal(receipt.action.execution.state, "completed");
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "open").length, 1);
});

test("late state observations preserve specific provider failures before timeout", async (t) => {
  for (const [label, expected] of [
    [LABEL.OBSERVATION_FAILED, LABEL.TIMEOUT],
    [LABEL.PROVIDER_FAILED, LABEL.PROVIDER_FAILED],
  ]) {
    await t.test(label, async () => {
      let observations = 0;
      let h;
      h = harness(observation(), {
        observe({ state }) {
          observations += 1;
          if (observations === 1) {
            return { ok: true, state: structuredClone(state) };
          }
          h.setTime(1300);
          return { ok: false, label };
        },
      });

      const receipt = await run(
        input({ type: "navigate", url: "https://example.test/next" }),
        h,
        { deadline_at: 1300 },
      );

      assert.equal(receipt.label, expected);
      assert.equal(receipt.action.execution.state, "completed");
    });
  }
});

test("exact typed values are scrubbed from every selected public field", async () => {
  const secret = "opaqueTypedValue9472";
  const h = harness(observation({
    url: `https://example.test/${encodeURIComponent(secret)}`,
    elements: [element({
      ref: secret,
      role: "textbox",
      label: secret,
      value: "",
    })],
  }), {
    command({ argv }) {
      if (argv[0] === "fill") {
        return {
          ok: false,
          status: "blocked",
          label: LABEL.CAPTCHA_REQUIRED,
          mutation_started: false,
          retry_hint: `retry after ${secret}`,
          challenge: {
            label: LABEL.CAPTCHA_REQUIRED,
            description: `Provider echoed ${secret}`,
          },
        };
      }
    },
  });
  const receipt = await run(
    input({
      type: "fill",
      target: target("textbox", secret, { ref: secret }),
      value: secret,
    }),
    h,
  );

  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.action.execution.state, "failed");
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
  assert.match(JSON.stringify(receipt), /redacted-action-value/);
});

test("typed-value scrubbing preserves fixed receipt and protocol identity", async (t) => {
  for (const secret of ["a", "local", "run_action", "task_succeeded"]) {
    await t.test(secret, async () => {
      const h = harness(observation({
        elements: [element({ role: "textbox", label: "Email", value: "" })],
      }), {
        command({ state, argv }) {
          if (argv[0] === "fill") {
            state.url = `https://example.test/echo?q=${encodeURIComponent(secret)}`;
            state.elements[0].label = `Echo ${secret}`;
            state.elements[0].value = secret;
            state.elements[0].observed.value = true;
            return { ok: true };
          }
        },
      });
      const receipt = await run(
        input({
          type: "fill",
          target: target("textbox", "Email"),
          value: secret,
        }),
        h,
        { provider: "local" },
      );

      assert.equal(receipt.ok, true);
      assert.equal(receipt.operation, "run_action");
      assert.equal(receipt.provider, "local");
      assert.equal(receipt.status, "succeeded");
      assert.equal(receipt.label, "task_succeeded");
      assert.equal(receipt.action_id, "act_1");
      assert.equal(receipt.trace_id, "trc_1");
      assert.equal(receipt.action.type, "fill");
      assert.equal(receipt.action.phase, "complete");
      assert.equal(receipt.action.execution.state, "completed");
      assert.equal(receipt.action.target.role, "textbox");
      assert.equal(receipt.action.after.target.role, "textbox");
      assert.equal(receipt.action.proof.items[0].kind, "value_equals");
      assert.equal(receipt.action.proof.items[0].passed, true);

      for (const unsafeField of [
        receipt.current_url,
        receipt.action.after.current_url,
        receipt.action.after.target?.name,
        receipt.action.effects.navigation.to_url,
      ]) {
        assert.match(unsafeField, /\[redacted-action-value\]/);
      }
    });
  }
});

test("fill to empty dispatches once and passes intrinsic empty-value proof", async () => {
  const h = harness(observation({
    elements: [element({ role: "textbox", label: "Search", value: "prefilled" })],
  }));

  const receipt = await run(
    input({
      type: "fill",
      target: target("textbox", "Search"),
      value: "",
    }),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.action.execution.state, "completed");
  assert.equal(receipt.action.proof.items[0].kind, "value_equals");
  assert.equal(receipt.action.proof.items[0].passed, true);
  assert.deepEqual(
    h.calls.filter(([, argv]) => argv?.[0] === "fill").map(([, argv]) => argv),
    [["fill", "@e1", ""]],
  );
});

test("percent-encoded action values are redacted from public URLs", async (t) => {
  for (const [secret, echoedPath] of [
    ["a", "%61"],
    ["a/b", "a%2fb"],
    ["a/b", "%61%2F%62"],
    ["tenant", null],
    ["Tenant", null],
    ["tenant", "%ZZ/%74%65%6e%61%6e%74"],
  ]) {
    await t.test(`${secret}:${echoedPath ?? "hostname"}`, async () => {
      const h = harness(observation({
        elements: [element({ role: "textbox", label: "Email", value: "" })],
      }), {
        command({ state, argv }) {
          if (argv[0] === "fill") {
            state.url = echoedPath === null
              ? "https://tenant.example.test/"
              : `https://example.test/echo/${echoedPath}`;
          }
        },
      });

      const receipt = await run(
        input({
          type: "fill",
          target: target("textbox", "Email"),
          value: secret,
        }),
        h,
      );

      assert.equal(receipt.ok, true);
      assert.equal(receipt.operation, "run_action");
      assert.equal(receipt.label, LABEL.TASK_SUCCEEDED);
      assert.equal(receipt.current_url, "[redacted-action-value]");
      assert.equal(receipt.action.after.current_url, "[redacted-action-value]");
      assert.equal(
        receipt.action.effects.navigation.to_url,
        "[redacted-action-value]",
      );
      assert.doesNotMatch(
        JSON.stringify(receipt),
        new RegExp(echoedPath ?? secret, "i"),
      );
    });
  }
});

test("partially percent-encoded values are redacted from public free text", async (t) => {
  const secret = "tenant";

  await t.test("observed target", async () => {
    const h = harness(observation({
      elements: [element({ role: "textbox", label: "Email", value: "" })],
    }), {
      command({ state, argv }) {
        if (argv[0] === "fill") state.elements[0].label = "Echo t%65nant";
      },
    });
    const receipt = await run(
      input({
        type: "fill",
        target: target("textbox", "Email"),
        value: secret,
      }),
      h,
    );

    assert.equal(receipt.ok, true);
    assert.equal(receipt.action.after.target.name, "[redacted-action-value]");
    assert.doesNotMatch(JSON.stringify(receipt), /t%65nant/i);
  });

  await t.test("challenge and retry text", async () => {
    const h = harness(observation({
      elements: [element({ role: "textbox", label: "Email", value: "" })],
    }), {
      command({ argv }) {
        if (argv[0] === "fill") {
          return {
            ok: false,
            status: "blocked",
            label: LABEL.CAPTCHA_REQUIRED,
            mutation_started: false,
            retry_hint: "Retry t%65nant later",
            challenge: {
              label: LABEL.CAPTCHA_REQUIRED,
              description: "Provider echoed t%65nant",
            },
          };
        }
      },
    });
    const receipt = await run(
      input({
        type: "fill",
        target: target("textbox", "Email"),
        value: secret,
      }),
      h,
    );

    assert.equal(receipt.status, "blocked");
    assert.doesNotMatch(JSON.stringify(receipt), /t%65nant/i);
    assert.match(receipt.challenge.description, /redacted-action-value/);
    assert.match(receipt.retry_hint, /redacted-action-value/);
  });
});

test("a late rendered-text proof returns timeout before generic unobservable", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "Ready", visible: null }],
    elements: [element()],
  }), {
    command({ argv }) {
      if (argv[0] === "click") return { ok: true };
      if (argv[0] === "eval") {
        h.setTime(1300);
        return { ok: true, output: { stdout: "true\n" } };
      }
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "Saved" },
    ),
    h,
    { deadline_at: 1300 },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.label, LABEL.TIMEOUT);
  assert.equal(receipt.action.phase, "proof");
  assert.equal(receipt.action.execution.state, "completed");
  assert.equal(receipt.action.proof.passed, null);
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "click").length, 1);
});

test("rendered-text probes preserve known provider failures", async (t) => {
  for (const late of [false, true]) {
    await t.test(late ? "late eval" : "eval", async () => {
      const h = harness(observation({
        text: "",
        content: [{ role: "status", text: "Saved", visible: null }],
        elements: [element()],
      }), {
        command({ argv }) {
          if (argv[0] === "click") return { ok: true };
          if (argv[0] === "eval") {
            if (late) h.setTime(1300);
            return { ok: false, label: LABEL.PROVIDER_FAILED };
          }
        },
      });

      const receipt = await run(
        input(
          { type: "click", target: target("button", "Save") },
          { kind: "text_visible", text: "Saved" },
        ),
        h,
        { deadline_at: late ? 1300 : 5000 },
      );

      assert.equal(receipt.ok, false);
      assert.equal(receipt.label, LABEL.PROVIDER_FAILED);
      assert.equal(receipt.action.execution.state, "completed");
    });
  }
});

test("a late supplemental probe preserves an already observed mismatch item", async () => {
  const h = harness(observation({
    text: "",
    content: [{ role: "status", text: "Saved", visible: null }],
    elements: [element({ role: "textbox", label: "Email", value: "" })],
  }), {
    command({ argv }) {
      if (argv[0] === "fill") return { ok: true };
      if (argv.join(" ") === "get value @e1") {
        return { ok: true, output: { stdout: "different\n" } };
      }
      if (argv[0] === "eval") {
        h.setTime(1300);
        return { ok: true, output: { stdout: "true\n" } };
      }
    },
  });

  const receipt = await run(
    input(
      {
        type: "fill",
        target: target("textbox", "Email"),
        value: "expected",
      },
      { kind: "text_visible", text: "Saved" },
    ),
    h,
    { deadline_at: 1300 },
  );

  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(receipt.action.proof.passed, false);
  assert.equal(receipt.action.proof.items[0].passed, false);
  assert.equal(receipt.action.proof.items[1].passed, null);
});

test("a trustworthy mismatch keeps aggregate proof false even beside an unobservable item", async () => {
  let observations = 0;
  const h = harness(observation({
    elements: [element({ role: "textbox", label: "Email", value: "" })],
  }), {
    observe({ state }) {
      observations += 1;
      const next = structuredClone(state);
      if (observations > 2) next.url_observed = false;
      return { ok: true, state: next };
    },
    command({ argv }) {
      if (argv[0] === "fill") return { ok: true };
      if (argv[0] === "get") return { ok: true, output: { stdout: "different\n" } };
    },
  });
  const receipt = await run(
    input(
      {
        type: "fill",
        target: target("textbox", "Email"),
        value: "expected",
      },
      { kind: "url_changed" },
    ),
    h,
    { deadline_at: 1300 },
  );

  assert.equal(receipt.label, LABEL.POSTCONDITION_FAILED);
  assert.equal(receipt.action.proof.passed, false);
  assert.equal(receipt.action.proof.items[0].passed, false);
  assert.equal(receipt.action.proof.items[1].passed, null);
});

test("targeted actions scroll the exact resolved ref before refreshing page state", async () => {
  let observations = 0;
  const h = harness(observation({ elements: [element()] }), {
    observe({ state }) {
      observations += 1;
      const next = structuredClone(state);
      if (observations === 2) next.elements = [];
      return { ok: true, state: next };
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "Saved" },
    ),
    h,
  );

  const scrollIndex = h.calls.findIndex(([, argv]) => (
    Array.isArray(argv) && argv[0] === "scrollintoview"
  ));
  const secondObservationIndex = h.calls.findIndex(
    ([kind], index) => kind === "observe" && index > 0,
  );

  assert.deepEqual(h.calls[scrollIndex]?.[1], ["scrollintoview", "@e1"]);
  assert.ok(scrollIndex < secondObservationIndex);
  assert.equal(receipt.label, LABEL.PAGE_DRIFTED);
  assert.equal(receipt.action.execution.state, "not_attempted");
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "click").length, 0);
});

test("semantic recovery positions the recovered ref before one mutation", async () => {
  const h = harness(observation({ elements: [element()] }), {
    command({ state, argv }) {
      if (argv[0] === "scrollintoview" && argv[1] === "@e1") {
        state.elements = [element({ ref: "e2" })];
      }
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "Saved" },
    ),
    h,
  );

  assert.equal(receipt.ok, true);
  assert.deepEqual(
    h.calls
      .filter(([, argv]) => argv?.[0] === "scrollintoview")
      .map(([, argv]) => argv),
    [["scrollintoview", "@e1"], ["scrollintoview", "@e2"]],
  );
  assert.deepEqual(
    h.calls.filter(([, argv]) => argv?.[0] === "click").map(([, argv]) => argv),
    [["click", "@e2"]],
  );
  assert.equal(receipt.action.resolution.ref, "e2");
  assert.equal(receipt.action.resolution.strategy, "semantic_recovery");
  assert.equal(receipt.action.resolution.re_resolved, true);
});

test("repeated ref churn while positioning fails closed before mutation", async () => {
  const h = harness(observation({ elements: [element()] }), {
    command({ state, argv }) {
      if (argv[0] !== "scrollintoview") return;
      if (argv[1] === "@e1") state.elements = [element({ ref: "e2" })];
      if (argv[1] === "@e2") state.elements = [element({ ref: "e3" })];
    },
  });

  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "Saved" },
    ),
    h,
  );

  assert.equal(receipt.label, LABEL.PAGE_DRIFTED);
  assert.equal(receipt.action.execution.state, "not_attempted");
  assert.deepEqual(
    h.calls
      .filter(([, argv]) => argv?.[0] === "scrollintoview")
      .map(([, argv]) => argv),
    [["scrollintoview", "@e1"], ["scrollintoview", "@e2"]],
  );
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "click").length, 0);
});

test("pre-dispatch scroll preserves challenge, deadline, and redaction guarantees", async (t) => {
  await t.test("challenge", async () => {
    const secret = "private-scroll-value";
    const h = harness(observation({
      elements: [element({ role: "textbox", label: "Email", value: "old" })],
    }), {
      command({ argv }) {
        if (argv[0] === "scrollintoview") {
          return {
            ok: false,
            status: "blocked",
            label: LABEL.CAPTCHA_REQUIRED,
            human_required: true,
            challenge: {
              label: LABEL.CAPTCHA_REQUIRED,
              description: `Captcha required for ${secret}`,
            },
          };
        }
      },
    });

    const receipt = await run(input({
      type: "fill",
      target: target("textbox", "Email"),
      value: secret,
    }), h);

    assert.equal(receipt.status, "blocked");
    assert.equal(receipt.label, LABEL.CAPTCHA_REQUIRED);
    assert.equal(receipt.action.phase, "challenge");
    assert.equal(receipt.action.execution.state, "not_attempted");
    assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "fill").length, 0);
    assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
  });

  await t.test("deadline", async () => {
    let h;
    h = harness(observation({ elements: [element()] }), {
      command({ argv }) {
        if (argv[0] === "scrollintoview") h.setTime(5000);
      },
    });

    const receipt = await run(
      input(
        { type: "click", target: target("button", "Save") },
        { kind: "text_visible", text: "Saved" },
      ),
      h,
    );

    assert.equal(receipt.label, LABEL.TIMEOUT);
    assert.equal(receipt.action.execution.state, "not_attempted");
    assert.equal(h.calls.filter(([kind]) => kind === "observe").length, 1);
    assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "click").length, 0);
  });
});

test("second-snapshot actionability failure remains in the actionability phase", async () => {
  let observations = 0;
  const h = harness(observation({ elements: [element()] }), {
    observe({ state }) {
      observations += 1;
      if (observations === 2) state.elements[0].enabled = false;
      return { ok: true, state: structuredClone(state) };
    },
  });
  const receipt = await run(
    input(
      { type: "click", target: target("button", "Save") },
      { kind: "text_visible", text: "Saved" },
    ),
    h,
  );

  assert.equal(receipt.label, LABEL.TARGET_NOT_ACTIONABLE);
  assert.equal(receipt.action.phase, "actionability");
  assert.equal(receipt.action.execution.state, "not_attempted");
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "click").length, 0);
});

test("a target that matches nothing fails after the 5 s grace window, not at the deadline", async () => {
  const h = harness(observation({ elements: [] }));
  const receipt = await run(
    input({ type: "click", target: target("button", "Save") }, { kind: "text_visible", text: "Saved" }),
    h,
    { deadline_at: 30000 },
  );

  assert.equal(receipt.label, LABEL.TARGET_NOT_FOUND);
  assert.equal(receipt.action.phase, "resolution");
  assert.ok(h.now() >= 5000 && h.now() < 5200, `stopped at ${h.now()}`);
  assert.match(JSON.stringify(receipt), /No element matched role button, name \\"Save\\" within 5\.0 s\./);
  assert.equal(h.calls.filter(([, argv]) => argv?.[0] === "click").length, 0);
});

test("a matched target that is not yet actionable keeps polling to the deadline", async () => {
  const h = harness(observation({ elements: [element({ enabled: false })] }));
  const receipt = await run(
    input({ type: "click", target: target("button", "Save") }, { kind: "text_visible", text: "Saved" }),
    h,
    { deadline_at: 8000 },
  );

  assert.equal(receipt.label, LABEL.TARGET_NOT_ACTIONABLE);
  assert.ok(h.now() >= 6900, `stopped at ${h.now()}`);
});

test("a target that appears within the grace window still succeeds", async () => {
  let h;
  h = harness(observation({ elements: [element()] }), {
    observe({ state }) {
      return {
        ok: true,
        state: structuredClone({ ...state, elements: h.now() < 2000 ? [] : state.elements }),
      };
    },
  });
  const receipt = await run(
    input({ type: "click", target: target("button", "Save") }, { kind: "text_visible", text: "Saved" }),
    h,
    { deadline_at: 30000 },
  );

  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.ok(h.now() >= 2000, `finished at ${h.now()}`);
});

test("a value typed with secret: false stays readable in its receipt", async () => {
  const value = "kiln2291";
  const fill = async (extra) => {
    const h = harness(observation({
      elements: [element({ role: "textbox", label: "Search", value: "" })],
    }), {
      command({ state, argv }) {
        if (argv[0] === "fill") {
          state.url = `https://example.test/echo?q=${value}`;
          state.elements[0].value = value;
          state.elements[0].observed.value = true;
          return { ok: true };
        }
      },
    });
    return run(input(
      { type: "fill", target: target("textbox", "Search"), value, ...extra },
      { kind: "value_equals", target: "Search", value },
    ), h);
  };

  const readable = await fill({ secret: false });
  assert.equal(readable.ok, true, JSON.stringify(readable));
  assert.equal(readable.current_url, `https://example.test/echo?q=${value}`);
  assert.doesNotMatch(JSON.stringify(await fill({})), new RegExp(value));

  // It's about what was typed, and not about what the caller expects to see.
  const h = harness(observation({ elements: [element({ role: "textbox", label: "Search", value: "" })] }), {
    command({ state, argv }) {
      if (argv[0] === "fill") state.url = "https://example.test/private-order-77";
      return { ok: true };
    },
  });
  const other = await run(input(
    { type: "fill", target: target("textbox", "Search"), value, secret: false },
    { kind: "url_contains", url: "private-order-77" },
  ), h);
  assert.doesNotMatch(JSON.stringify(other), /private-order-77/);
});
