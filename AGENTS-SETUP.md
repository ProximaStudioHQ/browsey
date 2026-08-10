# Bootstrap Browsey for This Project

You are an agent setting up **Browsey** (real-browser frontend verification)
for the project you're currently in. Follow these steps in order. By the end,
`npm run --silent browsey -- verify` should be a routine part of the frontend
edit loop, backed by a small suite library checked into this repo.

## 1. Install

<!-- x-release-please-start-version -->
```sh
npm install --save-dev github:yusuf-jkhan1/browsey#v1.6.0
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
anything — Browsey does not start or guess at dev servers and ports. If no
target is running, stop and ask the human to launch the project's normal
runtime and provide its URL.

## 3. Set up auth, if the app needs it

<!-- x-release-please-start-version -->
Read [`skills/browsey/references/auth.md`](https://github.com/yusuf-jkhan1/browsey/blob/v1.6.0/skills/browsey/references/auth.md)
(also shipped at `node_modules/browsey/skills/browsey/references/auth.md`
after step 1) for the general principle: figure out the login path for this
app's auth provider ONCE, then compile it into a reusable artifact — either a
suite prologue (login-in-suite) or a stored session (capture-and-reseed /
mint-and-inject). You may need one exchange with the human to get a test
credential or a dev-instance URL; after that, every future verification run
reuses what you worked out for free.
<!-- x-release-please-end -->

Skip this step for apps with no auth.

## 4. Write and green a first smoke suite

Create `verify/` at the project root if it doesn't exist, and add a first
suite, e.g. `verify/smoke.suite.json`: open the app (or the authed home page,
using the session from step 3), and assert `no_console_errors` and
`no_failed_requests`. Run it:

```sh
npm run --silent browsey -- verify verify/smoke.suite.json
```

Iterate on the suite until it's green. A red run prints the failing
assertion, the observed facts, and a screenshot reference — read those before
changing anything, then fix and re-run.

## 5. Bake it into the loop

- Add a short line to this project's `CLAUDE.md`/`AGENTS.md`: after changing
  frontend code, run `npm run --silent browsey -- verify <suite>` before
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

## 6. Run it in CI (optional)

The same suites double as a CI gate — no rewrite. A copy-paste starting point
for GitHub Actions lives at
<!-- x-release-please-start-version -->
[`examples/github-actions-verify.yml`](https://github.com/yusuf-jkhan1/browsey/blob/v1.6.0/examples/github-actions-verify.yml):
it installs Browsey + headless Chrome, starts your app, and runs
the local Browsey npm script so the exit code gates the build. Credentials flow
from GitHub Actions secrets → env → `${VAR}` in the suite (a missing secret
fails the run loudly instead of logging in blank).
<!-- x-release-please-end -->

## Notes worth knowing up front

- **`target` is opened before step 1.** It is the session's startup URL, not an
  inert base URL. Point it at the first page the suite actually needs,
  especially when the application's root route is expensive to load.
- **Prefer `127.0.0.1` over `localhost`** in the suite `target` and any API
  URLs — it sidesteps an IPv4/IPv6 mismatch some container/dev setups hit
  with `localhost`.
- **The app must already be running.** Browsey drives an existing dev
  server; it never starts one.
- **Use the `{ "command": [...] }` form for any multi-arg step** (`fill`,
  `click` with modifiers, etc.) — the `{ "fill": [...] }` shorthand only
  works for single-argument commands.
- **Keep any single `wait` under 25000ms.** For anything that genuinely
  takes longer, chain multiple `wait-for-*` steps instead of one long wait.

For the full suite schema, assertion vocabulary, and CLI flags, see
<!-- x-release-please-start-version -->
[`skills/browsey/SKILL.md`](https://github.com/yusuf-jkhan1/browsey/blob/v1.6.0/skills/browsey/SKILL.md)
and the [README](https://github.com/yusuf-jkhan1/browsey/blob/v1.6.0/README.md).
<!-- x-release-please-end -->
