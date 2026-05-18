# Browsey

Browsey is an agent-friendly browser automation tool contract.

Today it works mostly as a local CLI for frontend verification. The v0 product
direction is Firecrawl-first with Dexter as the first customer. The durable
north star is broader: Browsey should become a general-purpose browser tool belt
that agents can call through CLI, HTTP, or MCP, with frontend verification,
Poshmark, and other workflows layered on top as adapters/plugins.

Read:

- `AGENTS.md` before doing repo work
- `ARCHITECTURE_NORTH_STAR.md` for the product and stack direction

## Architecture Direction

Browsey's intended product boundary is:

```text
agent
  -> Browsey tool contract
    -> provider adapter
      -> Firecrawl as the v0 primary provider/runtime
      -> local Chromium / Agent Browser / Playwright assets as useful local and future adapters
      -> Steel / Browserbase / Hyperbrowser / self-hosted providers later
```

Browsey should own the stable tool interface, receipts, traces, evidence,
failure labels, command allowlists, and skill replay path. Browser providers and
control engines sit behind that interface.

The current frontend verification behavior should become one adapter over
Browsey core, not the whole product.

For v0, Dexter should call a thin native Hermes wrapper over Browsey tools such
as `browsey_start_session`, `browsey_run_prompt`, `browsey_run_command`, and
`browsey_stop_session`. Firecrawl Browser Sandbox is the v0 session backend for
start, command, page-map, and stop behavior. Native Firecrawl prompting is
scrape-bound Interact, not reusable Browser Sandbox session control, so
session-bound `run_prompt` must return `unsupported_capability` in v0 unless
Browsey later owns the prompt loop. `run_command` runs explicit allowlisted
browser commands for more inspectable and replayable flows.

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

Documented/decided:

- Firecrawl Provider API Spike / Decision Gate

Planned but not built yet:

- Firecrawl Browser Sandbox provider adapter
- Dexter native Hermes integration
- explicit Browsey result models for receipts, traces, evidence, challenges,
  and normalized failures
- explicit core package/interface split
- Steel/Browserbase/Hyperbrowser provider adapters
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
unsupported_capability
session_expired
auth_required
email_verification_required
mfa_required
captcha_required
human_required
action_failed
postcondition_failed
page_drifted
rate_limited
timeout
task_failed
task_succeeded
```

Composio is currently a fallback/benchmark for the parent agent layer, not a
Browsey v0 provider fallback. AgentMail also stays separate: Browsey should
report auth and challenge states, then Dexter or the parent agent decides what
to do next.

## Planned Friction Inbox

Future global inbox:

```text
~/.browsey/inbox/
```

When an agent cannot use Browsey cleanly, it should write a short note there
instead of silently thrashing.

## High-Priority TODO

- Keep the current CLI working while extracting core interfaces.
- Implement Firecrawl Browser Sandbox from the closed Provider API Spike /
  Decision Gate.
- Add Firecrawl-backed Browsey v0 primitives for `start_session`,
  `run_command`, `page_map`, and `stop_session`.
- Make session-bound `run_prompt` return `unsupported_capability` for native
  Firecrawl prompt mode; keep any scrape/interact prompt path explicit and
  sessionless.
- Add mocked Firecrawl tests and result-shape contract tests before Dexter
  integration.
- Add redacted receipts, JSON traces, evidence, and normalized challenge/failure
  labels.
- Add `browsey init` to generate `.browsey/` project config.
- Add project-root discovery so `browsey doctor` works from a repo subdir.
- Add first-class `~/.browsey/inbox` support.
- Add a small fixture app and self-test for `doctor -> open -> action -> inspect -> teardown`.
- Split frontend verification behavior from core browser automation behavior.
- Add HTTP and MCP interfaces over the same core.
- Add trace recording and deterministic skill replay.
