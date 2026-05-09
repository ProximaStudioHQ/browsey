# Failure Model

`browsey` separates tool/runtime failures from page/application/task failures.

The labels below are the current frontend verification adapter labels. Generic
remote automation should use the same idea, but will need additional labels such
as `provider_failed`, `session_expired`, `auth_required`, `captcha_required`,
`human_required`, `action_failed`, `postcondition_failed`, and `page_drifted`.

## Stack Blocked

The current verification environment did not produce a valid browser state.

Use one of:

```text
stack_blocked: missing_tool
stack_blocked: runtime_failed
stack_blocked: browser_failed
stack_blocked: auth_failed
```

Examples:

- `browsey` is not installed.
- The frontend did not bind the configured verification port.
- Browser session startup failed.
- Signed-in open did not reach the signed-in ready selector.

## App Result

The browser reached the intended app state and the behavior was actually tested.

Use one of:

```text
app_failed: reproduced
app_passed: not_reproduced
```

Do not report app pass/fail if setup or auth failed first.
