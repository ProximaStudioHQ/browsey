# Browsey

Browsey is an agent-friendly browser automation tool.

Today it works mostly as a local CLI for frontend verification. The north star
is broader: Browsey should become a general-purpose browser tool belt that
agents can call through CLI, HTTP, or MCP, with frontend verification, Poshmark,
and other workflows layered on top as adapters/plugins.

Read:

- `AGENTS.md` before doing repo work
- `ARCHITECTURE_NORTH_STAR.md` for the product and stack direction

## Architecture Direction

Browsey's intended product boundary is:

```text
agent
  -> Browsey tool contract
    -> Agent Browser semantic control
    -> Playwright/Patchright/Rebrowser deterministic fallback
      -> local Chromium now
      -> Steel as the first remote runtime target
      -> Browserbase/Hyperbrowser adapters or benchmarks later
```

Browsey should own the stable tool interface, traces, postconditions, evidence,
failure labels, and skill replay path. Browser providers and control engines sit
behind that interface.

The current frontend verification behavior should become one adapter over
Browsey core, not the whole product.

## Current Status

Implemented today:

- `browsey` CLI facade
- local Chromium session management through CDP
- Agent Browser command wrapper
- Playwright-over-CDP fallback actions
- verified click/postcondition behavior
- DOM fallback behavior
- runtime evidence collection through `inspect`
- frontend verification adapter scripts

Planned but not built yet:

- explicit core package/interface split
- Steel provider adapter
- Browserbase/Hyperbrowser provider adapters
- HTTP API
- MCP server
- trace-to-skill system
- SaaS/service state, auth, billing, scheduling, and human handoff

## Install

From a clone:

```bash
npm install
npm run install-local
browsey --help
```

Target global install shape:

```bash
npm install -g git+ssh://git@github.com/yusuf-jkhan1/browsey.git
```

## CLI Use

Current canonical path:

```bash
browsey --project <project-root> open --url /
browsey --project <project-root> open --signed-in --url /
browsey --project <project-root> action fill 'textbox "enter command..."' 'hello'
browsey --project <project-root> action click 'button "SEND"'
browsey --project <project-root> inspect --json
browsey --project <project-root> teardown
```

Common browser primitives:

```bash
browsey --project . action click 'button[aria-label="Save"]'
browsey --project . action fill 'textarea' 'hello'
browsey --project . action type 'input[name="email"]' 'person@example.com'
browsey --project . action press 'textarea' Enter
browsey --project . action wait-for-visible '.modal' --timeout-ms 8000
browsey --project . action wait-for-gone '.spinner' --timeout-ms 8000
browsey --project . action wait-for-text 'Saved' --timeout-ms 8000
browsey --project . action wait-for-url '/settings' --timeout-ms 8000
browsey --project . action reload
browsey --project . action snapshot
```

Local headless Chromium is the default in Codex/Linux. The host browser-manager
path exists for special maintainer cases and should not be treated as the normal
agent path.

## What Lives Here

Core-ish pieces that should survive the refactor:

- `bin/browsey`: CLI facade for agents.
- `scripts/browser-session.sh`: session wrapper; local today, provider adapter
  boundary later.
- `scripts/local-browser-session.mjs`: local Chromium/CDP session runtime.
- `scripts/agent-browser-project.sh`: Agent Browser wrapper, verified actions,
  and fallback orchestration.
- `scripts/playwright-action.mjs`: exact Playwright-over-CDP action helper.
- `scripts/browser-inspect.sh` and `scripts/browser-inspect.mjs`: runtime
  evidence capture.

Frontend verification adapter pieces:

- `scripts/verify-project.sh`
- `scripts/project-config.sh`
- `scripts/start-next-frontend.sh`
- `scripts/prepare-next-frontend.sh`
- `scripts/ensure-auth.sh`
- `docs/project-adapter-contract.md`
- `docs/agent-worker-contract.md`

Maintainer/special-case infrastructure:

- `browser-manager/`
- `browser-manager/tunnel-client.mjs`
- `proxy/`
- `install-host-stack.sh`

## Project Adoption

Frontend projects currently adopt Browsey through `.browsey/` config:

- `.browsey/frontend.config`
- `.browsey/backend.config`
- `.browsey/next-frontend.config`

Long-term, projects should run:

```bash
browsey init
```

That command does not exist yet. Until it does, use
`docs/project-adapter-contract.md`.

Secrets and mutable runtime artifacts should live outside worktrees:

```text
~/.browsey/projects/<project-id>/
```

## Maintainer Commands

Internal/shared-layer commands:

```bash
./scripts/browser-session.sh ensure <project>
./scripts/browser-session.sh status <session_id>
./scripts/browser-session.sh reset <session_id> --wipe-profile
./scripts/browser-session.sh mcp <project>
```

## Development

Run:

```bash
npm run check
```

Do not commit local secrets, `node_modules`, generated Caddy output, browser
manager logs, or runtime artifacts.

## Failure Reporting

Browsey should make browser failures legible. Frontend verification currently
uses:

```text
stack_blocked: missing_tool
stack_blocked: runtime_failed
stack_blocked: browser_failed
stack_blocked: auth_failed
app_failed: reproduced
app_passed: not_reproduced
```

Generic remote automation should expand this model with labels such as:

```text
provider_failed
session_expired
auth_required
captcha_required
human_required
action_failed
postcondition_failed
page_drifted
task_failed
task_succeeded
```

## Planned Friction Inbox

Future global inbox:

```text
~/.browsey/inbox/
```

When an agent cannot use Browsey cleanly, it should write a short note there
instead of silently thrashing.

## High-Priority TODO

- Keep the current CLI working while extracting core interfaces.
- Add `browsey init` to generate `.browsey/` project config.
- Add project-root discovery so `browsey doctor` works from a repo subdir.
- Add first-class `~/.browsey/inbox` support.
- Add a small fixture app and self-test for `doctor -> open -> action -> inspect -> teardown`.
- Split frontend verification behavior from core browser automation behavior.
- Add a Steel provider adapter behind the same session/action surface.
- Add HTTP and MCP interfaces over the same core.
- Add trace recording and deterministic skill replay.
