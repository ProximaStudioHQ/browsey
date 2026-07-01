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
failure labels, command safety filtering, and skill replay path. Browser providers and
control engines sit behind that interface.

The current frontend verification behavior should become one adapter over
Browsey core, not the whole product.

For v0, Dexter should call a thin native Hermes wrapper over Browsey tools such
as `browsey_start_session`, `browsey_run_prompt`, `browsey_run_command`, and
`browsey_stop_session`. Firecrawl Browser Sandbox is the v0 session backend for
start, command, page-map, and stop behavior. Native Firecrawl prompting is
scrape-bound Interact, not reusable Browser Sandbox session control, so
session-bound `run_prompt` must return `unsupported_capability` in v0 unless
Browsey later owns the prompt loop. `run_command` runs explicit
`agent-browser` command strings for more inspectable and replayable flows
(raw-string passthrough behind a deny-filter — decided 2026-06-06, see
`.ystack/notes/command-rail-raw-string-decision.md`; code migration in
flight).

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
- Browsey core library (`src/`): provider-neutral receipts, traces, evidence,
  labels, postconditions, and validation, with contract-pinning tests
- Firecrawl Browser Sandbox provider adapter (`src/providers/firecrawl/`)
  with mocked HTTP tests and an opt-in live smoke test
  (`BROWSEY_FIRECRAWL_E2E=1`); not yet wired to the CLI

Documented/decided:

- Firecrawl Provider API Spike / Decision Gate
- raw-string passthrough + deny-filter for `run_command`
  (`.ystack/notes/command-rail-raw-string-decision.md`)

Planned but not built yet:

- Dexter native Hermes integration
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

### Frontend Verification (canonical)

Run a suite file against a local browser and get a per-step PASS/FAIL report:

```bash
browsey verify <path/to/suite.json>           # readable summary; exit 0 pass / 1 fail / 2 usage error
browsey verify <path/to/suite.json> --json    # machine-readable, redacted (safe for CI logs)
browsey verify <path/to/suite.json> --headed  # documented no-op in agent-browser v0.25.4
```

One-shot page inspection (the "look" that starts the suite-authoring loop —
look, write suite, run, read failure, fix). Inspect is a look, not a verdict:
console errors / failed requests are reported but never make it exit nonzero:

```bash
browsey inspect <url>                          # URL, visible text, elements, console/network facts
browsey inspect <url> --json                   # machine-readable, redacted
browsey inspect <url> --screenshot --settle 1000
```

A `*.suite.json` file declares a target URL, steps (agent-browser command
strings), and assertions. This is the current canonical frontend-verification
path: it drives a local headless Chromium via the local adapter with no cloud
credits, no tunnels, and no browser-manager infrastructure.

Observation coverage contract for `no_console_errors` / `no_failed_requests`:

- **Network load-window limitation.** The network observer is injected into the
  page AFTER a navigation completes, so requests fired during page load
  (mount-time API calls) are architecturally out of coverage on `open` steps.
  Each step's network evidence discloses its span as
  `capture_window: "post-load"` (open steps) or `"full"` (observer primed
  before the command), and a passing `no_failed_requests` lists the observed
  windows in its details — a pass means "clean within the observed windows",
  never total coverage. To cover a page's own API traffic, trigger it with an
  in-page step (click/wait) after the open.
- **End-of-suite settle.** Console/network entries produced after the last
  step's evidence read are unseen. If the final action triggers async work
  (a fetch, a delayed console.error), end the suite with a trailing settle step
  such as `{ "run": ["wait", "500"] }` so its output lands inside an observed
  step.

### Legacy Commands (salvage-only, not canonical)

The `--project` commands below are **not supported**. They exist only as salvage
reference while useful pieces are extracted into the new stack. Once salvage is
complete they will be deleted (history preserved in git).

```bash
browsey --project <project-root> open --url /
browsey --project <project-root> open --signed-in --url /
browsey --project <project-root> action fill 'textbox "enter command..."' 'hello'
browsey --project <project-root> action click 'button "SEND"'
browsey --project <project-root> inspect --json
browsey --project <project-root> teardown
```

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

Generic remote automation labels are implemented in `src/core/labels.mjs`
(failure labels plus challenge labels such as `captcha_required` and
`human_required`) and pinned by `test/core/labels.test.mjs`. Behavior and
invariants live in `.ystack/architecture/browser-automation-contract.md`.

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
- Land raw-string passthrough + deny-filter for `run_command`
  (decided 2026-06-06; code still validates structured input).
- Implement Interact-backed URL/task `run_prompt`.
- Add `browsey init` to generate `.browsey/` project config.
- Add project-root discovery so `browsey doctor` works from a repo subdir.
- Add first-class `~/.browsey/inbox` support.
- Add a small fixture app and self-test for `doctor -> open -> action -> inspect -> teardown`.
- Split frontend verification behavior from core browser automation behavior.
- Add HTTP and MCP interfaces over the same core.
- Add trace recording and deterministic skill replay.
