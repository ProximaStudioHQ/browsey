<img src="docs/images/browsey.png" width="100%" alt="Browsey Agent Toolkit — Let your agent check its work. A pink desktop computer shows a check mark.">

**Browsey lets your coding agent test a change in a real browser and save the test in your project.** The next time someone edits that page, you can run the same check locally or on a pull request without calling a model.

[Try the sample](#try-it-on-a-sample-app) · [Set up Browsey](#set-up-a-project) · [Case study](#what-did-the-tests-catch) · [Agent guide](AGENTS-SETUP.md) · [CLI reference](docs/cli.md)

## What happens after you click Save?

Say you ask your agent to add a weekly email digest. It turns the switch on, clicks Save and sees a confirmation. Everything looks fine until you come back.

<picture>
  <source media="(max-width: 700px)" srcset="docs/images/save-mobile.svg">
  <img width="100%" src="docs/images/save.svg" alt="Illustration of the broken sample. Weekly digest is on and the app says Saved. When the profile reopens, the setting is off.">
</picture>

The [test](skills/browsey/examples/profile-save/profile.suite.json) reopens the profile and checks that the page says **Weekly digest: On**. In the broken version, the server returns HTTP 200 and drops the change. Browsey reports the mismatch and saves a [screenshot of the reopened page](skills/browsey/examples/profile-save/reopened-profile.png).

## What did the tests catch?

**The post disappeared, but the header still said there were two posts.** We planted this bug in a React blog built by Claude Code. Haiku had already written a [delete test](benchmarks/web-bench-haiku/suites/blog-delete.suite.json) in an earlier session. A later session added editing and search and kept that test unchanged.

| After deleting “Travel” | Expected | What Browsey saw |
| --- | --- | --- |
| Posts in the list | 1 | 1 |
| Selected post | Morning | Morning |
| Post count in the header | 1 | **2** |

The saved test passed twice on the working app and caught the wrong count twice on the broken copy. Both replays ran without a model. [See the captured page](benchmarks/web-bench-haiku/README.md#one-failure-you-can-inspect) or [check the suite history](benchmarks/web-bench-haiku/retention.json).

<details>
<summary><strong>How did that compare with Playwright?</strong></summary>

Claude Code used Haiku 5.5 at medium effort to build a React blog in each setup. The Playwright tests caught all eight faults. The Browsey suites missed a layout change. They checked that the page fit the viewport, but none measured row height. We froze the saved tests and planted one fault at a time. The table shows the eight faults we could score across all setups.

| Change we made | No browser library | Playwright project | Requested Browsey suites |
| --- | --- | --- | --- |
| Wrong greeting in the header | Caught | Caught | Caught |
| Wrong post content | Caught | Caught | Caught |
| Close leaves the form open | Missed | Caught | Caught |
| Form counter stops updating | Missed | Caught | Caught |
| Post count stuck after deletion | Missed | Caught | Caught |
| Delete leaves the post in place | Missed | Caught | Caught |
| Typing in search has no effect | Missed | Caught | Caught |
| Rows grow from 40 to 67 pixels | Missed | Caught | Missed |
| **Caught on both replays** | **2/8** | **8/8** | **7/8** |

A [separate Chromium test](test/verify/inspection-live.test.mjs) now shows how to catch the miss. Both rows fit the viewport. An `element_box` check for a 40-pixel row rejects the 67-pixel version. The scores above use the original suites.

The last column isolates the Browsey suites from a supplemental run that explicitly requested them. Haiku also used Playwright in that project. Its Playwright checks caught all eight, including the layout change. We excluded creating and editing posts because the original grader already failed those checks on two unmodified apps. The eight faults share one app design. They cannot establish a general detection rate.

[Full study](benchmarks/web-bench-haiku/README.md) · [Method](benchmarks/web-bench-haiku/method.md) · [Saved suites](benchmarks/web-bench-haiku/suites) · [Check the results](benchmarks/web-bench-haiku/harness/check_results.py)

</details>

## Try it on a sample app

[View the recorded run](skills/browsey/examples/profile-save/recorded.json) or run it yourself. The same test visits three versions of the settings page. All three show **Saved** and return HTTP 200. Reopening the profile shows **On → Off → On**. Only the middle version should fail.

<details>
<summary><strong>Ask your agent whether Browsey would help</strong></summary>

Copy this prompt into your coding agent. It can give you a recommendation without adding Browsey to your project.

```text
Would Browsey catch a bug our current tests would miss?
Read https://github.com/ProximaStudioHQ/browsey/blob/main/AGENTS-SETUP.md
and follow only “Evaluate first”. Use the recorded example or run the
sample in a disposable checkout. Tell me which you used.

Find one real flow in our app. If the server reported success but
discarded the change, which assertion in a test we run would fail?
Cite the files and explain the impact in plain language. Recommend
trying Browsey, improving an existing test, or skipping it. If you
lack evidence, say so. Leave this project unchanged and keep its
data private. Stop before setup.
```

</details>

<details>
<summary><strong>Run the three versions in a local browser</strong></summary>

Use a separate Browsey checkout on macOS or Linux with Git, npm and Node.js 20.9 or newer. The sample runs on your machine with synthetic data. You don't need an app login or a model API key.

```sh
git clone https://github.com/ProximaStudioHQ/browsey.git
cd browsey
npm ci --omit=dev
./bin/browsey doctor
./bin/browsey benchmark
```

If the diagnostic reports a missing browser, install Chromium with `./node_modules/.bin/agent-browser install` and rerun the sample. Use `./bin/browsey benchmark --json` to compare `confirmation_only_passed` and `suite_passed` from the same session. The sample succeeds when the suite rejects the lost save and passes on the working and redesigned pages.

</details>

## Set up a project

From an npm project on macOS or Linux with Node.js 20.9 or newer, install the [tested toolkit revision](https://github.com/ProximaStudioHQ/browsey/commit/7b4e1d81a77a7888315646ae6d29116b2596b8aa).

```sh
npm install -D github:ProximaStudioHQ/browsey#7b4e1d81a77a7888315646ae6d29116b2596b8aa && ./node_modules/.bin/browsey setup
```

Setup creates or reuses `.browsey/config.json`, looks for a local browser and downloads Chromium only if needed. It saves a form on a disposable page and checks the result. Once that works, give your agent a flow to test in your app.

```text
Follow node_modules/browsey/AGENTS-SETUP.md from step 2. Pick one
important flow in this app. Write a test that passes when it works
and fails for the right reason on a controlled fault. Restore the
test data, rerun the same test and show me the evidence.
```

Keep the manifest, lockfile, project marker and tests together in version control. Use the project binary. Never use `npx browsey`. It can fetch an unrelated package.

<details>
<summary><strong>Install from a checkout, reuse a lockfile or control browser downloads</strong></summary>

Run `npm pack` in the reviewed Browsey checkout. Put the resulting archive
in the app’s `vendor/` directory. From the root of the app, run this command.

<!-- x-release-please-start-version -->
```sh
npm install -D ./vendor/browsey-1.9.0.tgz && ./node_modules/.bin/browsey setup
```
<!-- x-release-please-end -->

If the project already has Browsey in its lockfile, run
`npm ci && ./node_modules/.bin/browsey setup`. Keep the archive available for CI.
For standalone builds, follow the [download and verification guide](skills/browsey/references/standalone.md).

`setup --json` returns a readiness receipt. `setup --no-download` allows only existing browsers. `doctor` remains a read-only launch diagnostic. An explicit `AGENT_BROWSER_EXECUTABLE_PATH` takes precedence. Minimal Linux images need the Chromium system libraries. Setup never runs sudo. Use the [hosted workflow](skills/browsey/references/github-actions.md) if you only want to run browser tests in CI.

</details>

<details>
<summary><strong>Run tests on pull requests with GitHub Actions</strong></summary>

Browsey includes a [workflow template](examples/github-actions-verify.yml) and a [setup guide](skills/browsey/references/github-actions.md) for GitHub-hosted Ubuntu. A developer can push a change without installing or running Chromium locally. The job starts the project's disposable app, waits for readiness, runs the suites serially and stops the app. A newer commit cancels stale work for that pull request.

After installing a locked dependency and building the app, the workflow uses the action packed with that dependency.

```yaml
- uses: ./node_modules/browsey/github-action
  with:
    start-script: start:verify
    app-url: http://127.0.0.1:3000
    ready-path: /healthz
    suites: verify
    expected-suites: '2'
```

Here the project expects two suites. Changing that count requires an explicit update. The job summary shows the result, coverage, cleanup and failed checks. Detailed failure uploads are off by default. With synthetic fixtures, set `upload-failure: 'true'` to keep a one-day portable report with masked screenshots and event evidence.

</details>

## Inside the toolkit

For shared machines, [limit local recording storage](docs/cli.md#local-recordings) and export screenshots or whole sessions before they expire. Cleanup is off by default.

[How the calendar workers handle overlapping requests](benchmarks/calendar-workers/README.md) walks through a second use case. Two callers can share one lookup while it’s in progress. Once it finishes, the next caller gets a fresh price. The local experiment includes the timing results and memory cost of using a second browser.

| If you want to… | Start here |
| --- | --- |
| Give an agent the workflow | [Agent setup](AGENTS-SETUP.md) · [Browsey skill](skills/browsey/SKILL.md) |
| Write a browser test | [Authoring guide](skills/browsey/references/authoring.md) · [Assertions](skills/browsey/references/assertions.md) · [Example suites](skills/browsey/examples) |
| See how a click becomes a verdict | [Runner walkthrough](src/verify/AGENTS.md) · [Implementation](src/verify/runner.mjs) · [Failure model](docs/failure-model.md) |
| Drive a browser or replay a workflow | [CLI reference](docs/cli.md) · [Recipes](skills/browsey/references/reuse.md) · [Runtime](docs/cli.md#driving-the-browser-runtime) |

<details>
<summary><strong>Walk through a rejected order and a cancelled action</strong></summary>

The example opens an order dialog, moves focus with Tab, clicks Approve, checks the POST and rendered state, then reloads. Both API versions display **Approval submitted**. One returns 503 and leaves the order pending. The same suite must accept one and reject the other. A second suite cancels with Escape and checks that no POST occurred.

From this source checkout with Node 20.9+ and npm, run the following commands. All test traffic targets disposable loopback fixtures.

```sh
npm ci --omit=dev
./node_modules/.bin/playwright-core install chromium
./bin/browsey doctor
BROWSEY_LOCAL_E2E=1 node --test --test-concurrency=1 test/verify/*live*.test.mjs
```

The [Chromium job](.github/workflows/check.yml) runs `npm run test:browser` separately from `npm run check`. It includes verification, actions, daemon shutdown, local-provider lifecycle and Recipe tests. A skipped local case fails this job. For a walkthrough run `node skills/browsey/examples/order-status/server.mjs --broken` and use the printed command with `./bin/browsey`. The relevant failure fields look like this.

```json
{
  "operation": "click",
  "ok": false,
  "phase": "assertion",
  "execution": "completed"
}
```

The click ran. Open the step’s `details` file to see the observed POST status, unmatched field proof, expected “Approved” and observed “Pending”. Check the screenshot before investigating the app. A failed check after dispatch can require reconciliation before retrying.

Use `--brief --require-outcome` for agent loops and `--json` for full receipts. The outcome flag requires an independent check in `expect` at or after the last potentially mutating step, or a final page or project check at suite scope. Put request proof on the step that triggers it. A suite-wide request could match the initial page load. A typed click’s own proof, a URL fragment, timing or substring match alone cannot satisfy it. Legacy command-only suites report `outcome_declared: false`. The `observation` file records query-free HTTP timings, statuses, failures and console issues on both successful and failed browser runs. Assertions can still be too weak. The [authoring procedure](skills/browsey/references/authoring.md) covers acceptance cases, fixture lifecycle, negative controls and review.

[Approval suite](skills/browsey/examples/order-status/order.suite.json) · [Cancellation suite](skills/browsey/examples/order-status/cancel.suite.json) · [Viewport matrix](skills/browsey/examples/order-status/matrix.mjs) · [Assertions and limits](skills/browsey/references/assertions.md) · [Implementation map](src/verify/AGENTS.md)

Local Chromium is the default. Steel is a hosted browser for reachable sites. The automated verification lane exercises local Chromium. Steel's attachment contract has test doubles, and requires a separate live check with credentials. The library also ships a Firecrawl adapter for non-sessionful workflows.

</details>

<details>
<summary><strong>Development history and contributing</strong></summary>

This repository preserves the development sequence from the private project.
Before publication we folded adjacent documentation updates, clarified some
commit titles and removed internal notes, local configuration and retired host
tooling. Changes limited to those files have no public commit. Author dates
refer to the original work. The rewritten commits have new IDs. Historical
versions in the [changelog](CHANGELOG.md) refer to the earlier repository.

Contributors need Node.js 22.18 or newer for the development tools. The
runtime still supports Node.js 20.9 and newer. Run `npm ci` and `npm run check`
to scan the working tree for secrets, lint JavaScript, type-check the toolkit,
action, scripts and examples, and run the deterministic tests.

Run a single check with `npm run check:secrets`, `npm run lint`,
`npm run typecheck` or `npm test`. The separate
`npm run test:browser` command requires local Chromium. Use synthetic records
for examples and inspect evidence for sensitive data before sharing it. See [the contributor guide](AGENTS.md) for project conventions.

</details>

---

<img src="docs/images/mark.svg" width="18" alt=""> **Browsey Agent Toolkit** was created by [Yusuf Khan](https://github.com/yusuf-jkhan1) at [Proxima Studio](https://github.com/ProximaStudioHQ). [Yusuf’s commits](https://github.com/ProximaStudioHQ/browsey/commits/main/?author=yusuf-jkhan1) · [MIT license](LICENSE) · [Changelog](CHANGELOG.md)

Third-party software retains its own licenses.
