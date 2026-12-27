# Designing a frontend verification suite

An agent can repeat a check cheaply once the project has decided what counts as success. Start with the decision that depends on the result. If approval must persist, the words “Approval submitted” alone cannot answer that question.

## Record the acceptance cases first

Before implementation, save a small table with the requirement, test data, action, evidence and negative control. Keep the original alongside the suite while fixing the feature. Use the real roles, widths and environment constraints from the project. The following cases illustrate the coverage an approval flow can need.

| Risk | Setup and action | Independent observations | Negative control |
| --- | --- | --- | --- |
| Wrong order or duplicate write | Start pending, open the named dialog and approve once | Exactly one POST to the correct path, status 200, correct JSON field, approved status after reload | Return 503 while showing the same optimistic confirmation |
| Cancellation submits | Open on a narrow screen, press Escape | Dialog gone, focus restored, order pending, zero approval requests through the final check | Submit when Escape is pressed |
| A protected action is offered | Seed a read-only test identity | Check the denied state and control count after loading completes | Use the approver identity |
| A row has a required height | Select a post at the specified viewport | For a 40 px row, use `{"element_box":{"selector":".list-item.selected","height":40}}`. A taller row can still pass `viewport_fit`. | Increase the row height to 67 px |
| Layout blocks interaction | Use the narrowest supported viewport, keyboard and reduced motion | Focus order, viewport fit, readable text, usable hit point and a reviewed image | Overlay the button or clip its parent |
| Recovery loses input | Return a recoverable error, correct the form and submit once | Error message, retained value, enabled retry, then a fresh successful read | Clear the form on error |

Choose applicable rows and record what is out of scope. Include empty, slow, disabled, boundary and duplicate cases where they change the answer. For a bug, the smallest suite reproducing the original defect becomes the regression guard. Keep the agreed criteria fixed during implementation. If a test conflicts with the requirement, describe the conflict in the project’s usual review channel or draft an issue. Include the suite, failing step, expected and observed results, and a redacted evidence reference. Propose any changed assertion, tolerance, ignore rule or baseline separately. Once the criteria owner reviews the change, rerun the agreed suite with its negative control.

For projects that track suite revisions, `--brief` and `--json` include `suite_sha256` per file. To check one file before launch, pass `--expected-sha256 <hex>` using the digest from a trusted copy. The digest covers the exact file bytes, including whitespace, before environment substitution. It excludes external baselines, fixtures, project code and runtime values. The project decides who can approve changes and where to keep the trusted copy.

## Own the lifecycle

- The project harness starts the app, waits for a readiness endpoint, seeds a disposable identity and data per case, and tears them down in a `finally` block or its usual fixture hooks. Give concurrent workers independent data. Do not submit a real purchase or write to production for a smoke check.
- Browsey opens `target` once, attaches before that request and stops the browser even on failure. Avoid duplicating the initial navigation. Put initial assertions in an expectation-only step. Suite-level expectations use the final page and whole event window.
- A typed action runs once. Its `timeout_ms` bounds target resolution, dispatch and postcondition. Use `within_ms` for delayed step expectations. This repeats reads, never the click. Assertions that already hold, including counts of zero, finish immediately. Pair absence with the positive completion signal that gives it meaning. Avoid fixed sleeps.
- Browsey hides every typed value, and any page text or URL that contains it, for the rest of the session. To assert on text that includes ordinary input such as a search word, add `"secret": false` to that command step, or inside the `action` of an action step. Leave it out for credentials.
- Tie each critical write to unique synthetic test data. A background request can match the same route during an action. Prefer a record-specific path, exact method and expected response field. If multiple callers share the route, confirm the unique state through an independent fresh read. Timing alone cannot establish which caller caused a request.
- A response-field check proves what the browser received. A reload proves what a fresh page showed. For a database claim add the project's own backend check. Keep trusted host checks reviewed and separate from suite JSON.
- Run `./node_modules/.bin/browsey verify verify/approval.suite.json --require-outcome --brief` in CI. Confirm the intended failure with the fault enabled and a clean run after restoring data. A usage error, failed launch or unrelated exception is a failed experiment. Do not count it as a successful negative control.

## Decide whether the project can rely on the suite

Pilot the [hosted workflow](github-actions.md) alongside the project's current tests. Use one critical flow with an intentional fault and a reset. Record how often a known fault passes, how often a clean fixture fails or loses observation, elapsed time including setup, and how long an agent takes to identify the cause. Keep these counts separate. Inspect every misleading pass and unexplained loss of observation before making a suite a merge requirement. Assign ownership of the acceptance criteria to a reviewer who can challenge changes to the implementation and the tests.

## Exercise the included example

In the source checkout with dependencies and Chromium installed, run the following commands.

```sh
BROWSEY_LOCAL_E2E=1 node --test test/verify/order-live.test.mjs
node skills/browsey/examples/order-status/matrix.mjs > /tmp/browsey-candidate.jsonl
```

The source test `test/verify/order-live.test.mjs` checks the CLI against a successful approval, a rejected approval and keyboard cancellation. For a manual run, start `node skills/browsey/examples/order-status/server.mjs` and run the printed command in another shell. Substitute `./bin/browsey` for `browsey` in a source checkout. Restart with `--broken` for the negative control.

The [matrix example](../examples/order-status/matrix.mjs) uses `browsey/verify` from a project-owned Node fixture. Every viewport gets a fresh server and a fresh session. Each named state yields a JSON line containing the size, image path, coverage, cleanup and ordered control names. After reviewing a known-good matrix, compare the next run with `node skills/browsey/examples/order-status/compare.mjs reviewed.jsonl candidate.jsonl`. The comparison fails for missing states, incomplete maps or changed controls. Review the images for appearance. A structural match cannot establish visual equivalence.

## Diagnose, explore and report

Read the first failing assertion and its artifact before making another change. In compact output use `steps[n].details` or `failure.details`. In full JSON use `steps[n].failure.details.ref.path`. Check the recorded phase and action execution first. A failed observation after dispatch calls for reconciliation. Fix the cause, reset the fixture and rerun the unchanged case, then related cases.

After the scripted pass, explore nearby interactions freely in a separate session. Open the menus the acceptance path skipped. Try back navigation, scrolling, keyboard dismissal, invalid input and two rapid edits. Keep observations separate from mechanical results. Add a case for each confirmed regression. For a visual claim, somebody must actually inspect the relevant images against the reference.

Report each claim with suite path, fixture or revision, role, viewport, result, coverage, cleanup, evidence reference and exclusions. Record which failures were deliberate controls. Keep traces and sensitive images private with a project-defined retention period. A skipped browser lane supplies no browser evidence.
