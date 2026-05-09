# Agent Worker Contract

Use this adapter-specific contract when delegating frontend runtime verification
to another agent.

For Browsey's broader product direction, read `../ARCHITECTURE_NORTH_STAR.md`.
This file is not the generic remote browser automation contract.

## Hard Rules

- Use `browsey` when it exists.
- Do not run raw `npm run dev`, `next dev`, `vite`, or manually choose localhost
  ports.
- Do not write ad hoc Playwright, Python, or Node browser scripts for routine
  click, fill, type, wait, reload, screenshot, or inspect work unless `browsey`
  fails first.
- For signed-in tasks, `open --signed-in` must prove the signed-in ready
  selector. If it does not, stop.
- Report Browsey/runtime friction separately from app behavior.
- Do not edit app code unless explicitly asked.

## Standard Loop

```sh
browsey --project . doctor
browsey --project . open --signed-in --url <route>
browsey --project . action <click|fill|type|press|wait-for-visible|wait-for-text> ...
browsey --project . inspect --json
browsey --project . teardown
```

## Failure Labels

Use these exact labels:

```text
stack_blocked: missing_tool
stack_blocked: runtime_failed
stack_blocked: browser_failed
stack_blocked: auth_failed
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
