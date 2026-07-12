---
name: frontend-verification
description: Verify frontend code changes actually work by driving a real local browser with `browsey verify` — checks the page renders, navigates correctly, and has no console or network errors. Use after changing a frontend component, page, or flow, and before claiming the work is done.
---

# Frontend Verification (Browsey)

## When to use

After changing frontend code — a component, page, route, or interactive flow —
run a real-browser check before you say "done". Passing a build/typecheck or a
unit test is not the same as having watched the page actually render and
behave. This skill runs `browsey verify` against a small JSON suite you write,
against a real browser.

## Prerequisite

- The `agent-browser` CLI must be installed. Run `browsey doctor` to check —
  it reports on the agent-browser wrapper/script and runtime health.
- The app under test must already be **running locally** at the target URL.
  Browsey does not start your dev server for you.

## How

1. Write a suite file, e.g. `my-change.suite.json`.
2. Run: `browsey verify path/to/my-change.suite.json`
3. Read the exit code and the per-step PASS/FAIL summary.

### Suite schema

```
{
  "suite": "human-readable-name",        // optional
  "target": "http://localhost:3000",     // required — exactly one URL
  "session": { "profile_key": "..." },   // optional — XOR with storage_state
  "expect": [ ... ],                     // optional — suite-level (run) assertions
  "steps": [ ... ]                       // required, non-empty
}
```

`session`, when present, carries **exactly one** of `profile_key` (a reusable
named browser profile) or `storage_state` (a path to a saved storage-state
JSON file) — never both, never neither.

Each entry in `steps` is an object with **exactly one verb key** (e.g. `open`,
`click`, `fill`, `wait`, `run`), plus an optional `expect`:

- **String value** → `[verb, value]`.
  `{ "open": "http://localhost:3000/login" }` → runs `open http://localhost:3000/login`.
- **Array value** → raw argv passthrough — the array already *is* the full
  command, and the verb key name is discarded.
  `{ "run": ["find", "text", "Sign in", "click"] }` → runs
  `find text "Sign in" click`.
- `expect` is one assertion or an array of assertions: a bare string
  (zero-arg kind, e.g. `"no_console_errors"`) or a single-key map
  (e.g. `{ "url_contains": "/dashboard" }`).

**Footgun — multi-arg commands.** `{ "fill": ["#sel", "value"] }` does **not**
mean "fill `#sel` with `value`". Because an array value is raw argv
passthrough, the verb `fill` is silently dropped and the command actually run
is `#sel value` — broken. For any command that needs more than one argument,
use the `command` key instead, whose array value already includes the verb:

```json
{ "command": ["fill", "#sel", "value"] }
```

Full annotated examples: [references/examples.md](references/examples.md).

## Assertion vocabulary (closed by design)

There are exactly 11 assertion kinds. This list is closed on purpose — richer
expectations are built by *composing* steps and assertions, not by inventing
new kinds.

| kind | meaning |
|---|---|
| `url_contains` | current URL contains the given substring |
| `url_changed` | URL differs from what it was before this step |
| `text_visible` | the given text appears somewhere in the page's visible text/elements |
| `visible` | an element matching `target` is present and visible |
| `gone` | no element matching `target` is present/visible |
| `value_equals` | the matched element's value equals the given value exactly |
| `checked` | the matched element is checked |
| `unchecked` | the matched element is unchecked |
| `page_changed` | the page's overall state (url + text + elements) differs from before |
| `no_console_errors` | no console error/warning entries during the watched window |
| `no_failed_requests` | no failed network requests during the watched window |

Full field-by-field reference (including how `target` matching works, exact
pass/fail conditions, and per-kind scalar-shorthand quirks):
[references/assertions.md](references/assertions.md).

### The watched checks

`no_console_errors` and `no_failed_requests` only evaluate over evidence whose
watcher was verified active — a PASS means "watched, and clean", never "saw
nothing because nobody was looking". If the watcher wasn't confirmed active,
the check FAILS with `watcher_inactive: true`, it never passes by default.

Both accept an `{ ignore }` allowlist (a substring or regex pattern to
exclude), applied *after* the watcher-active gate — `ignore` can't be used to
paper over an inactive watcher:

```json
{ "no_failed_requests": { "ignore": "/analytics" } }
```

## Running the CLI

```
browsey verify <path-to-suite.json> [--headed] [--json] [--provider <local|steel>]
```

- `--headed` — accepted but currently a **no-op**; agent-browser doesn't
  honor a headed flag, so it always runs headless regardless.
- `--json` — emit the machine-readable structured result instead of the
  readable PASS/FAIL summary.
- `--provider <local|steel>` — `local` (default) drives local Chromium.
  `steel` drives a **hosted, remote** Steel session — see Footguns below
  before reaching for it.

Exit codes: `0` every step + run-check passed · `1` a step/assertion failed
(or the driver errored) · `2` usage/file-not-found/parse error.

On a failure, read the printed assertion message plus its attached facts
(`observed_elements`, `observed_value`, `observed_text`, failing request/console
entries, …) and the step's `screenshot:` reference — the evidence is meant to
answer "what was actually on the page" without you re-running anything.

## Auth

Browsey's only auth *mechanism* is session reuse: a suite's `session` field
carries either `profile_key` (named browser profile) or `storage_state` (a
saved storage-state file) — vendor-agnostic, the suite doesn't know or care
what auth provider sits behind the login. **Login-in-suite** (driving the
actual login form as ordinary steps) is the more reliable pattern when the
target uses Clerk. See the full recipe and a complete login suite:
[references/clerk-auth.md](references/clerk-auth.md).

## Footguns

- **`{ "fill": [...] }` sugar drops the verb.** Use `{ "command": [...] }`
  for any multi-arg command (see above).
- **Wait/settle has a hard ceiling.** agent-browser's daemon gives up on
  `wait` calls around **≥30s**; stay comfortably under that — **25000ms is
  the safe ceiling** used elsewhere in Browsey. If a page genuinely needs
  longer, use multiple `wait-for-*` steps rather than one long wait.
- **`--provider steel` is remote, not local.** Steel runs the browser in
  Steel's own cloud, so it can only reach **public** sites — it cannot see
  `localhost`. For verifying a local dev server, always use the default
  `local` provider; never pass `--provider steel` for local app verification.
- **Session is XOR.** A suite with both `profile_key` and `storage_state`
  (or neither) is rejected at parse time (exit 2), not silently coerced.
- **One verb per step.** A step object may have exactly one verb key besides
  `expect` — anything else is a parse-time error (exit 2), not a warning.
