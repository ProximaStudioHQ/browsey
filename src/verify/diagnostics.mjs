import { writeEvidenceArtifact } from "../core/evidence.mjs";
import { scrubFacts } from "./checks.mjs";
import { boundedPageRead } from "./page-assertions.mjs";

// The same masking policy applies to an explicitly requested checkpoint and
// an automatic failure image. No unmasked retry when the renderer goes away.
export async function captureImage(state, name = "verification-checkpoint") {
  const { client, sessionId, context, observation, sensitiveValues } = state;
  if (!sessionId) return null;
  try {
    const page = observation.page;
    if (!page) {
      if (sensitiveValues.length || !observation.supported) return null;
      const shot = await client.run_command({ session_id: sessionId, command: ["screenshot"] }, context);
      return shot?.ok === true ? shot.evidence?.screenshot ?? null : null;
    }
    const pixels = await boundedPageRead(page.evaluate(() => innerWidth * innerHeight));
    if (!(pixels > 0 && pixels <= 16 * 1024 * 1024)) return null;
    const mask = [
      page.locator("input,textarea,select,[contenteditable],iframe,[data-browsey-private]"),
      ...sensitiveValues.map(value => page.getByText(value, { exact: false })),
    ];
    const bytes = await page.screenshot({ type: "png", scale: "css", timeout: 5000, mask });
    if (bytes.length > 10 * 1024 * 1024) return null;
    return await writeEvidenceArtifact(context, {
      session_id: sessionId, kind: "screenshot", name, content_type: "image/png", data: bytes,
    });
  } catch { return null; }
}

// A successful run can still have useful timing and error evidence. Keep
// this bounded stream off stdout. Internal matcher indices never leave the
// runner, and even an alternate event source cannot add headers or bodies.
export async function captureObservation(state) {
  const { network, console } = state.report;
  const data = {
    requests: network.entries.map(({ method, url, resource_type, status, state, duration_ms, error }) =>
      ({ method, url, resource_type, status, state, duration_ms, error })),
    console: console.entries.map(({ level, text }) => ({ level, text })),
  };
  return writeEvidenceArtifact(state.context, {
    session_id: state.sessionId, kind: "verification_observation", name: "verification-observation",
    data: scrubFacts(data, state.sensitiveValues),
  });
}

// Keep dispatch, proof, and assertion failure separate. A receipt can attest
// completed dispatch even when its proof timed out. An agent investigating a
// rejected save needs this distinction before deciding whether to try again.
export async function captureFailure({
  state, checks, outcome, phase, duration_ms, screenshot = true, receipt, driverError, expectedProof,
}) {
  const image = screenshot ? await captureImage(state, "verification-failure") : null;
  const reason = receipt?.ok === false ? receipt.label : phase === "proof" ? "missing_proof"
    : phase === "evidence" ? "checkpoint_unavailable"
    : state.report?.network?.reason ?? state.report?.console?.reason ?? undefined;
  let details = null;
  try {
    // Scrub before clipping snippets so no prefix of a submitted value survives.
    const map = scrubFacts(state.after?.page_map, state.sensitiveValues);
    const failed = checks.filter(check => !check.ok);
    const facts = scrubFacts({
      driver_error: driverError,
      action: receipt && {
        label: receipt.label, error: receipt.error?.message, target: receipt.action?.target,
        expected: expectedProof, proof: receipt.action?.proof, trace_id: receipt.trace_id,
      },
      checks: failed.slice(0, 20), omitted_checks: Math.max(0, failed.length - 20),
      page: map ? {
        url: map.url, text: map.text?.slice(0, 400), scope: map.scope, truncated: map.truncated,
        elements: map.elements?.slice(0, 10).map(({ role, label, ref }) => ({ role, label, ref })),
      } : null,
      console: state.report?.console,
      network: state.report?.network,
    }, state.sensitiveValues);
    details = await writeEvidenceArtifact({ ...state.context, session_id: state.sessionId }, {
      kind: "verification_failure", name: "verification-failure",
      data: { phase, outcome, reason, duration_ms, ...facts, screenshot: image?.evidence_id ?? null },
    });
  } catch { /* A missing reference must not obscure the original failure. */ }
  return { phase, outcome, reason, duration_ms, screenshot: image, details };
}
