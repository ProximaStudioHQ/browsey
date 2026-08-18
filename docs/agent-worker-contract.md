# Agent Worker Contract

Use this adapter-specific contract when delegating frontend runtime verification
to another agent.

For Browsey's broader product direction, read
`../.ystack/architecture/ARCHITECTURE_NORTH_STAR.md`.
This file is not the generic remote browser automation contract.

## Hard Rules

- Use `browsey` when it exists.
- Do not run raw `npm run dev`, `next dev`, `vite`, or manually choose localhost
  ports.
- Do not write ad hoc Playwright, Python, or Node browser scripts for routine
  click, fill, type, wait, reload, screenshot, or inspect work unless `browsey`
  fails first.
- For signed-in tasks, credentials must enter through the typed action stdin
  path or a configured reusable profile. Never put secrets in the command line
  or report output.
- Report Browsey/runtime friction separately from app behavior.
- Do not edit app code unless explicitly asked.

## Standard Loop

```sh
browsey doctor
browsey session start <url> --json
browsey page <session-id> --json
browsey action <session-id> --input - --json
browsey screenshot <session-id> --json
browsey session stop <session-id> --json
```

On a dense page, request `{"detail":"structure"}` through `browsey page
<session-id> --input - --json`, then make a second page request with a semantic
`within` target. Preserve the returned scope and completeness fields when
reporting evidence; a scoped map is intentionally not a whole-page claim.

Run `browsey session stop` in cleanup even after an app failure. For a durable
regression check, encode the reproduced flow as a suite and run
`browsey verify <suite.json> --json`.

## Failure Labels

Use these exact labels:

```text
stack_blocked: missing_tool
stack_blocked: runtime_failed
stack_blocked: browser_failed
stack_blocked: auth_failed
provider_failed
session_expired
captcha_required
human_required
action_failed
postcondition_failed
app_failed: reproduced
app_passed: not_reproduced
```

If the page is blank because auth failed, report `stack_blocked: auth_failed`.
Do not call that an app render failure.

## Required Report

```text
commands_run:
result:
expected:
actual:
browser_evidence:
likely_cause:
stack_friction:
```
