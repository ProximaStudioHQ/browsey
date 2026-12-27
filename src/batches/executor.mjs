import { createId } from "../core/ids.mjs";
import { evaluateEntryGuards } from "./guards.mjs";
import {
  BATCH_ITEM_STATUS,
  createBatchItemId,
  createFileBatchLedgerStore,
} from "./ledger-store.mjs";
import { paceBetweenItems } from "./pacing.mjs";
import { createBatchReceipt } from "./receipt.mjs";
import {
  assertValidBatchPlan,
  computeBatchPlanDigest,
} from "./schema.mjs";

const SAFE_ID = /^[A-Za-z][A-Za-z0-9_-]{1,127}$/;
const SAFE_LABEL = /^[a-z][a-z0-9_-]{0,63}$/;
const RAW_KEY_LIMIT = 2_048;
const CHALLENGE_LABELS = new Set([
  "auth_required",
  "email_verification_required",
  "mfa_required",
  "captcha_required",
  "human_required",
]);

/**
 * @param {{
 *   plan?: object, session_id?: string, provider?: string, trace_id?: string, action_id?: string,
 *   ledger_store?: ReturnType<typeof import("./ledger-store.mjs").createFileBatchLedgerStore>,
 *   observe?: Function, inspect_guards?: Function, discover?: Function, execute_item?: Function,
 *   execute_pointer_item?: Function, deadline_at?: number,
 *   context?: { clock?: () => number, idFactory?: () => string, delay?: (ms: number) => Promise<void>, random?: () => number },
 * }} [options]
 */
export async function executeBatch({
  plan,
  session_id: sessionId,
  provider,
  trace_id: traceId,
  action_id: actionId,
  ledger_store: injectedLedgerStore,
  observe,
  inspect_guards: inspectGuards,
  discover,
  execute_item: executeItem,
  execute_pointer_item: executePointerItem,
  deadline_at: deadlineAt = null,
  context = {},
} = {}) {
  const checked = assertValidBatchPlan(plan);
  validateExecutionIdentity({ sessionId, provider, traceId, actionId });
  requireCallback(discover, "discover");
  requireCallback(executeItem, "execute_item");
  const clock = context.clock ?? Date.now;
  validateDeadline(deadlineAt, clock);

  const planDigest = computeBatchPlanDigest(checked);
  const batchRunId = createId("brn", context.idFactory);
  if (!SAFE_ID.test(batchRunId)) {
    throw new TypeError("Unable to create a valid batch_run_id.");
  }
  const ledgerStore = injectedLedgerStore ?? createFileBatchLedgerStore(context);
  validateLedgerStore(ledgerStore);
  const ledger = await ledgerStore.resolve({
    batch_id: checked.batch_id,
    run_key: checked.run_key,
    plan_digest: planDigest,
  });
  const base = {
    session_id: sessionId,
    provider,
    trace_id: traceId,
    action_id: actionId,
    ledger_id: ledger.ledger_id,
    batch_run_id: batchRunId,
    plan_digest: planDigest,
  };
  const progress = {
    discovered: 0,
    entry_guard_proofs: [],
    items: [],
    evidence_refs: [],
    entries: [],
  };

  const run = async () => {
    if (deadlineExpired(deadlineAt, clock)) {
      return timeoutReceipt(base);
    }
    if (
      checked.policy.click_strategy === "paced_pointer" &&
      typeof executePointerItem !== "function"
    ) {
      return receipt(base, {
        stop_reason: "unsupported_pointer",
        label: "unsupported_capability",
      });
    }

    const guards = await evaluateEntryGuards({
      guards: checked.entry_guards,
      observe,
      inspect: inspectGuards,
    });
    progress.entry_guard_proofs = guards.proofs;
    if (!guards.ok) {
      return receipt(base, {
        stop_reason: guardStopReason(guards.label),
        label: guards.label,
        entry_guard_proofs: guards.proofs,
        human_required: guards.human_required,
        retry_hint: "Restore the required page state, then retry the same run key.",
      });
    }
    if (deadlineExpired(deadlineAt, clock)) {
      return timeoutReceipt(base, { entry_guard_proofs: guards.proofs });
    }

    const discovery = await safelyCall(discover, {
      plan: checked,
      session_id: sessionId,
    });
    const collection = normalizeDiscovery(discovery, checked.policy.max_items);
    if (!collection.ok) {
      const stopReason = terminalStopReason(collection.label) ?? "discovery_failed";
      return receipt(base, {
        stop_reason: stopReason,
        label: collection.label,
        entry_guard_proofs: guards.proofs,
        human_required: CHALLENGE_LABELS.has(collection.label),
        challenge: safeChallenge(discovery?.challenge, collection.label),
        retry_hint: safeRetryHint(discovery?.retry_hint),
      });
    }
    if (deadlineExpired(deadlineAt, clock)) {
      return timeoutReceipt(base, { entry_guard_proofs: guards.proofs });
    }

    const entries = collection.items.map(({ key }) => ({
      raw_key: key,
      item_id: createBatchItemId(key, ledger.ledger_id),
    }));
    if (new Set(entries.map((entry) => entry.item_id)).size !== entries.length) {
      return receipt(base, {
        stop_reason: "discovery_failed",
        label: "page_drifted",
        discovered: entries.length,
        entry_guard_proofs: guards.proofs,
      });
    }
    progress.discovered = entries.length;
    progress.entries = entries;
    await ledgerStore.registerItems(
      ledger.ledger_id,
      entries.map((entry) => entry.item_id),
      mutationLockOptions(deadlineAt, clock),
    );
    if (deadlineExpired(deadlineAt, clock)) {
      return timeoutReceipt(base, progressReceiptFields(progress));
    }
    const recovered = await ledgerStore.recoverDispatching(
      ledger.ledger_id,
      mutationLockOptions(deadlineAt, clock),
    );
    if (deadlineExpired(deadlineAt, clock)) {
      return timeoutReceipt(base, progressReceiptFields(progress));
    }
    const currentLedger = recovered.ledger ?? await ledgerStore.read(ledger.ledger_id);
    const uncertain = currentLedger.items.filter(
      (item) => item.status === BATCH_ITEM_STATUS.UNCERTAIN,
    );
    if (uncertain.length > 0) {
      const ledgerItems = summarizeBlockingLedger(
        currentLedger,
        entries,
        batchRunId,
      );
      return receipt(base, {
        stop_reason: "uncertain",
        label: uncertain[0].label ?? "provider_failed",
        discovered: Math.max(entries.length, ledgerItems.length),
        entry_guard_proofs: guards.proofs,
        items: ledgerItems,
        retry_hint: "Reconcile uncertain items before retrying this run key.",
      });
    }

    if (entries.length === 0) {
      return receipt(base, {
        stop_reason: "no_items",
        discovered: 0,
        entry_guard_proofs: guards.proofs,
      });
    }

    const byId = new Map(
      currentLedger.items.map((item) => [item.item_id, item]),
    );
    const itemReceipts = progress.items;
    const evidenceRefs = progress.evidence_refs;
    let retryableFailures = 0;
    let lastFailureLabel = null;

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const existing = byId.get(entry.item_id);
      if (existing?.status === BATCH_ITEM_STATUS.CONFIRMED) {
        itemReceipts.push({
          item_id: entry.item_id,
          outcome: "skipped_confirmed",
          label: existing.label ?? "task_succeeded",
          proofs: existing.proofs,
        });
        continue;
      }

      if (deadlineExpired(deadlineAt, clock)) {
        return timeoutReceipt(base, {
          discovered: entries.length,
          entry_guard_proofs: guards.proofs,
          items: itemReceipts,
          evidence_refs: evidenceRefs,
        });
      }
      await ledgerStore.markDispatching(ledger.ledger_id, {
        item_id: entry.item_id,
        batch_run_id: batchRunId,
      }, mutationLockOptions(deadlineAt, clock));
      if (deadlineExpired(deadlineAt, clock)) {
        const unwound = await unwindPreDispatchCheckpoint({
          ledgerStore,
          ledgerId: ledger.ledger_id,
          entry,
          batchRunId,
        });
        const item = {
          item_id: entry.item_id,
          outcome: unwound ? "retryable_failure" : "uncertain",
          label: "timeout",
          proofs: [],
        };
        itemReceipts.push(item);
        return receipt(base, {
          ...progressReceiptFields(progress),
          stop_reason: unwound ? "timeout" : "uncertain",
          label: "timeout",
          retry_hint: unwound
            ? "Retry the same run key; the item was not dispatched."
            : "Reconcile the dispatch checkpoint before retrying this run key.",
        });
      }
      const itemCallback = checked.policy.click_strategy === "paced_pointer"
        ? executePointerItem
        : executeItem;
      const rawResult = await safelyCall(itemCallback, {
        plan: checked,
        raw_key: entry.raw_key,
        item_id: entry.item_id,
        session_id: sessionId,
      }, { thrownMeansUncertain: true });
      const outcome = classifyItemResult(rawResult, checked);
      evidenceRefs.push(...safeEvidenceRefs(rawResult?.evidence_refs));

      await ledgerStore.markOutcome(ledger.ledger_id, {
        item_id: entry.item_id,
        batch_run_id: batchRunId,
        status: outcome.status,
        label: outcome.label,
        proofs: outcome.proofs,
      }, mutationLockOptions(deadlineAt, clock));
      itemReceipts.push({
        item_id: entry.item_id,
        outcome: outcome.status,
        label: outcome.label,
        proofs: outcome.proofs,
      });

      if (outcome.status === BATCH_ITEM_STATUS.UNCERTAIN) {
        return receipt(base, {
          stop_reason: "uncertain",
          label: outcome.label,
          discovered: entries.length,
          entry_guard_proofs: guards.proofs,
          items: itemReceipts,
          evidence_refs: evidenceRefs,
          retry_hint: "Reconcile the uncertain item before retrying this run key.",
        });
      }

      if (outcome.status === BATCH_ITEM_STATUS.RETRYABLE_FAILURE) {
        retryableFailures += 1;
        lastFailureLabel = outcome.label;
        const terminal = terminalStopReason(outcome.label);
        if (terminal) {
          return receipt(base, {
            stop_reason: terminal,
            label: outcome.label,
            discovered: entries.length,
            entry_guard_proofs: guards.proofs,
            items: itemReceipts,
            evidence_refs: evidenceRefs,
            human_required: CHALLENGE_LABELS.has(outcome.label),
            challenge: safeChallenge(rawResult?.challenge, outcome.label),
            retry_hint: safeRetryHint(rawResult?.retry_hint),
          });
        }
        if (retryableFailures >= checked.policy.max_failures) {
          return receipt(base, {
            stop_reason: "failure_limit",
            label: outcome.label,
            discovered: entries.length,
            entry_guard_proofs: guards.proofs,
            items: itemReceipts,
            evidence_refs: evidenceRefs,
            retry_hint: "Inspect failed items before retrying this run key.",
          });
        }
      }

      if (deadlineExpired(deadlineAt, clock)) {
        return timeoutReceipt(base, {
          discovered: entries.length,
          entry_guard_proofs: guards.proofs,
          items: itemReceipts,
          evidence_refs: evidenceRefs,
        });
      }
      if (index < entries.length - 1) {
        try {
          await paceBetweenItems({
            policy: checked.policy,
            ...(context.delay === undefined ? {} : { delay: context.delay }),
            ...(context.random === undefined ? {} : { random: context.random }),
            deadline_at: deadlineAt,
            clock,
          });
        } catch (error) {
          if (error?.code !== "BATCH_DEADLINE_EXCEEDED") throw error;
          return timeoutReceipt(base, {
            discovered: entries.length,
            entry_guard_proofs: guards.proofs,
            items: itemReceipts,
            evidence_refs: evidenceRefs,
          });
        }
      }
    }

    if (retryableFailures > 0) {
      return receipt(base, {
        stop_reason: "execution_failed",
        label: lastFailureLabel ?? "action_failed",
        discovered: entries.length,
        entry_guard_proofs: guards.proofs,
        items: itemReceipts,
        evidence_refs: evidenceRefs,
        retry_hint: "Retry the same run key to reattempt only retryable items.",
      });
    }

    return receipt(base, {
      stop_reason: collection.truncated ? "max_items" : "completed",
      discovered: entries.length,
      entry_guard_proofs: guards.proofs,
      items: itemReceipts,
      evidence_refs: evidenceRefs,
    });
  };

  const lockTimeoutMs = remainingDeadlineMs(deadlineAt, clock);
  if (lockTimeoutMs === 0) return timeoutReceipt(base);
  try {
    return await ledgerStore.withRun(
      ledger.ledger_id,
      run,
      {
        timeout_ms: Math.max(1, Math.min(60_000, lockTimeoutMs)),
      },
    );
  } catch (error) {
    const timedOut =
      error?.code === "BATCH_DEADLINE_EXCEEDED" ||
      deadlineExpired(deadlineAt, clock);
    const recoveredProgress = await recoverReceiptProgress({
      ledgerStore,
      ledgerId: ledger.ledger_id,
      progress,
      batchRunId,
      error,
    });
    const uncertain = recoveredProgress.items.find(
      (item) => item.outcome === BATCH_ITEM_STATUS.UNCERTAIN,
    );
    return receipt(base, {
      ...progressReceiptFields(recoveredProgress),
      stop_reason: uncertain
        ? "uncertain"
        : timedOut ? "timeout" : "execution_failed",
      label: uncertain?.label ??
        (timedOut ? "timeout" : safeLabel(error?.code, "batch_execution_failed")),
      retry_hint: "Inspect the batch ledger before retrying the same run key.",
    });
  }
}

function normalizeDiscovery(result, maxItems) {
  if (
    !isPlainObject(result) ||
    result.ok !== true ||
    !Array.isArray(result.items) ||
    result.items.length > maxItems
  ) {
    return {
      ok: false,
      label: safeLabel(result?.label, "observation_failed"),
      items: [],
      truncated: false,
    };
  }
  const items = [];
  const keys = new Set();
  for (const item of result.items) {
    if (
      !isPlainObject(item) ||
      Object.keys(item).length !== 1 ||
      typeof item.key !== "string" ||
      item.key.trim() === "" ||
      item.key !== item.key.trim() ||
      item.key.length > RAW_KEY_LIMIT ||
      item.key.includes("\0") ||
      keys.has(item.key)
    ) {
      return {
        ok: false,
        label: "page_drifted",
        items: [],
        truncated: false,
      };
    }
    keys.add(item.key);
    items.push({ key: item.key });
  }
  return {
    ok: true,
    label: null,
    items,
    truncated: result.truncated === true,
  };
}

function classifyItemResult(result, plan) {
  if (!isPlainObject(result)) {
    return uncertainOutcome("provider_failed", []);
  }
  if (result.dispatched === false) {
    return {
      status: BATCH_ITEM_STATUS.RETRYABLE_FAILURE,
      label: safeLabel(result.label, "action_failed"),
      proofs: normalizePartialProofs(result.proofs, plan),
    };
  }
  if (result.dispatched !== true) {
    return uncertainOutcome(safeLabel(result.label, "provider_failed"), []);
  }

  const proofs = normalizeRequiredProofs(result.proofs, plan);
  if (result.ok === true && proofs !== null) {
    return {
      status: BATCH_ITEM_STATUS.CONFIRMED,
      label: "task_succeeded",
      proofs,
    };
  }
  return uncertainOutcome(
    safeLabel(result.label, "postcondition_failed"),
    proofs ?? normalizePartialProofs(result.proofs, plan),
  );
}

function normalizeRequiredProofs(value, plan) {
  if (!Array.isArray(value) || value.length !== plan.steps.length) return null;
  const output = [];
  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index];
    const proof = value[index];
    if (
      !isPlainObject(proof) ||
      Object.keys(proof).length !== 3 ||
      proof.step_id !== step.id ||
      proof.kind !== step.proof.kind ||
      proof.ok !== true
    ) return null;
    output.push({
      step_id: proof.step_id,
      kind: proof.kind,
      ok: true,
    });
  }
  return output;
}

function normalizePartialProofs(value, plan) {
  if (!Array.isArray(value)) return [];
  const steps = new Map(plan.steps.map((step) => [step.id, step]));
  const output = [];
  const seen = new Set();
  for (const proof of value.slice(0, plan.steps.length)) {
    const step = steps.get(proof?.step_id);
    if (
      !step ||
      seen.has(step.id) ||
      proof.kind !== step.proof.kind ||
      typeof proof.ok !== "boolean"
    ) continue;
    seen.add(step.id);
    output.push({
      step_id: step.id,
      kind: step.proof.kind,
      ok: proof.ok,
    });
  }
  return output;
}

function uncertainOutcome(label, proofs) {
  return {
    status: BATCH_ITEM_STATUS.UNCERTAIN,
    label,
    proofs,
  };
}

function ledgerItemSummary(item) {
  return {
    item_id: item.item_id,
    outcome: "uncertain",
    label: item.label ?? "provider_failed",
    proofs: item.proofs,
  };
}

function summarizeBlockingLedger(ledger, entries, batchRunId) {
  const current = new Set(entries.map((entry) => entry.item_id));
  const relevant = ledger.items.filter((item) =>
    current.has(item.item_id) ||
    item.status === BATCH_ITEM_STATUS.UNCERTAIN
  );
  const summaries = [];
  for (const item of relevant) {
    const summary = ledgerFailureSummary(item, batchRunId, null);
    if (summary) summaries.push(summary);
    if (summaries.length === 100) break;
  }
  return summaries;
}

function terminalStopReason(label) {
  if (label === "auth_required") return "auth_required";
  if (label === "page_drifted") return "page_drifted";
  if (CHALLENGE_LABELS.has(label)) return "challenge";
  if (label === "rate_limited") return "rate_limited";
  if (label === "session_expired") return "session_expired";
  return null;
}

function guardStopReason(label) {
  return terminalStopReason(label) ??
    (label === "timeout" ? "timeout" : "discovery_failed");
}

function timeoutReceipt(base, fields = {}) {
  return receipt(base, {
    stop_reason: "timeout",
    label: "timeout",
    retry_hint: "Inspect the batch ledger before retrying the same run key.",
    ...fields,
  });
}

function progressReceiptFields(progress) {
  return {
    discovered: progress.discovered,
    entry_guard_proofs: progress.entry_guard_proofs,
    items: progress.items,
    evidence_refs: progress.evidence_refs,
  };
}

async function unwindPreDispatchCheckpoint({
  ledgerStore,
  ledgerId,
  entry,
  batchRunId,
}) {
  try {
    await ledgerStore.markOutcome(ledgerId, {
      item_id: entry.item_id,
      batch_run_id: batchRunId,
      status: BATCH_ITEM_STATUS.RETRYABLE_FAILURE,
      label: "timeout",
      proofs: [],
    }, { timeout_ms: 1_000 });
    return true;
  } catch {
    return false;
  }
}

async function recoverReceiptProgress({
  ledgerStore,
  ledgerId,
  progress,
  batchRunId,
  error,
}) {
  if (progress.entries.length === 0) return progress;

  try {
    const ledger = await ledgerStore.read(ledgerId);
    const known = new Map(progress.items.map((item) => [item.item_id, item]));
    const persisted = new Map(
      ledger.items.map((item) => [item.item_id, item]),
    );
    const items = [];
    for (const entry of progress.entries) {
      if (known.has(entry.item_id)) {
        items.push(known.get(entry.item_id));
        continue;
      }
      const summary = ledgerFailureSummary(
        persisted.get(entry.item_id),
        batchRunId,
        error,
      );
      if (summary) items.push(summary);
    }
    return { ...progress, items };
  } catch {
    return progress;
  }
}

function ledgerFailureSummary(item, batchRunId, error) {
  if (!item) return null;
  if (item.status === BATCH_ITEM_STATUS.CONFIRMED) {
    return {
      item_id: item.item_id,
      outcome: item.batch_run_id === batchRunId
        ? "confirmed"
        : "skipped_confirmed",
      label: "task_succeeded",
      proofs: item.proofs,
    };
  }
  if (item.status === BATCH_ITEM_STATUS.RETRYABLE_FAILURE) {
    return {
      item_id: item.item_id,
      outcome: "retryable_failure",
      label: item.label ?? "action_failed",
      proofs: item.proofs,
    };
  }
  if (item.status === BATCH_ITEM_STATUS.UNCERTAIN) {
    return ledgerItemSummary(item);
  }
  if (item.status === BATCH_ITEM_STATUS.DISPATCHING) {
    return {
      item_id: item.item_id,
      outcome: "uncertain",
      label: safeLabel(error?.code, "provider_failed"),
      proofs: item.proofs,
    };
  }
  return null;
}

function receipt(base, fields = {}) {
  return createBatchReceipt({
    ...base,
    discovered: 0,
    entry_guard_proofs: [],
    items: [],
    evidence_refs: [],
    challenge: null,
    human_required: false,
    retry_hint: null,
    ...fields,
  });
}

async function safelyCall(callback, input, options = {}) {
  try {
    return await callback(input);
  } catch {
    return options.thrownMeansUncertain
      ? { ok: false, dispatched: null, label: "provider_failed", proofs: [] }
      : { ok: false, label: "provider_failed" };
  }
}

function safeEvidenceRefs(value) {
  return Array.isArray(value) ? value.slice(0, 50) : [];
}

function safeChallenge(value, expectedLabel) {
  return isPlainObject(value) &&
    typeof value.label === "string" &&
    SAFE_LABEL.test(value.label) &&
    value.label === expectedLabel &&
    typeof value.description === "string"
    ? { label: value.label, description: value.description }
    : null;
}

function safeRetryHint(value) {
  return typeof value === "string" ? value : null;
}

function safeLabel(value, fallback) {
  return typeof value === "string" && SAFE_LABEL.test(value)
    ? value
    : fallback;
}

function validateExecutionIdentity({ sessionId, provider, traceId, actionId }) {
  if (
    !SAFE_ID.test(sessionId) ||
    typeof provider !== "string" ||
    provider === "" ||
    provider.length > 128 ||
    !SAFE_ID.test(traceId) ||
    !SAFE_ID.test(actionId)
  ) {
    throw new TypeError("Batch execution identity is invalid.");
  }
}

function validateDeadline(deadlineAt, clock) {
  if (deadlineAt !== null && !Number.isFinite(deadlineAt)) {
    throw new TypeError("deadline_at must be a finite epoch-millisecond value.");
  }
  if (typeof clock !== "function" || !Number.isFinite(clock())) {
    throw new TypeError("Batch execution clock must return finite epoch milliseconds.");
  }
}

function deadlineExpired(deadlineAt, clock) {
  return deadlineAt !== null && clock() >= deadlineAt;
}

function remainingDeadlineMs(deadlineAt, clock) {
  if (deadlineAt === null) return 60_000;
  return Math.max(0, Math.floor(deadlineAt - clock()));
}

function mutationLockOptions(deadlineAt, clock) {
  return {
    timeout_ms: Math.max(
      1,
      Math.min(60_000, remainingDeadlineMs(deadlineAt, clock)),
    ),
  };
}

function validateLedgerStore(store) {
  for (const method of [
    "resolve",
    "read",
    "registerItems",
    "recoverDispatching",
    "markDispatching",
    "markOutcome",
    "withRun",
  ]) {
    requireCallback(store?.[method], `ledger_store.${method}`);
  }
}

function requireCallback(value, name) {
  if (typeof value !== "function") {
    throw new TypeError(`${name} callback is required.`);
  }
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
