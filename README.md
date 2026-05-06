# Browsey

Browsey is an agent-friendly browser automation and frontend verification tool.

## Install

From this repo:

```bash
npm install
npm run install-local
browsey --help
```

For normal Codex/Linux use, the canonical path is the `browsey` CLI:

```bash
browsey --project <project-root> open --url /
browsey --project <project-root> open --signed-in --url /
browsey --project <project-root> action fill 'textbox "enter command..."' 'hello'
browsey --project <project-root> action click 'button "SEND"'
browsey --project <project-root> inspect --json
browsey --project <project-root> teardown
```

That path uses a local headless browser session by default. The host
browser-manager path is optional and should be treated as maintainer-only.

## What Lives Here

- `projects.json`: source of truth for named frontend projects.
- `browser-manager/`: optional host-side service for special cases and
  maintainer work.
- `browser-manager/tunnel-client.mjs`: reverse HTTP tunnel client that lets a
  host port reach a frontend running inside the container.
- `proxy/`: Caddyfile renderer for friendly app URLs such as
  `https://dexter.localhost`.
- `scripts/browser-session.sh`: shared browser-session wrapper. In Codex/Linux
  this defaults to a local headless session.
- `scripts/agent-browser-project.sh`: shared browser-action wrapper with
  verified click postconditions and Playwright-backed action helpers.
- `scripts/browser-inspect.sh`: shared runtime-evidence wrapper for console,
  network, URL, alerts, and transcript capture from the live page.
- `scripts/ensure-auth.sh`: shared auth helper with provider adapters.
- `scripts/project-config.sh`: shared loader for per-project verification env
  files.
- `scripts/start-next-frontend.sh`: generic Next.js frontend launcher.
- `scripts/prepare-next-frontend.sh`: generic Next.js dependency sync helper.
- `scripts/verify-project.sh`: generic verification entrypoint for direct
  `--project-root` use.
- `scripts/project-tunnel.sh`: generic reverse-tunnel wrapper.
- `bin/browsey`: primary CLI surface for agents and project adapters.

## Canonical Runtime Shape

Preferred installed-tool path:

```bash
browsey --project . open --url /
browsey --project . open --signed-in --url /
browsey --project . inspect
browsey --project . cleanup
```

Thin project wrappers may expose the same shape:

```bash
./scripts/verify-browser.sh open --url /
./scripts/verify-browser.sh open --signed-in --url /
./scripts/agent-browser.sh fill 'textbox "enter command..."' 'hello'
./scripts/verify-browser.sh inspect --json
./scripts/verify-browser.sh teardown
```

Notes:

- local headless is the default on Codex/Linux
- frontend dev servers launched by the stack use dedicated verification port
  `43110` by default, not common app-dev ports like `3000`, `3001`, or `3002`
- fresh browser sessions are the default
- reuse is opt-in with `--reuse-session`
- normal diagnosis uses `inspect`, not ad hoc host-browser or session-global MCP setup
- prefer shared generic browser primitives over ad hoc scripts for routine actions
- agents should not run raw `npm run dev`, `next dev`, or manually choose
  localhost ports for verification; `browsey` owns runtime startup

Common shared browser primitives:

```bash
browsey --project . action click 'button[aria-label="Save"]'
browsey --project . action fill 'textarea' 'hello'
browsey --project . action fill 'textbox "enter command..."' 'hello'
browsey --project . action click 'button "SEND"'
browsey --project . action type 'input[name="email"]' 'person@example.com'
browsey --project . action press 'textarea' Enter
browsey --project . action wait-for-visible '.modal' --timeout-ms 8000
browsey --project . action wait-for-gone '.spinner' --timeout-ms 8000
browsey --project . action wait-for-text 'Saved' --timeout-ms 8000
browsey --project . action wait-for-url '/settings' --timeout-ms 8000
browsey --project . action reload
browsey --project . action snapshot
```

## Maintainer Commands

These are internal/shared-layer commands, not the primary agent surface:

```bash
./browsey/scripts/browser-session.sh ensure <project>
./browsey/scripts/browser-session.sh status <session_id>
./browsey/scripts/browser-session.sh reset <session_id> --wipe-profile
./browsey/scripts/browser-session.sh mcp <project>
```

## Host Setup

This is optional for the normal Codex/Linux path. It is only needed when you
explicitly want the host browser-manager path.

Run this on the macOS host, not in the container:

```bash
./browsey/install-host-stack.sh
```

That script will:

- create `browser-manager/local.env` if it does not exist
- generate a shared manager token
- install the `launchd` plist for the browser manager
- load the browser manager service
- render `proxy/Caddyfile.generated`

The shared token belongs in the machine-local verification namespace:

```text
~/.browsey/browser-manager.local.env
```

In Codex/Linux, the shared browser-session wrapper uses a local headless
Chromium session by default, so normal verification runs do not steal focus or
depend on the host browser manager.

## Project Adoption

The shared scripts load standard project config from:

- `.browsey/frontend.config`
- `.browsey/backend.config`
- `.browsey/next-frontend.config` when a project needs extra
  Next.js-specific overrides

That means a new React/Next project mostly needs config plus a tiny wrapper,
not a pile of duplicated shell logic.

See:

- `docs/project-adapter-contract.md`
- `docs/agent-worker-contract.md`
- `docs/failure-model.md`

Secrets and mutable runtime artifacts should live outside worktrees:

```text
~/.browsey/projects/<project-id>/
```

## URL Model

The browser session payload exposes:

- `app_url`: the active browser URL for the project
- `upstream_url`: the nominal upstream target

Container-local HTTP clients should continue to hit the app directly on its
local dev port.

## Development

Run:

```bash
npm run check
```

Do not commit local secrets, `node_modules`, generated Caddy output, browser
manager logs, or runtime artifacts.
