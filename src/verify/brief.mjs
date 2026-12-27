// Fast path for an agent deciding whether to continue. Failure facts and images
// live in the same artifact store as the full result from --json.
export function briefResult(run) {
  const ref = artifact => artifact?.ref?.path ?? artifact?.ref ?? artifact?.evidence_id ?? null;
  const failure = item => ({
    phase: item.phase, execution: item.outcome, reason: item.reason,
    ...(item.page_map_unavailable && { page_map_unavailable: true }),
    details: ref(item.details), screenshot: ref(item.screenshot),
  });
  // Show a short expected/observed pair inline. Keep large lists, page
  // text and the complete event window behind the artifact reference.
  const failed = checks => checks.filter(check => !check.ok).slice(0, 10).map(({ kind, message, details }) => {
    const { expected, observed, capability } = details ?? {};
    const pair = { expected, observed };
    return { kind, message, ...(capability && { capability }),
      ...(JSON.stringify(pair).length <= 320 && pair) };
  });
  const ignored = checks => checks.reduce((sum, check) => sum + (check.details?.ignored ?? 0), 0);
  return {
    suite: run.suite, ok: run.ok, outcome_declared: run.outcome_declared,
    observation: ref(run.observation),
    coverage: run.coverage, capabilities: run.capabilities, summary: run.summary,
    steps: run.steps.map(step => ({
      operation: step.action?.type ?? step.command?.[0] ?? step.kind, ok: step.ok,
      ...(ignored(step.assertions) > 0 && { ignored: ignored(step.assertions) }),
      ...(step.coverage?.network.running && { running: step.coverage.network.running }),
      ...(step.checkpoint && { checkpoint: step.checkpoint, image: ref(step.image) }),
      ...(step.receipt?.ok === false && { label: step.receipt.label, error: step.receipt.error?.message }),
      ...(step.skipped ? { skipped: step.skip_reason } : { duration_ms: step.duration_ms }),
      ...(step.failure ? { ...failure(step.failure), failed_checks: failed(step.assertions) } : {}),
    })),
    ignored_suite_events: ignored(run.runChecks),
    failed_suite_checks: failed(run.runChecks),
    ...(run.failure ? { failure: failure(run.failure) } : {}),
    ...(run.start_failure ? { start_failure: { label: run.start_failure.label, message: run.start_failure.error?.message } } : {}),
    cleanup: run.cleanup,
  };
}
