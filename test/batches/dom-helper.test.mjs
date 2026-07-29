import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  buildDomCollectionDiscoveryCommand,
  buildDomEntryGuardCommand,
  buildDomItemExecutionCommand,
  buildDomPointerProofCommand,
  buildDomPointerTargetCommand,
  parseDomHelperOutput,
  parseDomEntryGuardOutput,
  parseDomPointerProofOutput,
  parseDomPointerTargetOutput,
} from "../../src/batches/dom-helper.mjs";

class TestElement {}

function plan(overrides = {}) {
  return {
    schema_version: 1,
    batch_id: "share-visible-items",
    run_key: "job-2026-07-29",
    entry_guards: [],
    collection: {
      container_selector: "[data-listing-id]",
      key: {
        selector: "a[href]",
        source: "attribute",
        attribute: "href",
      },
    },
    steps: [{
      id: "share",
      action: "click",
      target: { scope: "item", selector: "button.share" },
      proof: { kind: "text_visible", text: "Shared" },
    }],
    policy: {
      max_items: 1,
      max_failures: 1,
      between_items_ms: { min: 0, max: 0 },
      settle_ms: 0,
      click_strategy: "direct",
    },
    ...overrides,
  };
}

test("fixed discovery returns a bounded collection and truncation fact", async () => {
  const first = container("listing-one");
  const second = container("listing-two");
  const result = await runCommand(
    buildDomCollectionDiscoveryCommand(plan()),
    browserContext([first, second]),
  );
  const parsed = parseDomHelperOutput({ output: JSON.stringify(result) });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.truncated, true);
  assert.deepEqual(parsed.items, [{ key: "listing-one" }]);
});

test("fixed entry guards query the live DOM and can prove selector absence", async () => {
  const spinner = element();
  const context = browserContext([]);
  context.document.body.innerText = "Signed in";
  context.document.querySelectorAll = (selector) =>
    selector === ".spinner" ? [spinner] : [];
  const guards = [{
    id: "spinner_gone",
    proof: { kind: "gone", target: ".spinner" },
    failure_label: "page_drifted",
  }];

  const present = parseDomEntryGuardOutput(JSON.stringify(await runCommand(
    buildDomEntryGuardCommand(guards),
    context,
  )));
  assert.deepEqual(present.proofs, [{
    guard_id: "spinner_gone",
    kind: "gone",
    ok: false,
  }]);

  context.document.querySelectorAll = () => [];
  const absent = parseDomEntryGuardOutput(JSON.stringify(await runCommand(
    buildDomEntryGuardCommand(guards),
    context,
  )));
  assert.deepEqual(absent.proofs, [{
    guard_id: "spinner_gone",
    kind: "gone",
    ok: true,
  }]);
});

test("fixed discovery rejects an oversized key inside the browser", async () => {
  const result = await runCommand(
    buildDomCollectionDiscoveryCommand(plan()),
    browserContext([container("x".repeat(2_049))]),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    ok: false,
    label: "page_drifted",
    items: [],
  });
});

test("fixed execution re-resolves one item, clicks, and returns its required proof", async () => {
  const item = container("listing-one");
  const context = browserContext([item]);
  const share = element();
  share.disabled = false;
  share.click = () => {
    context.document.body.innerText = "Shared";
  };
  item.querySelectorAll = (selector) => selector === "button.share" ? [share] : [];

  const result = await runCommand(
    buildDomItemExecutionCommand({
      plan: plan(),
      raw_key: "listing-one",
    }),
    context,
  );
  const parsed = parseDomHelperOutput(JSON.stringify(result));

  assert.equal(parsed.ok, true);
  assert.equal(parsed.dispatched, true);
  assert.deepEqual(parsed.proofs, [{
    step_id: "share",
    kind: "text_visible",
    ok: true,
  }]);
});

test("raw keys are inert data inside the fixed helper source", async () => {
  const malicious = `listing-one";globalThis.compromised=true;//`;
  const item = container(malicious);
  const context = browserContext([item]);
  context.compromised = false;
  const share = element();
  share.disabled = false;
  share.click = () => {
    context.document.body.innerText = "Shared";
  };
  item.querySelectorAll = (selector) => selector === "button.share" ? [share] : [];

  const result = await runCommand(
    buildDomItemExecutionCommand({
      plan: plan(),
      raw_key: malicious,
    }),
    context,
  );

  assert.equal(result.ok, true);
  assert.equal(context.compromised, false);
});

test("direct execution re-resolves the stable-key container after a rerender", async () => {
  const containers = [];
  const before = container("listing-one");
  const after = container("listing-one");
  containers.push(before);
  const context = browserContext(containers);
  const share = element();
  share.disabled = false;
  const marked = element();
  share.click = () => {
    containers.splice(0, 1, after);
  };
  before.querySelectorAll = (selector) =>
    selector === "button.share" ? [share] : [];
  after.querySelectorAll = (selector) =>
    selector === ".marked" ? [marked] : [];
  const rerenderPlan = plan({
    steps: [{
      id: "share",
      action: "click",
      target: { scope: "item", selector: "button.share" },
      proof: {
        kind: "visible",
        target: { scope: "item", selector: ".marked" },
      },
    }],
  });

  const result = await runCommand(
    buildDomItemExecutionCommand({
      plan: rerenderPlan,
      raw_key: "listing-one",
    }),
    context,
  );

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(JSON.stringify(result.proofs)), [{
    step_id: "share",
    kind: "visible",
    ok: true,
  }]);
});

test("direct execution does not prove gone against a detached stale container", async () => {
  const containers = [];
  const before = container("listing-one");
  const after = container("listing-one");
  containers.push(before);
  const context = browserContext(containers);
  const share = element();
  share.disabled = false;
  const saving = element();
  share.click = () => {
    containers.splice(0, 1, after);
  };
  before.querySelectorAll = (selector) =>
    selector === "button.share" ? [share] : [];
  after.querySelectorAll = (selector) =>
    selector === ".saving" ? [saving] : [];
  const rerenderPlan = plan({
    steps: [{
      id: "share",
      action: "click",
      target: { scope: "item", selector: "button.share" },
      proof: {
        kind: "gone",
        target: { scope: "item", selector: ".saving" },
      },
    }],
  });

  const result = await runCommand(
    buildDomItemExecutionCommand({
      plan: rerenderPlan,
      raw_key: "listing-one",
    }),
    context,
  );

  assert.equal(result.ok, false);
  assert.equal(result.label, "postcondition_failed");
  assert.deepEqual(JSON.parse(JSON.stringify(result.proofs)), [{
    step_id: "share",
    kind: "gone",
    ok: false,
  }]);
});

test("malformed helper output fails closed", () => {
  assert.deepEqual(parseDomHelperOutput({ output: "not-json" }), {
    ok: false,
    dispatched: false,
    label: "observation_failed",
    items: [],
    truncated: false,
    proofs: [],
  });
});

test("pointer helpers resolve bounded targets and verify one declared proof without clicking", async () => {
  const pointerPlan = plan({
    policy: {
      ...plan().policy,
      click_strategy: "paced_pointer",
    },
  });
  const item = container("listing-one");
  const context = browserContext([item]);
  context.innerWidth = 1280;
  context.innerHeight = 720;
  const share = element();
  share.disabled = false;
  let clicks = 0;
  share.click = () => {
    clicks += 1;
  };
  item.querySelectorAll = (selector) => selector === "button.share" ? [share] : [];

  const target = await runCommand(
    buildDomPointerTargetCommand({
      plan: pointerPlan,
      raw_key: "listing-one",
      step_id: "share",
    }),
    context,
  );
  assert.equal(target.ok, true, JSON.stringify(target));
  assert.deepEqual(parseDomPointerTargetOutput(JSON.stringify(target)), {
    ok: true,
    label: null,
    bounds: { x: 0, y: 0, width: 100, height: 20 },
    viewport: { width: 1280, height: 720 },
  });
  assert.equal(clicks, 0);
  assert.equal(share.scrollCalls, 1);

  context.document.body.innerText = "Shared";
  const proof = await runCommand(
    buildDomPointerProofCommand({
      plan: pointerPlan,
      raw_key: "listing-one",
      step_id: "share",
    }),
    context,
  );
  assert.deepEqual(parseDomPointerProofOutput(JSON.stringify(proof)), {
    ok: true,
    label: null,
    proof: { step_id: "share", kind: "text_visible", ok: true },
  });
  assert.equal(clicks, 0);
});

async function runCommand(command, context) {
  assert.deepEqual(command.slice(0, 2), ["eval", "-b"]);
  const source = Buffer.from(command[2], "base64").toString("utf8");
  return vm.runInNewContext(source, context);
}

function browserContext(containers) {
  return {
    Element: TestElement,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    location: { href: "https://example.test/closet" },
    setTimeout,
    document: {
      body: { innerText: "" },
      querySelectorAll: (selector) =>
        selector === "[data-listing-id]" ? containers : [],
    },
  };
}

function container(key) {
  const keyNode = element();
  keyNode.getAttribute = (attribute) => attribute === "href" ? key : null;
  const value = element();
  value.querySelector = (selector) => selector === "a[href]" ? keyNode : null;
  value.querySelectorAll = () => [];
  return value;
}

function element() {
  const value = new TestElement();
  value.scrollCalls = 0;
  value.scrollIntoView = () => {
    value.scrollCalls += 1;
  };
  value.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    width: 100,
    height: 20,
  });
  return value;
}
