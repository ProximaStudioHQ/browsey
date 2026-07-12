# Assertion Reference

Source of truth: `src/verify/assertions.mjs` and `src/core/postconditions.mjs`.

There are exactly **11** assertion kinds, in two families:

- **9 postcondition kinds** — delegated verbatim to the same evaluator the
  command rail uses, so verification and single-command postconditions agree
  field-for-field: `url_contains`, `url_changed`, `text_visible`, `visible`,
  `gone`, `value_equals`, `checked`, `unchecked`, `page_changed`.
- **2 verification-only kinds** — evaluated over the inline console/network
  summary the adapter attaches to each receipt: `no_console_errors`,
  `no_failed_requests`.

This list is closed by design. A step's `expect` is one assertion or an array
of assertions; each is either a bare string (a zero-arg kind) or a
single-key map `{ kind: {args} }`. Some kinds also accept a bare scalar
instead of the args object — it maps onto that kind's *single* primary field
(see the table below); if a kind needs more than one field, you must use the
object form.

## How `target` matching works

`visible`, `gone`, `value_equals`, `checked`, and `unchecked` all take a
`target` string, matched against the current page map's elements. A target is
NOT a strict CSS selector — it's matched as a case/whitespace-normalized
substring against each element's `ref`, `role`, `label`, `text`, `value`, and
any `selectors` entries. Quoted segments in the target string (e.g.
`text "New Project"`) are extracted as additional match terms. The first
element whose combined haystack contains any match term wins.

## Kind-by-kind

| kind | required field(s) | scalar shorthand maps to | pass condition |
|---|---|---|---|
| `url_contains` | `text` | `text` | current URL contains `text` (case/space-normalized substring) |
| `url_changed` | — | *(none — zero-arg only)* | URL after the step differs from URL before, and both are non-empty |
| `text_visible` | `text` | `text` | `text` appears somewhere in page text or any element's role/label/text/value |
| `visible` | `target` | `target` | an element matching `target` exists and its `visible` field is not `false` |
| `gone` | `target` | `target` | no element matches `target`, or the matched element's `visible` is `false` |
| `value_equals` | `target`, `value` | `value` only (target must use object form) | the matched element's `value` field === `value`, exact match |
| `checked` | `target` | `target` | the matched element's `checked` field === `true` |
| `unchecked` | `target` | `target` | the matched element's `checked` field === `false` |
| `page_changed` | — | *(none — zero-arg only)* | a JSON signature of `{url, text, elements}` differs from before the step |
| `no_console_errors` | none required | `ignore` | see "Watched checks" below |
| `no_failed_requests` | none required | `ignore` | see "Watched checks" below |

Because `value_equals`'s scalar shorthand only fills `value`, writing
`{ "value_equals": "foo" }` produces an assertion with no `target` — it will
always fail (no element can match an empty target). Always use the object
form for `value_equals`:

```json
{ "value_equals": { "target": "#email-field", "value": "user@example.com" } }
```

`url_changed` and `page_changed` take **no** arguments at all — passing them
a scalar value throws a suite parse error ("does not take a positional
value"); use them as bare strings in `expect`.

## Watched checks: `no_console_errors` / `no_failed_requests`

These two are NOT postconditions — they read the console/network summary the
local adapter attaches to each command receipt (`evidence.console` /
`evidence.network`), or the runner's whole-run rollup for suite-level
(`expect`) checks.

**Watcher attestation gate.** A watched check may only PASS over evidence
whose watcher was verified active. This gate runs *before* the `ignore`
allowlist, so `ignore` can never be used to paper over a watcher that wasn't
actually running:

- Step-level report shape: `{ console: { entries, issues, watched }, network:
  { entries, failing, watched } }` — `watched` must be exactly `true`, or the
  check fails with `watcher_inactive: true`.
- Aggregate (suite-level `expect`) report shape additionally carries
  `watched_steps` / `unwatched_steps` (1-based step numbers). Any unwatched
  step fails the check; zero watched steps is a hard fail. There is no
  "assume clean" default — absence of attestation is always treated as
  unwatched, never as a silent pass.

**`no_console_errors`** fails on any console `error`/`warn` entry not matched
by the `ignore` pattern. Failure details include up to 10 offending entries.

**`no_failed_requests`** fails on any network entry that either carries an
`error`, or has a numeric `status >= 400`, or `status === 0` with `ok !==
true` (connection-refused/DNS/CORS-class failures). A PASS also discloses the
observed capture window(s) (`capture_window(s)` in the details) — the
observer attaches post-load on `open` steps, so a pass means "clean within
the observed window(s)", not a guarantee of total page-lifetime coverage.
Failure details include up to 10 offending entries.

**`{ ignore }` allowlist.** A string compiled to a `RegExp` (so `"a|b"`
ignores either pattern). If the pattern fails to compile as a regex, it
degrades to a plain substring match instead of throwing — a malformed
`ignore` pattern in a suite can never crash the run.

## Failure evidence shape

Every failed assertion carries a `message` plus a `details` object with
whatever facts were actually observed, so you can act without re-running the
suite:

- `visible` / `gone` / `checked` / `unchecked` failures: `target`,
  `observed_elements` (up to 10, each `{ ref, role, label }`).
- `value_equals` failures: `target`, `observed_value`, `observed_elements`.
- `text_visible` failures: `text`, `url`, `observed_text` (capped snippet;
  form-field *values* are deliberately excluded from this snippet).
- `no_console_errors` / `no_failed_requests` failures: `entries` (up to 10
  offending console/network entries).

A failed step in the CLI's human-readable summary also prints a
`screenshot:` reference — open it before assuming you know why a step failed.
