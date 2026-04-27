# Agent Worker Contract

Use this contract when delegating frontend runtime verification to another
agent.

## Hard Rules

- Use `yverify` when it exists.
- Do not run raw `npm run dev`, `next dev`, `vite`, or manually choose localhost
  ports.
- Do not write ad hoc Playwright, Python, or Node browser scripts for routine
  click, fill, type, wait, reload, screenshot, or inspect work unless `yverify`
  fails first.
- For signed-in tasks, `open --signed-in` must prove the signed-in ready
  selector. If it does not, stop.
- Report verification-stack friction separately from app behavior.
- Do not edit app code unless explicitly asked.

## Standard Loop

```sh
yverify --project . doctor
yverify --project . open --signed-in --url <route>
yverify --project . action <click|fill|type|press|wait-for-visible|wait-for-text> ...
yverify --project . inspect --json
yverify --project . teardown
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
