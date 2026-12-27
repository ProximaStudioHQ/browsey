import { createRecipeRunId, createTraceId } from "../core/ids.mjs";
import {
  redactKnownValues,
  sanitizePublicEvidenceRef,
} from "../core/evidence.mjs";
import { createInternalActionContext } from "../actions/internal-context.mjs";
import {
  ENTRY_GUARD_INSPECTOR,
  evaluateEntryGuards,
} from "../batches/guards.mjs";
import { extractPageMap } from "./extract.mjs";
import {
  assertValidRecipe,
  validateJsonSchema,
} from "./schema.mjs";
import { assertValidAcquisitionReceipt } from "./receipt.mjs";
import {
  bindInteractiveRecipe,
  bindParameterizedRecipe,
} from "./parameterization.mjs";
import { PROTOCOL_GUARD_CONTROL } from "../providers/local/protocol-guard.mjs";

const REPLAY_PARAMETER_VALUES = Symbol("browsey.recipe.replay-parameter-values");
const REPEAT_READINESS_TIMEOUT_MS = 2_000;
const REPEAT_READINESS_POLL_INTERVAL_MS = 100;

const DRIFT_LABELS = new Set([
  "navigation_failed",
  "postcondition_failed",
  "page_drifted",
  "target_not_found",
  "target_ambiguous",
  "target_not_actionable",
  "observation_failed",
]);
const CHALLENGE_LABELS = new Set([
  "auth_required",
  "email_verification_required",
  "mfa_required",
  "captcha_required",
  "human_required",
]);

/**
 * @param {{
 *   client?: import("../browsey.mjs").BrowseyClient, recipe?: object, inputs?: object,
 *   context?: { now?: () => Date | string | number, idFactory?: () => string, trace?: boolean },
 * }} [options]
 */
export async function replayRecipe({
  client,
  recipe,
  inputs = {},
  context = {},
} = {}) {
  const clock = context.now ?? (() => new Date());
  const startedAt = asDate(clock());
  const runId = createRecipeRunId(context.idFactory);
  const traceId = createTraceId(context.idFactory);
  let callContext = {
    ...context,
    trace_id: traceId,
    action_id: undefined,
    trace: context.trace ?? true,
  };
  const base = {
    receipt_version: 1,
    operation: "recipe_replay",
    recipe: recipeIdentity(recipe),
    provider: providerFromClient(client),
    run_id: runId,
    trace_id: traceId,
    observed_at: null,
    collected_at: null,
    proofs: [],
    evidence_refs: [],
    execution: {
      browsey_model_calls: 0,
      browsey_model_tokens: 0,
      browser_ms: 0,
      proxy_bytes: null,
    },
    challenge: null,
    human_required: false,
  };

  let normalizedRecipe;
  try {
    normalizedRecipe = assertValidRecipe(recipe);
  } catch {
    base.recipe = { id: null, version: null, digest: null };
    return finish(base, startedAt, clock, {
      ok: false,
      status: "failed",
      output: null,
      failure: {
        node_id: null,
        node_index: -1,
        label: "invalid_recipe",
        message: "Recipe replay requires a valid immutable Recipe.",
        retry_hint: "Inspect or promote a valid Recipe before replaying.",
        details: null,
      },
    });
  }

  if (
    [4, 5].includes(normalizedRecipe.schema_version) &&
    !supportsProtocolReadOnly(client)
  ) {
    return finish(base, startedAt, clock, {
      ok: false,
      status: "failed",
      output: null,
      failure: {
        node_id: null,
        node_index: -1,
        label: "unsupported_capability",
        message: "The configured provider cannot completely enforce protocol-read-only replay.",
        retry_hint: "Use a Local or Steel runtime with protocol_read_only support.",
        details: null,
      },
    });
  }

  const inputValidation = validateJsonSchema(normalizedRecipe.input_schema, inputs);
  if (!inputValidation.ok) {
    return finish(base, startedAt, clock, {
      ok: false,
      status: "failed",
      output: null,
      failure: {
        node_id: null,
        node_index: -1,
        label: "validation_failed",
        message: "Recipe inputs did not match the declared input schema.",
        retry_hint: "Correct the Recipe inputs before replaying.",
        details: inputValidation.errors,
      },
    });
  }

  let parameterBinding = null;
  if ([3, 4, 5].includes(normalizedRecipe.schema_version)) {
    try {
      parameterBinding = [4, 5].includes(normalizedRecipe.schema_version)
        ? bindInteractiveRecipe(normalizedRecipe, inputValidation.value)
        : bindParameterizedRecipe(normalizedRecipe, inputValidation.value);
      callContext = createInternalActionContext(callContext, {
        mode: "observation",
        sensitive_values: parameterBinding.sensitive_values,
      });
    } catch {
      return finish(base, startedAt, clock, {
        ok: false,
        status: "failed",
        output: null,
        failure: {
          node_id: null,
          node_index: -1,
          label: "validation_failed",
          message: "Recipe inputs could not be safely bound to the declared URL slots.",
          retry_hint: "Correct the Recipe inputs before replaying.",
          details: null,
        },
      });
    }
  }

  let sessionId = null;
  let protocolGuardActivated = false;
  let provider = base.provider;
  let usefulAcquisition = false;
  /** @type {{
   *   ok: boolean, status: string, output: unknown, challenge?: object, human_required?: boolean,
   *   failure: { node_id: string, node_index: number, label: string, message: string, retry_hint: string, details: object },
   * }} */
  let terminal = null;
  const output = {};
  const proofs = [];
  const evidenceRefs = [];

  try {
    const profileInput = normalizedRecipe.session.profile_key_input;
    const startInput = profileInput === null
      ? {}
      : { profile_key: inputValidation.value[profileInput] };
    if ([3, 4, 5].includes(normalizedRecipe.schema_version)) {
      startInput.network_policy = {
        ...([4, 5].includes(normalizedRecipe.schema_version)
          ? { mode: "protocol_read_only_v1" }
          : {}),
        allowed_hosts: normalizedRecipe.network_policy.allowed_hosts,
        allow_private_networks:
          normalizedRecipe.network_policy.allow_private_networks,
      };
    }
    if ([4, 5].includes(normalizedRecipe.schema_version)) {
      startInput.profile_writeback = false;
      startInput.url = parameterBinding.urls[normalizedRecipe.nodes[0].id];
    }
    const start = await client.start_session(startInput, callContext);
    collectEvidence(evidenceRefs, start);
    provider = typeof start?.provider === "string" && start.provider !== ""
      ? start.provider
      : provider;
    base.provider = provider;
    sessionId = ownedSessionId(start);
    if (start?.ok !== true || !sessionId) {
      terminal = fromOperationFailure(start, null, -1, false);
    } else if ([4, 5].includes(normalizedRecipe.schema_version)) {
      protocolGuardActivated = true;
    }

    if (terminal === null && [4, 5].includes(normalizedRecipe.schema_version)) {
      const mapReceipt = await client.page_map({ session_id: sessionId }, callContext);
      collectEvidence(evidenceRefs, mapReceipt);
      const expectedUrl = parameterBinding.urls[normalizedRecipe.nodes[0].id];
      const observedUrl = mapReceipt?.page_map?.url;
      const navigationOk = mapReceipt?.ok === true && sameUrl(expectedUrl, observedUrl);
      proofs.push({
        node_id: normalizedRecipe.nodes[0].id,
        kind: "navigation",
        ok: navigationOk,
        trace_id: mapReceipt?.trace_id ?? traceId,
      });
      if (!navigationOk) {
        terminal = mapReceipt?.ok === true
          ? interactiveFailure(normalizedRecipe.nodes[0], 0, "postcondition_failed")
          : fromOperationFailure(mapReceipt, normalizedRecipe.nodes[0], 0, false);
      }
    }

    if (terminal === null && normalizedRecipe.entry_guards?.length > 0) {
      let guardTraceId = traceId;
      const directInspector = client?.[ENTRY_GUARD_INSPECTOR];
      const guarded = await evaluateEntryGuards({
        guards: normalizedRecipe.entry_guards,
        ...(typeof directInspector === "function"
          ? {
              inspect: (guards) => directInspector.call(
                client,
                { session_id: sessionId, guards },
                callContext,
              ),
            }
          : {}),
        observe: async () => {
          const receipt = await client.page_map(
            {
              session_id: sessionId,
              include_bounds: true,
              include_selectors: true,
              max_elements: 200,
            },
            callContext,
          );
          collectEvidence(evidenceRefs, receipt);
          guardTraceId = receipt?.trace_id ?? traceId;
          if (receipt?.ok !== true) return receipt;
          return {
            ok: true,
            state: guardStateFromPageMap(receipt.page_map),
          };
        },
      });
      proofs.push(...guarded.proofs.map((proof) => ({
        node_id: proof.guard_id,
        kind: "entry_guard",
        ok: proof.ok,
        trace_id: guardTraceId,
        details: { proof_kind: proof.kind },
      })));
      if (!guarded.ok) {
        const humanRequired = guarded.human_required === true;
        terminal = {
          ok: false,
          status: humanRequired
            ? "failed"
            : guarded.label === "page_drifted" ? "repair_required" : "failed",
          output: null,
          failure: {
            node_id: guarded.guard_id,
            node_index: -1,
            label: guarded.label,
            message: guarded.guard_id
              ? "The Recipe entry guard did not match the current browser state."
              : "Browsey could not observe the browser state required by the Recipe entry guards.",
            retry_hint: humanRequired
              ? "Restore the required browser session state before replaying."
              : guarded.label === "page_drifted"
                ? "Inspect the page and deliberately version the Recipe guard if the entry state changed."
                : "Retry only after checking the normalized failure label.",
            details: guarded.guard_id === null
              ? null
              : { guard_id: guarded.guard_id },
          },
          challenge: null,
          human_required: humanRequired,
        };
        await captureDiagnostic(client, sessionId, callContext, evidenceRefs);
      }
    }

    const firstNodeIndex = [4, 5].includes(normalizedRecipe.schema_version) ? 1 : 0;
    for (let index = firstNodeIndex; terminal === null && index < normalizedRecipe.nodes.length; index += 1) {
      const node = normalizedRecipe.nodes[index];
      if (node.kind === "navigate" || node.kind === "follow_link") {
        const receipt = await runActionNode({
          client,
          sessionId,
          node,
          url: parameterBinding?.urls[node.id],
          context: callContext,
        });
        collectEvidence(evidenceRefs, receipt);
        proofs.push({
          node_id: node.id,
          kind: node.kind === "navigate" ? "navigation" : "postcondition",
          ok: receipt?.ok === true,
          trace_id: receipt?.trace_id ?? traceId,
        });
        if (receipt?.ok !== true) {
          terminal = fromOperationFailure(receipt, node, index, usefulAcquisition);
          await captureDiagnostic(client, sessionId, callContext, evidenceRefs);
        }
        continue;
      }

      if (["set_field", "select_option", "set_checked", "submit_get_form", "await_state", "click_button"].includes(node.kind)) {
        const result = await runInteractiveNode({
          client,
          sessionId,
          node,
          recipe: normalizedRecipe,
          binding: parameterBinding,
          context: callContext,
        });
        proofs.push(...result.proofs.map((proof) => ({
          ...proof,
          node_id: node.id,
          trace_id: proof.trace_id ?? traceId,
        })));
        if (!result.ok) {
          terminal = interactiveFailure(node, index, result.label);
          await captureDiagnostic(client, sessionId, callContext, evidenceRefs);
        }
        continue;
      }

      const mapReceipt = await client.page_map({ session_id: sessionId }, callContext);
      collectEvidence(evidenceRefs, mapReceipt);
      if (mapReceipt?.ok !== true) {
        terminal = fromOperationFailure(mapReceipt, node, index, usefulAcquisition);
        await captureDiagnostic(client, sessionId, callContext, evidenceRefs);
        continue;
      }

      const extracted = extractPageMap({ node, page_map: mapReceipt.page_map });
      proofs.push(...(extracted.proofs ?? []).map((proof) => ({
        ...proof,
        node_id: node.id,
        trace_id: mapReceipt.trace_id ?? traceId,
      })));
      if (!extracted.ok) {
        terminal = {
          ok: false,
          status: "repair_required",
          output: null,
          failure: {
            node_id: node.id,
            node_index: index,
            label: extracted.failure?.code ?? "postcondition_failed",
            message: extracted.failure?.message ?? "The declared extraction proof failed.",
            retry_hint: "Discover and validate a candidate Recipe through a fresh capture.",
            details: extracted.failure?.details ?? null,
          },
        };
        await captureDiagnostic(client, sessionId, callContext, evidenceRefs);
        continue;
      }
      Object.assign(output, extracted.output);
      usefulAcquisition = true;
    }

    if (terminal === null) {
      const schema = validateJsonSchema(
        normalizedRecipe.output_contract.json_schema,
        output,
      );
      proofs.push({
        node_id: null,
        kind: "json_schema",
        ok: schema.ok,
        trace_id: traceId,
      });
      if (!schema.ok) {
        terminal = {
          ok: false,
          status: "repair_required",
          output: null,
          failure: {
            node_id: null,
            node_index: normalizedRecipe.nodes.length,
            label: "postcondition_failed",
            message: "Acquired output did not match the Recipe output contract.",
            retry_hint: "Repair the acquisition or deliberately version the output contract.",
            details: schema.errors,
          },
        };
        await captureDiagnostic(client, sessionId, callContext, evidenceRefs);
      }
    }
  } catch {
    terminal = {
      ok: false,
      status: usefulAcquisition ? "acquisition_partial" : "failed",
      output: null,
      failure: failureFromError(-1, "task_failed"),
    };
  } finally {
    if (sessionId) {
      const cleanup = await confirmedCleanup(client, sessionId, callContext);
      collectEvidence(evidenceRefs, cleanup.receipt);
      proofs.push({
        node_id: null,
        kind: "cleanup",
        ok: cleanup.ok,
        trace_id: cleanup.receipt?.trace_id ?? traceId,
      });
      if (protocolGuardActivated && cleanup.ok) {
        const attestation = cleanup.receipt?.output?.protocol_read_only;
        const attested =
          attestation?.mode === "protocol_read_only_v1" &&
          attestation.complete === true &&
          attestation.active === false &&
          attestation.violated === false;
        proofs.push({
          node_id: null,
          kind: "protocol_read_only",
          ok: attested,
          trace_id: cleanup.receipt?.trace_id ?? traceId,
        });
        if (!attested) {
          const uncertain = attestation?.dispatch_observed === true;
          terminal = interactiveFailure(
            null,
            normalizedRecipe.nodes.length,
            uncertain ? "effect_uncertain" : "protocol_policy_violation",
          );
        }
      }
      if (!cleanup.ok) {
        const primaryTerminal = terminal;
        const primary = primaryTerminal?.failure ?? null;
        const challenge = primaryTerminal?.challenge ?? null;
        const humanRequired = primaryTerminal?.human_required === true ||
          challenge !== null;
        const recovery = cleanupRecovery(sessionId);
        terminal = {
          ok: false,
          status: humanRequired
            ? "failed"
            : usefulAcquisition ? "acquisition_partial" : "failed",
          output: null,
          failure: {
            node_id: null,
            node_index: normalizedRecipe.nodes.length,
            label: cleanup.receipt?.label ?? "cleanup_failed",
            message: "Browser session cleanup was not confirmed.",
            retry_hint: recovery === null
              ? "Retry Browsey session cleanup before starting more browser work."
              : "Call Browsey stop_session with failure.details.cleanup_recovery.session_id.",
            details: {
              ...(primary === null ? {} : { primary }),
              ...(recovery === null ? {} : { cleanup_recovery: recovery }),
            },
          },
          challenge,
          human_required: humanRequired,
        };
      }
    }
  }

  base.provider = provider;
  base.proofs = proofs;
  base.evidence_refs = dedupeEvidence(evidenceRefs);
  if (terminal !== null) {
    base.challenge = normalizeChallenge(terminal.challenge);
    base.human_required = terminal.human_required === true;
    return attachReplayParameterValues(scrubBoundReceipt(finish(base, startedAt, clock, {
      ...terminal,
      challenge: base.challenge,
      human_required: base.human_required,
    }), parameterBinding), parameterBinding?.commitment_values);
  }
  return attachReplayParameterValues(scrubBoundReceipt(finish(base, startedAt, clock, {
    ok: true,
    status: "acquisition_complete",
    output,
    failure: null,
  }), parameterBinding), parameterBinding?.commitment_values);
}

export function getReplayParameterValues(receipt) {
  const values = receipt?.[REPLAY_PARAMETER_VALUES];
  return Array.isArray(values) ? values.map((entry) => ({ ...entry })) : [];
}

/**
 * @param {{
 *   client?: import("../browsey.mjs").BrowseyClient, label?: string,
 *   context?: { now?: () => Date | string | number, idFactory?: () => string, trace?: boolean },
 * }} [options]
 */
export function failedActiveReplayReceipt({
  client,
  label = "recipe_inactive",
  context = {},
} = {}) {
  const clock = context.now ?? (() => new Date());
  const startedAt = asDate(clock());
  const traceId = createTraceId(context.idFactory);
  const base = {
    receipt_version: 1,
    operation: "recipe_replay",
    recipe: { id: null, version: null, digest: null },
    provider: providerFromClient(client),
    run_id: createRecipeRunId(context.idFactory),
    trace_id: traceId,
    observed_at: null,
    collected_at: null,
    proofs: [],
    evidence_refs: [],
    execution: {
      browsey_model_calls: 0,
      browsey_model_tokens: 0,
      browser_ms: 0,
      proxy_bytes: null,
    },
    challenge: null,
    human_required: false,
  };
  return finish(base, startedAt, clock, {
    ok: false,
    status: "failed",
    output: null,
    failure: {
      node_id: null,
      node_index: -1,
      label: label === "recipe_inactive" ? label : "recipe_unavailable",
      message: label === "recipe_inactive"
        ? "No active Recipe could be resolved for replay."
        : "The active Recipe could not be resolved for replay.",
      retry_hint: label === "recipe_inactive"
        ? "Activate a validated Recipe version before replaying."
        : "Inspect the Recipe registry before retrying replay.",
      details: null,
    },
  });
}

async function runActionNode({ client, sessionId, node, url, context }) {
  if (node.kind === "navigate") {
    const destination = node.url.literal ?? url;
    const postcondition = node.proof.kind === "url_matches_declared"
      ? {
          kind: "url_matches",
          url: destination,
          ignore_query_order: node.proof.ignore_query_order,
        }
      : node.proof;
    return client.run_action({
      session_id: sessionId,
      action: { type: "navigate", url: destination },
      postcondition,
    }, context);
  }
  return client.run_action({
    session_id: sessionId,
    action: {
      type: "click",
      target: {
        role: node.target.role,
        name: node.target.name,
        exact: node.target.exact,
      },
    },
    postcondition: node.proof,
  }, context);
}

async function runInteractiveNode({
  client,
  sessionId,
  node,
  recipe,
  binding,
  context,
}) {
  const proof = (kind, ok, traceId = context.trace_id) => ({
    kind,
    ok,
    trace_id: traceId,
  });
  try {
    if (["set_field", "select_option", "set_checked"].includes(node.kind)) {
      const expected = binding.values[node.id];
      const before = await client[PROTOCOL_GUARD_CONTROL]({
        session_id: sessionId,
        operation: "inspect_control",
        target: node.target,
        expected,
      });
      if (before?.ok !== true) {
        return { ok: false, label: before?.label ?? "observation_failed", proofs: [proof("control_precondition", false)] };
      }
      if (before.satisfied === true) {
        return { ok: true, label: null, proofs: [proof("control_state", true)] };
      }

      const actionType = node.kind === "set_field"
        ? "fill"
        : node.kind === "select_option"
          ? "select"
          : expected === "true" ? "check" : "uncheck";
      const receipt = await client.run_action({
        session_id: sessionId,
        action: {
          type: actionType,
          target: semanticActionTarget(node.target),
          // An approved input for a GET address, not a password. The extraction
          // has to read results that name it, and scrubBoundReceipt hides it.
          ...(["fill", "select"].includes(actionType) ? { value: expected, secret: false } : {}),
        },
        postcondition: { kind: "none" },
      }, context);
      if (receipt?.ok !== true) {
        return { ok: false, label: receipt?.label ?? "action_failed", proofs: [proof("control_state", false, receipt?.trace_id)] };
      }
      const after = await client[PROTOCOL_GUARD_CONTROL]({
        session_id: sessionId,
        operation: "inspect_control",
        target: node.target,
        expected,
      });
      return {
        ok: after?.ok === true && after.satisfied === true,
        label: after?.label ?? "postcondition_failed",
        proofs: [proof("control_state", after?.ok === true && after.satisfied === true, receipt.trace_id)],
      };
    }

    if (node.kind === "click_button") {
      const clicked = await runClickButtonNode({
        client,
        sessionId,
        node,
        context,
        proof,
      });
      if (!clicked.ok) return clicked;
      const result = await pollResultProofs({
        client,
        sessionId,
        proofs: node.result_proofs,
        binding,
        context,
        timeoutMs: 30_000,
        pollIntervalMs: 250,
      });
      return { ...result, proofs: [...clicked.proofs, ...result.proofs] };
    }

    if (node.kind === "submit_get_form") {
      const controls = node.control_nodes.map((id) => {
        const controlNode = recipe.nodes.find((candidate) => candidate.id === id);
        return {
          target: controlNode.target,
          expected: binding.values[id],
        };
      });
      const inspected = await client[PROTOCOL_GUARD_CONTROL]({
        session_id: sessionId,
        operation: "inspect_get_form",
        target: node.target,
        controls,
      });
      if (inspected?.ok !== true) {
        return { ok: false, label: inspected?.label ?? "observation_failed", proofs: [proof("get_form", false)] };
      }
      await client[PROTOCOL_GUARD_CONTROL]({
        session_id: sessionId,
        operation: "mark_dispatch",
      });
      const receipt = await client.run_action({
        session_id: sessionId,
        action: { type: "click", target: semanticActionTarget(node.target) },
        postcondition: actionPostcondition(),
      }, context);
      if (receipt?.ok !== true) {
        return { ok: false, label: receipt?.label ?? "action_failed", proofs: [proof("get_form", false, receipt?.trace_id)] };
      }
      const result = await pollResultProofs({
        client,
        sessionId,
        proofs: node.result_proofs,
        binding,
        context,
        timeoutMs: 30_000,
        pollIntervalMs: 250,
      });
      return {
        ...result,
        proofs: [proof("get_form", true, receipt.trace_id), ...result.proofs],
      };
    }

    return pollResultProofs({
      client,
      sessionId,
      proofs: node.result_proofs,
      binding,
      context,
      timeoutMs: node.timeout_ms,
      pollIntervalMs: node.poll_interval_ms,
    });
  } catch (error) {
    return {
      ok: false,
      label: error?.code === "EFFECT_UNCERTAIN"
        ? "effect_uncertain"
        : error?.code === "PROTOCOL_POLICY_VIOLATION"
          ? "protocol_policy_violation"
          : "provider_failed",
      proofs: [proof("interactive_node", false)],
    };
  }
}

async function runClickButtonNode({ client, sessionId, node, context, proof }) {
  const repeat = node.repeat ?? null;
  const maxClicks = repeat === null ? 1 : repeat.max_clicks;
  const proofs = [];
  let clicks = 0;
  let provedCount = null;

  if (repeat !== null) {
    const baseline = await client[PROTOCOL_GUARD_CONTROL]({
      session_id: sessionId,
      operation: "count_semantic",
      match: repeat.progress.match,
    });
    if (baseline?.ok !== true || !Number.isInteger(baseline.count)) {
      return {
        ok: false,
        label: baseline?.label ?? "observation_failed",
        proofs: [proof("click_progress", false)],
      };
    }
    provedCount = baseline.count;
  }

  for (;;) {
    // The target is resolved fresh before every iteration; a stale resolution
    // can never justify a dispatch.
    const inspected = await inspectRepeatClickTarget({
      client,
      sessionId,
      target: node.target,
      context,
      waitForReadiness: repeat !== null && clicks > 0,
    });
    if (inspected?.ok !== true) {
      return {
        ok: false,
        label: inspected?.label ?? "observation_failed",
        proofs: [...proofs, proof("click_button", false)],
      };
    }
    if (inspected.resolution === "gone") {
      if (clicks === 0) {
        // Disappearance before any proved click is indistinguishable from
        // renamed-target drift, so it can never claim terminal success.
        return {
          ok: false,
          label: "target_not_found",
          proofs: [...proofs, proof("click_button", false)],
        };
      }
      proofs.push(proof("click_terminal", true));
      return { ok: true, label: null, proofs };
    }
    if (clicks >= maxClicks) {
      // The declared terminal condition never held within the strict bound,
      // so the acquisition cannot claim completeness.
      return {
        ok: false,
        label: "postcondition_failed",
        proofs: [...proofs, proof("click_terminal", false)],
      };
    }

    await client[PROTOCOL_GUARD_CONTROL]({
      session_id: sessionId,
      operation: "mark_dispatch",
    });
    const receipt = await client.run_action({
      session_id: sessionId,
      action: { type: "click", target: semanticActionTarget(node.target) },
      postcondition: { kind: "page_changed" },
    }, context);
    clicks += 1;
    if (receipt?.ok !== true) {
      return {
        ok: false,
        label: receipt?.label ?? "action_failed",
        proofs: [...proofs, proof("click_button", false, receipt?.trace_id)],
      };
    }
    proofs.push(proof("click_button", true, receipt.trace_id));
    if (repeat === null) return { ok: true, label: null, proofs };

    const progressed = await pollSemanticProgress({
      client,
      sessionId,
      match: repeat.progress.match,
      above: provedCount,
      context,
      timeoutMs: 30_000,
      pollIntervalMs: 250,
    });
    if (!progressed.ok) {
      return {
        ok: false,
        label: progressed.label,
        proofs: [...proofs, proof("click_progress", false, receipt.trace_id)],
      };
    }
    provedCount = progressed.count;
    proofs.push(proof("click_progress", true, receipt.trace_id));
  }
}

async function inspectRepeatClickTarget({
  client,
  sessionId,
  target,
  context,
  waitForReadiness,
}) {
  const now = context.monotonicNow ?? Date.now;
  const deadline = now() + REPEAT_READINESS_TIMEOUT_MS;
  for (;;) {
    const inspected = await client[PROTOCOL_GUARD_CONTROL]({
      session_id: sessionId,
      operation: "inspect_click_button",
      target,
    });
    if (
      waitForReadiness !== true ||
      inspected?.ok === true ||
      inspected?.label !== "target_not_actionable" ||
      now() >= deadline
    ) return inspected;

    await (context.delay
      ? context.delay(REPEAT_READINESS_POLL_INTERVAL_MS)
      : new Promise((resolve) => setTimeout(resolve, REPEAT_READINESS_POLL_INTERVAL_MS)));
  }
}

async function pollSemanticProgress({
  client,
  sessionId,
  match,
  above,
  context,
  timeoutMs,
  pollIntervalMs,
}) {
  const now = context.monotonicNow ?? Date.now;
  const deadline = now() + timeoutMs;
  do {
    const counted = await client[PROTOCOL_GUARD_CONTROL]({
      session_id: sessionId,
      operation: "count_semantic",
      match,
    });
    if (counted?.ok !== true || !Number.isInteger(counted.count)) {
      return { ok: false, label: counted?.label ?? "observation_failed" };
    }
    if (counted.count > above) return { ok: true, count: counted.count };
    if (now() >= deadline) break;
    await (context.delay
      ? context.delay(pollIntervalMs)
      : new Promise((resolve) => setTimeout(resolve, pollIntervalMs)));
  } while (now() <= deadline);
  return { ok: false, label: "postcondition_failed" };
}

function supportsProtocolReadOnly(client) {
  try {
    return client?.capabilities?.().protocol_read_only?.supported === true;
  } catch {
    return false;
  }
}

async function pollResultProofs({
  client,
  sessionId,
  proofs,
  binding,
  context,
  timeoutMs,
  pollIntervalMs,
}) {
  const now = context.monotonicNow ?? Date.now;
  const deadline = now() + timeoutMs;
  let last = [];
  do {
    const inspected = await client[PROTOCOL_GUARD_CONTROL]({
      session_id: sessionId,
      operation: "inspect_result_proofs",
      proofs: bindResultProofs(proofs, binding),
    });
    if (inspected?.ok !== true || !Array.isArray(inspected.results)) {
      return { ok: false, label: inspected?.label ?? "observation_failed", proofs: [] };
    }
    last = inspected.results.map((result) => ({
      kind: result.kind,
      ok: result.ok === true,
      trace_id: context.trace_id,
    }));
    if (last.every((item) => item.ok)) {
      return { ok: true, label: null, proofs: last };
    }
    if (now() >= deadline) break;
    await (context.delay
      ? context.delay(pollIntervalMs)
      : new Promise((resolve) => setTimeout(resolve, pollIntervalMs)));
  } while (now() <= deadline);
  return { ok: false, label: "postcondition_failed", proofs: last };
}

function bindResultProofs(proofs, binding) {
  return proofs.map((proof) => {
    if (proof.kind !== "url_query_equals_input") return proof;
    const expected = binding.commitment_values.find((entry) => (
      entry.input_name === proof.input
    ))?.canonical;
    return {
      kind: proof.kind,
      query_key: proof.query_key,
      expected,
    };
  });
}

function actionPostcondition() {
  return { kind: "url_changed" };
}

function semanticActionTarget(target) {
  return { role: target.role, name: target.name, exact: true };
}

function interactiveFailure(node, index, label) {
  const uncertain = label === "effect_uncertain";
  const drift = DRIFT_LABELS.has(label) || label === "protocol_policy_violation";
  return {
    ok: false,
    status: uncertain ? "failed" : drift ? "repair_required" : "failed",
    output: null,
    failure: {
      node_id: node?.id ?? null,
      node_index: index,
      label,
      message: uncertain
        ? "Protocol guard completeness was lost after dispatch."
        : "Browsey could not prove the interactive Recipe node.",
      retry_hint: uncertain
        ? null
        : "Inspect the failure and restart the Recipe from node zero after correcting it.",
      details: null,
    },
  };
}

function sameUrl(expected, observed) {
  if (typeof expected !== "string" || typeof observed !== "string") return false;
  try {
    const left = new URL(expected);
    const right = new URL(observed);
    if (left.origin !== right.origin || left.pathname !== right.pathname || left.hash !== right.hash) return false;
    return sortedSearch(left.searchParams) === sortedSearch(right.searchParams);
  } catch {
    return false;
  }
}

function sortedSearch(params) {
  return JSON.stringify([...params].sort(([ak, av], [bk, bv]) => (
    ak.localeCompare(bk) || av.localeCompare(bv)
  )));
}

function attachReplayParameterValues(receipt, values) {
  if (!Array.isArray(values) || values.length === 0) return receipt;
  Object.defineProperty(receipt, REPLAY_PARAMETER_VALUES, {
    value: Object.freeze(values.map((entry) => Object.freeze({ ...entry }))),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return receipt;
}

function scrubBoundReceipt(receipt, binding) {
  if (binding === null) return receipt;
  const values = binding.commitment_values.map(({ canonical }) => canonical);
  return {
    ...receipt,
    output: redactKnownValues(receipt.output, values),
    proofs: receipt.proofs.map((proof) => ({
      ...proof,
      ...(Object.hasOwn(proof, "details")
        ? { details: redactKnownValues(proof.details, values) }
        : {}),
    })),
    failure: receipt.failure === null
      ? null
      : {
          ...receipt.failure,
          message: redactKnownValues(receipt.failure.message, values),
          retry_hint: redactKnownValues(receipt.failure.retry_hint, values),
          details: redactKnownValues(receipt.failure.details, values),
        },
    challenge: receipt.challenge === null
      ? null
      : {
          ...receipt.challenge,
          description: redactKnownValues(receipt.challenge.description, values),
        },
  };
}

async function captureDiagnostic(client, sessionId, context, evidenceRefs) {
  try {
    const receipt = await client.run_command(
      { session_id: sessionId, command: ["screenshot"] },
      context,
    );
    collectEvidence(evidenceRefs, receipt);
  } catch {
    // Diagnostic evidence cannot mask the primary replay failure.
  }
}

async function confirmedCleanup(client, sessionId, context) {
  let receipt = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      receipt = await client.stop_session({ session_id: sessionId }, context);
    } catch (error) {
      receipt = {
        ok: false,
        label: "cleanup_failed",
        retry_hint: "Retry cleanup.",
        error: { message: String(error?.message ?? error) },
      };
    }
    if (receipt?.ok === true || receipt?.label === "session_expired") {
      return { ok: true, receipt };
    }
  }
  return { ok: false, receipt };
}

function fromOperationFailure(receipt, node, index, usefulAcquisition) {
  const label = receipt?.label ?? "task_failed";
  const challenge = receipt?.challenge ?? null;
  const humanRequired = receipt?.human_required === true ||
    challenge !== null ||
    CHALLENGE_LABELS.has(label);
  const deterministic = !humanRequired && DRIFT_LABELS.has(label);
  const upstreamMessage =
    typeof receipt?.error?.message === "string" && receipt.error.message.trim() !== ""
      ? receipt.error.message
      : "Browsey could not complete the Recipe node.";
  const upstreamHint =
    typeof receipt?.retry_hint === "string" && receipt.retry_hint.trim() !== ""
      ? receipt.retry_hint
      : null;
  return {
    ok: false,
    status: humanRequired
      ? "failed"
      : deterministic
      ? "repair_required"
      : usefulAcquisition ? "acquisition_partial" : "failed",
    output: null,
    failure: {
      node_id: node?.id ?? null,
      node_index: index,
      label,
      message: upstreamMessage,
      retry_hint: deterministic
        ? "Discover and validate a candidate Recipe through a fresh capture."
        : humanRequired
          ? "Resolve the reported browser challenge before replaying."
          : upstreamHint ?? "Retry only after checking the normalized failure label.",
      details: null,
    },
    challenge,
    human_required: humanRequired,
  };
}

function finish(base, startedAt, clock, outcome) {
  const collectedAt = asDate(clock());
  return assertValidAcquisitionReceipt({
    ...base,
    ...outcome,
    collected_at: collectedAt.toISOString(),
    execution: {
      ...base.execution,
      browser_ms: Math.max(0, collectedAt.getTime() - startedAt.getTime()),
    },
  });
}

function recipeIdentity(recipe) {
  return {
    id: typeof recipe?.recipe_id === "string" ? recipe.recipe_id : null,
    version: Number.isInteger(recipe?.recipe_version) ? recipe.recipe_version : null,
    digest: typeof recipe?.digest === "string" ? recipe.digest : null,
  };
}

function ownedSessionId(receipt) {
  return typeof receipt?.session_id === "string" && receipt.session_id !== ""
    ? receipt.session_id
    : null;
}

function failureFromError(index, label) {
  return {
    node_id: null,
    node_index: index,
    label,
    message: "Browsey could not complete Recipe replay.",
    retry_hint: "Retry only after checking the normalized failure label.",
    details: null,
  };
}

function collectEvidence(output, receipt) {
  walkEvidence(receipt?.evidence, output);
}

function walkEvidence(value, output) {
  if (Array.isArray(value)) {
    for (const item of value) walkEvidence(item, output);
    return;
  }
  if (!value || typeof value !== "object") return;
  const ref = evidenceReference(value);
  if (ref) output.push(ref);
  for (const child of Object.values(value)) walkEvidence(child, output);
}

function evidenceReference(value) {
  const kind = safeEvidenceKind(value.kind);
  const evidenceId = safeEvidenceId(value.evidence_id);
  const candidateRef = stringOrNull(value.ref) ?? stringOrNull(value.path);
  const ref = sanitizePublicEvidenceRef(candidateRef);
  if (!evidenceId && !ref) return null;
  return {
    kind: kind ?? "artifact",
    evidence_id: evidenceId,
    trace_id: safeEvidenceId(value.trace_id),
    content_type: safeContentType(value.content_type),
    ref,
  };
}

function safeEvidenceKind(value) {
  if (
    typeof value !== "string" ||
    !/^[a-z][a-z0-9_-]{0,127}$/.test(value) ||
    sanitizePublicEvidenceRef(value) !== value
  ) {
    return null;
  }
  return value;
}

function safeEvidenceId(value) {
  if (
    typeof value !== "string" ||
    value === "" ||
    value.length > 256 ||
    value.includes("/") ||
    sanitizePublicEvidenceRef(value) !== value
  ) {
    return null;
  }
  return value;
}

function safeContentType(value) {
  return typeof value === "string" &&
    /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(value)
    ? value
    : null;
}

function normalizeChallenge(value) {
  if (!value || typeof value !== "object") return null;
  const candidate = stringOrNull(value.label);
  const label = candidate &&
    /^[a-z][a-z0-9_-]{0,63}$/.test(candidate) &&
    sanitizePublicEvidenceRef(candidate) === candidate
    ? candidate
    : null;
  return label
    ? {
      label,
      description: "Browser interaction requires external intervention.",
    }
    : null;
}

function providerFromClient(client) {
  try {
    const provider = client?.capabilities?.().provider;
    return typeof provider === "string" && provider !== "" ? provider : "unknown";
  } catch {
    return "unknown";
  }
}

function dedupeEvidence(values) {
  const seen = new Set();
  const output = [];
  for (const value of values) {
    const key = JSON.stringify(value);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(value);
    if (output.length >= 50) break;
  }
  return output;
}

function stringOrNull(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

function cleanupRecovery(sessionId) {
  return /^bsn_[A-Za-z0-9_-]{1,128}$/.test(sessionId)
    ? { operation: "stop_session", session_id: sessionId }
    : null;
}

function guardStateFromPageMap(pageMap) {
  const source = pageMap && Object.getPrototypeOf(pageMap) === Object.prototype
    ? pageMap
    : {};
  const elements = Array.isArray(source.elements) ? source.elements : [];
  return {
    url: typeof source.url === "string" ? source.url : null,
    url_observed: typeof source.url === "string",
    text: typeof source.text === "string" ? source.text : "",
    text_observed: typeof source.text === "string",
    text_truncated: source.text_truncated === true,
    content: Array.isArray(source.content) ? source.content : [],
    content_complete: source.content_complete === true,
    elements,
    enumeration_complete:
      source.truncated === false &&
      elements.length === source.element_count,
  };
}

function asDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Replay clock returned an invalid time.");
  return date;
}
