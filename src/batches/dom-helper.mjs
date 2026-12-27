import { assertValidBatchPlan } from "./schema.mjs";

const ITEM_KEY_MAX = 2_048;
const RESULT_LIMIT = 100;

export function buildDomCollectionDiscoveryCommand(plan) {
  const checked = assertValidBatchPlan(plan);
  const input = {
    collection: checked.collection,
    max_items: checked.policy.max_items,
  };
  return ["eval", "-b", encodeSource(discoverySource(input))];
}

export function buildDomEntryGuardCommand(guards) {
  if (!Array.isArray(guards) || guards.length === 0 || guards.length > 16) {
    throw new TypeError("Entry guard helper requires 1 to 16 guards.");
  }
  return ["eval", "-b", encodeSource(entryGuardSource(guards))];
}

export function parseDomEntryGuardOutput(value) {
  const candidate = findPayload(value);
  if (
    !isPlainObject(candidate) ||
    candidate.ok !== true ||
    !Array.isArray(candidate.proofs) ||
    candidate.proofs.length > 16
  ) {
    return {
      ok: false,
      label: safeLabel(candidate?.label),
      proofs: [],
    };
  }
  const proofs = [];
  for (const proof of candidate.proofs) {
    if (
      !isPlainObject(proof) ||
      Object.keys(proof).length !== 3 ||
      typeof proof.guard_id !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(proof.guard_id) ||
      typeof proof.kind !== "string" ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(proof.kind) ||
      typeof proof.ok !== "boolean"
    ) {
      return { ok: false, label: "observation_failed", proofs: [] };
    }
    proofs.push({
      guard_id: proof.guard_id,
      kind: proof.kind,
      ok: proof.ok,
    });
  }
  return { ok: true, label: null, proofs };
}

/** @param {{ plan?: object, raw_key?: string }} [options] */
export function buildDomItemExecutionCommand({ plan, raw_key: rawKey } = {}) {
  const checked = assertValidBatchPlan(plan);
  validateRawKey(rawKey);
  if (checked.policy.click_strategy !== "direct") {
    /** @type {TypeError & { code?: string }} */
    const error = new TypeError(
      "The fixed DOM execution helper supports direct clicks only.",
    );
    error.code = "UNSUPPORTED_POINTER_STRATEGY";
    throw error;
  }
  const input = {
    collection: checked.collection,
    steps: checked.steps,
    settle_ms: checked.policy.settle_ms,
    raw_key: rawKey,
  };
  return ["eval", "-b", encodeSource(executionSource(input))];
}

/** @param {{ plan?: object, raw_key?: string, step_id?: string }} [options] */
export function buildDomPointerTargetCommand({
  plan,
  raw_key: rawKey,
  step_id: stepId,
} = {}) {
  const checked = assertPointerPlan(plan);
  validateRawKey(rawKey);
  const step = checked.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new TypeError("step_id must identify one Batch Plan step.");
  return ["eval", "-b", encodeSource(pointerTargetSource({
    collection: checked.collection,
    raw_key: rawKey,
    step,
  }))];
}

/** @param {{ plan?: object, raw_key?: string, step_id?: string }} [options] */
export function buildDomPointerProofCommand({
  plan,
  raw_key: rawKey,
  step_id: stepId,
} = {}) {
  const checked = assertPointerPlan(plan);
  validateRawKey(rawKey);
  const step = checked.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new TypeError("step_id must identify one Batch Plan step.");
  return ["eval", "-b", encodeSource(pointerProofSource({
    collection: checked.collection,
    raw_key: rawKey,
    step,
  }))];
}

export function parseDomPointerTargetOutput(value) {
  const candidate = findPayload(value);
  if (
    !isPlainObject(candidate) ||
    candidate.ok !== true ||
    !validBounds(candidate.bounds) ||
    !validViewport(candidate.viewport)
  ) {
    return {
      ok: false,
      label: safeLabel(candidate?.label),
      bounds: null,
      viewport: null,
    };
  }
  return {
    ok: true,
    label: null,
    bounds: boundedBounds(candidate.bounds),
    viewport: {
      width: candidate.viewport.width,
      height: candidate.viewport.height,
    },
  };
}

export function parseDomPointerProofOutput(value) {
  const candidate = findPayload(value);
  const proof = candidate?.proof;
  if (
    !isPlainObject(candidate) ||
    candidate.ok !== true ||
    !isPlainObject(proof) ||
    typeof proof.step_id !== "string" ||
    typeof proof.kind !== "string" ||
    proof.ok !== true
  ) {
    return {
      ok: false,
      label: safeLabel(candidate?.label),
      proof: null,
    };
  }
  return {
    ok: true,
    label: null,
    proof: {
      step_id: proof.step_id.slice(0, 64),
      kind: safeLabel(proof.kind),
      ok: true,
    },
  };
}

export function parseDomHelperOutput(value) {
  const candidate = findPayload(value);
  if (!isPlainObject(candidate) || typeof candidate.ok !== "boolean") {
    return {
      ok: false,
      dispatched: false,
      label: "observation_failed",
      items: [],
      truncated: false,
      proofs: [],
    };
  }
  if (Array.isArray(candidate.items)) {
    try {
      const items = candidate.items.map((item) => {
        if (
          !isPlainObject(item) ||
          typeof item.key !== "string" ||
          item.key.trim() === "" ||
          item.key.length > ITEM_KEY_MAX
        ) throw new TypeError();
        return { key: item.key };
      });
      if (items.length > RESULT_LIMIT || new Set(items.map((item) => item.key)).size !== items.length) {
        throw new TypeError();
      }
      return candidate.ok
        ? {
            ok: true,
            dispatched: false,
            label: null,
            items,
            truncated: candidate.truncated === true,
            proofs: [],
          }
        : {
            ok: false,
            dispatched: false,
            label: safeLabel(candidate.label),
            items: [],
            truncated: false,
            proofs: [],
          };
    } catch {
      return {
        ok: false,
        dispatched: false,
        label: "observation_failed",
        items: [],
        truncated: false,
        proofs: [],
      };
    }
  }
  return {
    ok: candidate.ok,
    dispatched: candidate.dispatched === true,
    label: candidate.ok ? null : safeLabel(candidate.label),
    items: [],
    truncated: false,
    proofs: normalizeProofs(candidate.proofs),
  };
}

function entryGuardSource(guards) {
  return fixedSource({ guards }, `
    const normalized = (value) => String(value ?? "").replace(/\\s+/gu, " ").trim();
    const visible = (node) => {
      if (!(node instanceof Element)) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" &&
        rect.width > 0 && rect.height > 0;
    };
    try {
      const proofs = input.guards.map((guard) => {
        const proof = guard.proof;
        let passed = false;
        if (proof.kind === "url_contains") {
          passed = location.href.includes(proof.text);
        } else if (proof.kind === "text_visible") {
          passed = normalized(document.body?.innerText).includes(normalized(proof.text));
        } else {
          const targets = Array.from(document.querySelectorAll(proof.target));
          if (proof.kind === "gone") passed = targets.every((target) => !visible(target));
          else if (proof.kind === "visible") passed = targets.some(visible);
          else if (targets.length === 1 && proof.kind === "checked") {
            passed = targets[0].checked === true;
          } else if (targets.length === 1 && proof.kind === "unchecked") {
            passed = targets[0].checked === false;
          }
        }
        return {guard_id:guard.id,kind:proof.kind,ok:passed};
      });
      return {ok:true,label:null,proofs};
    } catch {
      return {ok:false,label:"observation_failed",proofs:[]};
    }
  `);
}

function discoverySource(input) {
  return fixedSource(input, `
    const visible = (node) => {
      if (!(node instanceof Element)) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" &&
        rect.width > 0 && rect.height > 0;
    };
    const normalized = (value) => String(value ?? "").replace(/\\s+/gu, " ").trim();
    try {
      const containers = Array.from(
        document.querySelectorAll(input.collection.container_selector),
      ).filter(visible).slice(0, input.max_items + 1);
      const truncated = containers.length > input.max_items;
      const items = [];
      const seen = new Set();
      for (const container of containers.slice(0, input.max_items)) {
        const node = container.querySelector(input.collection.key.selector);
        if (!node) return {ok:false,label:"target_not_found",items:[]};
        const raw = input.collection.key.source === "attribute"
          ? node.getAttribute(input.collection.key.attribute)
          : node.innerText;
        const key = normalized(raw);
        if (!key || key.length > ${ITEM_KEY_MAX} || key.includes("\\0") || seen.has(key)) {
          return {ok:false,label:"page_drifted",items:[]};
        }
        seen.add(key);
        items.push({key});
      }
      return {ok:true,items,truncated};
    } catch {
      return {ok:false,label:"observation_failed",items:[]};
    }
  `);
}

function executionSource(input) {
  return fixedSource(input, `
    const normalized = (value) => String(value ?? "").replace(/\\s+/gu, " ").trim();
    const visible = (node) => {
      if (!(node instanceof Element)) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" &&
        rect.width > 0 && rect.height > 0;
    };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const selectAll = (target, container) => {
      const root = target.scope === "item" ? container : document;
      return Array.from(root.querySelectorAll(target.selector));
    };
    const select = (target, container) => {
      const values = selectAll(target, container);
      return values.length === 1 ? values[0] : null;
    };
    const prove = (proof, container) => {
      if (proof === null) return true;
      if (proof.kind === "url_contains") return location.href.includes(proof.text);
      if (proof.kind === "text_visible") {
        return normalized(document.body?.innerText).includes(normalized(proof.text));
      }
      if (proof.target.scope === "item" && container === null) {
        return proof.kind === "gone";
      }
      const targets = selectAll(proof.target, container);
      if (proof.kind === "gone") return targets.every((target) => !visible(target));
      if (proof.kind === "visible") return targets.some(visible);
      if (targets.length !== 1) return false;
      const target = targets[0];
      if (proof.kind === "checked") return target.checked === true;
      if (proof.kind === "unchecked") return target.checked === false;
      return false;
    };
    const resolveContainer = () => {
      const matches = Array.from(
        document.querySelectorAll(input.collection.container_selector),
      ).filter((container) => {
        const node = container.querySelector(input.collection.key.selector);
        if (!node) return false;
        const raw = input.collection.key.source === "attribute"
          ? node.getAttribute(input.collection.key.attribute)
          : node.innerText;
        return normalized(raw) === input.raw_key;
      });
      return {
        ok:matches.length <= 1,
        container:matches.length === 1 ? matches[0] : null,
      };
    };
    let dispatched = false;
    const proofs = [];
    try {
      const initial = resolveContainer();
      if (!initial.ok || initial.container === null) {
        return {ok:false,dispatched:false,label:"page_drifted",proofs};
      }
      for (const step of input.steps) {
        const current = resolveContainer();
        if (!current.ok || (step.target.scope === "item" && current.container === null)) {
          return {
            ok:false,
            dispatched,
            label:dispatched ? "postcondition_failed" : "page_drifted",
            proofs,
          };
        }
        const target = select(step.target, current.container);
        if (!target || !visible(target) || target.disabled === true) {
          return {
            ok:false,
            dispatched,
            label:dispatched ? "postcondition_failed" : "target_not_actionable",
            proofs,
          };
        }
        dispatched = true;
        target.click();
        if (input.settle_ms > 0) await sleep(input.settle_ms);
        const refreshed = resolveContainer();
        if (!refreshed.ok) {
          return {ok:false,dispatched:true,label:"page_drifted",proofs};
        }
        const passed = prove(step.proof, refreshed.container);
        proofs.push({
          step_id:step.id,
          kind:step.proof?.kind ?? "dispatch",
          ok:passed,
        });
        if (!passed) {
          return {ok:false,dispatched:true,label:"postcondition_failed",proofs};
        }
      }
      return {ok:true,dispatched:true,label:null,proofs};
    } catch {
      return {
        ok:false,
        dispatched,
        label:dispatched ? "provider_failed" : "observation_failed",
        proofs,
      };
    }
  `);
}

function pointerTargetSource(input) {
  return fixedSource(input, `
    const normalized = (value) => String(value ?? "").replace(/\\s+/gu, " ").trim();
    const visible = (node) => {
      if (!(node instanceof Element)) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" &&
        rect.width > 0 && rect.height > 0;
    };
    const selectAll = (target, container) => {
      const root = target.scope === "item" ? container : document;
      return Array.from(root.querySelectorAll(target.selector));
    };
    try {
      const matches = Array.from(
        document.querySelectorAll(input.collection.container_selector),
      ).filter((container) => {
        const node = container.querySelector(input.collection.key.selector);
        if (!node) return false;
        const raw = input.collection.key.source === "attribute"
          ? node.getAttribute(input.collection.key.attribute)
          : node.innerText;
        return normalized(raw) === input.raw_key;
      });
      if (matches.length !== 1) return {ok:false,label:"page_drifted"};
      const targets = selectAll(input.step.target, matches[0]);
      if (targets.length !== 1 || !visible(targets[0]) || targets[0].disabled === true) {
        return {ok:false,label:"target_not_actionable"};
      }
      targets[0].scrollIntoView({block:"center",inline:"center"});
      const rect = targets[0].getBoundingClientRect();
      const viewport = {width:innerWidth,height:innerHeight};
      if (
        !Number.isFinite(rect.x) || !Number.isFinite(rect.y) ||
        !Number.isFinite(rect.width) || !Number.isFinite(rect.height) ||
        rect.width <= 0 || rect.height <= 0 ||
        !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) ||
        viewport.width <= 0 || viewport.height <= 0
      ) return {ok:false,label:"page_drifted"};
      return {
        ok:true,
        bounds:{x:rect.x,y:rect.y,width:rect.width,height:rect.height},
        viewport,
      };
    } catch {
      return {ok:false,label:"observation_failed"};
    }
  `);
}

function pointerProofSource(input) {
  return fixedSource(input, `
    const normalized = (value) => String(value ?? "").replace(/\\s+/gu, " ").trim();
    const visible = (node) => {
      if (!(node instanceof Element)) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" &&
        rect.width > 0 && rect.height > 0;
    };
    const selectAll = (target, container) => {
      const root = target.scope === "item" ? container : document;
      return Array.from(root.querySelectorAll(target.selector));
    };
    const matches = Array.from(
      document.querySelectorAll(input.collection.container_selector),
    ).filter((container) => {
      const node = container.querySelector(input.collection.key.selector);
      if (!node) return false;
      const raw = input.collection.key.source === "attribute"
        ? node.getAttribute(input.collection.key.attribute)
        : node.innerText;
      return normalized(raw) === input.raw_key;
    });
    const container = matches.length === 1 ? matches[0] : null;
    const proof = input.step.proof;
    try {
      let passed = false;
      if (proof.kind === "url_contains") passed = location.href.includes(proof.text);
      else if (proof.kind === "text_visible") {
        passed = normalized(document.body?.innerText).includes(normalized(proof.text));
      } else if (proof.target.scope === "page" || container) {
        const targets = selectAll(proof.target, container);
        if (proof.kind === "gone") passed = targets.every((target) => !visible(target));
        else if (proof.kind === "visible") passed = targets.some(visible);
        else if (targets.length === 1 && proof.kind === "checked") passed = targets[0].checked === true;
        else if (targets.length === 1 && proof.kind === "unchecked") passed = targets[0].checked === false;
      }
      return {
        ok:passed,
        label:passed?null:"postcondition_failed",
        proof:{step_id:input.step.id,kind:proof.kind,ok:passed},
      };
    } catch {
      return {
        ok:false,
        label:"observation_failed",
        proof:{step_id:input.step.id,kind:proof.kind,ok:false},
      };
    }
  `);
}

function fixedSource(input, body) {
  const json = JSON.stringify(input)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `(async()=>{const input=${json};${body}})()`;
}

function encodeSource(source) {
  return Buffer.from(source, "utf8").toString("base64");
}

function findPayload(value, depth = 0, seen = new Set()) {
  if (depth > 6) return null;
  if (typeof value === "string") {
    try {
      return findPayload(JSON.parse(value), depth + 1, seen);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  if (isPlainObject(value) && typeof value.ok === "boolean" && (
    Array.isArray(value.items) ||
    Object.hasOwn(value, "dispatched") ||
    Object.hasOwn(value, "bounds") ||
    Object.hasOwn(value, "proof") ||
    (Object.hasOwn(value, "label") && !Object.hasOwn(value, "operation"))
  )) return value;
  for (const key of ["result", "data", "stdout", "output", "value"]) {
    if (!Object.hasOwn(value, key)) continue;
    const found = findPayload(value[key], depth + 1, seen);
    if (found) return found;
  }
  return null;
}

function normalizeProofs(value) {
  if (!Array.isArray(value) || value.length > 16) return [];
  const output = [];
  for (const proof of value) {
    if (
      !isPlainObject(proof) ||
      typeof proof.step_id !== "string" ||
      typeof proof.kind !== "string" ||
      typeof proof.ok !== "boolean"
    ) return [];
    output.push({
      step_id: proof.step_id.slice(0, 64),
      kind: safeLabel(proof.kind),
      ok: proof.ok,
    });
  }
  return output;
}

function validateRawKey(value) {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value !== value.trim() ||
    value.length > ITEM_KEY_MAX ||
    value.includes("\0")
  ) throw new TypeError("raw_key must be a bounded stable item key.");
}

function assertPointerPlan(value) {
  const checked = assertValidBatchPlan(value);
  if (checked.policy.click_strategy !== "paced_pointer") {
    throw new TypeError("Pointer helpers require paced_pointer click strategy.");
  }
  return checked;
}

function validBounds(value) {
  return isPlainObject(value) &&
    ["x", "y", "width", "height"].every((key) => Number.isFinite(value[key])) &&
    value.width > 0 &&
    value.height > 0;
}

function boundedBounds(value) {
  return {
    x: value.x,
    y: value.y,
    width: value.width,
    height: value.height,
  };
}

function validViewport(value) {
  return isPlainObject(value) &&
    Object.keys(value).length === 2 &&
    Number.isFinite(value.width) &&
    Number.isFinite(value.height) &&
    value.width > 0 &&
    value.height > 0;
}

function safeLabel(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value)
    ? value
    : "task_failed";
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
