---
name: browsey
description: Use Browsey for browser automation, website interaction, page inspection, screenshots, and real-browser frontend verification. Trigger for generic browser work as well as Browsey setup and suites; agents call Browsey instead of Agent Browser, Playwright, CDP, or provider APIs directly.
---

# Browsey

## Resolve the CLI once

When the current project has the pinned Browsey dependency and `browsey` npm
script from `AGENTS-SETUP.md`, use `npm run --silent browsey -- <args>`. This
exact project-local path fails if the dependency is missing and keeps JSON
stdout clean. Never use `npx browsey`.

When Browsey was installed into a shared agent environment with
`npm run install-local` and the current project has no local Browsey
dependency, use the shorter shared `browsey <args>` command instead. The
examples below show the project-local form.

For a project-local installation, run
`npm run --silent browsey -- init --json` once if
`.browsey/config.json` is absent. Commit that marker. Relative verification
suite and `storage_state` paths then resolve from the marked root when commands
run from nested directories.

## Default browser automation path

For ordinary browser work, use Browsey's sessionful CLI. Do not call Agent
Browser, Playwright, CDP, Steel, or Firecrawl directly unless you are debugging
Browsey itself.

```sh
npm run --silent browsey -- session start https://example.com --json
npm run --silent browsey -- page <session-id> --json
npm run --silent browsey -- action <session-id> --input '{"action":{"type":"navigate","url":"https://example.com"}}' --json
npm run --silent browsey -- screenshot <session-id> --json
npm run --silent browsey -- session stop <session-id> --json
```

Typed actions read one JSON envelope. Use stdin for values, and give every
click an observable postcondition:

```sh
printf '%s\n' '{"action":{"type":"click","target":{"role":"button","name":"Save"}},"postcondition":{"kind":"text_visible","text":"Saved"}}' \
  | npm run --silent browsey -- action <session-id> --input - --json
```

Always stop the session in cleanup. Browsey also applies an idle and maximum
lifetime lease as a crash backstop. See [references/driving.md](references/driving.md)
for the complete runtime command surface.

When a workflow is expected to outlive the defaults, set bounded per-session
leases at creation rather than keeping the session artificially busy:

```sh
npm run --silent browsey -- session start https://example.com \
  --idle-lease-ms 900000 --hard-lease-ms 3600000 --json
```

For visual inspection, request only the pixels the agent needs:

```sh
npm run --silent browsey -- screenshot <session-id> --target "main" --detail low --format jpeg --quality 60 --json
```

Detail is applied after capture and does not change the browser viewport.
Receipts contain an opaque evidence ID; managed HTTP callers fetch image bytes
from authenticated `GET /evidence/:id`.

For one low-risk proved click repeated across a bounded rendered collection,
use a closed Batch Plan instead of an agent loop:

```sh
npm run --silent browsey -- batch run <session-id> --input <plan.json|-> --json
npm run --silent browsey -- batch status <ledger-id> --json
```

Each click step requires a postcondition. Reusing the same `batch_id` and
`run_key` skips confirmed items; an uncertain post-dispatch outcome stops and
must be reconciled rather than retried. Batch v1 is click-only, single-page,
and bounded. Do not use it for purchases, offers, deletion, pagination, or
other consequential workflows. Do not invent caller JavaScript, and do not
claim that pacing or `paced_pointer` defeats bot detection.

## Compile stable read-only work into a Recipe

When the same browser acquisition will run repeatedly, capture the successful
discovery instead of spending model context rediscovering it every time:

```sh
npm run --silent browsey -- capture start --json
npm run --silent browsey -- session start --capture <capture-id> --json
# Drive proved typed actions and collect the final page map with the same capture ID.
npm run --silent browsey -- capture finish <capture-id> --json
npm run --silent browsey -- recipe promote <capture-id> --input <promotion-json|->
npm run --silent browsey -- recipe validate <recipe-id> <version> --provider local
npm run --silent browsey -- recipe activate <recipe-id> <version> --input <activation-json|->
npm run --silent browsey -- recipe replay <recipe-id> --provider local
```

Recipe v1 compiles only safe read-only work: literal navigation, an exact link
target with URL proof, and bounded extraction from a complete page map. A
failed, redacted, incomplete, or unsupported captured operation rejects the
whole promotion. Replay returns `repair_required` and null output on declared
page drift; do fresh discovery and validate a new version before activation.
Do not treat a candidate as active merely because compilation succeeded.
Recipe schema v2 adds explicit current-state entry guards; v1 stays valid.
Recipe v3 adds explicit typed stable-URL inputs and remains the preferred
replay shape. Recipe v4 is only for exact native GET forms behind Browsey's
`protocol_read_only_v1` egress guard. It can set supported native controls and
submit a privately inspected GET form; it cannot run POST, scripts,
calendar-grid interaction, or profile writeback. Recipe v5 adds proved
read-only clicks of one exact semantic button (role + accessible name only)
behind the same guard: a one-click form with a closed observable result
proof, or a bounded Show-more repetition that proves monotonic progress after
every click and stops only when that exact button is gone after at least one
proved click, under a strict `max_clicks` bound. Form-submitting buttons are refused there — GET submission
stays in v4. A v4/v5 capture must start with the guard active, so use
`session start --input - --capture ...` with the closed network-policy JSON.
There is no automatic capture-to-Batch-Plan promotion.

## Prerequisite

- Browsey ships its package-local `agent-browser` dependency. Do not install or
  invoke a separate global copy. Run `npm run --silent browsey -- doctor` to
  verify installation and browser launch, then
  `npm run --silent browsey -- self-test` to prove the complete session/action/
  evidence/cleanup path when using the project-local installation.
- The app under test must already be **running locally** at the target URL.
  Browsey does not start your dev server for you.

## Using it well

Suites are durable artifacts, not throwaway scratch files: check them into
the repo (e.g. `verify/*.suite.json`), one suite per meaningful flow
(sign-in, a form, a dashboard page). The loop is: edit code →
`npm run --silent browsey -- verify <suite>` → green means proceed, red means
read the screenshot and the observed facts in the failure output and fix — no
human round-trip required to know what broke or why.

Grow the suite library by real need. A new flow gets a new suite. A
reported bug gets a suite that reproduces it — write the suite first, watch
it fail against the bug, fix the bug, watch it turn green, then keep the
suite as a permanent regression guard for that bug.

The watched checks (`no_console_errors`, `no_failed_requests`) give
command-backed suites a "nothing exploded" baseline for the whole run. Layer targeted
`text_visible`/`visible` assertions on top for the specific behavior you
changed — the baseline catches the unexpected, the targeted assertions
confirm the expected.

## How

1. Write a suite file, e.g. `my-change.suite.json`.
2. Run: `npm run --silent browsey -- verify path/to/my-change.suite.json`
3. Read the exit code and the per-step PASS/FAIL summary.

### Suite schema

```
{
  "suite": "human-readable-name",        // optional
  "target": "http://localhost:3000",     // required; opened before step 1
  "viewport": { "width": 390, "height": 844 }, // optional
  "session": { "profile_key": "..." },   // optional — XOR with storage_state
  "expect": [ ... ],                     // optional — suite-level (run) assertions
  "steps": [ ... ]                       // required, non-empty
}
```

`target` is the session's startup URL, not an inert base URL. Browsey opens it
before running the first step. Point it at the first page the suite actually
needs, especially when the application's root route is expensive to load.

`viewport`, when present, is a top-level `{ width, height }` object independent
of auth. Both fields are integers from 1 through 10000. Browsey fails startup
if the provider cannot apply the requested size; it never silently verifies a
desktop layout after a suite requested mobile dimensions.

`session`, when present, carries **exactly one** of `profile_key` (a reusable
named browser profile) or `storage_state` (a path to a saved storage-state
JSON file) — never both, never neither.

Each entry in `steps` is either a typed action or an object with **exactly one
command verb key** (e.g. `open`, `click`, `fill`, `wait`, `run`), plus an
optional `expect`.

A typed action uses the same proved contract as `browsey action`. A click must
declare its observable effect:

```json
{
  "action": { "type": "click", "target": { "role": "button", "name": "Save" } },
  "postcondition": { "kind": "text_visible", "text": "Saved" }
}
```

For command steps:

- **String value** → `[verb, value]`.
  `{ "open": "http://localhost:3000/login" }` → runs `open http://localhost:3000/login`.
- **Array value** → raw argv passthrough — the array already *is* the full
  command, and the verb key name is discarded.
  `{ "run": ["find", "text", "Sign in", "click"] }` → runs
  `find text "Sign in" click`.
- `expect` is one assertion or an array of assertions: a bare string
  (zero-arg kind, e.g. `"no_console_errors"`) or a single-key map
  (e.g. `{ "url_contains": "/dashboard" }`).

**Multi-arg commands.** For any command that needs more than one argument
(e.g. `fill`, which takes a selector and a value), use the `command` key
instead, whose array value already includes the verb — `{ "fill": ["#sel",
"value"] }` does **not** mean "fill `#sel` with `value`": because an array
value is raw argv passthrough, the verb `fill` is silently dropped and the
command actually run is `#sel value` — broken.

```json
{ "command": ["fill", "#sel", "value"] }
```

**Environment variables.** Any string value in the suite may reference
`${VAR}` to pull from the environment at parse time — the standard way to
keep credentials out of the committed JSON:

```json
{ "command": ["fill", "#password-field", "${APP_TEST_PASSWORD}"] }
```

A `${VAR}` referencing a variable that isn't set is a parse error (exit 2)
naming the missing variable — it never silently runs with a blank value. Use
`$${VAR}` for a literal `${VAR}` that should not be interpolated.

Full annotated examples: [references/examples.md](references/examples.md).

## Assertion vocabulary (closed by design)

There are exactly 10 assertion kinds. This list is closed on purpose — richer
expectations are built by *composing* steps and assertions, not by inventing
new kinds.

| kind | meaning |
|---|---|
| `url_contains` | current URL contains the given substring |
| `url_changed` | URL differs from what it was before this step |
| `text_visible` | the given text appears somewhere in the page's visible text/elements |
| `visible` | an element matching `target` is present and visible |
| `gone` | no element matching `target` is present/visible |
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
Typed action receipts currently suppress raw channel evidence, so a channel
check covering a typed action fails closed rather than claiming an unobserved
window was clean.

Both accept an `{ ignore }` allowlist (a substring or regex pattern to
exclude), applied *after* the watcher-active gate — `ignore` can't be used to
paper over an inactive watcher:

```json
{ "no_failed_requests": { "ignore": "/analytics" } }
```

## Running the CLI

```
npm run --silent browsey -- verify <path-to-suite.json> [--headed] [--json] [--provider <local|steel>]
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

To *drive* a live browser at runtime (the primitive rail, the `run_prompt`
brain, and the `browsey serve` HTTP surface for non-Node consumers) rather than
run verification suites, see [references/driving.md](references/driving.md).

On a failure, read the printed assertion message plus its attached facts
(`observed_elements`, `observed_text`, failing request/console
entries, …) and the step's `screenshot:` reference — the evidence is meant to
answer "what was actually on the page" without you re-running anything.

## Reporting Browsey defects

If you find evidence of a Browsey defect — for example, a command fails
unexpectedly, its diagnostic is missing or misleading, or its receipt
contradicts the observed behavior — and `gh` is authenticated, create a concise
issue in `yusuf-jkhan1/browsey`. Include only:

- the Browsey command;
- the exact error or incorrect output;
- the expected behavior; and
- resolved Browsey `doctor` output.

Do not file Browsey issues for failures in the application being tested. Do not
paste full logs, screenshots, page content, credentials, or tokens; reference a
local artifact or trace path only when it is useful.

## Auth

Auth is a solve-it-once-then-it's-a-repeatable-script problem. Browsey's
only auth *mechanism* is session reuse under a key: a suite's `session`
field carries either `profile_key` (named browser profile) or
`storage_state` (a saved storage-state file) — vendor-agnostic, the suite
doesn't know or care what auth provider sits behind the login. Work out the
login path for your stack ONCE, then reuse it forever with one of three
patterns:

- **Login-in-suite** — drive the real login form as ordinary steps.
- **Capture-and-reseed** — log in once, save the resulting `storage_state`
  under a `profile_key`, and reuse it across runs.
- **Programmatic mint-and-inject** — for token-based auth, mint a session
  for a test user via the provider's admin API and inject it straight into
  a `storage_state` file, no UI required.

See the full principle plus worked Clerk and Supabase examples:
[references/auth.md](references/auth.md).

## Practical tips

- **Use the `{ "command": [...] }` form for multi-arg commands.** `{ "fill":
  [...] }` sugar drops the verb (see above) — `command` always carries the
  full argv including the verb, so it's the reliable form whenever a step
  needs more than one argument.
- **Keep waits under 25s.** agent-browser's daemon gives up on `wait` calls
  around **≥30s**, so **25000ms is the safe ceiling** used elsewhere in
  Browsey. If a page genuinely needs longer, chain multiple `wait-for-*`
  steps rather than one long wait.
- **For local apps, use the default `local` provider.** It drives local
  Chromium and can reach `localhost`. `--provider steel` drives a remote
  Steel cloud session — reach for it only when the target is a public site.
- **`session` takes exactly one of `profile_key` or `storage_state`.**
  Supplying both (or neither) is caught at parse time (exit 2), so a typo'd
  session block fails fast rather than silently coercing.
- **One verb per step.** A step object carries exactly one verb key besides
  `expect`; the parser catches anything else at parse time (exit 2), not a
  warning.
