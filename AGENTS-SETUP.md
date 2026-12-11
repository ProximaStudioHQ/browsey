# Bootstrap Browsey for This Project

You are an agent setting up **Browsey** (real-browser frontend verification)
for the project you're currently in. Follow these steps in order. By the end,
`npm run --silent browsey -- verify` should be a routine part of the frontend
edit loop, backed by a small suite library checked into this repo.

For **hosted verification only**, use the [CI setup](skills/browsey/references/github-actions.md) in place of the local browser installation below. Pin the action and CLI together with the app lockfile. Keep the acceptance cases and proof of failure from steps 4 and 5. Browser checks run on the GitHub runner.

## 1. Install

The checkout includes candidate verification features. The tag below installs the prior release. For the candidate, run `npm ci` and `npm pack` in this checkout and install the resulting archive in the consuming project with `npm install --save-dev /absolute/path/to/<packed-file>.tgz` in place of the first command. Use the installed package’s own `skills/browsey` guide and `verify --help` to confirm capabilities. Do not substitute a similarly named repository.

<!-- x-release-please-start-version -->
```sh
npm install --save-dev github:yusuf-jkhan1/browsey#v1.8.0
npm pkg set scripts.browsey='./node_modules/browsey/bin/browsey'
npm run --silent browsey -- init --json
npx agent-browser install
npm run --silent browsey -- doctor
npm run --silent browsey -- self-test
```
<!-- x-release-please-end -->

Browsey ships its exact `agent-browser` dependency; do not install a separate
global copy. `doctor` checks the installation and launches an isolated browser.
`self-test` then proves the persistent session, page map, typed action,
screenshot evidence, and cleanup path. Fix either failure before continuing.

`init` creates only `.browsey/config.json`. It is the committed project marker,
so a relative verification suite and relative `storage_state` path resolve from
the same root even when an agent runs Browsey from a nested directory.

After steps 4 and 5, commit `package.json`, `package-lock.json`,
`.browsey/config.json`, `verify/`, and the project-local agent/skill
instructions created by this setup. Do not commit `node_modules`, credentials,
browser profiles, or Browsey runtime artifacts. A new git worktree contains
only committed files: run `npm ci`, then
`npm run --silent browsey -- doctor`. Do not substitute `npx browsey`; when the
local dependency is absent, npm can fetch an unrelated public package with
that name.

## 2. Learn the app

Find the URL of the project's already-running app. Check whether it sits behind
auth (a login page or protected route) — you'll need that in step 3.

**The app must already be running** at the target URL before you verify
anything — Browsey does not start or guess at dev servers and ports. Use the application's own test fixtures and readiness check.
If the project already owns a launch command, use it and tear down only what
you start. Ask for a URL when no supported project harness is available.

## 3. Set up auth, if the app needs it

<!-- x-release-please-start-version -->
Read [`skills/browsey/references/auth.md`](https://github.com/yusuf-jkhan1/browsey/blob/v1.8.0/skills/browsey/references/auth.md)
(also shipped at `node_modules/browsey/skills/browsey/references/auth.md`
after step 1) for the general principle: figure out the login path for this
app's auth provider ONCE, then compile it into a reusable artifact — either a
suite prologue (login-in-suite) or a stored session (capture-and-reseed /
mint-and-inject). You may need one exchange with the human to get a test
credential or a dev-instance URL; after that, every future verification run
reuses what you worked out for free.
<!-- x-release-please-end -->

Skip this step for apps with no auth.

## 4. Prove one feature

Before editing the application, identify a flow that matters, a seeded starting state, the expected user-visible result, and a fault that would make a superficial check pass. Use the bundled [authoring procedure](skills/browsey/references/authoring.md). Save the case in `verify/smoke.suite.json`. Include a specific outcome, an independent check where possible, and both channel checks.

In the candidate run `npm run --silent browsey -- verify verify/smoke.suite.json --require-outcome --brief`. Validate the expected failure with a controlled fault, reset test data, then rerun unchanged. For an older release check `verify --help` and use the flags supported by that version. Require evidence of monitoring and cleanup before claiming success. If coverage is unavailable, record the gap.

## 5. Bake it into the loop

- Add a short line to this project's `CLAUDE.md`/`AGENTS.md`: after changing
  frontend code, run `npm run --silent browsey -- verify <suite> --require-outcome --brief` or inspect the hosted check on the current revision before
  claiming the work done.
- Install the shipped `browsey` skill as a project-local skill. For Claude Code:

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

## 6. Run on GitHub-hosted Ubuntu

Follow [the CI setup](skills/browsey/references/github-actions.md) and copy [the candidate workflow](examples/github-actions-verify.yml) into the app. Adapt the startup script, readiness URL, suite count and fixture lifecycle. Keep test data disposable. Keep credentials out of jobs running untrusted changes. Require the current revision's passing check before claiming success.

## Operating details

- `target` navigates before step one. An expectation-only step inspects the initial page. A second `open` would send another request.
- Use `127.0.0.1` for a loopback server bound to IPv4. Hosted browsers need a reachable test URL.
- `{"command":["fill","#name","Ada"]}` carries full argv. The candidate also accepts `{"fill":["#name","Ada"]}`.
- Use `within_ms` to sample a delayed outcome and `timeout_ms` to bound a typed action. Repeated dispatch can create duplicate writes.
- Read the installed `skills/browsey/references/assertions.md` for the current vocabulary, observation limits and evidence paths.
