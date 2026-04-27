# Failure Model

`yverify` separates tool failures from application failures.

## Stack Blocked

The verification environment did not produce a valid browser state.

Use one of:

```text
stack_blocked: missing_tool
stack_blocked: runtime_failed
stack_blocked: browser_failed
stack_blocked: auth_failed
```

Examples:

- `yverify` is not installed.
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
