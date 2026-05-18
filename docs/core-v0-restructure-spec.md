# Browsey Core v0 Restructure Spec

> Superseded for Firecrawl v0: this local/Steel-first restructure spec is
> historical context only. Do not use it as the implementation source for
> Browsey Firecrawl v0. Use `ARCHITECTURE_NORTH_STAR.md` and
> `.ystack/specs/browsey-firecrawl-v0-*.md` instead. Legacy labels in this file
> are frontend/local-adapter context, not Firecrawl core labels.

Date: 2026-05-12

## Summary

This pass turns Browsey from a frontend-verification-shaped prototype into a
generic browser automation core while preserving the current CLI behavior.

The goal is not to build the whole hosted product yet. The goal is to create the
internal product boundary that later supports:

- local Chromium and Steel through the same provider shape
- Agent Browser as the primary semantic control layer
- Playwright as deterministic fallback
- frontend verification as an adapter, not the core
- traces/evidence as first-class outputs
- future HTTP/MCP/service layers over the same core

Current Browsey already has most of the useful mechanics. This pass reorganizes
those mechanics behind explicit contracts.

## Current State

Current working assets:

- `bin/browsey`: CLI facade.
- `scripts/verify-project.sh`: frontend verification orchestration.
- `scripts/browser-session.sh`: session wrapper and local/manager boundary.
- `scripts/local-browser-session.mjs`: local Chromium/CDP runtime.
- `scripts/agent-browser-project.sh`: Agent Browser wrapper, verified actions,
  and fallbacks.
- `scripts/playwright-action.mjs`: exact Playwright-over-CDP fallback actions.
- `scripts/browser-inspect.sh` and `scripts/browser-inspect.mjs`: evidence
  collection.
- `scripts/project-config.sh`: frontend project config loader.

Current shape:

```text
agent
  -> browsey CLI
    -> frontend verification scripts
      -> local browser session
        -> Agent Browser
        -> Playwright fallback
        -> inspect/evidence
```

The useful browser automation behavior exists, but the organizing layer is still
frontend verification.

## Target State For This Pass

Target shape:

```text
agent
  -> browsey CLI
    -> Browsey core v0
      -> session provider: local
      -> control engine: Agent Browser
      -> fallback executor: Playwright
      -> evidence collector: inspect
      -> trace recorder
    -> frontend verification adapter
```

This pass does not need to remove every shell script. It should make the product
boundary explicit and route new behavior through it.

## Non-Goals

Do not implement in this pass:

- Hosted SaaS service.
- HTTP API.
- MCP server.
- Full Steel provider.
- Browserbase/Hyperbrowser adapters.
- Paid billing, tenant auth, API keys, or Postgres.
- Full `run_task` agentic loop.
- Deterministic skill replay engine.
- CAPTCHA solving service integration.
- Poshmark-specific behavior.

This pass may define placeholders/options for those future needs, but should not
overbuild them.

## Design Principles

1. Browsey is the public contract.

   Agents should call Browsey, not raw Steel, raw Agent Browser, raw Playwright,
   or raw Chrome DevTools.

2. Provider details stay behind the session interface.

   Local Chromium and Steel should eventually expose the same core session shape.

3. Frontend verification is an adapter.

   Dev-server startup, project config, auth helpers, and frontend-specific
   labels should sit above core browser automation.

4. Every action should produce receipts.

   Core results should include enough evidence to know what happened, why it
   failed, and whether retry/handoff makes sense.

5. Preserve the working CLI.

   Existing commands should continue to work:

   ```sh
   browsey --project . doctor
   browsey --project . open --url /
   browsey --project . action click 'button "Save"'
   browsey --project . inspect --json
   browsey --project . teardown
   ```

## Proposed File Shape

Add a small core tree without doing a full package split yet:

```text
src/
  core/
    index.mjs
    types.mjs
    sessions/
      local-provider.mjs
      session-provider.mjs
    control/
      agent-browser-engine.mjs
      playwright-fallback.mjs
    actions/
      action-executor.mjs
      postconditions.mjs
    evidence/
      inspect-collector.mjs
    traces/
      trace-recorder.mjs
    errors/
      structured-errors.mjs
  adapters/
    frontend/
      open-project.mjs
      config.mjs
```

Keep existing scripts during the transition. Core modules can initially wrap the
existing scripts instead of rewriting all behavior at once.

## Core Contracts

### BrowserSession

```js
{
  sessionId: "string",
  provider: "local",
  runtime: "chromium",
  status: "running",
  cdpUrl: "http://127.0.0.1:9222",
  appUrl: "http://127.0.0.1:43110",
  upstreamUrl: "http://127.0.0.1:43110",
  liveViewUrl: null,
  profileId: "optional-string",
  createdAt: "iso-date",
  expiresAt: null,
  metadata: {}
}
```

Future-compatible session options:

```js
{
  provider: "local",
  url: "https://example.com",
  viewport: { width: 1440, height: 1024 },
  headless: true,
  persistProfile: false,
  profileId: null,
  proxyPolicy: "none",
  captchaPolicy: "detect_only",
  stealthMode: "off",
  liveView: false
}
```

For v0, unsupported future options should be accepted and ignored only when that
is safe. If an option implies a capability the provider does not support, return
a structured `unsupported_capability` error.

### SessionProvider

```js
{
  start(input): Promise<BrowserSession>,
  get(sessionId): Promise<BrowserSession>,
  stop(sessionId): Promise<void>,
  list(): Promise<BrowserSession[]>
}
```

Initial provider:

- `local-provider.mjs`, wrapping `scripts/browser-session.sh` and
  `scripts/local-browser-session.mjs`.

Future provider:

- `steel-provider.mjs`, same interface.

### ControlEngine

```js
{
  observe(session, input): Promise<ObservationResult>,
  navigate(session, input): Promise<ActionResult>,
  click(session, input): Promise<ActionResult>,
  fill(session, input): Promise<ActionResult>,
  type(session, input): Promise<ActionResult>,
  press(session, input): Promise<ActionResult>,
  scroll(session, input): Promise<ActionResult>,
  screenshot(session, input): Promise<EvidenceResult>
}
```

Initial engine:

- `agent-browser-engine.mjs`, wrapping `scripts/agent-browser-project.sh`.

Fallback:

- `playwright-fallback.mjs`, wrapping `scripts/playwright-action.mjs`.

### Action Input

```js
{
  sessionId: "string",
  target: "button \"Save\"",
  value: "optional-string",
  timeoutMs: 8000,
  postcondition: {
    kind: "text_visible",
    text: "Saved"
  },
  allowNoChange: false
}
```

Supported v0 postconditions:

- `url_contains`
- `visible`
- `gone`
- `text_visible`
- `value_equals`
- `checked`
- `unchecked`
- `page_changed`
- `none`

### ActionResult

```js
{
  ok: true,
  sessionId: "string",
  actionId: "act_...",
  traceId: "trace_...",
  provider: "local",
  runtime: "chromium",
  controlEngine: "agent-browser",
  fallbackUsed: false,
  action: "click",
  url: "https://example.com/current",
  status: "succeeded",
  evidence: {
    before: {},
    after: {},
    screenshotPath: null,
    consoleErrors: [],
    networkFailures: []
  },
  structuredError: null,
  retryHint: null,
  humanRequired: false
}
```

### StructuredError (Historical)

Historical local/frontend-era error labels from this superseded pass:

```text
missing_tool
provider_failed
runtime_failed
browser_failed
session_expired
navigation_failed
action_failed
postcondition_failed
page_drifted
auth_required
captcha_required
mfa_required
human_required
unsupported_capability
timeout
unknown
```

Frontend adapter labels may still map to:

```text
stack_blocked: missing_tool
stack_blocked: runtime_failed
stack_blocked: browser_failed
stack_blocked: auth_failed
app_failed: reproduced
app_passed: not_reproduced
```

But those labels should not become core labels.

## Trace v0

Add trace recording now, even if the first format is simple JSON.

Default trace root:

```text
~/.browsey/traces/
```

Trace file shape:

```json
{
  "traceId": "trace_...",
  "sessionId": "session_...",
  "provider": "local",
  "startedAt": "2026-05-12T00:00:00.000Z",
  "endedAt": null,
  "events": [
    {
      "actionId": "act_...",
      "type": "action",
      "name": "click",
      "target": "button \"Save\"",
      "startedAt": "iso-date",
      "endedAt": "iso-date",
      "before": {},
      "after": {},
      "postcondition": {},
      "fallbacks": [],
      "evidence": {},
      "result": {}
    }
  ]
}
```

Required v0 trace events:

- session start
- navigation
- action attempt
- fallback attempt
- postcondition check
- inspect/evidence capture
- session stop
- structured error

This trace is the future bridge to deterministic skill replay.

## Evidence v0

Evidence collection should be core-owned.

Core `inspect` should return:

- current URL
- title
- ready state
- visible text preview
- headings
- dialogs/alerts
- console warnings/errors
- failed network requests
- screenshot path when requested
- browser/session metadata

Initial implementation can wrap:

- `scripts/browser-inspect.sh`
- `scripts/browser-inspect.mjs`

## CLI Mapping

Existing commands should keep working.

Near-term generic commands:

```sh
browsey start-session --provider local --url https://example.com
browsey navigate --url https://example.com
browsey observe
browsey click 'button "Save"' --expect-text Saved
browsey fill 'input[name="email"]' person@example.com
browsey screenshot
browsey inspect --json
browsey stop-session
```

Compatibility commands:

```sh
browsey --project . open --url /
browsey --project . action click 'button "Save"'
browsey --project . teardown
```

The compatibility path may continue to call the existing scripts while the
generic path moves to core first.

## Frontend Adapter Boundary

Frontend verification owns:

- project root discovery
- `.browsey/frontend.config`
- Next/dev-server startup
- backend/frontend health checks
- auth helper behavior
- local dev tunnel behavior
- frontend-specific success/failure labels

Core owns:

- browser session lifecycle
- navigation
- actions
- postconditions
- inspect/evidence
- traces
- provider selection
- structured errors

## Migration Plan

### Step 1: Add core types and wrappers

- Create `src/core/types.mjs`.
- Create small wrapper helpers for running existing scripts.
- Add ID generation for `sessionId`, `actionId`, and `traceId`.
- Add structured error helper.

Done when:

- Core can call local session status/start/stop through one module.

### Step 2: Add local session provider

- Wrap `scripts/browser-session.sh`.
- Normalize its output into `BrowserSession`.
- Preserve local session behavior.

Done when:

- `localProvider.start/get/stop/list` works.

### Step 3: Add control engine wrapper

- Wrap `scripts/agent-browser-project.sh`.
- Normalize click/fill/type/press/wait results into `ActionResult`.
- Preserve existing verified click behavior.

Done when:

- Core can execute the same actions the CLI can execute today.

### Step 4: Add evidence collector

- Wrap `scripts/browser-inspect.sh`.
- Normalize evidence into core result shape.

Done when:

- Core can call `inspect(session)` and return structured evidence.

### Step 5: Add trace recorder

- Write JSON traces under `~/.browsey/traces/`.
- Record session/action/evidence/error events.

Done when:

- Every core action produces a trace ID and trace file.

### Step 6: Add generic CLI commands

- Keep old commands.
- Add minimal generic commands over core.

Done when:

- An agent can use Browsey without a frontend project config for a generic URL.

### Step 7: Route frontend adapter through core where safe

- Keep existing `browsey --project . open/action/inspect/teardown`.
- Internally call core modules for browser actions/evidence when practical.

Done when:

- Existing frontend verification behavior still passes `npm run check`.

## Acceptance Criteria

Core v0 is done when:

1. `npm run check` passes.
2. Existing documented frontend commands still work.
3. Generic browser commands can open/navigate/action/inspect without a project
   config.
4. Local provider uses an explicit `SessionProvider` shape.
5. Agent Browser control and Playwright fallback are wrapped behind core modules.
6. Action results include `actionId`, `traceId`, status, evidence, and structured
   error fields.
7. Failed postconditions return `postcondition_failed`, not a generic crash.
8. Trace JSON is written for each action.
9. No Poshmark-specific behavior enters core.
10. No provider-specific details leak into the public Browsey contract.

## Test Plan

Automated checks:

```sh
npm run check
```

Add a minimal smoke test later:

```sh
browsey start-session --provider local --url https://example.com
browsey observe
browsey inspect --json
browsey stop-session
```

Frontend verification smoke:

```sh
browsey --project . doctor
browsey --project . open --url /
browsey --project . inspect --json
browsey --project . teardown
```

Provider contract tests should use fixtures/mocks where possible so core can be
tested without launching a real browser every time.

## Risks

### Shell-wrapper drift

Risk: core wrappers become another layer over fragile scripts.

Mitigation: keep wrappers thin, then gradually move behavior from scripts into
modules after the contract stabilizes.

### Breaking current frontend verification

Risk: generic core cleanup breaks the thing Browsey already does well.

Mitigation: preserve compatibility commands and keep `npm run check` green after
each slice.

### Overbuilding for hosted service too early

Risk: adding auth, billing, service state, or provider abstractions before core
behavior is stable.

Mitigation: define future fields, but implement only local provider in this
pass.

### Anti-bot false confidence

Risk: treating Patchright/Rebrowser/CAPTCHA solving as magic.

Mitigation: represent these as policies and structured states, not guarantees.

## Immediate Next Implementation Slice

The first code slice should be:

1. Add `src/core/types.mjs`.
2. Add `src/core/errors/structured-errors.mjs`.
3. Add `src/core/traces/trace-recorder.mjs`.
4. Add `src/core/sessions/local-provider.mjs`.
5. Add a small `src/core/index.mjs` that can:

   - start/get/stop a local session
   - inspect a session
   - return normalized structured results

Then add one generic CLI command path over that core.

That is the smallest useful move from prototype to platform.
