// Ad-hoc verification surface.
//
// `runAdhoc(spec, { client })` takes an in-memory spec directly (no file):
//
//   { target, session?, steps[], expect? }
//
// It normalizes the spec through the SAME parser the suite uses (so ad-hoc and
// suite share one field model and one validation), then drives it through the
// SAME engine (`runPlan`). The only difference from the suite surface is the
// source of the spec (in-memory vs `*.suite.json`); the result shape is
// identical.

import { runPlan } from "./runner.mjs";
import { parseSuite } from "./suite.mjs";

export async function runAdhoc(spec = {}, options = {}) {
  const plan = parseSuite({
    suite: spec.suite ?? "adhoc",
    target: spec.target,
    session: spec.session,
    expect: spec.expect,
    steps: spec.steps,
  });
  return runPlan(plan, options);
}
