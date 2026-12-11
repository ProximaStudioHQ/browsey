# Run Browsey on GitHub-hosted Ubuntu

Use this path when the team wants pull requests checked in the cloud without running browsers on developers' machines. GitHub runs the app, CLI and headless Chromium together. The workflow needs a Node application that can serve disposable test data on loopback. Browsey uses its local provider on the runner. No Steel, Firecrawl, model, persistent daemon or browser API key is required.

## Install once

Use a reviewed Browsey build that includes `github-action/action.yml`. The older v1.8.0 tag predates this feature. Pin an accessible immutable dependency in the application lockfile. For the private candidate, a project authorized to hold the package can vendor its tarball. From the Browsey checkout, `npm pack` produces the archive. Place it in the application's `vendor/` directory. Record the reviewed commit (`git rev-parse HEAD` in Browsey) and archive digest alongside the dependency. The candidate still reports 1.8.0, so check its contents as well as its version. In the application root run the following commands.

```sh
shasum -a 256 ./vendor/browsey-1.8.0.tgz
npm install --save-dev ./vendor/browsey-1.8.0.tgz
test -f node_modules/browsey/github-action/action.yml
npm pkg set scripts.browsey='./node_modules/browsey/bin/browsey'
npm run --silent browsey -- init --json
mkdir -p .github/workflows
cp node_modules/browsey/examples/github-actions-verify.yml .github/workflows/frontend-verification.yml
```

Check that `package.json` references a relative `file:vendor/...` path. Commit the package manifest, lockfile, authorized tarball, marker, workflow, fixtures and suites together. If access to the Browsey repo is private, another repository's default token may not be able to fetch a git dependency. Avoid putting a personal access token in a PR job. Do not redistribute private code to a public repository.

## Adapt the application

1. Keep the project build step if needed. Define an npm script such as `start:verify` that seeds fresh disposable data, starts the production build on `127.0.0.1` using `PORT`, and stays in the foreground. Clean up any external resources in your project harness, including cancelled runs. Prefer per-job ephemeral data with an expiry time.
2. Make the configured readiness endpoint return HTTP 200 only after the app and fixtures are ready. A redirect, incomplete transfer or port already in use fails readiness. The action passes `--target-origin` to reject any initial suite URL outside the readiness origin before starting a browser. Later redirects and outbound traffic remain possible. Supply the same origin to the suite through `"target": "${APP_URL}/"`. Set `ready-path: /` only if a 200 there establishes readiness.
3. Commit a `verify/` directory with independent `*.suite.json` files. Directory discovery recurses, sorts by relative path and rejects symbolic links inside the tree. The CLI parses and checks the whole set before dispatching a browser action. Set `expected-suites` to the reviewed count. The action defaults to one suite. A missing, empty, miscounted or invalid set fails. Each suite gets a fresh browser session. The application process and any backend data are shared within the job, so isolate records per suite. The first failure, including uncertain cleanup, stops the set. The remaining suites are reported as skipped.
4. Run the [workflow](../../../examples/github-actions-verify.yml) on a pull request or by manual dispatch. The workflow uses Ubuntu 24.04 and Node 22. Keep the action and app under the same checkout. In a monorepo adjust the local `uses:` path, the npm build location and the action’s `working-directory` input separately.
5. Prove a negative control. For example, make the save return 503 while the UI still shows its usual confirmation. The suite should fail on the response and final state, then pass unchanged with the fault removed. A launch or install failure does not prove the check. Review changes to suites, fixtures, package scripts, baselines and workflows alongside application changes. Before making this a merge requirement, require independent review of the workflow, vendored package, manifest, lockfile, suites, fixtures and baselines. For example, use CODEOWNERS with required owner approval. An agent that can change its own acceptance criteria can weaken the gate. A count detects removal but cannot detect replacing a meaningful test with a weak one. The action rejects channel exceptions unless you explicitly set `allow-ignores: 'true'`. Even then, review every ignored event.

## Understand cost and lifecycle

The example runs one job per PR revision, with a 15-minute job limit. A newer revision cancels the earlier run for that PR. Separate PRs may run concurrently on separate runners. Within a job, the CLI starts one suite at a time, with no browser pool. One Chromium session can use several OS processes. Twelve suites can still incur twelve browser launches. They are sequential. The workflow performs no automatic write retries.

The packaged composite action resolves its own Playwright dependency, installs full Chromium and OS dependencies, and waits up to 60 seconds for the app. Set `ready-timeout` in seconds from 1 to 600 and `verify-timeout` from 1 to 3600 to fit the project. Verification defaults to 600 seconds within the overall job timeout. It stops the app's process group on exit. Abrupt termination can interrupt cleanup. The disposable runner contains local processes and files. A cancelled run has no passing verdict. Before repeating a write against an external system, reconcile the state and reset the fixture.

## Read the result

The app check is named `verify`. Require it for protected changes through your repository's rules if appropriate. Use the result for the current commit. Missing, cancelled and skipped runs do not certify a change. Once the action has a verdict, its `report` output names a job-local `report.json`. A directory result contains `ok`, `summary` and an array of `suites` with relative filenames. A single file keeps its existing brief JSON shape.

The summary includes suite file identifiers, coverage, cleanup, failed step numbers (starting at one), assertion kinds and HTTP status mismatches. The launcher drains app output without keeping a log. On exit it can show one known error code, such as `EADDRINUSE` or `ERR_MODULE_NOT_FOUND`, from the last 8 KiB. It excludes raw output, browser state and page content from the summary. With `upload-failure: 'true'` a failed verification can retain the brief JSON and its referenced diagnostic files for one day. All evidence references in the bundle resolve beside `report.json` after download. Check the first failed step's phase, execution state and HTTP facts before retrying.

A malformed action input, interrupted job or dependency installation failure can leave no report. If the app exits, readiness fails, verification times out or the app ignores shutdown for three seconds, `ci_failure` records the phase, elapsed time and a safe diagnostic. Its `verification_ok` field records the browser verdict or `null` if none was available. A job failure always leaves `ok: false` even when browser checks passed. Missing mandatory evidence cannot produce a passing check.

**Data boundary.** The bundle can expose app content, URLs, console messages and masked images. Use synthetic records safe for everyone who can read the repository. Leave uploads off for sensitive applications. The workflow uses read-only checkout permissions without persisted credentials. Run untrusted contributions on disposable hosted runners without secrets. The application, package scripts and suites are executable project inputs. The loopback readiness test does not constrain where a suite or the application can send traffic.

See [suite design](authoring.md), [assertion limits](assertions.md) and [the order fixture](../examples/order-status/order.suite.json).
