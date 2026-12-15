# Reading a verification failure

A failed browser test can mean the app did the wrong thing or the browser could not finish the check. Use the exit code to decide what to inspect.

| Exit | What happened | What to check |
| --- | --- | --- |
| 0 | The suite passed. | Read the expectations to see which behavior the suite actually checked. |
| 1 | A check failed or the run could not complete reliably. | Inspect the first failing step, observation coverage and cleanup. |
| 2 | Browsey rejected the invocation or suite. | Check file paths, required variables, assertion syntax and any rules selected on the command line. |

## Did the application lose a save?

In the [profile example](../skills/browsey/examples/profile-save/profile.suite.json), the save request succeeds and a confirmation appears. The test then opens the profile again. If the page shows **Weekly digest: Off** when **On** was expected, the test has evidence of a lost change. The [three recorded runs](../skills/browsey/examples/profile-save/recorded.json) include the HTTP status, the reopened value and the fixture’s stored value.

A timeout before the profile loads leaves that question unanswered. If the browser disconnected after the click, check the current state before repeating the action. Repeating a submission can create a second order or send another message.

Use `browsey verify <suite.json> --json` to inspect the individual steps. A missing observation can invalidate a claim such as “no requests failed.” An unsuccessful cleanup needs separate investigation even when every assertion passed.

## What does strict mode check?

`--require-outcome` rejects a suite that lacks a qualifying assertion after its last action. For example, checking that there are zero error messages can help diagnose a failure, but the same check passes when the Save button does nothing. Pair it with a check of the saved value. Browsey checks the structure of the test. The author decides which value proves the intended behavior.

[Exit codes](../src/cli/verify.mjs) · [Outcome rules](../src/verify/suite.mjs) · [Assertion reference](../skills/browsey/references/assertions.md)
