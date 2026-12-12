# Bootstrap Browsey for This Project

You are an agent setting up **Browsey** (real-browser frontend verification)
for the project you're currently in. Follow these steps in order. By the end,
`verify` should be a routine part of the frontend
edit loop, backed by a small suite library checked into this repo.

For **hosted verification only**, use the [CI setup](skills/browsey/references/github-actions.md) in place of the local browser installation below. Pin the action and CLI together with the app lockfile. Keep the acceptance cases and proof of failure from steps 4 and 5. Browser checks run on the GitHub runner.

## Evaluate first

For a trial, stop at the end of this section. Leave the user's project,
settings and dependencies untouched. Use a disposable copy of this candidate
on macOS or Linux with Node 20.9 or newer. The v1.8.0 tag predates the demo.
Run these commands there. If dependencies and Chromium are already present,
only the final command is needed.

```sh
npm ci
./bin/browsey doctor
./bin/browsey benchmark --json
```

If needed, install Chromium using `./node_modules/.bin/agent-browser install`
in that copy. The example uses a loopback server, a real browser and synthetic
data. It requires no project credentials or model API.

**Inspect the evidence before recommending anything.** Read the returned
`suite`. For each case, compare the save response and visible confirmation
with the fresh profile's `observed` value and the independent `server_digest`.
Open the local `screenshot_path` for the failed check if your tools allow it.
The two verdicts describe the same browser session. `confirmation_only_passed`
stops at the acknowledgement. `suite_passed` includes the fresh read.
Top-level `ok` means the demo behaved as designed. A failed command, missing
observations or incomplete cleanup make the trial inconclusive. Distinguish
recorded evidence from anything you actually ran.

**Now try to disprove the need for another tool.** From the user's code,
choose one important action. Follow the success message to the underlying
write, a separate view or reload that reads it back, and any test that runs
on related changes. Cite the implementation and test or CI paths. If the
write silently did nothing, which exact assertion would fail? A mock,
a toast or a request alone may leave a gap. If you cannot find a check,
say where you looked. Never submit real data or run against production.

**Answer in three short lines.**

1. What the sample proved, including any missing evidence.
2. What this project's existing tests would catch, with a file reference.
3. Try Browsey, extend an existing test, skip, or reserve judgment. Give one
   concrete reason. For a trial, name the assertion, what change should rerun
   it and a harmless edit it should tolerate. Prefer existing coverage when
   it does the job with less upkeep. Stop before setup.

## 1. Install

**Trying the standalone download?** First verify its source and SHA-256 using the [standalone guide](skills/browsey/references/standalone.md) from a trusted checkout or skill. Stop if proof is missing, the hash differs or the OS blocks launch. Never override security controls. For evaluation only, run `./browsey demo --json` from the verified folder and stop there. Never add a dependency or initialize the user's app just to try the sample.

For an installed standalone build, run `~/.local/bin/browsey setup --json` from the chosen project root. Use `~/.local/bin/browsey` in place of `./node_modules/.bin/browsey` in later examples. Use the skill beside this guide. Skip the npm instructions below. Keep an existing project pin for projects that already have one.

### npm projects

If this project already ran `setup` successfully, continue at step 2. Otherwise inspect the application manifest, lockfile and existing Browsey dependency first. Preserve the project's package manager and scripts. Use an authorized immutable source. For npm on macOS or Linux with Node 20.9+, replace `COMMIT_SHA` with the reviewed candidate commit before running this line in the application root.

```sh
npm install -D github:yusuf-jkhan1/browsey#COMMIT_SHA && ./node_modules/.bin/browsey setup --json
```

For a reviewed archive use `./vendor/browsey-1.8.0.tgz` in place of the Git spec. In a fresh worktree with a pinned lockfile run `npm ci && ./node_modules/.bin/browsey setup --json`. Never use `npx browsey`. It can fetch an unrelated public package. Do not substitute a global installation.

<!-- x-release-please-start-version -->
The [v1.8.0 setup guide](https://github.com/yusuf-jkhan1/browsey/blob/v1.8.0/AGENTS-SETUP.md) covers the earlier release. That tag lacks `setup`. Use `--help` to check installed commands since the candidate still shares the version number.
<!-- x-release-please-end -->

Require exit 0 and `ok: true`. Setup initializes the project marker, checks the local dependencies and browser, and proves a form save, screenshot and cleanup on a loopback fixture. The marker alone proves nothing about readiness. Use `--no-download` to forbid downloading missing Chromium. If setup fails, inspect `phase` and `error`, correct the problem and rerun. An explicit `AGENT_BROWSER_EXECUTABLE_PATH` must work. On minimal Linux systems ask the environment owner for the browser libraries or use hosted verification.

Keep the project manifest, lockfile, `.browsey/config.json`, suites and any agreed agent instructions together. Keep credentials, browser profiles, evidence and `node_modules` out of commits. In a monorepo, setup prefers the enclosing Git root over a nested package directory. Read `project.config_path` from the receipt. Relative suite and storage-state paths resolve from the marker.

## 2. Learn the app

Find the URL of the project's already-running app. Check whether it sits behind
auth (a login page or protected route) — you'll need that in step 3.

**The app must already be running** at the target URL before you verify
anything — Browsey does not start or guess at dev servers and ports. Use the application's own test fixtures and readiness check.
If the project already owns a launch command, use it and tear down only what
you start. Ask for a URL when no supported project harness is available.

## 3. Set up auth, if the app needs it

Skip this step for apps with no auth. Otherwise follow the [installed authentication guide](skills/browsey/references/auth.md) to choose a test login or a reusable session. Keep credentials outside the suite and use a disposable account.

## 4. Prove one feature

Before editing the application, identify a flow that matters, a seeded starting state, the expected user-visible result, and a fault that would make a superficial check pass. Use the bundled [authoring procedure](skills/browsey/references/authoring.md). Save the case in `verify/smoke.suite.json`. Include a specific outcome, an independent check where possible, and both channel checks.

Run `./node_modules/.bin/browsey verify verify/smoke.suite.json --require-outcome --brief`. Validate the expected failure with a controlled fault, reset test data, then rerun unchanged. For an older release check `verify --help` and use the flags supported by that version. Require evidence of monitoring and cleanup before claiming success. If coverage is unavailable, record the gap.

## 5. Bake it into the loop

- Follow the project’s conventions for agent instructions. With permission, add a short line to this project's `CLAUDE.md`/`AGENTS.md`: after changing
  frontend code, run `./node_modules/.bin/browsey verify <suite> --require-outcome --brief` or inspect the hosted check on the current revision before
  claiming the work done.
- Read the shipped `node_modules/browsey/skills/browsey/SKILL.md`. If the project maintains local skills, check for an existing copy before adding one. For Claude Code in a new skill directory use the following commands.

  ```sh
  mkdir -p .claude/skills/browsey
  cp -R node_modules/browsey/skills/browsey/. .claude/skills/browsey/
  ```

  For another agent runner, copy the same folder into its project-local skill
  directory under the name `browsey`. Do not install or use the legacy
  `frontend-runtime-verification` skill; it describes an older Browsey command
  surface.
- As real flows and real bugs come up, grow `verify/` by need: a new flow
  gets a new suite, a reported bug gets a suite that reproduces it and then
  stays on as a regression guard.

## 6. Optional GitHub-hosted Ubuntu checks

Follow [the CI setup](skills/browsey/references/github-actions.md) and copy [the candidate workflow](examples/github-actions-verify.yml) into the app. Adapt the startup script, readiness URL, suite count and fixture lifecycle. Keep test data disposable. Keep credentials out of jobs running untrusted changes. Require the current revision's passing check before claiming success.

## Operating details

- `target` navigates before step one. An expectation-only step inspects the initial page. A second `open` would send another request.
- Use `127.0.0.1` for a loopback server bound to IPv4. Hosted browsers need a reachable test URL.
- `{"command":["fill","#name","Ada"]}` carries full argv. The candidate also accepts `{"fill":["#name","Ada"]}`.
- Use `within_ms` to sample a delayed outcome and `timeout_ms` to bound a typed action. Repeated dispatch can create duplicate writes.
- Read the installed `skills/browsey/references/assertions.md` for the current vocabulary, observation limits and evidence paths.
