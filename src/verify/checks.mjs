// The runner controls when to read a page and take an event snapshot. Checks
// consume that one observation so siblings see the same request window.
import { LABEL } from "../core/labels.mjs";
import { redactEvidenceData, redactKnownValues } from "../core/evidence.mjs";
import { scrubPublicReceiptKnownValues } from "../core/commands.mjs";
import { POSTCONDITION_ASSERTION_KINDS, evaluateAssertion } from "./assertions.mjs";
import { boundedPageRead, evaluatePageAssertion, PAGE_ASSERTION_KINDS } from "./page-assertions.mjs";
import { evaluateRequest, verdict } from "./result-assertions.mjs";

export const needsMap = checks => checks.some(check =>
  POSTCONDITION_ASSERTION_KINDS.includes(check.kind) || check.kind === "project_check");
export const needsBefore = checks => checks.some(({ kind }) => kind === "url_changed" || kind === "page_changed" || kind === "gone");

export async function readState(client, sessionId, context) {
  const receipt = await client.page_map({ session_id: sessionId }, context);
  const map = receipt?.ok === true ? receipt.page_map : null;
  return { receipt, url: map?.url ?? receipt?.current_url, text: map?.text, page_map: map };
}

export async function evaluateChecks(checks, state) {
  const results = [];
  for (const check of checks) results.push(await evaluate(check, state));
  return results;
}

async function evaluate(check, state) {
  const { kind } = check;
  if (PAGE_ASSERTION_KINDS.includes(kind)) {
    if (!state.observation.page) return unavailable(kind, "page_inspection");
    try {
      const result = await boundedPageRead(evaluatePageAssertion(state.observation.page, check, {
        baselineRoot: state.baselineRoot,
      }));
      return verdict(kind, result.ok === true, result.message ?? "Page assertion failed.", {
        ...(check.selector && { selector: check.selector }),
        ...(check.frame && { frame: check.frame }),
        ...(check.other && { other: check.other }),
        ...(check.role && { role: check.role, name: check.name }),
        ...(check.attribute && { attribute: check.attribute }),
        ...(check.property && { property: check.property }),
        ...result.details,
      });
    } catch { return unavailable(kind, "page_inspection"); }
  }
  if (kind === "request") return evaluateRequest(check, { ...state, fieldChecks: state.observation.fieldChecks,
    requestChecks: state.observation.requestChecks });
  if (kind === "action_duration") {
    const observed = state.durations.length ? Math.max(...state.durations) : null;
    return verdict(kind, observed !== null && observed <= check.max_ms, "Proved action duration exceeded the budget or was unavailable.", {
      expected_ms_at_most: check.max_ms, observed_ms: observed,
    });
  }
  if (kind === "project_check") {
    const registry = state.projectChecks;
    if (!registry || !Object.hasOwn(registry, check.name) || typeof registry[check.name] !== "function") {
      return unavailable(kind, "project_check:" + check.name);
    }
    if (!state.after?.page_map || !state.report.network.watched || !state.report.console.watched) {
      return unavailable(kind, "complete_project_evidence");
    }
    try {
      // A trusted host explicitly registered this synchronous predicate. Give
      // it a detached, redacted snapshot and accept only a boolean verdict.
      const facts = scrubFacts({ page: state.after.page_map, network: state.report.network.entries,
        console: state.report.console.entries, action_durations_ms: state.durations }, state.sensitiveValues);
      const passed = registry[check.name](facts);
      if (passed !== true && passed !== false) {
        if (passed instanceof Promise) passed.catch(() => {});
        return unavailable(kind, "synchronous_boolean_result");
      }
      return verdict(kind, passed, "Project check failed.", { name: check.name, expected: true, observed: passed });
    } catch { return unavailable(kind, "project_check_exception"); }
  }
  if (POSTCONDITION_ASSERTION_KINDS.includes(kind)) {
    if (!state.after?.page_map || (needsBefore([check]) && !state.before?.page_map)) return unavailable(kind, "page_map");
    const map = state.after.page_map;
    if (kind === "gone" && (map.truncated !== false || map.content_complete !== true || map.scope !== "viewport")) {
      // Presence can be established from a partial map. Absence cannot.
      return unavailable(kind, "complete_page_map");
    }
  }
  return evaluateAssertion(check, state);
}

export function scrubFacts(facts, sensitiveValues) {
  return redactEvidenceData(typeof facts === "string" ? redactKnownValues(facts, sensitiveValues)
    : scrubPublicReceiptKnownValues(facts, sensitiveValues));
}

function unavailable(kind, capability) {
  const result = verdict(kind, false, "Required verification evidence is unavailable.", { capability, unavailable: true });
  if (capability === "page_inspection" || capability.startsWith("project_check:")) {
    return { ...result, label: LABEL.UNSUPPORTED_CAPABILITY };
  }
  return result;
}
