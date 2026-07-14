# Bootstrap Browsey for This Project

You are an agent setting up **Browsey** (real-browser frontend verification)
for the project you're currently in. Follow these steps in order. By the end,
`browsey verify` should be a routine part of the frontend edit loop, backed by
a small suite library checked into this repo.

## 1. Install

```sh
npm install github:yusuf-jkhan1/browsey
npm i -g agent-browser
npx browsey doctor
```

`doctor` confirms Node and the `agent-browser` CLI are both reachable. Fix
whatever it reports before continuing.

## 2. Learn the app

Detect this project's framework, its dev-server start command, and the port
it serves on. Check whether the app sits behind auth (a login page, a
protected route) — you'll need that in step 3.

**The app must already be running** at the target URL before you verify
anything — Browsey does not start your dev server. Start it yourself (or ask
the human to) and leave it running for the rest of this setup.

## 3. Set up auth, if the app needs it

Read [`skills/browsey/references/auth.md`](https://github.com/yusuf-jkhan1/browsey/blob/main/skills/browsey/references/auth.md)
(also shipped at `node_modules/browsey/skills/browsey/references/auth.md`
after step 1) for the general principle: figure out the login path for this
app's auth provider ONCE, then compile it into a reusable artifact — either a
suite prologue (login-in-suite) or a stored session (capture-and-reseed /
mint-and-inject). You may need one exchange with the human to get a test
credential or a dev-instance URL; after that, every future verification run
reuses what you worked out for free.

Skip this step for apps with no auth.

## 4. Write and green a first smoke suite

Create `verify/` at the project root if it doesn't exist, and add a first
suite, e.g. `verify/smoke.suite.json`: open the app (or the authed home page,
using the session from step 3), and assert `no_console_errors` and
`no_failed_requests`. Run it:

```sh
npx browsey verify verify/smoke.suite.json
```

Iterate on the suite until it's green. A red run prints the failing
assertion, the observed facts, and a screenshot reference — read those before
changing anything, then fix and re-run.

## 5. Bake it into the loop

- Add a short line to this project's `CLAUDE.md`/`AGENTS.md`: after changing
  frontend code, run `browsey verify <suite>` before claiming the work done.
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
[`examples/github-actions-verify.yml`](https://github.com/yusuf-jkhan1/browsey/blob/main/examples/github-actions-verify.yml):
it installs agent-browser + headless Chrome, starts your app, and runs
`browsey verify` so the exit code gates the build. Credentials flow from GitHub
Actions secrets → env → `${VAR}` in the suite (a missing secret fails the run
loudly instead of logging in blank).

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
[`skills/browsey/SKILL.md`](https://github.com/yusuf-jkhan1/browsey/blob/main/skills/browsey/SKILL.md)
and the [README](https://github.com/yusuf-jkhan1/browsey/blob/main/README.md).
