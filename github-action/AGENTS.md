# Ubuntu verification action

A consuming application installs this folder from the same npm archive as Browsey. Its workflow owns checkout, build, per-PR cancellation and permissions. The composite action starts the app, invokes the existing CLI and hands off a report. Never interpolate expression inputs into shell source.

- `action.yml` resolves the package's Playwright revision and gates the optional artifact upload.
- `run.sh` owns one app process group and a cancellable CLI. Keep the background wait and distinguish an occupied port, failed readiness, interrupted verification and failed cleanup.
- `report.mjs` validates the brief receipt. A `ci_failure` records launcher failures separately from the browser verdict. Only pass fixed messages, known error codes and numeric status or timing values to the summary. Preserve a strict allowlist of referenced files. Keep app output, profiles, arbitrary command screenshots, raw URLs and page text out of job summaries.
- `test/cli/ci-report.test.mjs` checks malformed reports and publication boundaries. On Ubuntu, `test/ci/action-linux.test.mjs` interrupts real verification. The source workflow packs the action, installs it into an app and tests a rejected write. A broken setup must fail that negative control.

[Application setup](../skills/browsey/references/github-actions.md) · [CLI](../src/cli/AGENTS.md)
