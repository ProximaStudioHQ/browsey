# Browsey

Agent-facing browser automation and frontend verification, built over a
swappable provider adapter. The same suite/command model runs against:

- **local** — local headless Chromium, driven through the `agent-browser` CLI
  (default for `verify` and `inspect`).
- **firecrawl** — Firecrawl's hosted browser.
- **steel** — a hosted Steel remote browser session.

## Give this to your agent

Copy and paste this into a chat from the project you want to set up:

```text
Set up Browsey for this project. Read and follow this guide completely: https://github.com/yusuf-jkhan1/browsey/blob/main/AGENTS-SETUP.md
```

## Prerequisites

- **Node.js >= 18**
- The **`agent-browser` CLI on your PATH** (used by the local provider):

  ```sh
  npm i -g agent-browser
  ```

- A Chromium/Chrome runtime that `agent-browser` can launch:

  ```sh
  agent-browser install
  ```

  On Linux ARM64, where Chrome for Testing is not available through
  `agent-browser install`, install Playwright's ARM64 Chromium instead:

  ```sh
  npx playwright-core install chromium
  ```

  Browsey auto-detects the installed Playwright Chromium. An explicit
  `AGENT_BROWSER_EXECUTABLE_PATH=/path/to/chromium` takes precedence.

Run `browsey doctor` to confirm the CLI is present and prove that an isolated
browser session can actually launch and close.

## Install

```sh
npm install github:yusuf-jkhan1/browsey
```

Pin a ref if you want a fixed version, e.g. `github:yusuf-jkhan1/browsey#<tag-or-sha>`.

## Usage

```sh
browsey verify path/to/x.suite.json     # run a verification suite
browsey inspect https://example.com     # one-shot page inspection
browsey serve                           # HTTP service over the browser primitives
browsey doctor                          # check node + agent-browser
```

`verify` exit codes: **0** pass · **1** a step/assertion failed · **2** usage,
file, or parse error.

Flags:

- `verify <suite.json> [--headed] [--json] [--provider <name>]`
- `inspect <url> [--json] [--screenshot] [--settle <ms>]`

### Remote provider (Steel)

```sh
STEEL_API_KEY=... browsey verify path/to/x.suite.json --provider steel
```

Optional: `STEEL_USE_PROXY=1`, `STEEL_SOLVE_CAPTCHA=1`. Steel is a **remote**
browser — it can only reach **public sites**, not `localhost`.

## Suite format

A suite is a JSON file: a `target` URL, an optional suite-level `expect`, and a
non-empty `steps` array. Each step is a single **verb key** plus an optional
`expect`. The `target` URL is opened automatically at session start.

```json
{
  "suite": "home-page",
  "target": "https://example.com",
  "expect": ["no_console_errors", "no_failed_requests"],
  "steps": [
    { "open": "https://example.com", "expect": { "text_visible": "Example Domain" } }
  ]
}
```

- **Suite-level `expect`** (`no_console_errors`, `no_failed_requests`) is
  checked across the whole run.
- **Step `expect`** takes one assertion or an array. `text_visible`,
  `url_contains`, `visible`, `gone`, `value_equals`, and others map a bare value
  to their primary arg (`{ "text_visible": "Welcome" }`).

`page_map` separates visible `content` from actionable `elements`. Display-only
headings, paragraphs, summaries, totals, and status text are available to
`text_visible`, `visible`, and `gone`; form-control values are excluded from
visible content and remain available only through value-aware assertions.

### Multi-argument commands

For any command that takes more than one argument (`fill`, `click`, `press`,
`wait-for-text`, …), use the explicit `command` array form — the array is the
whole argv, verb included:

```json
{ "command": ["fill", "#email", "user@example.com"] }
```

Do **not** use the `{ "fill": ["#email", "value"] }` sugar for multi-arg
commands: an array value is passed through as raw argv, so the verb key name is
dropped and the command loses its verb. The `{ verb: "value" }` string sugar is
only correct for single-argument commands (e.g. `{ "open": "https://…" }`).

### Environment variables

Any string value anywhere in a suite may reference an environment variable
with `${VAR}` — handy for keeping credentials and per-environment config out
of the committed JSON:

```json
{ "command": ["fill", "#password-field", "${APP_TEST_PASSWORD}"] }
```

`${VAR}` is replaced with `process.env.VAR` at parse time; a suite referencing
a variable that isn't set **fails fast** (exit 2) naming the missing
variable(s), rather than silently running with a blank value. Write `$${VAR}`
to emit a literal `${VAR}` without interpolating it.

## Driving the browser (runtime)

Suites verify; the typed **action rail** drives routine mutations and proves
their outcome. The lower-level command rail remains available for explicit
escape-hatch work. Beyond `verify`, Browsey exposes both rails so a product can
use it as a runtime browser-automation tool (in place of a hosted browser
tool). Two ways in:

- **Library** — `import { BrowseyClient } from "browsey"`: `start_session`,
  `run_action`, `run_command`, `page_map`, `run_prompt`, `stop_session`.
- **HTTP service** — `browsey serve` exposes those same primitives over HTTP for
  non-Node consumers, behind Bearer auth (`BROWSEY_API_KEY`).

The consuming agent drives the command rail directly. Optionally, `run_prompt`
adds a **bring-your-own-model brain** (goal in, receipt out) that loops
`page_map → decide → run_command` for you — the model is injected, so you point
it at OpenRouter or any OpenAI-compatible endpoint; Browsey ships no model of
its own.

See [`skills/browsey/references/driving.md`](skills/browsey/references/driving.md)
for the full rail, the HTTP routes, the `run_prompt` brain contract, and a
Python example.
